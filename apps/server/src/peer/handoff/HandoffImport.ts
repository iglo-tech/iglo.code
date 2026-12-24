import { ProjectId, type ThreadId, CommandId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
} from "@t3tools/contracts/orchestratorMcp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  getAddProjectInitialQuery,
  getCloneDirectoryPath,
  getCloneDestinationPath,
} from "@t3tools/shared/cloneDestination";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { isSameOrInsideProjectPath, newProjectFolderName } from "@t3tools/shared/path";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { deletePendingAttachment } from "../../assets/AttachmentUpload.ts";
import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { resolveWorktreesDirectory } from "../../worktreesDirectory.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffScratch from "./HandoffScratch.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Projects from "../../project/ProjectService.ts";
import * as Repositories from "../../sourceControl/SourceControlRepositoryService.ts";

export const REMOTE_CLONE_FAILED_PREFIX = "Could not clone the repository on this machine.";
export const UPLOAD_OWNER_REFUSAL = "Only the caller that prepared a pending upload can import it.";

interface Destination {
  readonly projectId: ProjectId;
  readonly workspace?: (
    threadId: ThreadId,
  ) => Effect.Effect<ThreadImportService.ImportedWorkspace, OrchestratorMcpFailure>;
}

type Provision = NonNullable<OrchestratorMcpThreadImportInput["provisionProject"]>;

const safeSubdirectory = (value: string) =>
  !/[\\\p{Cc}]/u.test(value) &&
  value.split("/").every((part) => !/^([a-z]:|[. ]*$|\.git[ .]*$)/i.test(part));

/** A move spends its pending upload once, only when creating the destination thread. */
export class HandoffImport extends Context.Service<
  HandoffImport,
  {
    readonly destination: <A, R>(
      input: OrchestratorMcpThreadImportInput,
      uploadOwner: string,
      fenced: boolean,
      use: (destination: Destination) => Effect.Effect<A, OrchestratorMcpFailure, R>,
    ) => Effect.Effect<A, OrchestratorMcpFailure, ManagedProjectFolders.ManagedProjectFolders | R>;
    readonly applyBundle: (input: {
      readonly projectId: ProjectId;
      readonly repoRoot: string;
      readonly handoffId: string;
      readonly uploadOwner: string;
      readonly fenced: boolean;
      readonly bundle: NonNullable<OrchestratorMcpThreadImportInput["bundle"]>;
      readonly subagentBranches?: OrchestratorMcpThreadImportInput["subagentBranches"];
    }) => Effect.Effect<ThreadImportService.ImportedWorkspace, OrchestratorMcpFailure>;
  }
>()("t3/peer/handoff/HandoffImport") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* HandoffGit.HandoffGit;
  const projects = yield* Projects.ProjectService;
  const threads = yield* Threads.ThreadManagementService;
  const repositories = yield* Repositories.SourceControlRepositoryService;
  const crypto = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const provisioning = yield* KeyedLock.make<string>();
  const uploadOwners = yield* PendingUploadOwners.PendingUploadOwners;

  const pendingUpload = Effect.fn("HandoffImport.pendingUpload")(function* (
    attachmentId: string,
    uploadOwner: string,
  ) {
    if (parseThreadSegmentFromAttachmentId(attachmentId) !== "pending") {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The file must be a pending upload from attachment_prepare_upload.",
      });
    }
    if (!uploadOwners.owns(attachmentId, uploadOwner)) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: UPLOAD_OWNER_REFUSAL,
      });
    }
    const bundlePath = resolveAttachmentPathById({
      attachmentsDir: config.attachmentsDir,
      attachmentId,
    });
    if (bundlePath === null) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The upload was not found. Upload it again.",
      });
    }
    const cleanupPendingUpload = deletePendingAttachment(attachmentId).pipe(
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.ignore,
      Effect.andThen(uploadOwners.forget(attachmentId)),
    );
    return { bundlePath, cleanupPendingUpload };
  });

  const existingDestination = Effect.fn("HandoffImport.existingDestination")(function* (
    input: OrchestratorMcpThreadImportInput,
    uploadOwner: string,
  ) {
    const { scratch } = input;
    if (scratch === undefined) {
      if (input.projectId === undefined)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A move needs a project or a No project folder.",
        });
      return { projectId: input.projectId };
    }
    if (
      input.projectId !== undefined ||
      input.bundle !== undefined ||
      input.worktreePath !== undefined ||
      input.branch !== undefined ||
      input.subagentBranches !== undefined
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "A No project move picks its own folder and cannot include a Git checkout.",
      });
    }
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const unavailable = (error: ManagedProjectFolders.ScratchError) =>
      new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    const { projectId } = yield* folders.ensureScratchProject.pipe(Effect.mapError(unavailable));
    const workspace = Effect.fn("HandoffImport.applyScratch")(function* (threadId: ThreadId) {
      const { bundlePath, cleanupPendingUpload } = yield* pendingUpload(scratch, uploadOwner);
      return yield* Effect.gen(function* () {
        const folder = yield* folders
          .folderForThread({ projectId, threadId, text: input.title })
          .pipe(Effect.mapError(unavailable));
        if (Option.isNone(folder))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Could not create a No project folder.",
          });
        const undo = fileSystem.remove(folder.value, { recursive: true }).pipe(Effect.ignore);
        yield* HandoffScratch.unpack(bundlePath, folder.value).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.onError(() => undo),
        );
        return {
          worktreePath: folder.value,
          branch: null,
          undo,
          commit: cleanupPendingUpload,
        } satisfies ThreadImportService.ImportedWorkspace;
      }).pipe(Effect.tapError(() => cleanupPendingUpload));
    });
    return { projectId, workspace };
  });

  const reserveDirectory = Effect.fn("HandoffImport.reserveDirectory")(function* (
    provision: Provision,
    remoteUrl: string | undefined,
  ) {
    const current = yield* settings.getSettings;
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const base =
      !remoteUrl && !current.addProjectBaseDirectory.trim()
        ? folders.namedProjectsRoot
        : getAddProjectInitialQuery(current.addProjectBaseDirectory);
    const folder =
      (remoteUrl && getCloneDirectoryPath(remoteUrl, current.ghqCloneLayout)) ||
      newProjectFolderName(provision.title);
    if (!safeSubdirectory(folder))
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Invalid project folder name.",
      });
    const preferred = path.resolve(
      expandHomePath(getCloneDestinationPath(base, folder), yield* HostProcess.HomeDirectory),
    );
    yield* fileSystem.makeDirectory(path.dirname(preferred), { recursive: true });
    for (let n = 1; n <= 100; n++) {
      const candidate = n === 1 ? preferred : `${preferred}-${n}`;
      // getByWorkspaceRoot needs an existing directory. Exclusive mkdir also rejects dangling links.
      const claimed = yield* fileSystem.makeDirectory(candidate).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => Effect.succeed(false),
        ),
      );
      if (!claimed) continue;
      const release = fileSystem.remove(candidate).pipe(Effect.ignore);
      const owner = yield* projects
        .getByWorkspaceRoot(candidate)
        .pipe(Effect.onError(() => release));
      if (Option.isNone(owner)) return candidate;
      yield* release;
    }
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Could not find a free folder for this project.",
    });
  });

  const prepareProject = Effect.fn("HandoffImport.prepareProject")(function* (
    provision: Provision,
    remoteUrl: string | undefined,
    handoffId: string,
    bundle: NonNullable<OrchestratorMcpThreadImportInput["bundle"]>,
    bundlePath: string,
  ) {
    if (provision.canonicalKey) {
      // listPage resolves cold repository identities just as it does for project_list.
      let match: ProjectId | undefined;
      let cursor: number | null = 0;
      while (cursor !== null) {
        const page: Effect.Success<ReturnType<typeof projects.listPage>> = yield* projects
          .listPage({ cursor, limit: 100 })
          .pipe(Effect.interruptible);
        for (const { id, repositoryIdentity } of page.projects) {
          if (
            !repositoryIdentity ||
            repositoryGroupingKeyOf(repositoryIdentity) !== provision.canonicalKey
          )
            continue;
          if (match)
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Several projects here have this repository; choose one.",
            });
          match = id;
        }
        cursor = page.nextCursor;
      }
      if (match) return { projectId: match, undo: Effect.void };
    }
    const projectId = ProjectId.make(yield* random.uuidV4());
    const destinationPath = yield* reserveDirectory(provision, remoteUrl);
    const remove = fileSystem.remove(destinationPath, { recursive: true }).pipe(Effect.ignore);
    const undo = projects
      .delete({
        projectId,
        commandId: CommandId.make(`handoff-undo:${projectId}`),
        force: false,
      })
      .pipe(Effect.andThen(remove), Effect.ignore);
    return yield* Effect.gen(function* () {
      const seed = git
        .seedFromBundle({
          ...bundle,
          destinationPath,
          bundlePath,
          handoffId,
          remoteUrl,
        })
        .pipe(Effect.interruptible);
      if (remoteUrl === undefined) yield* seed;
      else {
        const clone = yield* Effect.result(
          repositories
            .cloneRepository({ remoteUrl, destinationPath }, { timeoutMs: null })
            .pipe(Effect.interruptible),
        );
        if (clone._tag === "Failure") {
          yield* repositories.discardClone(destinationPath).pipe(Effect.ignore);
          if (!(yield* git.isSelfContainedBundle(bundlePath)))
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: clone.failure.detail
                ? `${REMOTE_CLONE_FAILED_PREFIX} ${clone.failure.detail}`
                : REMOTE_CLONE_FAILED_PREFIX,
            });
          yield* seed;
        }
      }
      let workspaceRoot = destinationPath;
      if (provision.subdirectory) {
        const sub = path.join(destinationPath, ...provision.subdirectory.split("/"));
        const inside = yield* Effect.gen(function* () {
          return (
            (yield* fileSystem.stat(sub)).type === "Directory" &&
            isSameOrInsideProjectPath(
              yield* fileSystem.realPath(destinationPath),
              yield* fileSystem.realPath(sub),
            )
          );
        }).pipe(Effect.orElseSucceed(() => false));
        if (inside) workspaceRoot = sub;
      }
      yield* projects.create({
        commandId: CommandId.make(`handoff-create:${projectId}`),
        projectId,
        title: provision.title,
        workspaceRoot,
      });
      return { projectId, undo };
    }).pipe(Effect.onError(() => remove));
  });

  const destination: HandoffImport["Service"]["destination"] = Effect.fn(
    "HandoffImport.destination",
  )(function* <A, R>(
    input: OrchestratorMcpThreadImportInput,
    uploadOwner: string,
    fenced: boolean,
    use: (destination: Destination) => Effect.Effect<A, OrchestratorMcpFailure, R>,
  ) {
    const { provisionProject: provision, bundle } = input;
    if (!provision) return yield* use(yield* existingDestination(input, uploadOwner));
    if (fenced)
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Creating a project on this machine requires a full-access link.",
      });
    if (
      !bundle ||
      input.projectId !== undefined ||
      input.scratch !== undefined ||
      input.worktreePath !== undefined
    )
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "Provisioning requires a bundle and cannot specify a project, scratch folder or worktree.",
      });
    const remoteUrl = provision.remoteUrl && HandoffGit.handoffRemoteUrl(provision.remoteUrl);
    if (
      (provision.remoteUrl !== undefined && !remoteUrl) ||
      (provision.subdirectory !== undefined && !safeSubdirectory(provision.subdirectory))
    )
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Invalid repository URL or project subdirectory.",
      });
    const threadId = yield* ThreadImportService.importedThreadId(crypto, input.source);
    // Keep retries and other moves out until the import owns its project or rollback has finished.
    return yield* provisioning.withLock(
      provision.canonicalKey ?? threadId,
      Effect.gen(function* () {
        const existing = yield* threads.getThreadShell(threadId).pipe(
          Effect.mapError(
            () =>
              // oxlint-disable-next-line t3code/require-error-cause -- The MCP wire failure has no cause field.
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Could not check the imported thread.",
              }),
          ),
        );
        if (existing) return yield* use({ projectId: existing.projectId });
        const { bundlePath, cleanupPendingUpload } = yield* pendingUpload(
          bundle.attachmentId,
          uploadOwner,
        );
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            // Keep registration and rollback paired even when the request is interrupted during Git I/O.
            const prepared = yield* prepareProject(
              provision,
              remoteUrl,
              input.source.handoffId,
              bundle,
              bundlePath,
            ).pipe(
              Effect.mapError((error) =>
                error._tag === "OrchestratorMcpFailure"
                  ? error
                  : new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message:
                        error._tag === "HandoffGitStepError"
                          ? error.message
                          : "Could not create the project on this machine.",
                    }),
              ),
              Effect.onError(() => cleanupPendingUpload),
            );
            return yield* restore(use({ projectId: prepared.projectId })).pipe(
              Effect.onError(() =>
                threads.getThreadShell(threadId).pipe(
                  Effect.flatMap((written) => (written === null ? prepared.undo : Effect.void)),
                  Effect.ignore,
                ),
              ),
            );
          }),
        );
      }),
    );
  });

  const applyBundle: HandoffImport["Service"]["applyBundle"] = Effect.fn(
    "HandoffImport.applyBundle",
  )(function* (input) {
    const { bundlePath, cleanupPendingUpload } = yield* pendingUpload(
      input.bundle.attachmentId,
      input.uploadOwner,
    );
    return yield* Effect.gen(function* () {
      const currentSettings = yield* settings.getSettings.pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- MCP wire failure with no cause field; the settings read error is not shown to the agent
            new OrchestratorMcpFailure({
              // Known pre-import failure: let the source thread fail cleanly instead of retrying forever.
              code: "invalid_request",
              message: "Could not read server settings for this project. Try moving again.",
            }),
        ),
      );
      const worktreesSetting = currentSettings.worktreesDirectory;
      const submodules = resolveProjectSettings(currentSettings, input.projectId).settings
        .worktreeSubmodules;
      const parent = resolveWorktreesDirectory(
        worktreesSetting,
        config.worktreesDir,
        path,
        yield* HostProcess.HomeDirectory,
      );
      if (parent === null) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "This environment's worktree location is not usable. Fix it in Settings → Storage.",
        });
      }
      // Thread worktree paths are stored trimmed, so the folder must not end in whitespace the branch
      // keeps. A branch like "\u00a0.\u00a0" trims to ".", which would name the parent itself.
      const trimmed = (input.bundle.branch ?? "").replace(/\//g, "-").trim();
      const name = trimmed === "" || trimmed === "." ? `handoff-${input.handoffId}` : trimmed;
      const preferred = path.join(parent, path.basename(input.repoRoot), name);
      // An earlier move of the same branch may still have its checkout there.
      const worktreePath = (yield* fileSystem
        .exists(preferred)
        .pipe(Effect.orElseSucceed(() => true)))
        ? `${preferred}-${input.handoffId.slice(0, 8)}`
        : preferred;
      const applied = yield* git
        .apply({
          repoRoot: input.repoRoot,
          worktreePath,
          handoffId: input.handoffId,
          bundlePath,
          branch: input.bundle.branch,
          tip: input.bundle.tip,
          snapshot: input.bundle.snapshot,
          submodules,
          fenced: input.fenced,
          extras: input.subagentBranches,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                // Git setup failures occur before the imported thread is written.
                code: "invalid_request",
                message: error.message,
              }),
          ),
        );
      return {
        worktreePath,
        branch: applied.branch,
        undo: applied.undo,
        commit: cleanupPendingUpload,
      } satisfies ThreadImportService.ImportedWorkspace;
    }).pipe(Effect.tapError(() => cleanupPendingUpload));
  });

  return HandoffImport.of({ applyBundle, destination });
});

export const layer = Layer.effect(HandoffImport, make).pipe(
  Layer.provide(PendingUploadOwners.layer),
);
