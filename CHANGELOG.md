# Changelog

## Unreleased

Recoverable uploads. `uploads.upload` works both with the API that completes
an upload at once and with the one that sends large files in parts and
completes them in the background, so code that calls it keeps working.

### Migrating from 0.8.0

Only types change, and what `uploads.complete` can resolve with.

| 0.8.0                                                          | Unreleased                                                                                                               |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `Upload["upload"]`, one PUT with `url`                         | an `UploadTarget`: `UploadSingleTarget` with `url`, or `UploadPartsTarget`. Check `"url" in target` before reading `url` |
| `Upload["status"]`, `upload_required` or `completed`           | it can also be `processing` or `failed`                                                                                  |
| `uploads.complete(uploadId)` resolving with a completed upload | it can resolve `processing`; pass `wait`, or read it with `uploads.get`                                                  |

### Changes

- `uploads.upload` sends a file larger than 64 MiB in parts,
  `partConcurrency` at a time, 4 by default. It reads each part from the file
  as it sends it.
- Retries:
  - Connection and server errors retry up to `maxRetries`; a `403` never
    does.
  - A part that storage refuses with `403`, or whose URL is within 30 seconds
    of expiring, gets a new target, which lists only the parts storage doesn't
    have. `upload` gives up after 3 new targets in a row that store no part.
  - Parts that completing reports missing are sent again, for at most 3
    completes.
- `upload` completes with `wait`, then reads the upload while the API answers
  `202`, until it's completed or failed. A failed upload throws
  `UploadFailedError`, a `ZeroGenError` that carries the failed `upload`. Its
  `status` is the HTTP status of the response that reported the failure,
  usually 200.
- `onCreated` hands you the upload before any bytes move.
  `uploads.resume(uploadId, file)` finishes it within 24 hours, sending only
  the missing parts. `resume` never declares: `declarationRecorded` says
  whether the upload has a declaration.
- `uploads.reissueTarget` signs an upload's target again. `uploads.complete`
  and `uploads.get` take `wait`. Each `complete` attempt may take 15 minutes
  by default.
- Against an API without recoverable uploads, `complete` answers completed at
  once. A target that expires there, and `resume`, throw a `ZeroGenError`
  saying the API can't sign a new target. Its status, code and `cause` are
  storage's refusal, or the API's `404` when storage refused nothing.
- Uploads work the same with an API key or a sign-in, and with the
  `organization` option. Requests to storage carry neither your credential
  nor `ZeroGen-Organization`.
- When the API leaves an upload where `upload` can't take it further, at a
  status other than completed or failed, with a new target of the other kind, or
  with targets that keep expiring, it throws a `ZeroGenError` where 0.8.0
  threw `Error`. Its code is `unexpected_response`, `retryable` is false, and
  its status and headers are the API's last response's.
- Comments carry their `annotations`, the drawings on the asset.
  `assets.downloadCommentAnnotation` downloads one's picture, and
  `assets.getCommentAnnotationDownload` reads its signed URL.
- Comments carry `shotgrid`, with the author's name, when they mirror a
  ShotGrid Note. `createdBy` is null on those.
- Types: `Upload["error"]`, `UploadTarget`, `UploadSingleTarget`,
  `UploadPartsTarget`, `UploadPart`, `UploadResumeOptions`,
  `CommentAnnotation`, `CommentAnnotationDownload` and `CommentAnnotationFile`.

## 0.8.0

This release follows the API as of December 18. Two changes can break code
written for 0.7.0: `clips.lookupVersions` resolves with a page, and a finished
upload's `status` is `completed`.

- `clips.create` makes a Story clip whose version 1 holds a ready Library
  image or video from the same project. Its retries reuse one
  `Idempotency-Key`, so they never make a second clip.
- `clips.lookupVersions` also finds the versions that hold up to 100 assets:
  pass `{ assetId, projectId, limit, cursor }`. It now resolves with a
  `Page<ClipVersion>` for version IDs too: `data` and `nextCursor` read as
  before, and iterating it follows `nextCursor`. Versions carry `clipName`.
- `clips.update` sets a clip's work `status`.
- Skills: `skills.create`, `edit`, `getFiles`, `publish`, `archive` and
  `restore`. A write resolves with a `SkillWrite`: the saved `skill`, or with
  `status: 202` the `review` an admin approves. `SkillDetail` carries `files`.
- `uploads.upload` resolves with `status: "completed"`, the API's new name for
  a finished upload. Its result type is `CompletedUpload`; `ReadyUpload` stays
  as a deprecated alias.
- Every list request takes `catch` and `finally`, as a promise does.
- `models.list` takes the `music` and `soundEffect` capabilities, and models
  carry the `text-to-music` and `text-to-sound-effect` operations.
- A test key reaches the API sandbox's sample Story.
- Signed download and preview URLs work for 11 hours instead of 5 minutes.

## 0.7.0

- Comments: `assets.comments`, `assets.addComment` and `assets.updateComment`
  list an asset's comments and replies, add one, and resolve or reopen one.
  `clips.comments` lists the comments written from a Story clip.
- `clips.update` renames a Story clip or rewrites its description.
- `clips.lookupVersions` reads up to 100 Story versions by ID, each with its
  `clipId`, `sha256` and `sizeBytes`.
- Assets carry their file's `sha256`, or `null` where ZeroGen recorded none.
- Naming preset fields take `folderFullPath`, `folderSeparator` and
  `versionScope`.
- The types take the API's newest model operations, such as `upscale-image`
  and `upscale-video`.

## 0.6.1

- Sign in with ZeroGen works against production without a client ID:
  `login()` and `startLogin` use ZeroGen's own SDK app, live or with
  `test: true`. An app that shows the code itself still passes its own
  `clientId`.

## 0.6.0

This release follows the API's one name for each idea, and breaks code
written for 0.5.0: the API took the new names without aliases, so 0.5.0's
uploads and run reads fail against it. It also adds Sign in with ZeroGen and
Story clips.

### Migrating from 0.5.0

| 0.5.0                                                                            | 0.6.0                                                                            |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| A run input's and a declaration source's `asset`                                 | `assetId`                                                                        |
| `Run["finishedAt"]`                                                              | `endedAt`                                                                        |
| `uploads.upload(file, { contentType })` and `CreateUploadRequest["contentType"]` | `mimeType`                                                                       |
| `ReadyUpload["assetId"]` and `Upload["assetId"]`                                 | `inputAssetId`                                                                   |
| A declaration's role `initial-frame`                                             | `start-frame`                                                                    |
| `assets.declare` resolving with an `AssetDeclaration`                            | it resolves with the `Asset`                                                     |
| `assets.search({ favorite: false })` sent no filter                              | it lists only assets that aren't favorites                                       |
| `assets.delete` resolving with `assetId` and `projectId`                         | `id`                                                                             |
| `LineageAsset["assetId"]` and `deleted`                                          | `id` and `deletedAt`                                                             |
| `AssetFolder["folderId"]`                                                        | `id`                                                                             |
| `folders.delete(folderId, { assets: "trash" })`                                  | `{ assets: "delete" }`                                                           |
| `FolderDelete`'s `folderId`, `eventId` and `undoUntil`                           | `id`, `deletedAt` and `restorableUntilAt`, 30 days later                         |
| `folders.restore({ eventId })`, resolving with a `FolderRestore`                 | `folders.restore(folderId)`, resolving with the `Folder`                         |
| An attachment's `attachmentId`, `bytes` and `savedAt`                            | `id`, `sizeBytes` and `updatedAt`                                                |
| An attachment version's `savedBy`                                                | `updatedBy`, `updatedVia` and `updatedViaClient`                                 |
| `attachments.create`, `revise` and `restore` resolving with a receipt            | they resolve with the `Attachment`                                               |
| `attachments.delete` resolving with `outcome`, `projectId` and `version`         | `id` and `deletedAt`                                                             |
| `Label["archived"]`                                                              | `archivedAt`, null while active                                                  |
| `labels.list({ includeArchived: true })`, listing both kinds                     | `labels.list({ archived: true })`, listing only archived labels                  |
| A bucket file's `type` and `contentType`                                         | `kind` and `mimeType`                                                            |
| `exportAsset(bucketConnectionId, { folder })`                                    | `{ destinationPath }`                                                            |
| `ZeroGenError["param"]`                                                          | unchanged; the API now sends `param` and `details` as null when they don't apply |

### Changes

- Sign in with ZeroGen: `startLogin` signs a person in through a browser with
  a device code, keeping the sign-in in a `TokenStore` you provide, and a
  client given `tokenStore` sends it in place of an API key. `logout` signs
  out. `LoginError` reports a refused, expired or ended sign-in.
- `@zerogen/sdk/node`, for Node.js: `login` signs in from a terminal, and
  `FileTokenStore` and `defaultTokenStore` keep the sign-in in a file that
  only its user can read.
- The `organization` option sends `ZeroGen-Organization`, to act in another
  organization a sign-in reaches.
- `me()` returns `app` for a signed-in app, with `apiKey` then null, and
  `organizations`, every organization the credential can act in. Code that
  reads `me().apiKey` now checks it for null.
- Story clips: `clips.list`, `get` and `versions` read a project's clips and
  their versions, and `clips.attachVersion` adds a ready Library image or
  video as a clip's newest version, with the `story:read` and `story:edit`
  scopes.
- `models.list` takes `audio: false` for video models that can't generate
  audio.
- `assets.search` takes `deleted: true` for assets in Recently deleted, and
  each asset has `deletedAt`.
- `me().user` has the person's `name`.
- Fields the API used to leave out are now present: a run output's `warnings`
  and `draft`, a run's `hold`, an upload's `folder`, an asset's `declared`
  and `attachmentCount`, and a label's `assetCount`, as empty, zero or null.
- Types from the current API, including new models.

## 0.5.0

This release follows the API's new attachment contract, and breaks attachment
code written for 0.4.0. Nothing else changes for existing code. It also adds
customer buckets.

### Migrating from 0.4.0

| 0.4.0                                                            | 0.5.0                                   |
| ---------------------------------------------------------------- | --------------------------------------- |
| `attachments.create({ projectId, title, body })`                 | `description` is required too           |
| `Attachment["characters"]` and `AttachmentVersion["characters"]` | `bytes`, the body's size in UTF-8 bytes |
| A body held up to 8,000 characters                               | It holds up to 64 KiB of UTF-8          |

### Changes

- Attachments on assets: `attachments.create` takes `assetId`,
  `attachments.list` filters by it, and a parent's `kind` can be `asset`.
- Each attachment has a `description`: one line saying what it holds and when
  to read it. Lists and `get` return it.
- `attachments.revise` can change the `title` and the `description` as well
  as the `body`; a field left out keeps its value.
- `projects.get`, `folders.get` and `assets.get` return the resource's own
  `attachments` as `AttachmentSummary` items, without bodies. Lists of
  folders and assets carry `attachmentCount`. Both appear only where
  attachments are enabled.
- Buckets: `bucketConnections.list`, `files`, `importFiles` and
  `exportAsset` browse the organization's connected Google Cloud Storage,
  Amazon S3 and Cloudflare R2 buckets, import files into the Library, and
  export assets to them, with the `external:import` and `external:export`
  scopes.
- `CreateRunRequest` has `layers`, for image-to-layers models.
- A video's preview `videoUrl` is the whole video with sound, no longer a
  silent six-second clip.
- Types from the current API, including new models.

## 0.4.0

This release follows the reshaped `/v1`, and breaks code written for 0.3.0.
The API's old Library routes are gone, so 0.3.0's Library methods stop working
against it.

### Migrating from 0.3.0

| 0.3.0                                                                                                              | 0.4.0                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `assets.update(projectId, assetId, body)`, resolving with an `AssetChange`                                         | `assets.update(assetId, body)`, resolving with the `AssetDetail`                                                         |
| `assets.lineage(assetId)` and the `Lineage` type                                                                   | `assets.sources(assetId)` and `assets.uses(assetId)`, lists of `LineageAsset`, each with its `edges`; `moreUses` is gone |
| `assets.folders(assetId)`, resolving with an `AssetFolders`                                                        | `assets.folders(assetId)`, a list of `AssetFolder`                                                                       |
| `folders.create(projectId, body)`                                                                                  | `folders.create({ projectId, ...body })`                                                                                 |
| `folders.update(projectId, folderId, body)`                                                                        | `folders.update(folderId, body)`                                                                                         |
| `folders.delete(projectId, folderId, query)`                                                                       | `folders.delete(folderId, query)`                                                                                        |
| `folders.restore(projectId, body)`                                                                                 | `folders.restore(body)`                                                                                                  |
| `folders.addAssets`, `moveAssets` and `removeAssets(projectId, folderId, body)`                                    | The same methods with `(folderId, body)`                                                                                 |
| `labels.addAssets` and `removeAssets(projectId, labelId, body)`                                                    | `labels.addAssets` and `removeAssets(labelId, body)`, for up to 100 assets in any project                                |
| `FolderAssetsRequest` and `LabelAssetsRequest`                                                                     | `AssetBatchRequest`                                                                                                      |
| `FolderAssetsChange` and `LabelAssetsChange`                                                                       | `AssetBatchChange`, with `updatedAssetIds` and `skippedAssetIds`                                                         |
| `labels.update(labelId, body)` replaced all three fields                                                           | `labels.update(labelId, body)` changes only the fields you send                                                          |
| `projects.list(options)`                                                                                           | `projects.list(query, options)`, which takes `limit` and pages                                                           |
| `hasEnded(run)` read `status`                                                                                      | `hasEnded(run)` reads `endedAt`                                                                                          |
| `Run["model"]` was a string                                                                                        | It's null for a transform or an upload                                                                                   |
| Response enums were closed unions, such as a run's `status`                                                        | Each also takes any other string, so give a `switch` on one a `default`                                                  |
| `ZeroGenError.details` was `Record<string, unknown>`                                                               | It's `ErrorDetails`, and `ZeroGenError.reason` reads `details.reason`                                                    |
| `uploads.upload` returned `declarationRecorded: false` on any `permission_denied` from declaring an identical file | Only when someone else uploaded it (`not_creator`); a missing scope throws                                               |

`folders.list(projectId)`, `namingPresets.list(projectId)` and
`folders.ensurePath(projectId, path)` keep their signatures.

### Changes

- Waiting ends by the run's `endedAt`, whatever its status, in
  `createAndWait`, `waitFor` and `hasEnded`, so a status added later can't
  keep a wait going.
- Response enums are typed as the values known today or any other string, and
  keep their known values for completion. Requests stay closed.
- `ZeroGenError.reason` is the error's `details.reason`, typed as
  `ErrorReason`: each `rate_limited` and `permission_denied` error has one.
  `details` is typed as `ErrorDetails`, such as `currentVersion` on a
  `version_conflict`.
- Every `POST`, `PATCH` and `DELETE` sends an `Idempotency-Key` that its
  retries reuse.
- Every list pages through the one paginator: await it for a page, or iterate
  it for every item.
- Runs: `runs.list` lists the organization's runs, and filters by
  `createdBy`, `status`, `createdAfter` and `createdBefore`.
  `runs.getOutputDownload` and `runs.downloadOutput` download an output with
  `runs:read` alone, without sending your API key to storage. Runs have
  `kind`, `endedAt` and `request`. `runs.quote` needs only `models:read`,
  and returns the `inputs` to send with the create, which `create` takes.
  `CreateRunRequest` has `continuation`.
- Transforms: `assets.transform` and `assets.transformAndWait` make a free
  Derived copy from a `TransformRecipe`: a `FrameRecipe`, `ImageRecipe`,
  `VideoRecipe` or `AudioRecipe`. `luts.list` lists the LUTs a recipe can
  name.
- Deletes: `assets.delete` moves an asset to Recently deleted, with the
  `library:delete` scope, and `assets.restore` puts it back.
- Reads of one: `projects.get`, `folders.get` and `labels.get`.
- `namingPresets.create` saves a naming preset.
- Attachments: `attachments.list`, `get`, `create`, `revise`, `delete`,
  `restore` and `versions` keep versioned text on projects, folders and
  Story clips.
- Types from the current API, including new models.

## 0.3.0

This release follows the current `/v1`. Code written for 0.2.1 keeps working.

- Declared provenance for files made outside ZeroGen.
  `uploads.upload(file, { declaration, naming })` sends the tool, `sources`,
  `prompt`, `workflow`, `externalRef` and `occurredAt`. ZeroGen records them,
  unverified and free, as the run that made the asset. If the project already
  has an identical file, `upload` declares it instead when it can, and
  `declarationRecorded` says whether it did.
- `assets.declare(assetId, body)` declares a file you uploaded earlier.
- `assets.get(assetId, { includeWorkflow: true })` reads a declared workflow.
- Types for `declared` on assets, `runId` on uploads, and `declared` on
  lineage edges.
- `folders.ensurePath` returns the folder at a path such as `"SH010/anim"`,
  creating each folder on the way that isn't there yet. It reuses a folder of
  the same name under the same parent, so clients saving into one path at once
  share its folders. Pass an array of names when a name contains `/`.
- `folders.create` takes `reuseExisting`: with `true`, a folder of that name
  already under the parent is returned instead of a second one.
- `folders.delete` deletes a folder and its subfolders, keeping their assets or
  trashing them, and `folders.restore` undoes it within an hour. Deleting needs
  the `library:delete` scope.
- `CreateRunRequest` has `seed`, for models that accept one; `labelIds`, which
  label each output as it lands and need the `library:organize` scope; and
  `upscaleDraft`, which upscales an output of a Seedance 2.5 480p Draft to its
  final.
- Assets and runs have `createdBy`, `createdVia` and `webUrl`, and
  `assets.search` filters by `createdBy`.
- `DELETE` requests send an `Idempotency-Key` that their retries reuse, as
  `POST` requests do.

## 0.2.1

- Types for asset previews. Each asset from `assets.search` and `assets.get`,
  and each run output's `asset`, has a `preview`: an `AssetPreview` with
  `image96Url`, `image512Url`, `videoUrl` and `expiresAt`, or null until the
  previews are made. The URLs are signed: load them without your API key, and
  read the asset or run again after `expiresAt`. 0.2.0 receives the same
  field, untyped.

## 0.2.0

This release follows the API's rename of generations to runs, and breaks
code written for 0.1.0.

- **Breaking:** `generations` is now `runs`, on `/v1/runs`: `runs.quote`,
  `create`, `createAndWait`, `get`, `waitFor`, `list` and `cancel`. The
  `Generation`, `CreateGenerationRequest` and `GenerationListQuery` types are
  now `Run`, `CreateRunRequest` and `RunListQuery`. `hasEnded` takes a run.
- The Library: `projects.list`; `assets.search`, `get`, `lineage`, `folders`
  and `update`; `folders`, `labels`, `namingPresets` and `skills`. They need
  the `library:read` and `library:organize` scopes.
- `assets.download` fetches an asset's original file from a signed storage
  URL, without sending your API key there, and reads a new link if storage
  refuses an expired one. `assets.getDownload` returns the signed URL itself.
- Errors from storage, during an upload or a download, no longer quote the
  storage response, which can echo the request's signature.
- Types from the current API, including the `keyframe` input role,
  `timeSeconds`, the `speech` capability and `keyframes-to-video` models.

## 0.1.0

The first release: a typed client for every `/v1` endpoint, with retries,
automatic idempotency keys, `createAndWait`, paginated lists, and file uploads.
