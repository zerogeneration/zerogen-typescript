import { describe, expect, expectTypeOf, it } from "vitest";
import ZeroGen, {
  type Upload,
  UploadFailedError,
  type UploadPart,
  type UploadPartsTarget,
  type UploadSingleTarget,
  type UploadTarget,
  ZeroGenError,
} from "../src/index.js";
import { apiError, json } from "./fake-fetch.js";
import { MemoryStore, RESOURCE, signedIn, TOKEN, tokens } from "./login-fakes.js";

const BASE = "https://api.zerogen.com/v1";
const STORAGE = "https://storage.example.com";
const FILE = new TextEncoder().encode("0123456789");

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: RequestInit["body"];
  signal: AbortSignal | undefined;
}

/** A fetch that answers every request from one handler, and records each call. */
function router(handle: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const call: Call = {
      url,
      method: init.method ?? "GET",
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      body: init.body,
      signal: init.signal ?? undefined,
    };
    calls.push(call);
    return handle(call);
  };
  const route = (call: Call) => `${call.method} ${call.url.replace(BASE, "")}`;
  return { fetch, calls, routes: () => calls.map(route) };
}

const client = (fetch: ReturnType<typeof router>["fetch"]) =>
  new ZeroGen({ apiKey: "zg_test_key", fetch, defaultHeaders: { "X-Team": "studio" } });

const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

function upload(fields: Partial<Upload> = {}): Upload {
  return {
    id: "u1",
    projectId: "p1",
    runId: null,
    status: "upload_required",
    inputAssetId: null,
    upload: null,
    error: null,
    folder: null,
    ...fields,
  };
}

function single(url = `${STORAGE}/u1`, expiresAt = inMinutes(10)): UploadSingleTarget {
  return { method: "PUT", url, headers: { "Content-Type": "image/png" }, expiresAt };
}

/** The 10-byte file in parts of 4 bytes: 1 is 0-3, 2 is 4-7, 3 is 8-9. */
function parts(numbers = [1, 2, 3], version = "a", expiresAt = inMinutes(10)): UploadPartsTarget {
  return {
    method: "PUT",
    partSizeBytes: 4,
    partCount: 3,
    parts: numbers.map((partNumber) => ({
      partNumber,
      offsetBytes: (partNumber - 1) * 4,
      sizeBytes: partNumber === 3 ? 2 : 4,
      url: `${STORAGE}/u1/${partNumber}?v=${version}`,
    })),
    headers: {},
    expiresAt,
  };
}

const completedUpload = (fields: Partial<Upload> = {}) =>
  json(upload({ status: "completed", inputAssetId: "a1", ...fields }));
const processing = () => json(upload({ status: "processing" }), 202);
/** An upload as production's API answers before platform PR 1581: no `error`, and one PUT target. */
function production(fields: Partial<Upload> = {}): Omit<Upload, "error"> {
  const { error: _, ...older } = upload(fields);
  return older;
}
const storageRefusal = () =>
  new Response(
    "<Error><Code>AccessDenied</Code><Message>Request has expired</Message>" +
      "<SignatureProvided>secret</SignatureProvided></Error>",
    { status: 403 },
  );
const isStorage = (call: Call) => call.url.startsWith(STORAGE);

describe("uploads.upload", () => {
  it("finishes at once when an API from before the rename completes with 200 ready", async () => {
    const { fetch, calls, routes } = router((call) => {
      if (call.method === "POST" && call.url === `${BASE}/uploads`)
        return json(production({ upload: single() }), 201);
      if (isStorage(call)) return new Response(null);
      if (call.url.endsWith("/complete"))
        return json(production({ status: "ready", inputAssetId: "a1" }));
      return apiError(404, "not_found");
    });
    const result = await client(fetch).uploads.upload(FILE, { filename: "shot.png" });
    expect(result).toMatchObject({
      inputAssetId: "a1",
      status: "completed",
      declarationRecorded: false,
    });
    expect(routes()).toEqual(["POST /uploads", `PUT ${STORAGE}/u1`, "POST /uploads/u1/complete"]);
    expect(result.error).toBeNull();
    expect(calls[1]?.headers).toEqual({ "content-type": "image/png" });
    expect(await (calls[1]?.body as Blob | undefined)?.text()).toBe("0123456789");
    expect(calls[2]?.headers.prefer).toBe("wait=60");
  });

  it("reads the upload while the API answers 202", async () => {
    let reads = 0;
    const { fetch, calls, routes } = router((call) => {
      if (call.url === `${BASE}/uploads`) return json(upload({ upload: single() }), 201);
      if (isStorage(call)) return new Response(null);
      if (call.url.endsWith("/complete")) return processing();
      return ++reads < 2 ? processing() : completedUpload();
    });
    const result = await client(fetch).uploads.upload(FILE, { filename: "shot.png" });
    expect(result.inputAssetId).toBe("a1");
    expect(routes().slice(2)).toEqual([
      "POST /uploads/u1/complete",
      "GET /uploads/u1",
      "GET /uploads/u1",
    ]);
    expect(calls.slice(3).map((call) => call.headers.prefer)).toEqual(["wait=60", "wait=60"]);
  });

  it("sends a large file in parts, partConcurrency at a time, without the API key", async () => {
    let active = 0;
    let peak = 0;
    const { fetch, calls } = router(async (call) => {
      if (call.url === `${BASE}/uploads`) return json(upload({ upload: parts() }), 201);
      if (isStorage(call)) {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        return new Response(null);
      }
      return completedUpload();
    });
    await client(fetch).uploads.upload(FILE, { filename: "cut.mov", partConcurrency: 2 });
    const puts = calls.filter(isStorage);
    expect(peak).toBe(2);
    expect(
      Object.fromEntries(
        await Promise.all(
          puts.map(async (put) => [put.url.split("?")[0], await (put.body as Blob).text()]),
        ),
      ),
    ).toEqual({
      [`${STORAGE}/u1/1`]: "0123",
      [`${STORAGE}/u1/2`]: "4567",
      [`${STORAGE}/u1/3`]: "89",
    });
    for (const put of puts) expect(put.headers).toEqual({});
  });

  it("calls onCreated with the upload before any bytes move", async () => {
    const { fetch, calls } = router((call) => {
      if (call.url === `${BASE}/uploads`) return json(upload({ upload: parts() }), 201);
      if (isStorage(call)) return new Response(null);
      return completedUpload();
    });
    const seen: [string, number][] = [];
    await client(fetch).uploads.upload(FILE, {
      filename: "cut.mov",
      onCreated: async (created) => {
        seen.push([created.id, calls.length]);
      },
    });
    expect(seen).toEqual([["u1", 1]]);
  });

  it("asks for a new target when storage refuses a part with 403", async () => {
    const { fetch, calls, routes } = router((call) => {
      if (call.url === `${BASE}/uploads`) return json(upload({ upload: parts() }), 201);
      if (call.url === `${BASE}/uploads/u1/target`)
        return json(upload({ upload: parts([2], "b") }));
      if (call.url === `${STORAGE}/u1/2?v=a`) return storageRefusal();
      if (isStorage(call)) return new Response(null);
      return completedUpload();
    });
    await client(fetch).uploads.upload(FILE, { filename: "cut.mov", partConcurrency: 1 });
    expect(routes()).toEqual([
      "POST /uploads",
      `PUT ${STORAGE}/u1/1?v=a`,
      `PUT ${STORAGE}/u1/2?v=a`,
      `PUT ${STORAGE}/u1/3?v=a`,
      "POST /uploads/u1/target",
      `PUT ${STORAGE}/u1/2?v=b`,
      "POST /uploads/u1/complete",
    ]);
    expect(calls[4]?.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/u);
    expect(calls[4]?.headers.authorization).toBe("Bearer zg_test_key");
  });

  it("asks for a new target before a part starts within 30 seconds of expiresAt", async () => {
    const soon = new Date(Date.now() + 10_000).toISOString();
    const { fetch, routes } = router((call) => {
      if (call.url === `${BASE}/uploads`)
        return json(upload({ upload: single(`${STORAGE}/u1?v=a`, soon) }), 201);
      if (call.url.endsWith("/target"))
        return json(upload({ upload: single(`${STORAGE}/u1?v=b`) }));
      if (isStorage(call)) return new Response(null);
      return completedUpload();
    });
    await client(fetch).uploads.upload(FILE, { filename: "shot.png" });
    expect(routes()).toEqual([
      "POST /uploads",
      "POST /uploads/u1/target",
      `PUT ${STORAGE}/u1?v=b`,
      "POST /uploads/u1/complete",
    ]);
  });

  it("gives up after 3 new targets in a row that store no part, quoting no signature", async () => {
    let version = 0;
    const { fetch, routes } = router((call) => {
      if (call.url === `${BASE}/uploads`) return json(upload({ upload: single() }), 201);
      if (call.url.endsWith("/target"))
        return json(upload({ upload: single(`${STORAGE}/u1?v=${++version}`) }));
      return storageRefusal();
    });
    const error = await client(fetch)
      .uploads.upload(FILE, { filename: "shot.png" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ZeroGenError);
    expect((error as ZeroGenError).status).toBe(403);
    expect((error as Error).message).toBe(
      "Storage answered HTTP 403: AccessDenied: Request has expired",
    );
    expect(routes().filter((route) => route.endsWith("/target"))).toHaveLength(3);
    expect(routes().filter((route) => route.startsWith("PUT"))).toHaveLength(4);
    expect(routes()).not.toContain("POST /uploads/u1/complete");
  });

  it("keeps going while new targets keep storing parts", async () => {
    // Every target is about to expire, so each part asks for a new one; part 2 is refused once too.
    const soon = () => new Date(Date.now() + 10_000).toISOString();
    const stored = new Set<number>();
    let version = 0;
    let refused = false;
    const { fetch, routes } = router((call) => {
      if (call.url === `${BASE}/uploads`)
        return json(upload({ upload: parts([1, 2, 3], "a", soon()) }), 201);
      if (call.url.endsWith("/target")) {
        const missing = [1, 2, 3].filter((number) => !stored.has(number));
        return json(upload({ upload: parts(missing, `${++version}`, soon()) }));
      }
      if (isStorage(call)) {
        const number = Number(call.url.split("/u1/")[1]?.split("?")[0]);
        if (number === 2 && !refused) {
          refused = true;
          return storageRefusal();
        }
        stored.add(number);
        return new Response(null);
      }
      return completedUpload();
    });
    const result = await client(fetch).uploads.upload(FILE, {
      filename: "cut.mov",
      partConcurrency: 1,
    });
    expect(result.inputAssetId).toBe("a1");
    expect(routes().filter((route) => route.endsWith("/target"))).toHaveLength(4);
  });

  it("sends the parts completing says are missing, and completes again", async () => {
    let completes = 0;
    const { fetch, routes } = router((call) => {
      if (call.url === `${BASE}/uploads`) return json(upload({ upload: parts() }), 201);
      if (call.url.endsWith("/target")) return json(upload({ upload: parts([3], "b") }));
      if (isStorage(call)) return new Response(null);
      if (call.url.endsWith("/complete") && ++completes === 1)
        // details.missingParts is the contract; the error's param isn't.
        return apiError(400, "validation_failed", { details: { missingParts: [3] } });
      return completedUpload();
    });
    await client(fetch).uploads.upload(FILE, { filename: "cut.mov", partConcurrency: 1 });
    expect(routes().slice(4)).toEqual([
      "POST /uploads/u1/complete",
      "POST /uploads/u1/target",
      `PUT ${STORAGE}/u1/3?v=b`,
      "POST /uploads/u1/complete",
    ]);
  });

  it("stops after 3 completes that find parts missing", async () => {
    const { fetch, routes } = router((call) => {
      if (call.url === `${BASE}/uploads`) return json(upload({ upload: parts() }), 201);
      if (call.url.endsWith("/target")) return json(upload({ upload: parts([3], "b") }));
      if (isStorage(call)) return new Response(null);
      return apiError(400, "validation_failed", { param: "parts", details: { missingParts: [3] } });
    });
    await expect(client(fetch).uploads.upload(FILE, { filename: "cut.mov" })).rejects.toMatchObject(
      { code: "validation_failed", param: "parts" },
    );
    expect(routes().filter((route) => route.endsWith("/complete"))).toHaveLength(3);
  });

  it("throws UploadFailedError with the upload's error when it fails", async () => {
    const failure = {
      code: "internal",
      message: "The upload stalled.",
      param: null,
      retryable: false,
      details: { reason: "stalled" },
    };
    const { fetch } = router((call) => {
      if (call.url === `${BASE}/uploads`) return json(upload({ upload: single() }), 201);
      if (isStorage(call)) return new Response(null);
      return json(upload({ status: "failed", error: failure }));
    });
    const error = await client(fetch)
      .uploads.upload(FILE, { filename: "shot.png" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UploadFailedError);
    expect(error).toBeInstanceOf(ZeroGenError);
    expect(error).toMatchObject({
      name: "UploadFailedError",
      status: 200,
      code: "internal",
      message: "The upload stalled.",
      reason: "stalled",
      retryable: false,
      requestId: "req_test",
      upload: { id: "u1", status: "failed" },
    });
  });

  it("stops waiting at a status it doesn't know", async () => {
    const { fetch } = router((call) => {
      if (call.url === `${BASE}/uploads`) return json(upload({ upload: single() }), 201);
      if (isStorage(call)) return new Response(null);
      return json(upload({ status: "quarantined" }), 200, { "Request-Id": "req_last" });
    });
    const error = await client(fetch)
      .uploads.upload(FILE, { filename: "shot.png" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ZeroGenError);
    expect(error).toMatchObject({
      message: "Upload u1 stopped at status quarantined, which isn't completed.",
      status: 200,
      code: "unexpected_response",
      retryable: false,
      requestId: "req_last",
    });
  });

  it("says targets kept expiring after 3 new targets in a row store no part, none refused", async () => {
    // Five 2-byte parts, each target about to expire; each new target lists one part fewer.
    const soon = () => new Date(Date.now() + 10_000).toISOString();
    const fifths = (from: number): UploadPartsTarget => ({
      method: "PUT",
      partSizeBytes: 2,
      partCount: 5,
      parts: [1, 2, 3, 4, 5]
        .filter((partNumber) => partNumber >= from)
        .map((partNumber) => ({
          partNumber,
          offsetBytes: (partNumber - 1) * 2,
          sizeBytes: 2,
          url: `${STORAGE}/u1/${partNumber}`,
        })),
      headers: {},
      expiresAt: soon(),
    });
    let reissues = 0;
    const { fetch, routes } = router((call) => {
      if (call.url === `${BASE}/uploads`) return json(upload({ upload: fifths(1) }), 201);
      reissues++;
      return json(upload({ upload: fifths(reissues + 1) }), 200, {
        "Request-Id": `req_${reissues}`,
      });
    });
    const error = await client(fetch)
      .uploads.upload(FILE, { filename: "shot.png", partConcurrency: 1 })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ZeroGenError);
    expect(error).toMatchObject({
      message:
        "Upload u1's targets kept expiring before its parts could start. Check the system clock.",
      status: 200,
      code: "unexpected_response",
      retryable: false,
      requestId: "req_3",
    });
    expect(routes()).toEqual(["POST /uploads", ...Array(3).fill("POST /uploads/u1/target")]);
  });

  it("stops when a new target isn't the kind the upload started with", async () => {
    const { fetch, routes } = router((call) => {
      if (call.url === `${BASE}/uploads`) return json(upload({ upload: single() }), 201);
      if (call.url.endsWith("/target"))
        return json(upload({ upload: parts() }), 200, { "Request-Id": "req_last" });
      return storageRefusal();
    });
    const error = await client(fetch)
      .uploads.upload(FILE, { filename: "shot.png" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ZeroGenError);
    expect(error).toMatchObject({
      message: "Upload u1's new target doesn't match its first one.",
      status: 200,
      code: "unexpected_response",
      retryable: false,
      requestId: "req_last",
    });
    expect(routes()).toEqual(["POST /uploads", `PUT ${STORAGE}/u1`, "POST /uploads/u1/target"]);
  });

  it("ends after one 404 from /target when production's API refuses the PUT", async () => {
    const { fetch, routes } = router((call) => {
      if (call.url === `${BASE}/uploads`) return json(production({ upload: single() }), 201);
      if (call.url.endsWith("/target")) return apiError(404, "not_found");
      return storageRefusal();
    });
    const error = await client(fetch)
      .uploads.upload(FILE, { filename: "shot.png" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ZeroGenError);
    expect(error).toMatchObject({
      message:
        "Upload u1's target expired, and this API can't sign a new one. Upload the file again.",
      status: 403,
      code: "unexpected_response",
      retryable: false,
      param: undefined,
      details: undefined,
      requestId: undefined,
    });
    expect((error as ZeroGenError).cause).toBeInstanceOf(ZeroGenError);
    expect((error as ZeroGenError).cause).toMatchObject({ status: 403 });
    expect((error as ZeroGenError).message).not.toContain("secret");
    expect(routes()).toEqual(["POST /uploads", `PUT ${STORAGE}/u1`, "POST /uploads/u1/target"]);
  });

  it("ends after one 404 from /target when production's target is about to expire", async () => {
    const { fetch, routes } = router((call) => {
      if (call.url === `${BASE}/uploads`)
        return json(production({ upload: single(`${STORAGE}/u1`, inMinutes(0.25)) }), 201);
      return apiError(404, "not_found");
    });
    const error = await client(fetch)
      .uploads.upload(FILE, { filename: "shot.png" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ZeroGenError);
    expect(error).toMatchObject({
      message:
        "Upload u1's target expired, and this API can't sign a new one. Upload the file again.",
      status: 404,
      code: "not_found",
      retryable: false,
      requestId: "req_test",
    });
    expect((error as ZeroGenError).cause).toMatchObject({ status: 404, code: "not_found" });
    expect(routes()).toEqual(["POST /uploads", "POST /uploads/u1/target"]);
  });

  it("stops every part when one fails for good", async () => {
    const { fetch, routes } = router((call) => {
      if (call.url === `${BASE}/uploads`) return json(upload({ upload: parts() }), 201);
      if (call.url.startsWith(`${STORAGE}/u1/2`)) return new Response("", { status: 400 });
      if (isStorage(call))
        return new Promise<Response>((_, reject) =>
          call.signal?.addEventListener("abort", () => reject(call.signal?.reason)),
        );
      return completedUpload();
    });
    await expect(
      client(fetch).uploads.upload(FILE, { filename: "cut.mov", partConcurrency: 3 }),
    ).rejects.toMatchObject({ status: 400 });
    expect(routes()).not.toContain("POST /uploads/u1/complete");
  });

  it("stops asking for a new target when a part fails for good", async () => {
    let targetAsked: () => void = () => {};
    const asked = new Promise<void>((resolve) => {
      targetAsked = resolve;
    });
    const { fetch } = router(async (call) => {
      if (call.url === `${BASE}/uploads`) return json(upload({ upload: parts() }), 201);
      if (call.url.endsWith("/target")) {
        targetAsked();
        return new Promise<Response>((_, reject) =>
          call.signal?.addEventListener("abort", () => reject(call.signal?.reason)),
        );
      }
      if (call.url.startsWith(`${STORAGE}/u1/1`)) return storageRefusal();
      if (call.url.startsWith(`${STORAGE}/u1/2`)) {
        await asked;
        return new Response("", { status: 400 });
      }
      return new Response(null);
    });
    await expect(
      client(fetch).uploads.upload(FILE, { filename: "cut.mov", partConcurrency: 2 }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("stops when the caller aborts", async () => {
    const controller = new AbortController();
    const { fetch } = router((call) => {
      if (call.url === `${BASE}/uploads`) return json(upload({ upload: parts() }), 201);
      controller.abort(new Error("stop"));
      return new Promise<Response>((_, reject) => reject(call.signal?.reason));
    });
    await expect(
      client(fetch).uploads.upload(FILE, { filename: "cut.mov", signal: controller.signal }),
    ).rejects.toThrow("stop");
  });

  it("refuses a partConcurrency below 1 before sending anything", async () => {
    const { fetch, calls } = router(() => completedUpload());
    await expect(
      client(fetch).uploads.upload(FILE, { filename: "cut.mov", partConcurrency: 0 }),
    ).rejects.toThrow(TypeError);
    expect(calls).toEqual([]);
  });
});

describe("uploads with a sign-in", () => {
  it("send the token and organization to the API only, refreshing the token once", async () => {
    let refused = false;
    let targets = 0;
    const { fetch, calls } = router((call) => {
      if (call.url === TOKEN) return tokens("a2", "r2");
      if (call.url === `${RESOURCE}/uploads`) return json(upload({ upload: parts() }), 201);
      if (call.url.endsWith("/target"))
        return ++targets === 1
          ? apiError(401, "invalid_token")
          : json(upload({ upload: parts([2], "b") }));
      if (call.url === `${STORAGE}/u1/2?v=a` && !refused) {
        refused = true;
        return storageRefusal();
      }
      if (isStorage(call)) return new Response(null);
      return completedUpload();
    });
    const zerogen = new ZeroGen({
      baseURL: RESOURCE,
      tokenStore: new MemoryStore(signedIn()),
      organization: "o2",
      fetch,
    });
    const result = await zerogen.uploads.upload(FILE, { filename: "cut.mov", partConcurrency: 1 });
    expect(result.inputAssetId).toBe("a1");
    const api = calls.filter((call) => call.url.startsWith(RESOURCE));
    expect(api.map((call) => call.headers.authorization)).toEqual([
      "Bearer a1",
      "Bearer a1",
      "Bearer a2",
      "Bearer a2",
    ]);
    for (const call of api) expect(call.headers["zerogen-organization"]).toBe("o2");
    const [refusedTarget, retriedTarget] = api.filter((call) => call.url.endsWith("/target"));
    expect(retriedTarget?.headers["idempotency-key"]).toBe(
      refusedTarget?.headers["idempotency-key"],
    );
    for (const put of calls.filter(isStorage)) expect(put.headers).toEqual({});
  });
});

describe("uploads.resume", () => {
  it("sends only the parts storage doesn't have, then completes", async () => {
    const { fetch, routes } = router((call) => {
      if (call.method === "GET") return json(upload());
      if (call.url.endsWith("/target")) return json(upload({ upload: parts([2]) }));
      if (isStorage(call)) return new Response(null);
      return completedUpload();
    });
    const result = await client(fetch).uploads.resume("u1", FILE);
    expect(result).toMatchObject({ inputAssetId: "a1", declarationRecorded: false });
    expect(routes()).toEqual([
      "GET /uploads/u1",
      "POST /uploads/u1/target",
      `PUT ${STORAGE}/u1/2?v=a`,
      "POST /uploads/u1/complete",
    ]);
  });

  it("completes an upload that's processing, restarting a stopped completion, and reports its declaration", async () => {
    const { fetch, calls, routes } = router((call) =>
      call.method === "GET"
        ? json(upload({ status: "processing" }))
        : completedUpload({ runId: "r1" }),
    );
    const result = await client(fetch).uploads.resume("u1", FILE);
    expect(result).toMatchObject({ inputAssetId: "a1", runId: "r1", declarationRecorded: true });
    expect(routes()).toEqual(["GET /uploads/u1", "POST /uploads/u1/complete"]);
    expect(calls.map((call) => call.headers.prefer)).toEqual([undefined, "wait=60"]);
  });

  it("refuses a file that doesn't match the upload", async () => {
    const { fetch, calls } = router((call) => {
      if (call.method === "GET") return json(upload());
      return json(upload({ upload: parts([3]) }));
    });
    await expect(
      client(fetch).uploads.resume("u1", new TextEncoder().encode("012345678")),
    ).rejects.toThrow(TypeError);
    expect(calls.filter(isStorage)).toEqual([]);
  });

  it("refuses a file larger than the parts allow, when the last part is stored", async () => {
    const { fetch, calls } = router((call) => {
      if (call.method === "GET") return json(upload());
      return json(upload({ upload: parts([2]) }));
    });
    await expect(client(fetch).uploads.resume("u1", new Uint8Array(100))).rejects.toThrow(
      TypeError,
    );
    expect(calls.filter(isStorage)).toEqual([]);
  });

  it("throws UploadFailedError for a failed upload", async () => {
    const { fetch } = router(() =>
      json(
        upload({
          status: "failed",
          error: {
            code: "internal",
            message: "Stalled.",
            param: null,
            retryable: false,
            details: null,
          },
        }),
      ),
    );
    await expect(client(fetch).uploads.resume("u1", FILE)).rejects.toBeInstanceOf(
      UploadFailedError,
    );
  });

  it("fails clearly on production's API, which can't sign a new target", async () => {
    const { fetch, routes } = router((call) =>
      call.method === "GET" ? json(production()) : apiError(404, "not_found"),
    );
    const error = await client(fetch)
      .uploads.resume("u1", FILE)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ZeroGenError);
    expect(error).toMatchObject({
      message:
        "This API can't sign a new target for an upload, so it can't resume one. Upload the file again.",
      status: 404,
      code: "not_found",
      retryable: false,
    });
    expect((error as ZeroGenError).cause).toMatchObject({ status: 404, code: "not_found" });
    expect(routes()).toEqual(["GET /uploads/u1", "POST /uploads/u1/target"]);
  });
});

describe("upload methods", () => {
  it("sends get and complete with a wait, and asks for a new target", async () => {
    const { fetch, calls, routes } = router(() => json(upload()));
    const uploads = client(fetch).uploads;
    await uploads.get("u 1", { wait: 30 });
    await uploads.complete("u1", { wait: 60 });
    await uploads.complete("u1");
    await uploads.reissueTarget("u1");
    expect(routes()).toEqual([
      "GET /uploads/u%201",
      "POST /uploads/u1/complete",
      "POST /uploads/u1/complete",
      "POST /uploads/u1/target",
    ]);
    expect(calls.map((call) => call.headers.prefer)).toEqual([
      "wait=30",
      "wait=60",
      undefined,
      undefined,
    ]);
    expect(calls[3]?.headers["idempotency-key"]).toBeDefined();
  });

  it("types a target as one PUT or parts", () => {
    expectTypeOf<UploadSingleTarget | UploadPartsTarget>().toEqualTypeOf<UploadTarget>();
    expectTypeOf<UploadSingleTarget>().toHaveProperty("url");
    expectTypeOf<UploadPart>().toHaveProperty("offsetBytes");
    expectTypeOf<"processing">().toExtend<Upload["status"]>();
  });
});
