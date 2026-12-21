import { ZeroGen } from "./client.js";

export type { ClientOptions, RequestOptions } from "./client.js";
export type { AssetFile, CommentAnnotationFile } from "./download.js";
export { UploadFailedError, ZeroGenConnectionError, ZeroGenError } from "./errors.js";
export {
  DeviceLogin,
  LoginError,
  type LoginErrorCode,
  type LogoutOptions,
  logout,
  type StartLoginOptions,
  startLogin,
  type TokenStore,
} from "./login.js";
export { Page, PagePromise } from "./pagination.js";
export type { AssetGetOptions } from "./resources/assets.js";
export type { EnsurePathOptions } from "./resources/folders.js";
export { hasEnded, type WaitOptions } from "./resources/runs.js";
export type {
  CompletedUpload,
  ReadyUpload,
  UploadFileOptions,
  UploadResumeOptions,
  UploadSource,
} from "./resources/uploads.js";
export type * from "./types.js";
export { VERSION } from "./version.js";
export { ZeroGen };
export default ZeroGen;
