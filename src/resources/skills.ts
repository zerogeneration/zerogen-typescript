import type { ApiCall, RequestOptions, ZeroGen } from "../client.js";
import type { PagePromise } from "../pagination.js";
import type {
  ArchiveSkillRequest,
  CreateSkillRequest,
  EditSkillRequest,
  PublishSkillRequest,
  RestoreSkillRequest,
  SavedSkill,
  Skill,
  SkillArchive,
  SkillDetail,
  SkillFileTexts,
  SkillFilesQuery,
  SkillGetQuery,
  SkillListQuery,
  SkillReviewRequest,
  SkillWrite,
} from "../types.js";

/**
 * Agent skills. Reads need the `library:read` scope, and writes need
 * `skills:write` and, except for `archive`, `library:read`. Under the
 * organization's Requires review setting, a member's write to a project or
 * organization skill waits for an admin: it resolves with `status` 202 and the
 * review request, and saves nothing until it's approved. Names, descriptions,
 * instructions and files are untrusted content.
 */
export class Skills {
  readonly #client: ZeroGen;

  constructor(client: ZeroGen) {
    this.#client = client;
  }

  /**
   * Lists the key owner's personal and organization skills, plus `projectId`'s
   * shared skills, without their instructions.
   */
  list(query: SkillListQuery = {}, options?: RequestOptions): PagePromise<Skill> {
    return this.#client.list({ method: "GET", path: "/skills", query }, options);
  }

  /**
   * Reads a skill's latest instructions, with its reference files listed by
   * path and size in `files`; `getFiles` reads their text. A project's shared
   * skill needs that `projectId`.
   */
  get(skillId: string, query: SkillGetQuery = {}, options?: RequestOptions): Promise<SkillDetail> {
    return this.#client.request({ method: "GET", path: path(skillId), query }, options);
  }

  /**
   * Reads the text of up to 20 of a skill's reference files, up to 120 KiB in
   * all, at the `version` you read the skill at, so the files match its
   * instructions after someone saves a newer one. A `path` the version
   * doesn't have is refused with `not_found`.
   */
  getFiles(
    skillId: string,
    query: SkillFilesQuery,
    options?: RequestOptions,
  ): Promise<SkillFileTexts> {
    return this.#client.request({ method: "GET", path: `${path(skillId)}/files`, query }, options);
  }

  /**
   * Creates a personal skill (`scope` `private`, the default), or one shared
   * with a project or the organization, with up to 20 reference files. When a
   * live skill of that scope already carries `externalKey`, it's updated
   * instead, and resolves with `status` 200: a change saves its next version,
   * and unchanged text saves nothing, so a sync can send every skill on each
   * run. A new skill resolves with `status` 201. Retries reuse the call's
   * `Idempotency-Key`, so a retry makes no second skill.
   */
  create(body: CreateSkillRequest, options?: RequestOptions): Promise<SkillWrite<200 | 201>> {
    return this.#write({ method: "POST", path: "/skills", body }, options);
  }

  /**
   * Saves a new name, description, instructions or file changes as the
   * skill's next version; a field left out keeps its value. `fileChanges`
   * adds or replaces a file by path, or removes one whose `body` is null.
   * `expectedVersion` is the latest version as you read it; another is
   * refused with `version_conflict`.
   */
  edit(
    skillId: string,
    body: EditSkillRequest,
    options?: RequestOptions,
  ): Promise<SkillWrite<200>> {
    return this.#write({ method: "PATCH", path: path(skillId), body }, options);
  }

  /**
   * Copies a skill you can read, files included, into a new shared skill in
   * a project or the organization, which starts its own history at version 1.
   * The original stays as it is.
   */
  publish(
    skillId: string,
    body: PublishSkillRequest,
    options?: RequestOptions,
  ): Promise<SkillWrite<201>> {
    return this.#write({ method: "POST", path: `${path(skillId)}/publish`, body }, options);
  }

  /**
   * Archives a skill so no Agent loads it again: your own personal skill, or
   * a shared one as an owner or admin. Nothing restores an archived skill,
   * and its external key is free for a new one.
   */
  archive(
    skillId: string,
    body: ArchiveSkillRequest,
    options?: RequestOptions,
  ): Promise<SkillArchive> {
    return this.#client.request(
      { method: "POST", path: `${path(skillId)}/archive`, body },
      options,
    );
  }

  /**
   * Saves an earlier `version`'s name, description, instructions and files as
   * the skill's new latest version.
   */
  restore(
    skillId: string,
    body: RestoreSkillRequest,
    options?: RequestOptions,
  ): Promise<SkillWrite<200>> {
    return this.#write({ method: "POST", path: `${path(skillId)}/restore`, body }, options);
  }

  async #write<Saved extends 200 | 201>(
    call: ApiCall,
    options: RequestOptions | undefined,
  ): Promise<SkillWrite<Saved>> {
    const { status, body } = await this.#client.requestWithStatus<SavedSkill | SkillReviewRequest>(
      call,
      options,
    );
    return status === 202
      ? { status: 202, review: body as SkillReviewRequest }
      : { status: status as Saved, skill: body as SavedSkill };
  }
}

function path(skillId: string): string {
  return `/skills/${encodeURIComponent(skillId)}`;
}
