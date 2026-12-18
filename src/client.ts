import { storageError, ZeroGenConnectionError, ZeroGenError } from "./errors.js";
import { Login, type TokenStore } from "./login.js";
import { Page, type PageBody, PagePromise } from "./pagination.js";
import { Assets } from "./resources/assets.js";
import { Attachments } from "./resources/attachments.js";
import { BucketConnections } from "./resources/bucket-connections.js";
import { Clips } from "./resources/clips.js";
import { Folders } from "./resources/folders.js";
import { Labels } from "./resources/labels.js";
import { Luts } from "./resources/luts.js";
import { Models } from "./resources/models.js";
import { NamingPresets } from "./resources/naming-presets.js";
import { Projects } from "./resources/projects.js";
import { Runs } from "./resources/runs.js";
import { Skills } from "./resources/skills.js";
import { Uploads } from "./resources/uploads.js";
import { env, RETRY_AFTER_MAX_MS, resolveBaseURL, retryAfter, sleep } from "./runtime.js";
import type { Balance, BalanceQuery, Me } from "./types.js";
import { VERSION } from "./version.js";

export interface ClientOptions {
  /** Defaults to the `ZEROGEN_API_KEY` environment variable, unless you pass `tokenStore`. */
  apiKey?: string;
  /**
   * A person's sign-in, which `startLogin` stored, to send in place of an API
   * key. The client refreshes its access token as needed.
   */
  tokenStore?: TokenStore;
  /**
   * The organization to act in, one of `me().organizations`, sent as
   * `ZeroGen-Organization`. Without it, a sign-in acts in the organization
   * picked when signing in, and an API key in its own.
   */
  organization?: string;
  /** Defaults to the `ZEROGEN_BASE_URL` environment variable, then `https://api.zerogen.com/v1`. */
  baseURL?: string;
  /**
   * Milliseconds before one attempt of a request is abandoned. A request that
   * waits on a run gets its wait added. Default 120,000.
   */
  timeout?: number;
  /** How many times to retry a connection error or a retryable response. Default 2. */
  maxRetries?: number;
  /** A `fetch` implementation to use instead of the global one. */
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  /** Headers to send with every request. */
  defaultHeaders?: Record<string, string>;
}

export interface RequestOptions {
  /** Aborts the request, including any retry it's waiting on. */
  signal?: AbortSignal;
  /** Overrides the client's `timeout` for this request. */
  timeout?: number;
  /** Overrides the client's `maxRetries` for this request. */
  maxRetries?: number;
  /**
   * Writes only: `POST`, `PATCH` and `DELETE`. Each call sends a new random
   * key by default and reuses it on that call's retries; pass your own to make
   * a retry across calls safe.
   */
  idempotencyKey?: string;
  /** Headers to send with this request. */
  headers?: Record<string, string>;
}

/** @internal */
export interface ApiCall {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  /** An array repeats the parameter once per value. */
  query?: Record<string, string | number | boolean | readonly string[] | undefined>;
  body?: unknown;
  /** Seconds the API may hold the response until a run ends, sent as `Prefer: wait`. */
  wait?: number;
}

/** A client for the ZeroGen API. */
export class ZeroGen {
  readonly baseURL: string;
  readonly timeout: number;
  readonly maxRetries: number;
  readonly runs: Runs;
  readonly models: Models;
  readonly uploads: Uploads;
  readonly projects: Projects;
  readonly assets: Assets;
  readonly luts: Luts;
  readonly folders: Folders;
  readonly labels: Labels;
  readonly namingPresets: NamingPresets;
  readonly skills: Skills;
  readonly attachments: Attachments;
  readonly clips: Clips;
  readonly bucketConnections: BucketConnections;
  readonly #credential: string | Login;
  readonly #fetch: (input: string, init: RequestInit) => Promise<Response>;
  readonly #headers: Record<string, string>;

  constructor(options: ClientOptions = {}) {
    this.#fetch = (input, init) => (options.fetch ?? globalThis.fetch)(input, init);
    this.baseURL = resolveBaseURL(options.baseURL);
    if (options.tokenStore !== undefined) {
      if (options.apiKey !== undefined) throw new Error("Pass apiKey or tokenStore, not both.");
      this.#credential = new Login(options.tokenStore, this.#fetch, this.baseURL);
    } else {
      const apiKey = options.apiKey ?? env("ZEROGEN_API_KEY");
      if (!apiKey)
        throw new Error(
          "Pass apiKey or tokenStore, or set the ZEROGEN_API_KEY environment variable.",
        );
      this.#credential = apiKey;
    }
    this.timeout = options.timeout ?? 120_000;
    this.maxRetries = options.maxRetries ?? 2;
    this.#headers = {
      ...(options.organization ? { "ZeroGen-Organization": options.organization } : {}),
      ...options.defaultHeaders,
    };
    this.runs = new Runs(this);
    this.models = new Models(this);
    this.uploads = new Uploads(this);
    this.projects = new Projects(this);
    this.assets = new Assets(this);
    this.luts = new Luts(this);
    this.folders = new Folders(this);
    this.labels = new Labels(this);
    this.namingPresets = new NamingPresets(this);
    this.skills = new Skills(this);
    this.attachments = new Attachments(this);
    this.clips = new Clips(this);
    this.bucketConnections = new BucketConnections(this);
  }

  /**
   * The API key or signed-in app, the organization the request acts in, every
   * organization it can act in, and what it can do.
   */
  me(options?: RequestOptions): Promise<Me> {
    return this.request({ method: "GET", path: "/me" }, options);
  }

  /** The organization's balance and spending limits, or a project's with `projectId`. */
  balance(query: BalanceQuery = {}, options?: RequestOptions): Promise<Balance> {
    return this.request({ method: "GET", path: "/balance", query }, options);
  }

  /** @internal */
  async request<Result>(call: ApiCall, options: RequestOptions = {}): Promise<Result> {
    return (await this.requestWithStatus<Result>(call, options)).body;
  }

  /**
   * @internal Sends a request like `request`, and resolves with the
   * response's status beside its body, for an operation whose successful
   * statuses mean different things.
   */
  async requestWithStatus<Result>(
    call: ApiCall,
    options: RequestOptions = {},
  ): Promise<{ status: number; body: Result }> {
    const url = new URL(this.baseURL + call.path);
    for (const [name, value] of Object.entries(call.query ?? {}))
      for (const item of Array.isArray(value) ? value : [value])
        if (item !== undefined) url.searchParams.append(name, String(item));
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": `zerogen-typescript/${VERSION}`,
      ...this.#headers,
      ...options.headers,
    };
    if (call.body !== undefined) headers["Content-Type"] = "application/json";
    if (call.method !== "GET")
      headers["Idempotency-Key"] = options.idempotencyKey ?? crypto.randomUUID();
    if (call.wait !== undefined) headers.Prefer = `wait=${call.wait}`;
    const body = call.body === undefined ? undefined : JSON.stringify(call.body);
    const timeout = (options.timeout ?? this.timeout) + (call.wait ?? 0) * 1000;
    let stale: string | undefined;
    for (;;) {
      const token = await this.#token(stale, options.signal);
      try {
        const response = await this.send(
          url.toString(),
          { method: call.method, headers: { ...headers, Authorization: `Bearer ${token}` }, body },
          { ...options, timeout },
        );
        return { status: response.status, body: (await response.json()) as Result };
      } catch (error) {
        // An access token that expired early or was revoked can be replaced by
        // a refresh, once; the retry keeps the Idempotency-Key.
        const refreshes =
          this.#credential instanceof Login &&
          stale === undefined &&
          error instanceof ZeroGenError &&
          error.code === "invalid_token";
        if (!refreshes) throw error;
        stale = token;
      }
    }
  }

  #token(stale: string | undefined, signal: AbortSignal | undefined): Promise<string> | string {
    return this.#credential instanceof Login
      ? this.#credential.token(stale, signal)
      : this.#credential;
  }

  /** @internal */
  list<Item>(call: ApiCall, options?: RequestOptions): PagePromise<Item> {
    const load = async (cursor?: string): Promise<Page<Item>> => {
      const query = cursor === undefined ? call.query : { ...call.query, cursor };
      const body = await this.request<PageBody<Item>>({ ...call, query }, options);
      return new Page(body, load);
    };
    return new PagePromise(() => load());
  }

  /**
   * @internal Sends a request, retrying connection errors and retryable
   * responses, and resolves with the first successful response. A `timeout`
   * of null sends without one. A `storage` request goes to a signed storage
   * URL: its errors never quote the response, which can echo the signature.
   */
  async send(
    url: string,
    init: RequestInit,
    options: Omit<RequestOptions, "timeout"> & { timeout: number | null; storage?: boolean },
  ): Promise<Response> {
    const maxRetries = options.maxRetries ?? this.maxRetries;
    for (let attempt = 0; ; attempt++) {
      const signals = [
        options.signal,
        options.timeout === null ? undefined : AbortSignal.timeout(options.timeout),
      ].filter((signal) => signal !== undefined);
      let response: Response;
      try {
        response = await this.#fetch(url, { ...init, signal: AbortSignal.any(signals) });
      } catch (error) {
        if (options.signal?.aborted) throw options.signal.reason;
        if (attempt >= maxRetries)
          throw new ZeroGenConnectionError(
            error instanceof Error && error.name === "TimeoutError"
              ? `The request timed out after ${options.timeout} ms.`
              : "The request failed to connect.",
            { cause: error },
          );
        await sleep(backoff(attempt), options.signal);
        continue;
      }
      if (response.ok) return response;
      const error = options.storage
        ? await storageError(response)
        : await ZeroGenError.from(response);
      const delay =
        error.retryable && attempt < maxRetries ? retryDelay(response.headers, attempt) : undefined;
      if (delay === undefined) throw error;
      await sleep(delay, options.signal);
    }
  }
}

function backoff(attempt: number): number {
  return Math.min(8_000, 500 * 2 ** attempt) * (0.75 + Math.random() * 0.5);
}

/** How long to wait before retrying: `Retry-After` when the response sets it, or none past a minute. */
function retryDelay(headers: Headers, attempt: number): number | undefined {
  const after = retryAfter(headers);
  if (after === undefined) return backoff(attempt);
  return after <= RETRY_AFTER_MAX_MS ? after : undefined;
}
