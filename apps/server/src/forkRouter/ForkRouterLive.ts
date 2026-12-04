// @effect-diagnostics nodeBuiltinImport:off - a UUID for router ids.
import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  ForkRouterError,
  isListedThreadLineage,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as AgentRoles from "../agentRoles/AgentRoles.ts";
import { agentRoleScopeAllows } from "../agentRoles/agentRoleFile.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { ForkRouter, type ForkRouterLedgerEntry, make } from "./ForkRouter.ts";
import { makeLedger } from "./forkRouterLedger.ts";

const LEDGER_FILE_NAME = "fork-router-ledger.jsonl";
const RECENT_MESSAGES = 2;
const TITLE_SEED_CHARS = 80;

const routerError = (message: string) => new ForkRouterError({ message });
const describe = (error: unknown) =>
  error instanceof Error && error.message.trim() !== "" ? error.message : String(error);

const titleSeed = (text: string) => {
  const line = text.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  return line.length <= TITLE_SEED_CHARS ? line : `${line.slice(0, TITLE_SEED_CHARS - 3)}...`;
};

const makeLive = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const roles = yield* AgentRoles.AgentRoles;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const threadSearch = yield* ThreadSearch.ThreadSearch;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const homeDirectory = yield* HostProcess.HomeDirectory;

  const ledgerPath = path.join(config.stateDir, LEDGER_FILE_NAME);
  const ledger = yield* makeLedger(ledgerPath);
  const appendLedger = (entry: ForkRouterLedgerEntry) =>
    ledger
      .append(entry)
      .pipe(
        Effect.mapError((error) => routerError(`Couldn't record the route: ${describe(error)}`)),
      );

  const settings = settingsService.getSettings.pipe(
    Effect.mapError(() => routerError("Couldn't read iglo.code's settings.")),
  );

  const listProjects = projects.list().pipe(
    Effect.map((rows) => rows.filter((row) => row.archivedAt === null)),
    Effect.mapError(() => routerError("Couldn't read the projects.")),
  );

  const loadRoles = Effect.gen(function* () {
    const listed = yield* roles.list.pipe(Effect.mapError((error) => routerError(error.message)));
    const rows = yield* listProjects;
    return listed.roles.map((role) => ({
      name: role.name,
      description: role.description,
      projects: rows
        .filter((row) =>
          agentRoleScopeAllows(
            role.scope,
            { id: row.projectId, workspaceRoot: row.workspaceRoot },
            homeDirectory,
          ),
        )
        .map((row) => ({ id: row.projectId, title: row.title })),
    }));
  });

  const projectTitles = listProjects.pipe(
    Effect.map((rows) => new Map(rows.map((row) => [row.projectId as string, row.title]))),
  );

  const threadShell = (threadId: ThreadId) =>
    threads
      .getThreadShell(threadId)
      .pipe(
        Effect.mapError((error) =>
          routerError(`Couldn't read thread ${threadId}: ${describe(error)}`),
        ),
      );

  const modelFor = Effect.fn("ForkRouterLive.modelFor")(function* (
    role: string,
    projectId: ProjectId,
  ) {
    const current = yield* settings;
    const resolved = resolveProjectSettings(current, projectId).settings;
    if (resolved.defaultModelSelection !== null) return resolved.defaultModelSelection;
    // Without a default, a new topic follows the role's newest topic here.
    const listed = yield* threads
      .listProjectThreads({ projectId, includeSubagents: false })
      .pipe(Effect.orElseSucceed(() => []));
    const sibling = listed
      .filter((thread) => thread.agentRole === role)
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
      )[0];
    const shell = sibling === undefined ? null : yield* threadShell(sibling.id);
    return shell?.modelSelection ?? current.textGenerationModelSelection;
  });

  return make({
    roles: loadRoles,
    topics: Effect.gen(function* () {
      const titles = yield* projectTitles;
      const listed = yield* threads
        .listProjectThreads({ includeSubagents: false })
        .pipe(Effect.mapError((error) => routerError(error.message)));
      return listed.flatMap((thread) =>
        thread.agentRole == null || !isListedThreadLineage(thread.lineage)
          ? []
          : [
              {
                threadId: thread.id,
                role: thread.agentRole,
                projectId: thread.projectId,
                projectTitle: titles.get(thread.projectId) ?? "",
                title: thread.title,
                updatedAtMs: DateTime.toEpochMillis(thread.updatedAt),
              },
            ],
      );
    }),
    recentMessages: (threadId) =>
      threads
        .getThreadRecords(threadId, ["messages"], {
          messageRoles: ["user", "assistant"],
          recentMessageLimit: RECENT_MESSAGES,
        })
        .pipe(
          Effect.map((records) =>
            records.messages
              .toSorted(
                (left, right) =>
                  DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
              )
              .flatMap((message) =>
                message.role === "system" || message.text.trim() === ""
                  ? []
                  : [{ role: message.role, text: message.text }],
              ),
          ),
          Effect.orElseSucceed(() => []),
        ),
    threadInfo: Effect.fn("ForkRouterLive.threadInfo")(function* (threadId) {
      const shell = yield* threadShell(threadId);
      if (shell === null) return null;
      const titles = yield* projectTitles;
      return {
        threadId: shell.id,
        projectId: shell.projectId,
        projectTitle: titles.get(shell.projectId) ?? "",
        title: shell.title,
        role: shell.agentRole ?? null,
        archived: shell.archivedAt !== null,
      };
    }),
    generate: Effect.fn("ForkRouterLive.generate")(function* (prompt) {
      const current = yield* settings;
      // Providers run in a working directory; routing must not read a checkout.
      const cwd = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "iglo-router-" })
        .pipe(Effect.mapError((error) => routerError(describe(error))));
      const generated = yield* textGeneration
        .generateTranscriptionPostProcessing({
          cwd,
          prompt,
          modelSelection: current.textGenerationModelSelection,
        })
        .pipe(Effect.mapError((error) => routerError(error.detail ?? error.message)));
      return generated.transcription;
    }, Effect.scoped),
    searchMessages: (word) =>
      threadSearch.search({ query: word, limit: 50 }).pipe(
        Effect.map((result) => result.matches.map((match) => match.threadId)),
        Effect.orElseSucceed(() => []),
      ),
    threshold: settings.pipe(
      Effect.map((current) => current.forkRouterConfidenceThreshold),
      Effect.orElseSucceed(() => 0.7),
    ),
    sendToThread: (input) =>
      threads
        .sendToThread({
          projectId: input.projectId,
          commandId: CommandId.make(`command:router:send:${input.messageId}`),
          threadId: input.threadId,
          messageId: input.messageId,
          text: input.text,
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(
          Effect.asVoid,
          Effect.mapError((error) => routerError(`Couldn't send: ${describe(error)}`)),
        ),
    createTopic: Effect.fn("ForkRouterLive.createTopic")(function* (input) {
      const current = yield* settings;
      const resolved = resolveProjectSettings(current, input.projectId).settings;
      const seed = titleSeed(input.text);
      yield* threads
        .dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:router:create:${input.threadId}`),
          threadId: input.threadId,
          projectId: input.projectId,
          title: "New thread",
          modelSelection: yield* modelFor(input.role, input.projectId),
          runtimeMode: resolved.defaultRuntimeMode,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          branch: null,
          worktreePath: null,
          agentRole: input.role,
          initialMessage: {
            messageId: input.messageId,
            text: input.text,
            attachments: [],
            ...(seed === "" ? {} : { titleSeed: seed }),
          },
        })
        .pipe(
          Effect.mapError((error) => routerError(`Couldn't start the topic: ${describe(error)}`)),
        );
    }),
    userMessage: (threadId, messageId) =>
      threads.getMessagesById(threadId, [messageId]).pipe(
        Effect.map((messages) => {
          const message = messages.get(messageId);
          return message === undefined || message.role !== "user"
            ? null
            : { text: message.text, attachments: message.attachments.length };
        }),
        Effect.mapError((error) => routerError(describe(error))),
      ),
    threadsCreated: Effect.fn("ForkRouterLive.threadsCreated")(
      function* ({ sinceMs, untilMs }) {
        const active = yield* threads.getShellSnapshot({ location: "active" });
        const archived = yield* threads.getShellSnapshot({ location: "archive" });
        const seen = new Set<string>();
        return [
          ...active.threads,
          ...active.archivedThreads,
          ...archived.threads,
          ...archived.archivedThreads,
        ].flatMap((shell) => {
          const createdAtMs = DateTime.toEpochMillis(shell.createdAt);
          if (
            seen.has(shell.id) ||
            !isListedThreadLineage(shell.lineage) ||
            (sinceMs !== null && createdAtMs < sinceMs) ||
            createdAtMs > untilMs
          ) {
            return [];
          }
          seen.add(shell.id);
          return [
            {
              id: shell.id,
              role: shell.agentRole ?? null,
              createdBy: shell.createdBy,
              creationSource: shell.creationSource,
              createdAtMs,
            },
          ];
        });
      },
      Effect.mapError((error) => routerError(`Couldn't list threads: ${describe(error)}`)),
    ),
    appendLedger,
    readLedger: ledger.read.pipe(
      Effect.mapError((error) =>
        routerError(`Couldn't read the router ledger: ${describe(error)}`),
      ),
    ),
    randomId: Effect.sync(() => NodeCrypto.randomUUID()),
  });
});

export const layer = Layer.effect(ForkRouter, Effect.map(makeLive, ForkRouter.of));
