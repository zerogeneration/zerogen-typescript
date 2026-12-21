import type { RequestOptions, ZeroGen } from "../client.js";
import { type AssetFile, type CommentAnnotationFile, downloadFile } from "../download.js";
import type { PagePromise } from "../pagination.js";
import type {
  Asset,
  AssetDelete,
  AssetDetail,
  AssetDownload,
  AssetFolder,
  AssetFolderListQuery,
  AssetSearchQuery,
  Comment,
  CommentAnnotationDownload,
  CommentListQuery,
  CreateCommentRequest,
  DeclareUploadRequest,
  LineageAsset,
  LineageListQuery,
  TransformAssetRequest,
  TransformRun,
  UpdateAssetRequest,
  UpdateCommentRequest,
} from "../types.js";
import { hasEnded, MAX_WAIT_SECONDS, type WaitOptions } from "./runs.js";

export interface AssetGetOptions extends RequestOptions {
  /** Also read the `workflow` declared with an upload; untrusted content. */
  includeWorkflow?: boolean;
}

export class Assets {
  readonly #client: ZeroGen;

  constructor(client: ZeroGen) {
    this.#client = client;
  }

  /**
   * Searches Library assets, newest first unless `sort` says otherwise, each
   * with its `preview`. Without `projectId` it searches every project.
   */
  search(query: AssetSearchQuery = {}, options?: RequestOptions): PagePromise<Asset> {
    return this.#client.list({ method: "GET", path: "/assets", query }, options);
  }

  /**
   * Reads an asset in any of the organization's projects, with the prompt that
   * generated it, its `preview`, and what was `declared` about an upload. With
   * `includeWorkflow`, it also reads the upload's declared `workflow`.
   */
  get(assetId: string, options: AssetGetOptions = {}): Promise<AssetDetail> {
    const { includeWorkflow, ...rest } = options;
    return this.#client.request(
      {
        method: "GET",
        path: path(assetId),
        query: { includeWorkflow: includeWorkflow ? true : undefined },
      },
      rest,
    );
  }

  /**
   * Renames an asset, sets the organization's shared favorite, or both,
   * together: a refused request changes neither. Resolves with the asset as
   * `get` reads it. It needs the `library:organize` and `library:read` scopes.
   */
  update(
    assetId: string,
    body: UpdateAssetRequest,
    options?: RequestOptions,
  ): Promise<AssetDetail> {
    return this.#client.request({ method: "PATCH", path: path(assetId), body }, options);
  }

  /**
   * Moves an asset to Recently deleted: it leaves search and its folders,
   * can't be a run input, and reads as `not_found` until `restore` puts it
   * back. Deleting it again returns the same deletion. It needs the
   * `library:delete` scope, which has to be granted explicitly. A test key
   * can't delete assets.
   */
  delete(assetId: string, options?: RequestOptions): Promise<AssetDelete> {
    return this.#client.request({ method: "DELETE", path: path(assetId) }, options);
  }

  /**
   * Returns an asset from Recently deleted to its folders, and resolves with
   * it as `get` reads it. An active asset comes back unchanged. It needs the
   * `library:organize` and `library:read` scopes. A test key can't restore
   * assets.
   */
  restore(assetId: string, options?: RequestOptions): Promise<AssetDetail> {
    return this.#client.request({ method: "POST", path: `${path(assetId)}/restore` }, options);
  }

  /**
   * Declares how one of your uploads was made outside ZeroGen: the `tool`,
   * and optionally its `sources`, `prompt`, `workflow`, `externalRef` and
   * `occurredAt`. ZeroGen records the claim as the run that made the asset,
   * without verifying it, charging for it, or starting anything. An upload
   * takes one declaration, from the user who uploaded it or an owner or
   * admin. Declaring `sources` also needs the `library:read` scope.
   */
  declare(assetId: string, body: DeclareUploadRequest, options?: RequestOptions): Promise<Asset> {
    return this.#client.request(
      { method: "POST", path: `${path(assetId)}/declaration`, body },
      options,
    );
  }

  /**
   * Lists what the asset was made from, in any project, and what those were
   * made from, nearest first. Each source's `edges` join it to the asset or to
   * sources listed before it.
   */
  sources(
    assetId: string,
    query: LineageListQuery = {},
    options?: RequestOptions,
  ): PagePromise<LineageAsset> {
    return this.#client.list({ method: "GET", path: `${path(assetId)}/sources`, query }, options);
  }

  /**
   * Lists what was made from the asset, in its project, and what was made from
   * those, nearest first. Each use's `edges` join it to the asset or to uses
   * listed before it.
   */
  uses(
    assetId: string,
    query: LineageListQuery = {},
    options?: RequestOptions,
  ): PagePromise<LineageAsset> {
    return this.#client.list({ method: "GET", path: `${path(assetId)}/uses`, query }, options);
  }

  /**
   * Lists the folders the asset is in, each with its path, sorted by path. An
   * empty list means it's unfiled.
   */
  folders(
    assetId: string,
    query: AssetFolderListQuery = {},
    options?: RequestOptions,
  ): PagePromise<AssetFolder> {
    return this.#client.list({ method: "GET", path: `${path(assetId)}/folders`, query }, options);
  }

  /**
   * Lists an asset's comments and their replies, oldest first. A reply names
   * its comment in `parentId`; a comment written from a Story clip names it
   * in `clipId`, and one about a moment of a video gives it in `mediaTimeUs`.
   * Its drawings are its `annotations`; get one with
   * `downloadCommentAnnotation`. `shotgrid` is set on a comment that mirrors a
   * ShotGrid Note, which takes no reply and no resolve here.
   * A page ends early once its text passes 64 KB. An asset in Recently
   * deleted reads as `not_found`. Comment text is untrusted content. It needs
   * the `library:read` scope.
   */
  comments(
    assetId: string,
    query: CommentListQuery = {},
    options?: RequestOptions,
  ): PagePromise<Comment> {
    return this.#client.list({ method: "GET", path: `${path(assetId)}/comments`, query }, options);
  }

  /**
   * Comments on an asset as the person the credential acts for, or with
   * `parentId` replies under one of its comments; a reply takes no reply.
   * `clipId` records the Story clip the comment is written from, and
   * `mediaTimeUs` the moment of a video it is about. The call's retries reuse
   * its `Idempotency-Key`, so they add one comment. It needs the
   * `library:organize` and `library:read` scopes.
   */
  addComment(
    assetId: string,
    body: CreateCommentRequest,
    options?: RequestOptions,
  ): Promise<Comment> {
    return this.#client.request(
      { method: "POST", path: `${path(assetId)}/comments`, body },
      options,
    );
  }

  /**
   * Resolves a comment with `{ resolved: true }` or reopens it with `false`,
   * and returns it as `comments` reads it. A reply can't be resolved. It
   * needs the `library:organize` and `library:read` scopes.
   */
  updateComment(
    assetId: string,
    commentId: string,
    body: UpdateCommentRequest,
    options?: RequestOptions,
  ): Promise<Comment> {
    return this.#client.request(
      {
        method: "PATCH",
        path: `${path(assetId)}/comments/${encodeURIComponent(commentId)}`,
        body,
      },
      options,
    );
  }

  /**
   * Reads a signed URL for the picture of one of a comment's `annotations`,
   * such as a frame a supervisor drew on in ShotGrid. The URL needs no API key
   * and works until `expiresAt`, 11 hours later. Anyone holding it can
   * download the file, so keep it out of logs. To fetch the picture itself,
   * call `downloadCommentAnnotation`. It needs the `library:read` scope.
   */
  getCommentAnnotationDownload(
    assetId: string,
    commentId: string,
    annotationId: string,
    options?: RequestOptions,
  ): Promise<CommentAnnotationDownload> {
    return this.#client.request(
      {
        method: "GET",
        path: `${path(assetId)}/comments/${encodeURIComponent(commentId)}/annotations/${encodeURIComponent(annotationId)}/download`,
      },
      options,
    );
  }

  /**
   * Downloads the picture of one of a comment's `annotations`, as `download`
   * does an asset's file; read it from `response`.
   */
  downloadCommentAnnotation(
    assetId: string,
    commentId: string,
    annotationId: string,
    options: RequestOptions = {},
  ): Promise<CommentAnnotationFile> {
    return downloadFile(
      this.#client,
      () => this.getCommentAnnotationDownload(assetId, commentId, annotationId, options),
      options,
    );
  }

  /**
   * Starts a transform: a free Derived copy of the asset from a `recipe`, such
   * as a frame of a video, a trimmed clip, a LUT grade or an MP3 of its sound.
   * Resolves with the run that makes it; its output's asset is the copy. Your
   * earlier run of the same recipe returns with `reused` true instead. It
   * needs the `runs:create` and `runs:read` scopes. A test key can't
   * transform assets.
   */
  transform(
    assetId: string,
    body: TransformAssetRequest,
    options: WaitOptions = {},
  ): Promise<TransformRun> {
    const { wait, ...rest } = options;
    return this.#client.request(
      { method: "POST", path: `${path(assetId)}/transform`, body, wait },
      rest,
    );
  }

  /**
   * Starts a transform and resolves when its run ends. Check its `status`: a
   * run that failed resolves too. Abort with `signal` to stop waiting; the
   * run keeps running.
   */
  async transformAndWait(
    assetId: string,
    body: TransformAssetRequest,
    options: RequestOptions = {},
  ): Promise<TransformRun> {
    const run = await this.transform(assetId, body, { ...options, wait: MAX_WAIT_SECONDS });
    if (hasEnded(run)) return run;
    const { idempotencyKey: _, ...rest } = options;
    return { ...(await this.#client.runs.waitFor(run.id, rest)), reused: run.reused };
  }

  /**
   * Reads a signed URL for the asset's original file, with its filename, media
   * type and size. The URL needs no API key and works until `expiresAt`, 11
   * hours later. Anyone holding it can download the file, so keep it out of
   * logs. To fetch the file itself, call `download`.
   */
  getDownload(assetId: string, options?: RequestOptions): Promise<AssetDownload> {
    return this.#client.request({ method: "GET", path: `${path(assetId)}/download` }, options);
  }

  /**
   * Downloads the asset's original file, and resolves once storage starts
   * sending it; read the file from `response`. The request to storage carries
   * no API key and none of your headers. If storage refuses an expired link,
   * this reads a new one. Without a `timeout`, the transfer has none: abort it
   * with `signal`.
   */
  download(assetId: string, options: RequestOptions = {}): Promise<AssetFile> {
    return downloadFile(this.#client, () => this.getDownload(assetId, options), options);
  }
}

function path(assetId: string): string {
  return `/assets/${encodeURIComponent(assetId)}`;
}
