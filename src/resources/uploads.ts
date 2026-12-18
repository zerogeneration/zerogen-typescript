import type { RequestOptions, ZeroGen } from "../client.js";
import { UploadFailedError, ZeroGenError } from "../errors.js";
import type { CreateUploadRequest, DeclareUploadRequest, Upload } from "../types.js";
import { type Answer, cantSignTarget, sendBytes, unexpectedAnswer } from "../upload-transfer.js";
import type { WaitOptions } from "./runs.js";

type MimeType = CreateUploadRequest["mimeType"];

/** Files up to this size get a SHA-256 digest, so an identical file in the project is reused. */
const DIGEST_MAX_BYTES = 64 * 1024 * 1024;

const MIME_TYPES: Record<string, MimeType> = {
  aac: "audio/aac",
  aif: "audio/aiff",
  aiff: "audio/aiff",
  flac: "audio/flac",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  wav: "audio/wav",
  avif: "image/avif",
  bmp: "image/bmp",
  gif: "image/gif",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  tif: "image/tiff",
  tiff: "image/tiff",
  webp: "image/webp",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
};

export type UploadSource = Blob | ArrayBuffer | Uint8Array;

/** A completed upload, whose Library asset can be used as a run input. */
export type CompletedUpload = Upload & {
  status: "completed";
  inputAssetId: string;
  /**
   * Whether ZeroGen recorded the `declaration`. It's false without one, and
   * when the project already had an identical file that can't take it: one
   * with a declaration, one a run made, one someone else uploaded when you
   * aren't an owner or admin, or one the declaration's `sources` include or
   * were made from. That asset keeps its own lineage. When the identical file
   * takes it, `runId` stays null, and the run is the asset's `runId`. From
   * `resume`, it says whether the upload has a declaration: `runId` isn't null.
   */
  declarationRecorded: boolean;
};
/** @deprecated The API calls a finished upload `completed`: use `CompletedUpload`. */
export type ReadyUpload = CompletedUpload;

/** The API answered `ready` for a finished upload until it took the name `completed`. */
const completed = (upload: Upload) => upload.status === "completed" || upload.status === "ready";

export interface UploadResumeOptions extends Omit<RequestOptions, "idempotencyKey"> {
  /** How many parts of a file larger than 64 MiB to send at once. Default 4. */
  partConcurrency?: number;
}

export interface UploadFileOptions extends UploadResumeOptions {
  /** Defaults to the name of a `File`. */
  filename?: string;
  /** Defaults to the `Blob`'s type, then to the type the filename's extension implies. */
  mimeType?: MimeType;
  /** The project to upload into; the organization's default project when omitted. */
  projectId?: string;
  /** A folder in that project to add the asset to. */
  folderId?: string;
  /**
   * The file's SHA-256 digest in lowercase hex, which reuses an identical
   * file already in the project. Computed for files up to 64 MiB when omitted.
   */
  sha256?: string;
  /**
   * How the file was made outside ZeroGen, recorded as the asset's run
   * without verification: the `tool`, and optionally its `sources`, `prompt`,
   * `workflow`, `externalRef` and `occurredAt`. Declaring `sources` also
   * needs the `library:read` scope.
   */
  declaration?: DeclareUploadRequest;
  /** A naming preset and its values to name the asset by. Needs a `declaration`. */
  naming?: CreateUploadRequest["naming"];
  /**
   * Called with the upload once it exists, before any bytes move, and awaited.
   * Keep its `id` to `resume` the upload if this process stops, within 24
   * hours.
   */
  onCreated?: (upload: Upload) => void | Promise<void>;
}

/** The most the API holds a response for an upload to finish processing. */
const MAX_WAIT_SECONDS = 60;
/** Milliseconds a completion may take per attempt by default; an older API completes synchronously. */
const COMPLETE_TIMEOUT_MS = 15 * 60_000;
/** Completions, counting the first, before missing parts stop being resent. */
const MAX_COMPLETES = 3;
const DEFAULT_PART_CONCURRENCY = 4;

export class Uploads {
  readonly #client: ZeroGen;

  constructor(client: ZeroGen) {
    this.#client = client;
  }

  /**
   * Uploads a file into the Library and resolves when it completes, with the
   * `inputAssetId` to use as a run input. In Node.js, read a file with
   * `fs.openAsBlob(path)`: each part is read from it as it's sent. A file
   * larger than 64 MiB goes in parts, `partConcurrency` at a time, and a
   * part storage refuses or whose URL is about to expire gets a new target.
   * It throws `UploadFailedError` when the upload fails. With a
   * `declaration`, an identical file already in the project is declared
   * instead, if it can be: check `declarationRecorded`.
   */
  async upload(file: UploadSource, options: UploadFileOptions = {}): Promise<CompletedUpload> {
    const {
      filename: name,
      mimeType: type,
      projectId,
      folderId,
      sha256,
      declaration,
      naming,
      onCreated,
      partConcurrency,
      // A shared RequestOptions can still carry a key at runtime; each request needs its own.
      idempotencyKey: _,
      ...request
    } = options as UploadFileOptions & RequestOptions;
    const blob = file instanceof Blob ? file : new Blob([file as BlobPart]);
    const filename =
      name ?? ("name" in blob && typeof blob.name === "string" ? blob.name : undefined);
    if (!filename) throw new TypeError("Pass filename to upload a file that has no name.");
    const mimeType = type || (blob.type as MimeType) || MIME_TYPES[extension(filename)];
    if (!mimeType)
      throw new TypeError(`Pass mimeType: ${filename} has no type ZeroGen recognizes.`);
    const concurrency = checkConcurrency(partConcurrency);
    const created = await this.#client.call<Upload>(
      {
        method: "POST",
        path: "/uploads",
        body: {
          filename,
          mimeType,
          sizeBytes: blob.size,
          sha256: sha256 ?? (blob.size <= DIGEST_MAX_BYTES ? await digest(blob) : undefined),
          projectId,
          folderId,
          ...declaration,
          naming,
        } satisfies CreateUploadRequest,
      },
      request,
    );
    await onCreated?.(created.body);
    const ready = await this.#deliver(created, blob, request, concurrency);
    if (!declaration || ready.runId) return { ...ready, declarationRecorded: Boolean(declaration) };
    // No run means the project had an identical file, and the declaration went unrecorded.
    try {
      await this.#client.assets.declare(ready.inputAssetId, declaration, request);
      return { ...ready, declarationRecorded: true };
    } catch (error) {
      if (undeclarable(error)) return { ...ready, declarationRecorded: false };
      throw error;
    }
  }

  /**
   * Finishes an upload that stopped part-way, such as when the process that
   * started it exited, within 24 hours of its creation. Pass the same file.
   * It sends only the parts storage doesn't have yet, completes the upload,
   * and resolves when it completes. It never declares anything:
   * `declarationRecorded` says whether the upload has a declaration. It
   * throws `UploadFailedError` when the upload fails.
   */
  async resume(
    uploadId: string,
    file: UploadSource,
    options: UploadResumeOptions = {},
  ): Promise<CompletedUpload> {
    const {
      partConcurrency,
      idempotencyKey: _,
      ...request
    } = options as UploadResumeOptions & RequestOptions;
    const blob = file instanceof Blob ? file : new Blob([file as BlobPart]);
    const concurrency = checkConcurrency(partConcurrency);
    let current = await this.#client.call<Upload>({ method: "GET", path: path(uploadId) }, request);
    if (current.body.status === "upload_required")
      current = await this.#client
        .call<Upload>({ method: "POST", path: `${path(uploadId)}/target` }, request)
        .catch((error: unknown) => {
          if (error instanceof ZeroGenError && error.status === 404)
            throw cantSignTarget(
              "This API can't sign a new target for an upload, so it can't resume one. Upload the file again.",
              error,
            );
          throw error;
        });
    const ready = await this.#deliver(current, blob, request, concurrency);
    return { ...ready, declarationRecorded: ready.runId !== null };
  }

  /**
   * Starts an upload. Send the file's bytes to the returned target, in one
   * `PUT` or one per part, then complete it. `upload` does all of this.
   */
  create(body: CreateUploadRequest, options?: RequestOptions): Promise<Upload> {
    return this.#client.request({ method: "POST", path: "/uploads", body }, options);
  }

  /**
   * Reads one of your uploads, without a target. With `wait`, up to 60
   * seconds, the API holds the response while the upload processes.
   */
  get(uploadId: string, options: WaitOptions = {}): Promise<Upload> {
    const { wait, ...rest } = options;
    return this.#client.request({ method: "GET", path: path(uploadId), wait }, rest);
  }

  /**
   * Signs an upload's target again, after `expiresAt` passes or to resume a
   * transfer. An upload in parts gets a `PUT` only for each part storage
   * doesn't have yet; `parts: []` means every part is stored, so complete it.
   * An upload that no longer waits for bytes throws `invalid_state`.
   */
  reissueTarget(uploadId: string, options?: RequestOptions): Promise<Upload> {
    return this.#client.request({ method: "POST", path: `${path(uploadId)}/target` }, options);
  }

  /**
   * Checks the stored bytes, assembling the parts, and makes them a Library
   * asset. It answers `processing` until the asset is made; with `wait`, up
   * to 60 seconds, the API holds the response until the upload is `completed`
   * or `failed`. Missing parts throw `validation_failed` with
   * `details.missingParts`. Completing again is safe. Each attempt may take
   * 15 minutes by default, since an older API completes synchronously.
   */
  complete(uploadId: string, options: WaitOptions = {}): Promise<Upload> {
    const { wait, ...rest } = options;
    return this.#client.request(
      { method: "POST", path: `${path(uploadId)}/complete`, wait },
      { ...rest, timeout: rest.timeout ?? COMPLETE_TIMEOUT_MS },
    );
  }

  /** Takes an upload from where it stands to completed: sends its bytes, completes it and waits. */
  async #deliver(
    answer: Answer,
    blob: Blob,
    request: RequestOptions,
    partConcurrency: number,
  ): Promise<Upload & { status: "completed"; inputAssetId: string }> {
    const uploadId = answer.body.id;
    const reissue = (signal = request.signal) =>
      this.#client.call<Upload>(
        { method: "POST", path: `${path(uploadId)}/target` },
        { ...request, signal },
      );
    const transfer = async (from: Answer) => {
      if (from.body.status !== "upload_required") return;
      await sendBytes(this.#client, from.body.upload ? from : await reissue(), blob, reissue, {
        signal: request.signal,
        timeout: request.timeout,
        maxRetries: request.maxRetries,
        partConcurrency,
      });
    };
    let current = answer;
    // Completing again also restarts a completion that stopped, so a resumed
    // upload that's still processing is completed rather than only read.
    if (current.body.status === "upload_required" || current.body.status === "processing") {
      await transfer(current);
      for (let completes = 1; ; completes++) {
        try {
          current = await this.#client.call<Upload>(
            { method: "POST", path: `${path(uploadId)}/complete`, wait: MAX_WAIT_SECONDS },
            { ...request, timeout: request.timeout ?? COMPLETE_TIMEOUT_MS },
          );
          break;
        } catch (error) {
          if (!missingParts(error) || completes >= MAX_COMPLETES) throw error;
          await transfer(await reissue());
        }
      }
    }
    // 202 means it's still processing, whatever its status says.
    while (current.status === 202 || current.body.status === "processing")
      current = await this.#client.call<Upload>(
        { method: "GET", path: path(uploadId), wait: MAX_WAIT_SECONDS },
        request,
      );
    const upload = current.body;
    if (upload.status === "failed")
      throw new UploadFailedError(upload, current.status, current.headers);
    if (!completed(upload) || !upload.inputAssetId)
      throw unexpectedAnswer(
        `Upload ${uploadId} stopped at status ${upload.status}, which isn't completed.`,
        current,
      );
    return {
      ...upload,
      status: "completed",
      inputAssetId: upload.inputAssetId,
      // An API from before recoverable uploads sends no error.
      error: upload.error ?? null,
    };
  }
}

function path(id: string): string {
  return `/uploads/${encodeURIComponent(id)}`;
}

function checkConcurrency(value: number | undefined): number {
  if (value === undefined) return DEFAULT_PART_CONCURRENCY;
  if (!Number.isInteger(value) || value < 1)
    throw new TypeError("partConcurrency must be a whole number of at least 1.");
  return value;
}

/** Whether completing failed because parts are missing or the wrong size. */
function missingParts(error: unknown): boolean {
  return (
    error instanceof ZeroGenError &&
    error.code === "validation_failed" &&
    Array.isArray(error.details?.missingParts)
  );
}

/** Whether declaring failed because the identical file can't take the declaration. */
function undeclarable(error: unknown): boolean {
  if (!(error instanceof ZeroGenError)) return false;
  return (
    error.code === "invalid_state" ||
    // Someone else uploaded it. A missing scope still throws.
    (error.code === "permission_denied" && error.reason === "not_creator") ||
    // A source is the asset itself or made from it, as when a graph saves its input unchanged.
    (error.code === "validation_failed" && error.param === "sources")
  );
}

function extension(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return dot === -1 ? "" : filename.slice(dot + 1).toLowerCase();
}

async function digest(blob: Blob): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
