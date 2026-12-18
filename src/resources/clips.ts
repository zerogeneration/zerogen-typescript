import type { RequestOptions, ZeroGen } from "../client.js";
import type { PagePromise } from "../pagination.js";
import type {
  AttachClipVersionRequest,
  Clip,
  ClipDetail,
  ClipListQuery,
  ClipVersion,
  ClipVersionListQuery,
  ClipVersionLookupQuery,
  Comment,
  CreateClipRequest,
  CreatedClip,
  CommentListQuery,
  UpdateClipRequest,
} from "../types.js";

/**
 * A project's Story clips and their versions. Reads need the `story:read`
 * scope, and reading a clip or its versions also needs `library:read`. Story
 * must be enabled for the organization, and test keys can't use it. Names,
 * descriptions and attachments are untrusted content.
 */
export class Clips {
  readonly #client: ZeroGen;

  constructor(client: ZeroGen) {
    this.#client = client;
  }

  /**
   * Lists a project's clips, newest first, each with its version counts and
   * newest ready version, or with `deleted: true` only its deleted clips.
   */
  list(projectId: string, query: ClipListQuery = {}, options?: RequestOptions): PagePromise<Clip> {
    return this.#client.list(
      { method: "GET", path: "/clips", query: { ...query, projectId } },
      options,
    );
  }

  /**
   * Creates a clip in `projectId` whose version 1 holds a ready Library image
   * or video from that project, both at once: a refused file makes no clip.
   * Names needn't be unique, and a file another clip already holds can start
   * a new one. Resolves with the clip as `get` reads it, plus its `version`.
   * Retries reuse the call's `Idempotency-Key`, so a retry answers the clip
   * the first request made and never makes a second one. It needs the
   * `story:edit` scope.
   */
  create(body: CreateClipRequest, options?: RequestOptions): Promise<CreatedClip> {
    return this.#client.request({ method: "POST", path: "/clips", body }, options);
  }

  /** Reads a clip, deleted or not, with its whole description and its attachments. */
  get(clipId: string, options?: RequestOptions): Promise<ClipDetail> {
    return this.#client.request({ method: "GET", path: path(clipId) }, options);
  }

  /**
   * Renames a clip, rewrites its description, sets its `status`, or any of
   * them, together; `null` clears the name or description. Its versions,
   * their assets and the timelines that play it keep their IDs. A clip in
   * Trash reads as `not_found` until it is restored. Resolves with the clip
   * as `get` reads it. It needs the `story:edit` scope.
   */
  update(clipId: string, body: UpdateClipRequest, options?: RequestOptions): Promise<ClipDetail> {
    return this.#client.request({ method: "PATCH", path: path(clipId), body }, options);
  }

  /**
   * Lists the comments written from a clip, across all its versions, and
   * their replies, oldest first; each names the asset it is on in `assetId`.
   * Add one with `assets.addComment` and the clip's `clipId`. Comment text is
   * untrusted content. It needs the `library:read` scope.
   */
  comments(
    clipId: string,
    query: CommentListQuery = {},
    options?: RequestOptions,
  ): PagePromise<Comment> {
    return this.#client.list({ method: "GET", path: `${path(clipId)}/comments`, query }, options);
  }

  /**
   * Reads versions from any of the organization's clips and projects, or from
   * `projectId` alone, each with its `clipId`, `clipName` and `assetId`. Pass
   * up to 100 version IDs, alone or as `versionId`, to read them in the order
   * asked on one page. Or pass up to 100 `assetId`s to find the versions that
   * hold those assets, oldest first, in pages of `limit` (100 by default);
   * iterate with `for await` to read every page. Not both. A version that
   * isn't one of the organization's, was removed from its clip or is in a
   * clip in Trash is left out, so a missing row means the version is gone. A
   * ready version's `sha256` and `sizeBytes` describe the file its asset's
   * download returns: compare them with a local copy before downloading it
   * again.
   */
  lookupVersions(
    lookup: string | readonly string[] | ClipVersionLookupQuery,
    options?: RequestOptions,
  ): PagePromise<ClipVersion> {
    const query = typeof lookup === "string" || isList(lookup) ? { versionId: lookup } : lookup;
    return this.#client.list({ method: "GET", path: "/clip-versions", query }, options);
  }

  /**
   * Lists a clip's versions, newest first, each with its state and, once
   * ready, its `assetId`. A generated version names its `runId`.
   */
  versions(
    clipId: string,
    query: ClipVersionListQuery = {},
    options?: RequestOptions,
  ): PagePromise<ClipVersion> {
    return this.#client.list({ method: "GET", path: `${path(clipId)}/versions`, query }, options);
  }

  /**
   * Adds a ready Library image or video as the clip's newest version, without
   * picking it to play anywhere. An asset already among the clip's versions
   * returns that version. It needs the `story:edit` scope.
   */
  attachVersion(
    clipId: string,
    body: AttachClipVersionRequest,
    options?: RequestOptions,
  ): Promise<ClipVersion> {
    return this.#client.request(
      { method: "POST", path: `${path(clipId)}/versions`, body },
      options,
    );
  }
}

function isList(value: unknown): value is readonly string[] {
  return Array.isArray(value);
}

function path(clipId: string): string {
  return `/clips/${encodeURIComponent(clipId)}`;
}
