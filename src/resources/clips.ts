import type { RequestOptions, ZeroGen } from "../client.js";
import type { PagePromise } from "../pagination.js";
import type {
  AttachClipVersionRequest,
  Clip,
  ClipDetail,
  ClipListQuery,
  ClipVersion,
  ClipVersionListQuery,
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

  /** Reads a clip, deleted or not, with its whole description and its attachments. */
  get(clipId: string, options?: RequestOptions): Promise<ClipDetail> {
    return this.#client.request({ method: "GET", path: path(clipId) }, options);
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

function path(clipId: string): string {
  return `/clips/${encodeURIComponent(clipId)}`;
}
