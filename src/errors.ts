import type { ApiError, ErrorDetails, ErrorReason, Upload } from "./types.js";

/**
 * An error response from the ZeroGen API. Branch on `code` and `reason`, which
 * are stable; `message` is for people and can change.
 */
export class ZeroGenError extends Error {
  override readonly name: string = "ZeroGenError";
  /** The HTTP status. */
  readonly status: number;
  readonly code: string;
  /** The request field, header or query parameter at fault. */
  readonly param: string | undefined;
  /** Whether sending the same request again can succeed. */
  readonly retryable: boolean;
  /** More facts about the error; each code says which it carries. */
  readonly details: ErrorDetails | undefined;
  /**
   * `details.reason`: why the request was refused. A `rate_limited` or
   * `permission_denied` error always has one, and those reasons are stable, so
   * branch on them. Handle a reason you don't know as the error without one.
   */
  readonly reason: ErrorReason | undefined;
  /** The response's `Request-Id`; quote it when contacting support. */
  readonly requestId: string | undefined;
  readonly headers: Headers;

  constructor(status: number, error: ApiError, headers: Headers, options?: ErrorOptions) {
    super(error.message, options);
    this.status = status;
    this.code = error.code;
    this.param = error.param ?? undefined;
    this.retryable = error.retryable;
    this.details = isRecord(error.details) ? error.details : undefined;
    this.reason = typeof this.details?.reason === "string" ? this.details.reason : undefined;
    this.requestId = headers.get("request-id") ?? undefined;
    this.headers = headers;
  }

  /** Reads an error response, including one that isn't ZeroGen's JSON envelope. */
  static async from(response: Response): Promise<ZeroGenError> {
    const text = await response.text().catch(() => "");
    let error: ApiError | undefined;
    try {
      error = (JSON.parse(text) as { error?: ApiError }).error;
    } catch {}
    if (typeof error?.code !== "string" || typeof error.message !== "string")
      error = {
        code: "unexpected_response",
        message: `HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ""}`,
        param: null,
        retryable: response.status === 429 || response.status >= 500,
        details: null,
      };
    return new ZeroGenError(response.status, error, response.headers);
  }
}

function isRecord(value: unknown): value is ErrorDetails {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * An upload ended `failed`. Its `code`, `message`, `param`, `details` and
 * `reason` are the upload's `error`, and `upload` is the failed upload. Its
 * `status` is the HTTP status of the response that reported the failure,
 * usually 200. A failed upload can't be completed again: upload the file again.
 */
export class UploadFailedError extends ZeroGenError {
  override readonly name: string = "UploadFailedError";
  /** The upload, with `status: "failed"` and its `error`. */
  readonly upload: Upload;

  constructor(upload: Upload, status: number, headers: Headers) {
    super(
      status,
      upload.error ?? {
        code: "internal",
        message: `Upload ${upload.id} failed.`,
        param: null,
        retryable: false,
        details: null,
      },
      headers,
    );
    this.upload = upload;
  }
}

/** The request got no response: the connection failed or the request timed out. */
export class ZeroGenConnectionError extends Error {
  override readonly name = "ZeroGenConnectionError";
}

/**
 * @internal Reads an error response from a signed storage URL. It quotes only
 * the S3 error's `Code` and `Message`, never the rest of the body, which can
 * echo the request's signature.
 */
export async function storageError(response: Response): Promise<ZeroGenError> {
  const text = await response.text().catch(() => "");
  const field = (name: string) =>
    new RegExp(`<${name}>([^<]{1,200})</${name}>`, "u").exec(text)?.[1];
  const reason = [field("Code"), field("Message")].filter(Boolean).join(": ");
  return new ZeroGenError(
    response.status,
    {
      code: "unexpected_response",
      message: `Storage answered HTTP ${response.status}${reason ? `: ${reason}` : ""}`,
      param: null,
      retryable: response.status === 429 || response.status >= 500,
      details: null,
    },
    response.headers,
  );
}
