import type { RequestOptions, ZeroGen } from "../client.js";
import type { PagePromise } from "../pagination.js";
import type {
  BucketConnection,
  BucketEntry,
  BucketExport,
  BucketFileListQuery,
  BucketImport,
  ExportToBucketRequest,
  ImportFromBucketRequest,
} from "../types.js";

/**
 * Google Cloud Storage, Amazon S3 and Cloudflare R2 buckets your
 * organization's admins connected in ZeroGen: browse them, import files into
 * the Library, and export assets to them. Browsing and importing need the
 * `external:import` scope, and exporting needs `external:export`. Bucket
 * connections must be enabled for the organization, and test keys can't use
 * them. Admins connect buckets in ZeroGen's settings; the API can't.
 */
export class BucketConnections {
  readonly #client: ZeroGen;

  constructor(client: ZeroGen) {
    this.#client = client;
  }

  /**
   * Lists the organization's bucket connections, and whether ZeroGen can
   * import from and export to each. One page holds them all.
   */
  list(options?: RequestOptions): PagePromise<BucketConnection> {
    return this.#client.list({ method: "GET", path: "/bucket-connections" }, options);
  }

  /**
   * Lists one folder of a connection, a page at a time: its subfolders, then
   * the image, video and audio files the Library can take. Send a folder
   * entry's `path` to list it. A file's `cannotImport` says why it can't be
   * imported, `retrievalFee` that reading it costs the bucket's owner a fee,
   * and `alreadyInLibrary` that the Library holds its bytes already. Browsing
   * changes nothing. A connection that has lost its access, or can only
   * export, is refused with status 409.
   */
  files(
    bucketConnectionId: string,
    query: BucketFileListQuery = {},
    options?: RequestOptions,
  ): PagePromise<BucketEntry> {
    return this.#client.list(
      { method: "GET", path: `${path(bucketConnectionId)}/files`, query },
      options,
    );
  }

  /**
   * Copies up to 10 files from a connection into `projectId`'s Library, and
   * with `folderId` adds them to that folder; the bucket is unchanged. Each
   * path gets its own `status`: `imported`, `exists` when the project already
   * holds those bytes (with that asset's ID), `failed`, or `not_started` when
   * the request ran out of time first, so send those paths again. Importing
   * charges nothing; reading the bucket may cost its owner a fee.
   */
  importFiles(
    bucketConnectionId: string,
    body: ImportFromBucketRequest,
    options?: RequestOptions,
  ): Promise<BucketImport> {
    return this.#client.request(
      { method: "POST", path: `${path(bucketConnectionId)}/import`, body },
      options,
    );
  }

  /**
   * Writes one asset into a folder of a connection, as a file with the asset's
   * download name. It never overwrites or deletes: if a file is already at
   * that path, `status` is `exists` and the file is left as it is. When the
   * asset's project writes metadata sidecars, a generation also gets a JSON
   * file beside it, reported in `sidecar`. Exporting charges nothing.
   */
  exportAsset(
    bucketConnectionId: string,
    body: ExportToBucketRequest,
    options?: RequestOptions,
  ): Promise<BucketExport> {
    return this.#client.request(
      { method: "POST", path: `${path(bucketConnectionId)}/export`, body },
      options,
    );
  }
}

function path(bucketConnectionId: string): string {
  return `/bucket-connections/${encodeURIComponent(bucketConnectionId)}`;
}
