import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ZeroGen, { LoginError, logout, startLogin, type TokenStore } from "../src/index.js";
import { clock } from "../src/runtime.js";
import { apiError, fakeFetch, json } from "./fake-fetch.js";
import {
  DEVICE,
  device,
  discovery,
  form,
  ISSUER,
  ME,
  MemoryStore,
  NOW,
  oauth,
  RESOURCE,
  REVOKE,
  signedIn,
  TOKEN,
  tokens,
} from "./login-fakes.js";

let now: number;
let slept: number[];

beforeEach(() => {
  now = NOW;
  slept = [];
  vi.spyOn(clock, "now").mockImplementation(() => now);
  vi.spyOn(clock, "sleep").mockImplementation(async (ms) => {
    slept.push(ms);
    now += ms;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("startLogin", () => {
  it("signs in with a device code, then refreshes for a token that names the API", async () => {
    const store = new MemoryStore();
    const { fetch, calls } = fakeFetch(
      ...discovery(),
      device(),
      oauth("authorization_pending"),
      oauth("slow_down"),
      oauth("authorization_pending"),
      tokens("device_access", "r0"),
      tokens("a1", "r1"),
    );
    const login = await startLogin({
      baseURL: `${RESOURCE}/`,
      clientId: "client_app",
      tokenStore: store,
      fetch,
    });
    expect(login).toMatchObject({
      userCode: "ABCD-EFGH",
      verificationURI: `${ISSUER}/device`,
      verificationURIComplete: `${ISSUER}/device?user_code=ABCD-EFGH`,
    });
    expect(login.expiresAt.getTime()).toBe(NOW + 300_000);
    expect(store.value).toBeUndefined();

    await login.wait();
    expect(slept).toEqual([5000, 5000, 10_000, 10_000]);
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.zerogen.test/.well-known/oauth-protected-resource/v1",
      `${ISSUER}/.well-known/oauth-authorization-server`,
      DEVICE,
      TOKEN,
      TOKEN,
      TOKEN,
      TOKEN,
      TOKEN,
    ]);
    expect(form(calls[2])).toEqual({
      client_id: "client_app",
      scope:
        "openid offline_access models:read runs:read runs:create runs:cancel uploads:create account:read library:read library:organize external:import external:export",
    });
    expect(form(calls[3])).toEqual({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: "dc",
      client_id: "client_app",
    });
    expect(form(calls[7])).toEqual({
      grant_type: "refresh_token",
      refresh_token: "r0",
      client_id: "client_app",
      resource: RESOURCE,
    });
    for (const call of calls) {
      expect(call.headers.authorization).toBeUndefined();
      expect(call.init).toMatchObject({ credentials: "omit", redirect: "error" });
    }
    expect(store.stored()).toEqual({
      version: 1,
      resource: RESOURCE,
      clientId: "client_app",
      tokenEndpoint: TOKEN,
      revocationEndpoint: REVOKE,
      refreshToken: "r1",
      accessToken: "a1",
      expiresAt: (NOW + 30_000) / 1000 + 300,
    });
  });

  it("asks for the scopes it's given", async () => {
    const { fetch, calls } = fakeFetch(...discovery(), device());
    await startLogin({
      baseURL: RESOURCE,
      clientId: "client_app",
      scopes: ["models:read"],
      tokenStore: new MemoryStore(),
      fetch,
    });
    expect(form(calls[2]).scope).toBe("openid offline_access models:read");
  });

  it.each([
    ["access_denied", "access_denied"],
    ["expired_token", "expired_token"],
  ])("rejects when the server answers %s", async (error, code) => {
    const store = new MemoryStore();
    const { fetch } = fakeFetch(...discovery(), device(), oauth(error));
    const login = await startLogin({
      baseURL: RESOURCE,
      clientId: "client_app",
      tokenStore: store,
      fetch,
    });
    await expect(login.wait()).rejects.toMatchObject({ name: "LoginError", code });
    expect(store.value).toBeUndefined();
  });

  it("stops polling when the code expires", async () => {
    const { fetch, calls } = fakeFetch(
      ...discovery(),
      device({ expires_in: 8 }),
      oauth("authorization_pending"),
      oauth("authorization_pending"),
    );
    const login = await startLogin({
      baseURL: RESOURCE,
      clientId: "client_app",
      tokenStore: new MemoryStore(),
      fetch,
    });
    await expect(login.wait()).rejects.toMatchObject({ code: "expired_token" });
    expect(calls).toHaveLength(5);
  });

  it.each([
    [
      "names another address",
      [json({ resource: "https://other.test/v1", authorization_servers: [ISSUER] })],
    ],
    ["names no sign-in server", [json({ resource: RESOURCE, authorization_servers: [] })]],
    ["isn't there", [apiError(404, "not_found")]],
    [
      "names a sign-in server over http",
      [json({ resource: RESOURCE, authorization_servers: ["http://auth.zerogen.test"] })],
    ],
    [
      "names a server that answers for another issuer",
      [discovery()[0] as Response, json({ issuer: "https://elsewhere.test" })],
    ],
    [
      "names a server with an http endpoint",
      [
        discovery()[0] as Response,
        json({
          issuer: ISSUER,
          device_authorization_endpoint: DEVICE,
          token_endpoint: "http://auth.zerogen.test/oauth2/token",
        }),
      ],
    ],
  ])("refuses an API whose metadata %s", async (_, replies) => {
    const { fetch } = fakeFetch(...replies);
    const error = await startLogin({
      baseURL: RESOURCE,
      clientId: "client_app",
      tokenStore: new MemoryStore(),
      fetch,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LoginError);
    expect(error).toMatchObject({ code: "login_unavailable" });
  });

  it("signs in to production with ZeroGen's own SDK app, live or test", async () => {
    const production = "https://api.zerogen.com/v1";
    for (const [test, clientId] of [
      [false, "client_01M9HXZHJ3R5A8GFD3842S48YY"],
      [true, "client_01M9HXZHR24R4301EHXACSX46F"],
    ] as const) {
      const { fetch, calls } = fakeFetch(
        json({ resource: production, authorization_servers: [ISSUER] }),
        ...discovery().slice(1),
        device(),
      );
      await startLogin({ baseURL: production, test, tokenStore: new MemoryStore(), fetch });
      expect(form(calls[2]).client_id).toBe(clientId);
    }
  });

  it("needs a client ID for an API address ZeroGen has no app for", async () => {
    const { fetch } = fakeFetch(...discovery());
    await expect(
      startLogin({ baseURL: RESOURCE, test: true, tokenStore: new MemoryStore(), fetch }),
    ).rejects.toMatchObject({
      code: "login_unavailable",
      message: `ZeroGen has no app that signs in to ${RESOURCE} in test mode; pass your app's clientId.`,
    });
    await expect(
      startLogin({ test: true, clientId: "client_app", tokenStore: new MemoryStore() }),
    ).rejects.toThrow("Pass test or clientId, not both.");
  });

  it("reports the sign-in server's refusal", async () => {
    const { fetch } = fakeFetch(...discovery(), oauth("invalid_client", 401));
    await expect(
      startLogin({ baseURL: RESOURCE, clientId: "nope", tokenStore: new MemoryStore(), fetch }),
    ).rejects.toMatchObject({
      code: "login_failed",
      message:
        "The sign-in server refused to start signing in: invalid_client (invalid_client description).",
    });
  });

  it("retries the sign-in server after a 5xx", async () => {
    const { fetch } = fakeFetch(apiError(503, "unavailable"), ...discovery(), device());
    await startLogin({
      baseURL: RESOURCE,
      clientId: "client_app",
      tokenStore: new MemoryStore(),
      fetch,
    });
    expect(slept).toEqual([500]);
  });

  it("waits as long as the sign-in server's Retry-After, and no retry follows a longer one", async () => {
    const limited = (seconds: number) =>
      json({ error: "rate_limited" }, 429, { "Retry-After": String(seconds) });
    const { fetch } = fakeFetch(limited(10), ...discovery(), device());
    await startLogin({
      baseURL: RESOURCE,
      clientId: "client_app",
      tokenStore: new MemoryStore(),
      fetch,
    });
    expect(slept).toEqual([10_000]);

    slept = [];
    const refused = fakeFetch(...discovery(), limited(61));
    await expect(
      startLogin({
        baseURL: RESOURCE,
        clientId: "client_app",
        tokenStore: new MemoryStore(),
        fetch: refused.fetch,
      }),
    ).rejects.toMatchObject({ code: "login_failed" });
    expect(slept).toEqual([]);
    expect(refused.calls).toHaveLength(3);
  });
});

describe("a client with a sign-in", () => {
  const client = (store: TokenStore, fetch: ReturnType<typeof fakeFetch>["fetch"]) =>
    new ZeroGen({ baseURL: RESOURCE, tokenStore: store, fetch });

  it("sends the access token, and the organization when it's given one", async () => {
    const { fetch, calls } = fakeFetch(json(ME));
    await new ZeroGen({
      baseURL: RESOURCE,
      tokenStore: new MemoryStore(signedIn()),
      organization: "o2",
      fetch,
    }).me();
    expect(calls[0]?.headers).toMatchObject({
      authorization: "Bearer a1",
      "zerogen-organization": "o2",
    });
  });

  it("prefers the sign-in it's given to ZEROGEN_API_KEY, and refuses a key besides", async () => {
    vi.stubEnv("ZEROGEN_API_KEY", "zg_env_key");
    const { fetch, calls } = fakeFetch(json(ME));
    await client(new MemoryStore(signedIn()), fetch).me();
    expect(calls[0]?.headers.authorization).toBe("Bearer a1");
    expect(() => new ZeroGen({ apiKey: "zg_key", tokenStore: new MemoryStore() })).toThrow(
      "Pass apiKey or tokenStore, not both.",
    );
  });

  it("refreshes a token about to expire, keeping a refresh token the server doesn't replace", async () => {
    const store = new MemoryStore(signedIn({ expiresAt: NOW / 1000 + 59 }));
    const { fetch, calls } = fakeFetch(tokens("a2"), json(ME));
    await client(store, fetch).me();
    expect(calls[0]?.url).toBe(TOKEN);
    expect(form(calls[0])).toEqual({
      grant_type: "refresh_token",
      refresh_token: "r1",
      client_id: "client_app",
      resource: RESOURCE,
    });
    expect(calls[1]?.headers.authorization).toBe("Bearer a2");
    expect(store.stored()).toMatchObject({ refreshToken: "r1", accessToken: "a2" });
  });

  it("refreshes once when the API refuses the token, and retries with the same idempotency key", async () => {
    const store = new MemoryStore(signedIn());
    const { fetch, calls } = fakeFetch(
      apiError(401, "invalid_token"),
      tokens("a2", "r2"),
      json({ id: "run_1" }),
    );
    await client(store, fetch).request({ method: "POST", path: "/runs/run_1/cancel" });
    expect(calls.map((call) => call.headers.authorization)).toEqual([
      "Bearer a1",
      undefined,
      "Bearer a2",
    ]);
    expect(calls[2]?.headers["idempotency-key"]).toBe(calls[0]?.headers["idempotency-key"]);
    expect(store.stored()).toMatchObject({ refreshToken: "r2", accessToken: "a2" });
  });

  it("gives up when the API refuses the refreshed token too", async () => {
    const { fetch, calls } = fakeFetch(
      apiError(401, "invalid_token"),
      tokens("a2", "r2"),
      apiError(401, "invalid_token"),
    );
    await expect(client(new MemoryStore(signedIn()), fetch).me()).rejects.toMatchObject({
      status: 401,
      code: "invalid_token",
    });
    expect(calls).toHaveLength(3);
  });

  it("doesn't refresh an API key's refusal", async () => {
    const { fetch, calls } = fakeFetch(apiError(401, "invalid_token"));
    await expect(new ZeroGen({ apiKey: "zg_key", fetch }).me()).rejects.toMatchObject({
      code: "invalid_token",
    });
    expect(calls).toHaveLength(1);
  });

  it("uses a token another process refreshed instead of refreshing again", async () => {
    const store = new MemoryStore(signedIn());
    const { fetch, calls } = fakeFetch(() => {
      store.value = signedIn({ accessToken: "a2", refreshToken: "r2" });
      return apiError(401, "invalid_token");
    }, json(ME));
    await client(store, fetch).me();
    expect(calls.map((call) => call.headers.authorization)).toEqual(["Bearer a1", "Bearer a2"]);
  });

  it("refreshes a store once for every client in the process", async () => {
    const store = new MemoryStore(signedIn({ expiresAt: NOW / 1000 }));
    const { fetch, calls } = fakeFetch(tokens("a2", "r2"), json(ME), json(ME));
    await Promise.all([client(store, fetch).me(), client(store, fetch).me()]);
    expect(calls.filter((call) => call.url === TOKEN)).toHaveLength(1);
    expect(calls.slice(1).map((call) => call.headers.authorization)).toEqual([
      "Bearer a2",
      "Bearer a2",
    ]);
  });

  it("refreshes inside the store's lock", async () => {
    class LockedStore extends MemoryStore {
      locked = false;
      async lock<T>(refresh: () => Promise<T>): Promise<T> {
        this.locked = true;
        try {
          return await refresh();
        } finally {
          this.locked = false;
        }
      }
      override save(value: string) {
        expect(this.locked).toBe(true);
        super.save(value);
      }
    }
    const store = new LockedStore(signedIn({ expiresAt: NOW / 1000 }));
    const { fetch } = fakeFetch(tokens("a2", "r2"), json(ME));
    await client(store, fetch).me();
    expect(store.stored()).toMatchObject({ accessToken: "a2" });
  });

  it("finishes a refresh whose caller gave up, so the new refresh token is kept", async () => {
    const store = new MemoryStore(signedIn({ expiresAt: NOW / 1000 }));
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { fetch } = fakeFetch(async ({ init: { signal } }) => {
      // As a real fetch does, reject when the request's signal aborts.
      await Promise.race([
        answered,
        new Promise((_, reject) => {
          if (signal?.aborted) reject(signal.reason);
          signal?.addEventListener("abort", () => reject(signal.reason));
        }),
      ]);
      return tokens("a2", "r2");
    });
    const controller = new AbortController();
    const pending = client(store, fetch).me({ signal: controller.signal });
    controller.abort(new Error("Stopped."));
    await expect(pending).rejects.toThrow("Stopped.");
    answer();
    await vi.waitFor(() => expect(store.stored()).toMatchObject({ refreshToken: "r2" }));
  });

  it("ends the sign-in when its refresh token is refused", async () => {
    const store = new MemoryStore(signedIn({ expiresAt: NOW / 1000 }));
    const { fetch } = fakeFetch(oauth("invalid_grant"));
    await expect(client(store, fetch).me()).rejects.toMatchObject({
      name: "LoginError",
      code: "login_ended",
    });
    expect(store.value).toBeUndefined();
  });

  it.each([
    ["no sign-in", undefined, "The sign-in ended"],
    ["one it can't read", "not json", "The stored sign-in can't be read"],
    ["one of another version", signedIn({ version: 2 }), "The stored sign-in can't be read"],
  ])("ends with %s", async (_, value, message) => {
    const { fetch, calls } = fakeFetch();
    const error = await client(new MemoryStore(value), fetch)
      .me()
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "login_ended" });
    expect(String((error as Error).message)).toContain(message);
    expect(calls).toHaveLength(0);
  });

  it("sends a sign-in only to the API address it was made for", async () => {
    const store = new MemoryStore(signedIn({ expiresAt: NOW / 1000 }));
    const { fetch, calls } = fakeFetch();
    const other = new ZeroGen({ baseURL: "https://other.example/v1", tokenStore: store, fetch });
    await expect(other.me()).rejects.toMatchObject({
      code: "login_ended",
      message: `The stored sign-in is for ${RESOURCE}, not https://other.example/v1. Sign in to https://other.example/v1.`,
    });
    // Nothing went out, not even a refresh, and the sign-in stays for its own address.
    expect(calls).toHaveLength(0);
    expect(store.value).toBe(signedIn({ expiresAt: NOW / 1000 }));
  });
});

describe("logout", () => {
  it("deletes the sign-in and revokes its refresh token", async () => {
    const store = new MemoryStore(signedIn());
    const { fetch, calls } = fakeFetch(json({}));
    await expect(logout({ tokenStore: store, fetch })).resolves.toBe(true);
    expect(store.value).toBeUndefined();
    expect(calls[0]?.url).toBe(REVOKE);
    expect(form(calls[0])).toEqual({
      token: "r1",
      token_type_hint: "refresh_token",
      client_id: "client_app",
    });
  });

  it("resolves false without a sign-in", async () => {
    const { fetch, calls } = fakeFetch();
    await expect(logout({ tokenStore: new MemoryStore(), fetch })).resolves.toBe(false);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["refuses", [apiError(500, "x"), apiError(500, "x"), apiError(500, "x")]],
    ["can't be reached", [new TypeError("x"), new TypeError("x"), new TypeError("x")]],
  ])("deletes the sign-in when the sign-in server %s", async (_, replies) => {
    const store = new MemoryStore(signedIn());
    const { fetch } = fakeFetch(...replies);
    await expect(logout({ tokenStore: store, fetch })).rejects.toMatchObject({
      code: "logout_incomplete",
    });
    expect(store.value).toBeUndefined();
  });
});
