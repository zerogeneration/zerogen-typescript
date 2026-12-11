import { ZeroGenConnectionError } from "./errors.js";
import { clock, RETRY_AFTER_MAX_MS, resolveBaseURL, retryAfter } from "./runtime.js";

/** @internal */
export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

/**
 * What `startLogin` asks for by default: every API scope but `library:delete`,
 * which ZeroGen's own apps aren't registered for.
 */
const SCOPES = [
  "models:read",
  "runs:read",
  "runs:create",
  "runs:cancel",
  "uploads:create",
  "account:read",
  "library:read",
  "library:organize",
  "external:import",
  "external:export",
];

/**
 * ZeroGen's own apps' client IDs for each API address, live and test, which
 * `startLogin` uses without a `clientId`.
 */
const APPS: Record<string, { live?: string; test?: string } | undefined> = {
  "https://api.zerogen.com/v1": {
    live: "client_01M9HXZHJ3R5A8GFD3842S48YY",
    test: "client_01M9HXZHR24R4301EHXACSX46F",
  },
};

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const REFRESH_EARLY_MS = 60_000;
const TIMEOUT_MS = 30_000;
const ATTEMPTS = 3;

export type LoginErrorCode =
  | "login_unavailable"
  | "access_denied"
  | "expired_token"
  | "login_failed"
  | "login_ended"
  | "logout_incomplete";

/**
 * Signing in failed or was refused, or a stored sign-in ended. `code` is
 * stable: `login_unavailable` (the API address offers no sign-in for this
 * app), `access_denied`, `expired_token` (the code expired before anyone
 * confirmed it), `login_failed` (the sign-in server refused for another
 * reason), `login_ended` (the stored sign-in was signed out, can't be read, or
 * is for another API address; sign in again) and `logout_incomplete`.
 */
export class LoginError extends Error {
  override readonly name = "LoginError";
  readonly code: LoginErrorCode;

  constructor(message: string, code: LoginErrorCode, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

/**
 * Where a sign-in is kept, as JSON text that holds its refresh token. Keep it
 * where only its person can read it, such as UXP's `secureStorage` or a file
 * only they can read, and never in anything shared: project files, logs or
 * media metadata.
 */
export interface TokenStore {
  load(): Promise<string | null | undefined> | string | null | undefined;
  save(value: string): Promise<void> | void;
  delete(): Promise<void> | void;
  /**
   * Runs `refresh` while no other process refreshes this sign-in. Each refresh
   * replaces the refresh token, and a replaced one can stop working, so a store
   * that several processes share locks; one that a single process uses can
   * leave this out, since a process refreshes one store at a time.
   */
  lock?<T>(refresh: () => Promise<T>): Promise<T>;
}

export interface StartLoginOptions {
  /** Defaults to the `ZEROGEN_BASE_URL` environment variable, then `https://api.zerogen.com/v1`. */
  baseURL?: string;
  /** Sign in with ZeroGen's test app, whose requests run as a test key's do. */
  test?: boolean;
  /**
   * Your own app's client ID, in place of ZeroGen's. Its registration sets its
   * mode, so don't pass `test` with it.
   */
  clientId?: string;
  /** The API scopes to ask for. Defaults to every scope but `library:delete`. */
  scopes?: readonly string[];
  /** Where to keep the sign-in. */
  tokenStore: TokenStore;
  /** A `fetch` implementation to use instead of the global one. */
  fetch?: Fetch;
  /** Aborts starting to sign in. */
  signal?: AbortSignal;
}

export interface LogoutOptions {
  /** The sign-in to end. */
  tokenStore: TokenStore;
  /** A `fetch` implementation to use instead of the global one. */
  fetch?: Fetch;
  /** Aborts the revocation; the sign-in is deleted first. */
  signal?: AbortSignal;
}

/**
 * A sign-in waiting for its person. Show them `userCode` and
 * `verificationURI`, or open `verificationURIComplete`, where the code is
 * filled in, then call `wait`.
 */
export class DeviceLogin {
  readonly userCode: string;
  readonly verificationURI: string;
  readonly verificationURIComplete: string;
  /** When the code expires. */
  readonly expiresAt: Date;
  readonly #deviceCode: string;
  readonly #server: Server;
  readonly #clientId: string;
  readonly #store: TokenStore;
  readonly #fetch: Fetch;
  #interval: number;

  /** @internal */
  constructor(body: Body, server: Server, clientId: string, store: TokenStore, fetch: Fetch) {
    this.userCode = text(body, "user_code");
    this.verificationURI = text(body, "verification_uri");
    const complete = body.verification_uri_complete;
    this.verificationURIComplete =
      typeof complete === "string" && complete ? complete : this.verificationURI;
    this.expiresAt = new Date(clock.now() + seconds(body.expires_in, 600) * 1000);
    this.#interval = seconds(body.interval, 5) * 1000;
    this.#deviceCode = text(body, "device_code");
    this.#server = server;
    this.#clientId = clientId;
    this.#store = store;
    this.#fetch = fetch;
  }

  /**
   * Waits until the person confirms the code, then stores the sign-in. Rejects
   * with a `LoginError` when they refuse or the code expires.
   */
  async wait(options: { signal?: AbortSignal } = {}): Promise<void> {
    const { signal } = options;
    for (;;) {
      await clock.sleep(this.#interval, signal);
      const answer = await post(
        this.#fetch,
        this.#server.tokenEndpoint,
        { grant_type: DEVICE_GRANT, device_code: this.#deviceCode, client_id: this.#clientId },
        signal,
      );
      const error = oauthError(answer);
      if (error === "slow_down") this.#interval += 5000;
      const pending = error === "authorization_pending" || error === "slow_down";
      if (pending && clock.now() < this.expiresAt.getTime()) continue;
      if (error === "access_denied")
        throw new LoginError("The sign-in was refused.", "access_denied");
      if (pending || error === "expired_token")
        throw new LoginError(
          "The code expired before anyone confirmed it. Sign in again.",
          "expired_token",
        );
      if (error !== undefined) throw refused(answer, "finish signing in");
      const refreshToken = answer.body?.refresh_token;
      if (typeof refreshToken !== "string" || !refreshToken)
        throw new LoginError("The sign-in server returned no refresh token.", "login_failed");
      // The device flow's token names the environment's client ID, which the
      // API refuses; a refresh that names the API's address gets one for it.
      const tokens: Tokens = {
        resource: this.#server.resource,
        clientId: this.#clientId,
        tokenEndpoint: this.#server.tokenEndpoint,
        revocationEndpoint: this.#server.revocationEndpoint,
        refreshToken,
      };
      const refreshed = refreshedTokens(
        tokens,
        await post(this.#fetch, tokens.tokenEndpoint, refreshForm(tokens), signal),
      );
      await exclusive(this.#store, async () => this.#store.save(dump(refreshed)));
      return;
    }
  }
}

/**
 * Starts signing in with a device code. Show the person the code and link,
 * then wait; a client given the same `tokenStore` then sends their sign-in in
 * place of an API key.
 */
export async function startLogin(options: StartLoginOptions): Promise<DeviceLogin> {
  if (options.test && options.clientId !== undefined)
    throw new Error("Pass test or clientId, not both.");
  const fetch = fetcher(options.fetch);
  const server = await discover(fetch, resolveBaseURL(options.baseURL), options.signal);
  const clientId = options.clientId ?? APPS[server.resource]?.[options.test ? "test" : "live"];
  if (!clientId)
    throw new LoginError(
      `ZeroGen has no app that signs in to ${server.resource}${options.test ? " in test mode" : ""}; pass your app's clientId.`,
      "login_unavailable",
    );
  const answer = await post(
    fetch,
    server.deviceEndpoint,
    {
      client_id: clientId,
      scope: ["openid", "offline_access", ...(options.scopes ?? SCOPES)].join(" "),
    },
    options.signal,
  );
  if (oauthError(answer) !== undefined) throw refused(answer, "start signing in");
  return new DeviceLogin(json(answer), server, clientId, options.tokenStore, fetch);
}

/**
 * Signs out: deletes the stored sign-in and revokes its refresh token.
 * Resolves false when there was none. It doesn't end the person's sign-ins
 * elsewhere; ZeroGen's Settings does.
 *
 * Rejects with a `LoginError` whose code is `logout_incomplete` when the
 * sign-in server doesn't confirm the revocation, after deleting the sign-in.
 */
export async function logout(options: LogoutOptions): Promise<boolean> {
  const store = options.tokenStore;
  const stored = await exclusive(store, async () => {
    const value = await store.load();
    if (!value) return undefined;
    await store.delete();
    return value;
  });
  if (stored === undefined) return false;
  let tokens: Tokens;
  try {
    tokens = parse(stored);
  } catch {
    return true;
  }
  if (tokens.revocationEndpoint === undefined) return true;
  let answer: Answer;
  try {
    answer = await post(
      fetcher(options.fetch),
      tokens.revocationEndpoint,
      { token: tokens.refreshToken, token_type_hint: "refresh_token", client_id: tokens.clientId },
      options.signal,
    );
  } catch (error) {
    if (error instanceof ZeroGenConnectionError) throw logoutIncomplete(error);
    throw error;
  }
  if (!answer.ok) throw logoutIncomplete();
  return true;
}

/**
 * @internal A stored sign-in that a client sends as its credential. It
 * refreshes the access token before it expires, and when the API refuses it,
 * one process at a time.
 */
export class Login {
  readonly #store: TokenStore;
  readonly #fetch: Fetch;
  readonly #resource: string;
  #tokens: Tokens | undefined;

  /** `resource` is the client's API address, the only one its sign-in may be for. */
  constructor(store: TokenStore, fetch: Fetch, resource: string) {
    this.#store = store;
    this.#fetch = fetch;
    this.#resource = resource;
  }

  /** A current access token other than `stale`, refreshing it when needed. */
  async token(stale?: string, signal?: AbortSignal): Promise<string> {
    const current = this.#current(stale);
    if (current !== undefined) return current;
    // A refresh runs to its end even when `signal` aborts: the sign-in server
    // may already have replaced the refresh token, and abandoning its answer
    // would lose the sign-in.
    const refresh = exclusive(this.#store, async () => {
      const tokens = await this.#reload();
      const current = this.#current(stale);
      if (current !== undefined) return current;
      return this.#save(tokens, await post(this.#fetch, tokens.tokenEndpoint, refreshForm(tokens)));
    });
    return signal ? abandonable(refresh, signal) : refresh;
  }

  #current(stale: string | undefined): string | undefined {
    const token = this.#tokens && fresh(this.#tokens);
    return token !== stale ? token : undefined;
  }

  async #reload(): Promise<Tokens> {
    const stored = await this.#store.load();
    if (!stored) {
      this.#tokens = undefined;
      throw ended();
    }
    const tokens = parse(stored);
    // A sign-in names the address it was made for, and its tokens go only there.
    if (tokens.resource !== this.#resource) {
      this.#tokens = undefined;
      throw new LoginError(
        `The stored sign-in is for ${tokens.resource}, not ${this.#resource}. Sign in to ${this.#resource}.`,
        "login_ended",
      );
    }
    this.#tokens = tokens;
    return tokens;
  }

  async #save(tokens: Tokens, answer: Answer): Promise<string> {
    let refreshed: Tokens;
    try {
      refreshed = refreshedTokens(tokens, answer);
    } catch (error) {
      if (error instanceof LoginError && error.code === "login_ended") {
        await this.#store.delete();
        this.#tokens = undefined;
      }
      throw error;
    }
    await this.#store.save(dump(refreshed));
    this.#tokens = refreshed;
    return refreshed.accessToken as string;
  }
}

/** @internal Whether `value` is an https URL, or an http one on this machine. */
export function secure(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname.endsWith(".localhost")))
  );
}

type Body = Record<string, unknown>;

interface Answer {
  status: number;
  ok: boolean;
  body: Body | undefined;
}

interface Server {
  resource: string;
  deviceEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint: string | undefined;
}

interface Tokens {
  resource: string;
  clientId: string;
  tokenEndpoint: string;
  revocationEndpoint: string | undefined;
  refreshToken: string;
  accessToken?: string;
  /** Milliseconds since the epoch. */
  expiresAt?: number;
}

const queues = new WeakMap<TokenStore, Promise<unknown>>();

/** Runs `run` after this process's earlier runs on `store`, inside the store's lock. */
function exclusive<T>(store: TokenStore, run: () => Promise<T>): Promise<T> {
  const result = (queues.get(store) ?? Promise.resolve()).then(() =>
    store.lock ? store.lock(run) : run(),
  );
  queues.set(
    store,
    result.catch(() => {}),
  );
  return result;
}

/** Settles with `promise`, or rejects when `signal` aborts first, leaving `promise` running. */
function abandonable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/**
 * Finds the API's sign-in server from its RFC 9728 metadata, which must name
 * exactly `resource`, so a token for one address is never sent to another.
 */
async function discover(
  fetch: Fetch,
  resource: string,
  signal: AbortSignal | undefined,
): Promise<Server> {
  const url = new URL(resource);
  const path = url.pathname.replace(/\/+$/u, "");
  const metadata = await get(
    fetch,
    `${url.origin}/.well-known/oauth-protected-resource${path}`,
    signal,
  );
  const servers = metadata?.authorization_servers;
  const issuer = Array.isArray(servers) ? (servers[0] as unknown) : undefined;
  if (metadata?.resource !== resource || typeof issuer !== "string" || !issuer)
    throw new LoginError(
      `${resource} doesn't offer Sign in with ZeroGen. Use an API key.`,
      "login_unavailable",
    );
  const server = secure(issuer)
    ? await get(
        fetch,
        `${issuer.replace(/\/+$/u, "")}/.well-known/oauth-authorization-server`,
        signal,
      )
    : undefined;
  if (server?.issuer !== issuer)
    throw new LoginError(`${issuer} isn't a sign-in server.`, "login_unavailable");
  return {
    resource,
    deviceEndpoint: endpoint(server, "device_authorization_endpoint"),
    tokenEndpoint: endpoint(server, "token_endpoint"),
    revocationEndpoint: server.revocation_endpoint
      ? endpoint(server, "revocation_endpoint")
      : undefined,
  };
}

function endpoint(metadata: Body, name: string): string {
  const value = metadata[name];
  if (typeof value !== "string" || !secure(value))
    throw new LoginError(`The sign-in server has no usable ${name}.`, "login_unavailable");
  return value;
}

async function get(
  fetch: Fetch,
  url: string,
  signal: AbortSignal | undefined,
): Promise<Body | undefined> {
  const answer = await send(
    fetch,
    url,
    { method: "GET", headers: { Accept: "application/json" } },
    signal,
  );
  return answer.ok ? answer.body : undefined;
}

function post(
  fetch: Fetch,
  url: string,
  form: Record<string, string>,
  signal?: AbortSignal,
): Promise<Answer> {
  return send(
    fetch,
    url,
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(form).toString(),
    },
    signal,
  );
}

/**
 * Sends a sign-in request with none of a client's own headers, which belong to
 * the API and not to the sign-in server, retrying connection errors, 429 and
 * 5xx. A retry waits as long as `Retry-After` asks, and none follows a longer
 * wait than a minute.
 */
async function send(
  fetch: Fetch,
  url: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
): Promise<Answer> {
  for (let attempt = 0; ; attempt++) {
    let delay = Math.min(8000, 500 * 2 ** attempt);
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        ...init,
        credentials: "omit",
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const answer: Answer = {
        status: response.status,
        ok: response.ok,
        body: record(parseJSON(await response.text())),
      };
      if (!(answer.status === 429 || answer.status >= 500) || attempt === ATTEMPTS - 1)
        return answer;
      const after = retryAfter(response.headers);
      if (after !== undefined) {
        if (after > RETRY_AFTER_MAX_MS) return answer;
        delay = after;
      }
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (attempt === ATTEMPTS - 1)
        throw new ZeroGenConnectionError("Couldn't reach ZeroGen's sign-in server.", {
          cause: error,
        });
    }
    await clock.sleep(delay, signal);
  }
}

function fetcher(fetch: Fetch | undefined): Fetch {
  return (input, init) => (fetch ?? globalThis.fetch)(input, init);
}

function fresh(tokens: Tokens): string | undefined {
  return tokens.accessToken !== undefined &&
    tokens.expiresAt !== undefined &&
    tokens.expiresAt - REFRESH_EARLY_MS > clock.now()
    ? tokens.accessToken
    : undefined;
}

function refreshForm(tokens: Tokens): Record<string, string> {
  // Every refresh names the API's address: without it the token names the client ID.
  return {
    grant_type: "refresh_token",
    refresh_token: tokens.refreshToken,
    client_id: tokens.clientId,
    resource: tokens.resource,
  };
}

function refreshedTokens(tokens: Tokens, answer: Answer): Tokens {
  const error = oauthError(answer);
  if (error === "invalid_grant") throw ended();
  if (error !== undefined) throw refused(answer, "refresh the sign-in");
  const body = json(answer);
  const refreshToken = body.refresh_token;
  return {
    ...tokens,
    refreshToken:
      typeof refreshToken === "string" && refreshToken ? refreshToken : tokens.refreshToken,
    accessToken: text(body, "access_token"),
    expiresAt: clock.now() + seconds(body.expires_in, 300) * 1000,
  };
}

/** The stored form, the same as the Python SDK's: times are seconds since the epoch. */
function dump(tokens: Tokens): string {
  return JSON.stringify({
    version: 1,
    resource: tokens.resource,
    clientId: tokens.clientId,
    tokenEndpoint: tokens.tokenEndpoint,
    revocationEndpoint: tokens.revocationEndpoint ?? null,
    refreshToken: tokens.refreshToken,
    accessToken: tokens.accessToken ?? null,
    expiresAt: tokens.expiresAt === undefined ? null : tokens.expiresAt / 1000,
  });
}

function parse(stored: string): Tokens {
  try {
    const data = record(parseJSON(stored));
    if (data?.version !== 1) throw new Error("unknown version");
    const { revocationEndpoint, accessToken, expiresAt } = data;
    return {
      resource: text(data, "resource"),
      clientId: text(data, "clientId"),
      tokenEndpoint: text(data, "tokenEndpoint"),
      revocationEndpoint: typeof revocationEndpoint === "string" ? revocationEndpoint : undefined,
      refreshToken: text(data, "refreshToken"),
      accessToken: typeof accessToken === "string" ? accessToken : undefined,
      expiresAt: typeof expiresAt === "number" ? expiresAt * 1000 : undefined,
    };
  } catch {
    throw new LoginError("The stored sign-in can't be read. Sign in again.", "login_ended");
  }
}

/** The OAuth `error` code of a refused request; undefined for a success. */
function oauthError(answer: Answer): string | undefined {
  if (answer.ok) return undefined;
  const error = answer.body?.error;
  return typeof error === "string" ? error : "server_error";
}

function refused(answer: Answer, action: string): LoginError {
  const description = answer.body?.error_description;
  return new LoginError(
    `The sign-in server refused to ${action}: ${oauthError(answer)}${typeof description === "string" ? ` (${description})` : ""}.`,
    "login_failed",
  );
}

function json(answer: Answer): Body {
  if (answer.body === undefined)
    throw new LoginError(
      `The sign-in server answered HTTP ${answer.status} without JSON.`,
      "login_failed",
    );
  return answer.body;
}

function text(body: Body, name: string): string {
  const value = body[name];
  if (typeof value !== "string" || !value)
    throw new LoginError(`The sign-in server's answer has no ${name}.`, "login_failed");
  return value;
}

function seconds(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function parseJSON(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function record(value: unknown): Body | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Body)
    : undefined;
}

function ended(): LoginError {
  return new LoginError(
    "The sign-in ended: it was signed out, or has gone unused too long. Sign in again.",
    "login_ended",
  );
}

function logoutIncomplete(cause?: unknown): LoginError {
  return new LoginError(
    "Signed out here, but the sign-in server didn't confirm it revoked the refresh token. Sign the app out in ZeroGen's Settings to end it everywhere.",
    "logout_incomplete",
    cause === undefined ? undefined : { cause },
  );
}
