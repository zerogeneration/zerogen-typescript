import type { ZeroGen } from "./client.js";
import { ZeroGenError } from "./errors.js";
import type { Upload, UploadTarget } from "./types.js";

/** A part that starts this close to its URL's expiry gets a new target first. */
const EXPIRY_MARGIN_MS = 30_000;
/** Reissue rounds in a row, with no part stored between them, before giving up. */
const MAX_IDLE_REISSUES = 3;

/** @internal */
export interface TransferOptions {
  signal?: AbortSignal;
  /** Milliseconds per PUT; none by default. */
  timeout?: number;
  /** Retries of each PUT's connection errors and retryable storage errors. */
  maxRetries?: number;
  partConcurrency: number;
}

interface Piece {
  offsetBytes: number;
  sizeBytes: number;
  url: string;
  /** Storage refused the URL, so the part needs a new target. */
  stale: boolean;
}

/**
 * @internal Sends a file's bytes to an upload's target: one PUT, or its parts
 * with `partConcurrency` in flight. A part that storage refuses with 403, or
 * that would start within 30 seconds of `expiresAt`, gets a new target from
 * `reissue`, which lists only the parts not yet stored. It gives up after 3
 * reissues in a row that store no part. Storage requests carry no API key and
 * none of the client's headers.
 */
export async function sendBytes(
  client: ZeroGen,
  uploadId: string,
  blob: Blob,
  target: UploadTarget,
  reissue: () => Promise<Upload>,
  options: TransferOptions,
): Promise<void> {
  const pieces = new Map<number, Piece>();
  const done = new Set<number>();
  const inFlight = new Set<number>();
  let method = target.method;
  let headers = target.headers;
  let expiresAt = Date.parse(target.expiresAt);
  const single = "url" in target;
  const take = (next: UploadTarget) => {
    if ("url" in next !== single)
      throw new Error(`Upload ${uploadId}'s new target doesn't match its first one.`);
    method = next.method;
    headers = next.headers;
    expiresAt = Date.parse(next.expiresAt);
    if ("url" in next) {
      pieces.set(0, { offsetBytes: 0, sizeBytes: blob.size, url: next.url, stale: false });
      return;
    }
    const listed = new Set<number>();
    for (const part of next.parts) {
      const end = part.offsetBytes + part.sizeBytes;
      if (end > blob.size || (part.partNumber === next.partCount && end !== blob.size))
        throw new TypeError(
          `The file has ${blob.size} bytes, which doesn't match upload ${uploadId}.`,
        );
      listed.add(part.partNumber);
      if (done.has(part.partNumber)) continue;
      pieces.set(part.partNumber, {
        offsetBytes: part.offsetBytes,
        sizeBytes: part.sizeBytes,
        url: part.url,
        stale: false,
      });
    }
    // A part the target no longer lists is stored.
    for (const number of pieces.keys())
      if (!listed.has(number) && !inFlight.has(number)) done.add(number);
  };

  take(target);
  const queue = [...pieces.keys()].filter((number) => !done.has(number));
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  let idleReissues = 0;
  let refusal: ZeroGenError | undefined;
  let reissuing: Promise<void> | undefined;

  const renew = () =>
    (reissuing ??= (async () => {
      if (idleReissues >= MAX_IDLE_REISSUES) throw refusal ?? expired(uploadId);
      idleReissues++;
      let upload: Upload;
      try {
        upload = await reissue();
      } catch (error) {
        if (error instanceof ZeroGenError && error.status === 404)
          throw cantSignTarget(
            `Upload ${uploadId}'s target expired, and this API can't sign a new one. Upload the file again.`,
            error,
            refusal,
          );
        // It no longer waits for bytes: completing says where it stands.
        if (error instanceof ZeroGenError && error.code === "invalid_state") {
          for (const number of pieces.keys()) if (!inFlight.has(number)) done.add(number);
          return;
        }
        throw error;
      }
      if (upload.status !== "upload_required" || !upload.upload) {
        for (const number of pieces.keys()) if (!inFlight.has(number)) done.add(number);
        return;
      }
      take(upload.upload);
    })().finally(() => {
      reissuing = undefined;
    }));

  const worker = async () => {
    for (let number = queue.shift(); number !== undefined; number = queue.shift()) {
      if (done.has(number)) continue;
      if (pieces.get(number)?.stale || expiresAt - Date.now() < EXPIRY_MARGIN_MS) {
        await renew();
        if (done.has(number)) continue;
      }
      const piece = pieces.get(number) as Piece;
      inFlight.add(number);
      try {
        await client.send(
          piece.url,
          {
            method,
            headers,
            body: single
              ? blob
              : blob.slice(piece.offsetBytes, piece.offsetBytes + piece.sizeBytes),
          },
          {
            signal,
            maxRetries: options.maxRetries,
            timeout: options.timeout ?? null,
            storage: true,
          },
        );
        done.add(number);
        idleReissues = 0;
      } catch (error) {
        if (!(error instanceof ZeroGenError && error.status === 403) || signal.aborted) throw error;
        refusal = error;
        piece.stale = true;
        queue.push(number);
      } finally {
        inFlight.delete(number);
      }
    }
  };

  let failure: { error: unknown } | undefined;
  const workers = Math.max(1, Math.min(options.partConcurrency, queue.length));
  await Promise.all(
    Array.from({ length: workers }, () =>
      worker().catch((error: unknown) => {
        if (failure) return;
        failure = { error };
        controller.abort(error);
      }),
    ),
  );
  if (options.signal?.aborted) throw options.signal.reason;
  if (failure) throw failure.error;
}

/**
 * @internal The error for an API without `POST /uploads/{uploadId}/target`,
 * which answers it 404. Its status, code, headers and `cause` are storage's
 * refusal when one asked for the target, and the 404 otherwise.
 */
export function cantSignTarget(
  message: string,
  notFound: ZeroGenError,
  refusal?: ZeroGenError,
): ZeroGenError {
  const source = refusal ?? notFound;
  return new ZeroGenError(
    source.status,
    { code: source.code, message, param: null, retryable: false, details: null },
    source.headers,
    { cause: source },
  );
}

function expired(uploadId: string): Error {
  return new Error(`Upload ${uploadId}'s target kept expiring before any part was stored.`);
}
