import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultTokenStore, FileTokenStore, login, logout, ZeroGen } from "../src/node.js";
import { clock } from "../src/runtime.js";
import { fakeFetch, json } from "./fake-fetch.js";
import {
  device,
  discovery,
  ISSUER,
  ME,
  MemoryStore,
  RESOURCE,
  signedIn,
  tokens,
} from "./login-fakes.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "zerogen-sdk-"));
  vi.spyOn(clock, "sleep").mockResolvedValue(undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("FileTokenStore", () => {
  it("keeps a sign-in in a file that only its user can read", async () => {
    const store = new FileTokenStore(join(dir, "logins", "api.json"));
    await expect(store.load()).resolves.toBeUndefined();
    await store.save("first");
    await store.save("second");
    await expect(store.load()).resolves.toBe("second");
    expect(await readdir(join(dir, "logins"))).toEqual(["api.json"]);
    if (process.platform !== "win32") {
      expect((await stat(store.path)).mode & 0o777).toBe(0o600);
      expect((await stat(join(dir, "logins"))).mode & 0o777).toBe(0o700);
    }
    await store.delete();
    await store.delete();
    await expect(store.load()).resolves.toBeUndefined();
  });

  it("lets one holder at a time refresh, even through another store for the same file", async () => {
    const path = join(dir, "api.json");
    const events: string[] = [];
    const hold = (name: string, ms: number) => async () => {
      events.push(`${name} start`);
      await new Promise((resolve) => setTimeout(resolve, ms));
      events.push(`${name} end`);
      return name;
    };
    const first = new FileTokenStore(path).lock(hold("first", 150));
    await vi.waitFor(() => expect(events).toEqual(["first start"]));
    const second = new FileTokenStore(path).lock(hold("second", 0));
    await expect(Promise.all([first, second])).resolves.toEqual(["first", "second"]);
    expect(events).toEqual(["first start", "first end", "second start", "second end"]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("lets one holder at a time take over an abandoned lock", async () => {
    const path = join(dir, "api.json");
    await writeFile(`${path}.lock`, "999999999 gone");
    let holding = 0;
    let most = 0;
    const hold = () => async () => {
      most = Math.max(most, ++holding);
      await new Promise((resolve) => setTimeout(resolve, 20));
      holding--;
    };
    await Promise.all(Array.from({ length: 5 }, () => new FileTokenStore(path).lock(hold())));
    expect(most).toBe(1);
    expect(await readdir(dir)).toEqual([]);
  });

  it("leaves a lock that another holder made while it held its own", async () => {
    const store = new FileTokenStore(join(dir, "api.json"));
    await store.lock(async () => {
      // Another process took the lock over as abandoned and holds it now.
      await writeFile(`${store.path}.lock`, `${process.pid} theirs`);
    });
    expect(await readFile(`${store.path}.lock`, "utf8")).toBe(`${process.pid} theirs`);
  });

  it("takes over a lock whose process has ended", async () => {
    const store = new FileTokenStore(join(dir, "api.json"));
    await writeFile(`${store.path}.lock`, "999999999");
    await expect(store.lock(async () => "ran")).resolves.toBe("ran");
  });

  it("waits for a lock whose process is running", async () => {
    const store = new FileTokenStore(join(dir, "api.json"));
    await writeFile(`${store.path}.lock`, String(process.pid));
    let released = false;
    setTimeout(() => {
      released = true;
      void rm(`${store.path}.lock`);
    }, 150);
    await expect(store.lock(async () => released)).resolves.toBe(true);
  });

  it("keeps the default sign-in in the user's configuration folder", () => {
    expect(defaultTokenStore("https://api.zerogen.com/v1/").path).toMatch(
      /[\\/]zerogen[\\/]typescript[\\/]logins[\\/]api\.zerogen\.com_v1\.json$/u,
    );
  });
});

describe("login", () => {
  it("prints the code and link, stores the sign-in and says where it signed in", async () => {
    const store = new MemoryStore();
    const { fetch } = fakeFetch(
      ...discovery(),
      device(),
      tokens("device_access", "r0"),
      tokens("a1", "r1"),
      json({ ...ME, app: { ...ME.app, mode: "test" } }),
    );
    let printed = "";
    const me = await login({
      baseURL: RESOURCE,
      clientId: "client_app",
      tokenStore: store,
      fetch,
      openBrowser: false,
      output: { write: (text: string) => (printed += text) },
    });
    expect(me.organization.name).toBe("Org");
    expect(printed).toBe(
      `To sign in to ZeroGen, open ${ISSUER}/device?user_code=ABCD-EFGH\nand confirm the code ABCD-EFGH.\nSigned in to Org in test mode.\n`,
    );
    expect(store.stored()).toMatchObject({ refreshToken: "r1", accessToken: "a1" });
  });

  it("signs in to a file store a client then uses, and signs out of it", async () => {
    const tokenStore = new FileTokenStore(join(dir, "api.json"));
    await mkdir(dir, { recursive: true });
    await tokenStore.save(signedIn({ expiresAt: Date.now() / 1000 + 300 }));
    const { fetch, calls } = fakeFetch(json(ME), json({}));
    await new ZeroGen({ baseURL: RESOURCE, tokenStore, fetch }).me();
    expect(calls[0]?.headers.authorization).toBe("Bearer a1");
    await expect(logout({ tokenStore, fetch })).resolves.toBe(true);
    await expect(tokenStore.load()).resolves.toBeUndefined();
    await expect(logout({ tokenStore, fetch })).resolves.toBe(false);
  });
});
