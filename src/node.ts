/**
 * `@zerogen/sdk/node`: everything `@zerogen/sdk` exports, and for Node, a
 * sign-in kept in a file only its user can read, and signing in from a
 * terminal.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ZeroGen } from "./client.js";
import {
  type LogoutOptions as BaseLogoutOptions,
  logout as logoutFrom,
  type StartLoginOptions,
  secure,
  startLogin,
  type TokenStore,
} from "./login.js";
import { env, resolveBaseURL, sleep } from "./runtime.js";
import type { Me } from "./types.js";

export * from "./index.js";
export { default } from "./index.js";

/**
 * A lock older than this was left by a process that ended without releasing
 * it, even if a new process has its ID. It outlasts the longest refresh: three
 * attempts of 30 seconds, with waits of up to a minute between them.
 */
const LOCK_ABANDONED_MS = 600_000;

/** A claim to take over a lock, older than this, was left by a process that ended. */
const CLAIM_ABANDONED_MS = 60_000;

/**
 * Keeps a sign-in in a file that only its user can read, and locks it with a
 * file beside it, so that one process at a time refreshes it. On Windows the
 * file takes its folder's permissions instead, so keep it in a folder that
 * only its user can read, such as one in `%APPDATA%`.
 */
export class FileTokenStore implements TokenStore {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  async load(): Promise<string | undefined> {
    try {
      return await readFile(this.path, "utf8");
    } catch (error) {
      if (errorCode(error) === "ENOENT") return undefined;
      throw error;
    }
  }

  async save(value: string): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const partial = `${this.path}.partial`;
    await rm(partial, { force: true });
    const file = await open(partial, "wx", 0o600);
    try {
      await file.writeFile(value, "utf8");
    } finally {
      await file.close();
    }
    await rename(partial, this.path);
  }

  async delete(): Promise<void> {
    await rm(this.path, { force: true });
  }

  async lock<T>(refresh: () => Promise<T>): Promise<T> {
    const path = `${this.path}.lock`;
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    // The holder's process ID, and a value no other holder has.
    const mine = `${process.pid} ${randomUUID()}`;
    while (!(await create(path, mine))) {
      const stale = await abandoned(path);
      if (stale === undefined || !(await takeOver(path, stale))) await sleep(100, undefined);
    }
    try {
      return await refresh();
    } finally {
      await removeIf(path, mine);
    }
  }
}

/**
 * The file that `login` and `logout` keep the sign-in for `baseURL` in when
 * given no store, in the user's configuration folder. Pass it to a client as
 * `tokenStore`. The Python SDK keeps its own.
 */
export function defaultTokenStore(baseURL?: string): FileTokenStore {
  const resource = resolveBaseURL(baseURL);
  const slug = resource
    .slice(resource.indexOf("://") + 3)
    .replace(/[^A-Za-z0-9.-]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
  return new FileTokenStore(join(configDir(), "typescript", "logins", `${slug}.json`));
}

export interface LoginOptions extends Omit<StartLoginOptions, "tokenStore"> {
  /** Where to keep the sign-in. Defaults to `defaultTokenStore(baseURL)`. */
  tokenStore?: TokenStore;
  /** Open the link when this machine can show a browser. Default true. */
  openBrowser?: boolean;
  /** Where to print the code and link. Defaults to standard error. */
  output?: { write(text: string): unknown };
}

/**
 * Signs in from a terminal with a device code, and resolves with `/v1/me` for
 * the sign-in. It prints the code and a link, and opens the link when this
 * machine can show a browser; the person confirms the code in any browser, on
 * any machine.
 */
export async function login(options: LoginOptions = {}): Promise<Me> {
  const { openBrowser = true, output = process.stderr, ...start } = options;
  const baseURL = resolveBaseURL(start.baseURL);
  const tokenStore = start.tokenStore ?? defaultTokenStore(baseURL);
  const device = await startLogin({ ...start, baseURL, tokenStore });
  output.write(
    `To sign in to ZeroGen, open ${device.verificationURIComplete}\nand confirm the code ${device.userCode}.\n`,
  );
  if (openBrowser && canOpenBrowser()) openURL(device.verificationURIComplete);
  await device.wait({ signal: start.signal });
  const me = await new ZeroGen({ baseURL, tokenStore, fetch: start.fetch }).me({
    signal: start.signal,
  });
  output.write(
    `Signed in to ${me.organization.name}${me.app?.mode === "test" ? " in test mode" : ""}.\n`,
  );
  return me;
}

export interface LogoutOptions extends Omit<BaseLogoutOptions, "tokenStore"> {
  /** Defaults to the `ZEROGEN_BASE_URL` environment variable, then `https://api.zerogen.com/v1`. */
  baseURL?: string;
  /** The sign-in to end. Defaults to `defaultTokenStore(baseURL)`. */
  tokenStore?: TokenStore;
}

/**
 * Signs out: deletes the stored sign-in and revokes its refresh token.
 * Resolves false when there was none. It doesn't end the person's sign-ins
 * elsewhere; ZeroGen's Settings does.
 */
export function logout(options: LogoutOptions = {}): Promise<boolean> {
  const { baseURL, tokenStore, ...rest } = options;
  return logoutFrom({ ...rest, tokenStore: tokenStore ?? defaultTokenStore(baseURL) });
}

/** Makes the lock, holding `content`, or answers false when another process holds it. */
async function create(path: string, content: string): Promise<boolean> {
  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(path, "wx", 0o600);
  } catch (error) {
    if (busy(error)) return false;
    throw error;
  }
  try {
    await file.writeFile(content, "utf8");
  } finally {
    await file.close();
  }
  return true;
}

/**
 * The lock's content when the process that made it has ended or the lock is too
 * old to be held, and otherwise undefined.
 */
async function abandoned(path: string): Promise<string | undefined> {
  let content: string;
  let modified: number;
  try {
    const [text, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
    content = text;
    modified = info.mtimeMs;
  } catch (error) {
    if (errorCode(error) === "ENOENT" || busy(error)) return undefined;
    throw error;
  }
  if (Date.now() - modified > LOCK_ABANDONED_MS) return content;
  // An empty lock is one its process is still writing.
  const holder = Number(content.split(" ")[0]);
  return content && Number.isInteger(holder) && holder > 0 && !running(holder)
    ? content
    : undefined;
}

/**
 * Removes an abandoned lock, holding `stale`, and answers whether it did. A
 * claim named for `stale` lets one process at a time remove it, so a process
 * that saw it before another replaced it can't remove the replacement.
 */
async function takeOver(path: string, stale: string): Promise<boolean> {
  const claim = `${path}.${createHash("sha256").update(stale).digest("hex").slice(0, 16)}`;
  if (!(await create(claim, ""))) {
    // A claim left by a process that ended while it was taking over.
    if (await olderThan(claim, CLAIM_ABANDONED_MS)) await rm(claim, { force: true });
    return false;
  }
  try {
    return await removeIf(path, stale);
  } finally {
    await rm(claim, { force: true, maxRetries: 3 });
  }
}

/** Removes the lock while it holds `content`, and answers whether it did. */
async function removeIf(path: string, content: string): Promise<boolean> {
  try {
    if ((await readFile(path, "utf8")) !== content) return false;
  } catch (error) {
    if (errorCode(error) === "ENOENT" || busy(error)) return false;
    throw error;
  }
  await rm(path, { force: true, maxRetries: 3 });
  return true;
}

async function olderThan(path: string, ms: number): Promise<boolean> {
  try {
    return Date.now() - (await stat(path)).mtimeMs > ms;
  } catch (error) {
    if (errorCode(error) === "ENOENT" || busy(error)) return false;
    throw error;
  }
}

/** Whether a file operation failed because another process has the file. */
function busy(error: unknown): boolean {
  const code = errorCode(error);
  if (code === "EEXIST") return true;
  // Windows refuses a file that another process has open or is removing.
  return (
    process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY")
  );
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

function configDir(): string {
  const base =
    process.platform === "win32"
      ? (env("APPDATA") ?? join(homedir(), "AppData", "Roaming"))
      : process.platform === "darwin"
        ? join(homedir(), "Library", "Application Support")
        : (env("XDG_CONFIG_HOME") ?? join(homedir(), ".config"));
  return join(base, "zerogen");
}

/**
 * Whether a browser opened here would appear before the person: not over SSH,
 * and on Linux and the BSDs only with a display.
 */
function canOpenBrowser(): boolean {
  if (env("SSH_CONNECTION") || env("SSH_TTY")) return false;
  if (process.platform === "win32" || process.platform === "darwin") return true;
  return Boolean(env("DISPLAY") || env("WAYLAND_DISPLAY"));
}

function openURL(url: string): void {
  if (!secure(url)) return;
  const [command, args]: [string, string[]] =
    process.platform === "win32"
      ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}
