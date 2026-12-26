// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Ardia callbacks run outside the Effect runtime.
import {
  BrowserProfile,
  BrowserProfileId,
  BUILT_IN_BROWSER_PROFILES,
  DEFAULT_BROWSER_PROFILE_ID,
  findBrowserProfile,
  isBuiltInBrowserProfileId,
  resolveBrowserProfiles,
} from "@t3tools/contracts/browserProfile";
import {
  DEFAULT_BROWSER_RECORDING_FRAME_RATE,
  FILL_PREVIEW_VIEWPORT,
  type PreviewReportProfilesInput,
  type PreviewReportStatusInput,
  PreviewViewportSetting as PreviewViewportSettingSchema,
  PreviewClearProfileError,
  PreviewProfileError,
  type PreviewEvent,
  type PreviewSessionSnapshot,
  type PreviewViewportSetting,
  truncatePreviewTitle,
} from "@t3tools/contracts/preview";
import {
  PREVIEW_AUTOMATION_SERVER_OPERATIONS,
  type PreviewAutomationNavigateInput,
  type PreviewAutomationOpenInput,
  type PreviewAutomationRequest,
  type PreviewAutomationResizeInput,
  type PreviewAutomationSetColorSchemeInput,
  type PreviewAutomationStatus,
  SERVER_BROWSER_AUTOMATION_CLIENT_ID,
} from "@t3tools/contracts/previewAutomation";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { normalizePreviewUrl } from "@t3tools/shared/preview";
import { resolvePreviewViewport } from "@t3tools/shared/previewViewport";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { PENDING_ATTACHMENT_THREAD_SEGMENT } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { resolveRootCliCommand } from "../cli/invocation.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as PreviewManager from "./Manager.ts";
import * as ServerBrowserPage from "./ServerBrowserPage.ts";
import * as PreviewBrowserHost from "./PreviewBrowserHost.ts";
import { BrowserControlInterrupted, SessionControl } from "./SessionControl.ts";
const SERVER_HOST_CLIENT_ID = SERVER_BROWSER_AUTOMATION_CLIENT_ID;
// Each client's report is capped, but the saved catalog is their union, so it has no cap.
const SavedProfilesJson = Schema.fromJsonString(
  Schema.Struct({ profiles: Schema.Array(BrowserProfile), defaultProfileId: BrowserProfileId }),
);
const decodeSavedProfiles = Schema.decodeUnknownEffect(SavedProfilesJson);
const encodeSavedProfiles = Schema.encodeSync(SavedProfilesJson);
const HOST_RECONNECT_DELAY = "1 second";
const decodeViewportSetting = Schema.decodeUnknownSync(PreviewViewportSettingSchema);
export class ServerBrowserTabNotFoundError extends Schema.TaggedError<ServerBrowserTabNotFoundError>()(
  "ServerBrowserTabNotFoundError",
  { threadId: Schema.String, tabId: Schema.String },
) {
  override get message(): string {
    return "The server preview tab does not exist.";
  }
}

const isGone = Schema.is(ArdiaGone);
const isTabNotFound = Schema.is(ServerBrowserTabNotFoundError);
const isHostSetupError = Schema.is(
  Schema.Union([
    PreviewBrowserHost.PreviewBrowserSandboxError,
    PreviewBrowserHost.PreviewBrowserLibrariesError,
    PreviewBrowserHost.PreviewBrowserRootError,
    PreviewBrowserHost.PreviewBrowserDisplayError,
  ]),
);

export class ServerBrowserLaunchError extends Schema.TaggedError<ServerBrowserLaunchError>()(
  "ServerBrowserLaunchError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The server preview browser could not start.";
  }
}

export type ServerBrowserViewerOutput =
  | {
      readonly _tag: "frame";
      readonly data: Uint8Array;
      readonly ack: Effect.Effect<void>;
    }
  | { readonly _tag: "viewport"; readonly width: number; readonly height: number }
  | {
      readonly _tag: "control";
      readonly canOperate: boolean;
      readonly controller: "agent" | "you" | "another-viewer" | "unclaimed";
      readonly generation: number;
      readonly dialog: {
        readonly dialogId: string;
        readonly type: string;
        readonly message: string;
        readonly defaultValue: string;
        readonly authChallengeId?: string;
      } | null;
    }
  | {
      readonly _tag: "probe";
      readonly x: number;
      readonly y: number;
      readonly editable: boolean;
    }
  | { readonly _tag: "clipboard"; readonly text: string }
  | {
      readonly _tag: "pointer";
      readonly phase: "move" | "click";
      readonly x: number;
      readonly y: number;
      readonly sequence: number;
    }
  | {
      readonly _tag: "fileChooser";
      readonly id: string;
      readonly multiple: boolean;
      readonly accept: string;
    }
  | { readonly _tag: "fileChooserClosed"; readonly id: string }
  | {
      readonly _tag: "selectMenu";
      readonly id: string;
      readonly options: ReadonlyArray<{ readonly label: string; readonly disabled: boolean }>;
      readonly selectedIndex: number;
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
    }
  | { readonly _tag: "selectMenuClosed"; readonly id: string }
  | { readonly _tag: "popup"; readonly tabId: string }
  | {
      readonly _tag: "download";
      readonly id: string;
      readonly fileName: string;
      readonly sizeBytes: number;
    }
  | { readonly _tag: "gone" }
  | { readonly _tag: "reconnect" };

export interface ServerBrowserViewer {
  readonly output: Queue.Dequeue<ServerBrowserViewerOutput>;
  readonly input: (message: unknown) => Effect.Effect<void>;
  readonly setPaused: (paused: boolean) => Effect.Effect<void>;
  /** Changes the frame size cap without detaching, so control stays with this viewer. */
  readonly setFrameCap: (maxWidth: number, maxHeight: number) => Effect.Effect<void>;
}

export type ProfileReporter = (input: PreviewReportProfilesInput) => Effect.Effect<void>;

export class ServerBrowser extends Context.Service<
  ServerBrowser,
  {
    readonly controlOffHost?: Effect.Effect<string | null>;
    readonly attachViewer: (input: {
      readonly threadId: string;
      readonly tabId: string;
      readonly maxWidth: number;
      readonly maxHeight: number;
      readonly quality: number;
      readonly canOperate: boolean;
      readonly paused?: boolean;
    }) => Effect.Effect<
      ServerBrowserViewer,
      ServerBrowserTabNotFoundError | ServerBrowserLaunchError,
      Scope.Scope
    >;

    readonly answerFileChooser: (input: {
      readonly threadId: string;
      readonly tabId: string;
      readonly chooserId: string;
      readonly files: ReadonlyArray<{
        readonly name: string;
        readonly mimeType: string;
        readonly buffer: Buffer;
      }>;
    }) => Effect.Effect<boolean>;
    readonly openDownload: (input: {
      readonly threadId: string;
      readonly tabId: string;
      readonly downloadId: string;
    }) => Effect.Effect<Option.Option<{ readonly path: string; readonly fileName: string }>>;

    readonly clearProfile: (profileId: string) => Effect.Effect<void, PreviewClearProfileError>;

    readonly profileReporter: Effect.Effect<ProfileReporter, never, Scope.Scope>;
  }
>()("t3/preview/ServerBrowser") {}
/** Read-only operations remain available during human control; evaluate requires control because scripts can mutate the page. */
const READ_OPERATIONS: ReadonlySet<PreviewAutomationRequest["operation"]> = new Set([
  "status",
  "snapshot",
  "waitFor",
]);

const AGENT_TAB_LIMIT = 8;
// A pending navigation holds renderer reads, so status polls give up and report it as loading.
const STATUS_REFRESH_MS = 1500;
const SERVER_TAB_LIMIT = 32;
const BLOCKED_POPUP_LIMIT = 5;
const POPUP_READY_CHECKS = 15;
const POPUP_CHECK_MS = 5000;
const AGENT_TAB_IDLE_MS = 30 * 60 * 1000;
const IDLE_SWEEP_INTERVAL = "1 minute";
const tabKey = (threadId: string, tabId: string) => `${threadId}\u0000${tabId}`;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;

const num = (value: unknown, fallback = 0) =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const modifiersOf = (message: Record<string, unknown>) => {
  const value = num(message.modifiers);
  return Number.isInteger(value) && value >= 0 && value < 16 ? value : 0;
};
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import { McpSessionRegistry } from "../mcp/McpSessionRegistry.ts";
import { ArdiaGone, ArdiaHost, delay, isControlOff } from "./ArdiaCli.ts";
import { ArdiaPage } from "./ServerBrowserPage.ts";
import { ArdiaStream } from "./ArdiaStream.ts";

interface Viewer {
  id: string;
  canOperate: boolean;
  paused: boolean;
  push: (message: ServerBrowserViewerOutput) => void;
}
interface ServerTab {
  threadId: ThreadId;
  tabId: PreviewSessionSnapshot["tabId"];
  profileId: string;
  page: ArdiaPage;
  control: SessionControl;
  viewers: Set<Viewer>;
  stream: ArdiaStream;
  createdAt: number;
  usedAt: number;
  setting: PreviewViewportSetting;
  size: { width: number; height: number };
  url: string;
  title: string;
  loading: boolean;
  dialog: Extract<ServerBrowserViewerOutput, { _tag: "control" }>["dialog"];
  lastReport?: PreviewReportStatusInput;
  openerTabId: PreviewSessionSnapshot["openerTabId"];
  /** Popups the page asked for that never became tabs, until an action reports them. */
  blockedPopups: string[];
}
const isPopup = (tab: ServerTab) => tab.page.target.tabId === null;
const isVisible = (tab: ServerTab) => tab.viewers.size > 0;
const broadcastControl = (tab: ServerTab) => {
  for (const viewer of tab.viewers) {
    const owner = tab.control.controller;
    viewer.push({
      _tag: "control",
      generation: tab.control.generation,
      canOperate: viewer.canOperate,
      dialog: tab.dialog,
      controller:
        owner === viewer.id
          ? "you"
          : owner !== null
            ? "another-viewer"
            : tab.control.agentId
              ? "agent"
              : "unclaimed",
    });
  }
};
const createdProfile = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));
const pageHistory = Schema.decodeUnknownSync(
  Schema.Struct({ currentIndex: Schema.Int, entries: Schema.Array(Schema.Unknown) }),
);
const resize = async (tab: ServerTab, size: ServerTab["size"]) => {
  await tab.page.resize(size);
  tab.size = size;
  for (const viewer of tab.viewers) viewer.push({ _tag: "viewport", ...size });
};
const applySetting = async (tab: ServerTab, setting: PreviewViewportSetting) => {
  await resize(
    tab,
    setting._tag === "fill"
      ? { width: 1280, height: 800 }
      : { width: setting.width, height: setting.height },
  );
  tab.setting = setting;
};
const applyRendering = async (tab: ServerTab, snapshot: PreviewSessionSnapshot) => {
  if (snapshot.colorScheme)
    await tab.page.send("Emulation.setEmulatedMedia", {
      features:
        snapshot.colorScheme === "system"
          ? []
          : [{ name: "prefers-color-scheme", value: snapshot.colorScheme }],
    });
  if (snapshot.zoomFactor)
    await tab.page.send("Emulation.setPageScaleFactor", { pageScaleFactor: snapshot.zoomFactor });
};
const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const manager = yield* PreviewManager.PreviewManager;
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  // sudo resets the environment, so the command has to name this server's home.
  const setupCommand = yield* resolveRootCliCommand(PreviewBrowserHost.SETUP_SUBCOMMAND, [
    "--base-dir",
    config.baseDir,
  ]);
  const tabs = new Map<string, ServerTab>();
  const pendingTabs = new Map<
    string,
    { readonly agentId: string | null; promise?: Promise<ServerTab>; cancel?: () => void }
  >();

  const closingTabs = new Set<string>();
  let hostConnectionId: string | null = null;
  const reportLiveTabs = () => {
    const connectionId = hostConnectionId;
    if (connectionId === null) return;
    runFork(
      environment.getEnvironmentId.pipe(
        Effect.flatMap((environmentId) =>
          broker.focusHost({
            clientId: SERVER_HOST_CLIENT_ID,
            environmentId,
            connectionId,
            focused: true,
            liveTabs: [...tabs.values()].map((tab) => ({
              threadId: tab.threadId,
              tabId: tab.tabId,
              visible: tab.viewers.size > 0,
            })),
          }),
        ),
      ),
    );
  };
  const latestOwnTab = (threadId: string, agentSessionId: string) =>
    [...tabs.values()]
      .filter((tab) => tab.threadId === threadId && tab.control.agentId === agentSessionId)
      .sort((left, right) => right.createdAt - left.createdAt)[0];

  const latestThreadTab = (threadId: string, agentSessionId?: string) => {
    const threadTabs = [...tabs.values()].filter((tab) => tab.threadId === threadId);
    return (
      threadTabs
        .filter((tab) => tab.control.agentId === agentSessionId)
        .sort((left, right) => right.createdAt - left.createdAt)[0] ??
      threadTabs.sort(
        (left, right) =>
          Number(isVisible(right)) - Number(isVisible(left)) || right.usedAt - left.usedAt,
      )[0]
    );
  };

  const tabOwner = (tab: ServerTab) =>
    tab.control.controller !== null
      ? ("human" as const)
      : tab.control.agentId !== null
        ? ("agent" as const)
        : ("unclaimed" as const);

  const resolveReportedProfiles = (input: PreviewReportProfilesInput) => {
    const profiles = resolveBrowserProfiles(input.profiles);
    return {
      profiles,
      defaultProfileId:
        findBrowserProfile(profiles, input.defaultProfileId)?.id ?? DEFAULT_BROWSER_PROFILE_ID,
    };
  };

  // Clients report profiles only when they connect, so the catalog at the last report is
  // kept on disk for agents and scheduled tasks that open a profile after a restart.
  const savedProfilesPath = NodePath.join(
    config.stateDir,
    "server-browser",
    "reported-profiles.json",
  );
  const fileServices = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const saveProfilesLock = yield* Semaphore.make(1);
  let savedProfiles = yield* (yield* FileSystem.FileSystem).readFileString(savedProfilesPath).pipe(
    Effect.tapError((cause) =>
      cause.reason._tag === "NotFound"
        ? Effect.void
        : Effect.logWarning("failed to read saved browser profiles", {
            path: savedProfilesPath,
            cause,
          }),
    ),
    Effect.orElseSucceed(() => ""),
  );
  const reportsByClient = new Map<number, PreviewReportProfilesInput>();
  let nextClient = 0;
  let reportedProfiles: {
    readonly profiles: ReadonlyArray<BrowserProfile>;
    readonly defaultProfileId: string;
  } | null = yield* decodeSavedProfiles(savedProfiles).pipe(
    Effect.map(resolveReportedProfiles),
    Effect.tapError((cause) =>
      savedProfiles === ""
        ? Effect.void
        : Effect.logWarning("ignoring invalid saved browser profiles", {
            path: savedProfilesPath,
            cause,
          }),
    ),
    Effect.orElseSucceed(() => null),
  );
  // Only reports change what is saved, so the order clients disconnect in at shutdown,
  // even while a save waits for the lock, cannot shrink the saved catalog.
  let catalogToSave = reportedProfiles;
  // Agent recordings encode here, so they need the client's Browser recording frame rate. The
  // last report outlives the client, which lets agents record while no client is connected.
  let recordingFrameRate = DEFAULT_BROWSER_RECORDING_FRAME_RATE;

  // Each client reports only the profiles in its own settings, so the catalog is
  // their union while they stay connected. The last catalog stays usable after
  // every client disconnects, as a single report did before.
  const rebuildReportedProfiles = () => {
    const byId = new Map<string, BrowserProfile>();
    let latest: PreviewReportProfilesInput | undefined;
    for (const report of reportsByClient.values()) {
      for (const profile of report.profiles) byId.set(profile.id, profile);
      latest = report;
    }
    if (latest === undefined) return;
    reportedProfiles = resolveReportedProfiles({
      profiles: [...byId.values()],
      defaultProfileId: latest.defaultProfileId,
    });
  };

  const saveReportedProfiles = Effect.fn("ServerBrowser.saveReportedProfiles")(function* () {
    if (catalogToSave === null) return;
    const contents = encodeSavedProfiles({
      profiles: catalogToSave.profiles.filter((profile) => !isBuiltInBrowserProfileId(profile.id)),
      defaultProfileId: catalogToSave.defaultProfileId,
    });
    if (contents === savedProfiles) return;
    yield* writeFileStringAtomically({ filePath: savedProfilesPath, contents }).pipe(
      Effect.provideContext(fileServices),
      Effect.tap(() =>
        Effect.sync(() => {
          savedProfiles = contents;
        }),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("failed to save reported browser profiles", { cause }),
      ),
    );
  }, saveProfilesLock.withPermits(1));

  const profileReporter: ServerBrowser["Service"]["profileReporter"] = Effect.acquireRelease(
    Effect.sync(() => nextClient++),
    (client) =>
      Effect.sync(() => {
        reportsByClient.delete(client);
        rebuildReportedProfiles();
      }),
  ).pipe(
    Effect.map(
      (client): ProfileReporter =>
        (input) =>
          Effect.sync(() => {
            if (input.recordingFrameRate !== undefined)
              recordingFrameRate = input.recordingFrameRate;
            reportsByClient.delete(client);
            reportsByClient.set(client, input);
            rebuildReportedProfiles();
            catalogToSave = reportedProfiles;
          }).pipe(
            Effect.andThen(saveReportedProfiles),
            // A disconnect, even while an earlier save holds the lock, must not drop this
            // report's save or leave the saved-content cache stale.
            Effect.uninterruptible,
          ),
    ),
  );

  const profileStatus = () => {
    const profiles = reportedProfiles?.profiles ?? BUILT_IN_BROWSER_PROFILES;
    return {
      profiles: profiles.map((profile) => ({
        id: profile.id,
        name: profile.name,
      })),
      defaultProfileId: reportedProfiles?.defaultProfileId ?? DEFAULT_BROWSER_PROFILE_ID,
    };
  };

  const resolveOpenProfile = (requested: string | undefined): string | undefined => {
    if (requested === undefined)
      return reportedProfiles?.defaultProfileId ?? DEFAULT_BROWSER_PROFILE_ID;
    const profiles = reportedProfiles?.profiles ?? BUILT_IN_BROWSER_PROFILES;
    const wanted = requested.toLowerCase();
    const match =
      findBrowserProfile(profiles, requested) ??
      profiles.find((profile) => profile.name.toLowerCase() === wanted);
    if (match) return match.id;
    throw new ServerBrowserPage.ServerBrowserOperationError({
      tag: "PreviewAutomationUnknownProfileError",
      message: `No browser profile is named "${requested}". Use one of: ${profiles
        .map((profile) => `${profile.name} (id ${profile.id})`)
        .join(", ")}.`,
    });
  };
  const directory = NodePath.join(config.stateDir, "server-browser");
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const host = new ArdiaHost(directory, setupCommand, platform, { ...env }, config.baseDir);
  // Client ids survive renames. Resolve a native name once, then pin its Ardia id.
  const mappings = new Map<string, Promise<{ id: string; name: string }>>();
  const resolveNative = async (id: string, clearOnly = false) => {
    const cli = await host.acquire();
    const profiles = await cli.profiles();
    if (id === DEFAULT_BROWSER_PROFILE_ID)
      return profiles.find((p) => p.default) ?? (profiles.length === 1 ? profiles[0]! : null);
    const path = NodePath.join(
      directory,
      "profile-" + NodeCrypto.createHash("sha256").update(id).digest("hex"),
    );
    const saved = await NodeFSP.readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (saved) {
      if (clearOnly && !profiles.some((p) => p.id === saved)) return null;
      if (!profiles.some((p) => p.id === saved))
        throw new Error("This Ardia profile was removed. Select an existing profile in Settings.");
      return profiles.find((p) => p.id === saved)!;
    }
    if (clearOnly) return null;
    const name = reportedProfiles?.profiles.find((p) => p.id === id)?.name;
    if (!name)
      throw new Error("This browser profile no longer exists. Choose a profile in Settings.");
    const matches = profiles.filter((p) => p.name === name);
    if (matches.length > 1) return null;
    const match = profiles.find((p) => p.id === id) ?? matches[0];
    const native =
      match?.id ??
      createdProfile(
        await cli.command(["call", "profiles.create", "--params", JSON.stringify({ name })]),
      ).id;
    await NodeFSP.writeFile(path, native, { mode: 0o600, flag: "wx" });
    return match ?? { id: native, name };
  };
  const nativeProfile = (id: string) => {
    const pending = mappings.get(id);
    if (pending) return pending;
    const lookup = resolveNative(id)
      .then((value) => {
        if (!value) throw new Error("No Ardia profile exists.");
        return value;
      })
      .finally(() => mappings.delete(id));
    mappings.set(id, lookup);
    return lookup;
  };
  const profileError = (error: unknown) =>
    isControlOff(error)
      ? new PreviewProfileError({ reason: "control", host: error.host })
      : new PreviewProfileError({ reason: "unavailable" });
  const listProfiles = Effect.tryPromise({
    try: async () =>
      (await (await host.acquire()).profiles()).map(({ id, name }) => ({ id, name })),
    catch: profileError,
  });
  yield* manager.installProfiles({
    list: listProfiles,
    resolve: Effect.fn("ServerBrowser.resolveProfile")(function* (input) {
      if (input.ardiaProfileId !== undefined) {
        const native = (yield* listProfiles).find((p) => p.id === input.ardiaProfileId);
        if (!native) return yield* new PreviewProfileError({ reason: "unavailable" });
        return { profileId: native.id, native };
      }
      const profileId =
        input.profileId ?? reportedProfiles?.defaultProfileId ?? DEFAULT_BROWSER_PROFILE_ID;
      const native = yield* Effect.tryPromise({
        try: () => nativeProfile(profileId),
        catch: profileError,
      });
      return { profileId, native };
    }),
  });
  const updateStatus = async (tab: ServerTab, timeoutMs?: number) => {
    const dialog = await tab.page.dialog(timeoutMs);
    if (dialog) {
      if (!tab.dialog) {
        tab.dialog = { ...dialog, dialogId: NodeCrypto.randomUUID() };
        broadcastControl(tab);
      }
      return;
    }
    if (tab.dialog) {
      tab.dialog = null;
      broadcastControl(tab);
    }
    const { url, title, loading } = await tab.page.read(false, timeoutMs);
    tab.url = url;
    tab.title = truncatePreviewTitle(title);
    tab.loading = loading;
    if (!url || url === "about:blank" || url.startsWith("data:")) return;
    void tab.page.allowLocation(url).catch(Function.constVoid);
    const history = pageHistory(await tab.page.send("Page.getNavigationHistory", {}, timeoutMs));
    const input: Parameters<typeof manager.reportStatus>[0] = {
      threadId: tab.threadId,
      tabId: tab.tabId,
      serverControlled: true,
      navStatus: { _tag: loading ? "Loading" : "Success", url, title: tab.title },
      canGoBack: history.currentIndex > 0,
      canGoForward: history.currentIndex < history.entries.length - 1,
    };
    if (NodeUtil.isDeepStrictEqual(input, tab.lastReport)) return;
    tab.lastReport = input;
    await runPromise(manager.reportStatus(input).pipe(Effect.ignore));
  };
  // Keyed by browser target, and kept until the target is gone so it is adopted only once.
  const popups = new Map<string, { readonly opener: ServerTab; readonly done: Promise<void> }>();
  const adoptionsOf = (opener: ServerTab) =>
    Promise.all([...popups.values()].filter((p) => p.opener === opener).map((p) => p.done));
  const closing = new Set<Promise<void>>();
  const dropTab = (tab: ServerTab, notify: boolean) => {
    const key = tabKey(tab.threadId, tab.tabId);
    if (!tabs.delete(key)) return;
    if (notify) closingTabs.add(key);
    reportLiveTabs();
    for (const viewer of tab.viewers) viewer.push({ _tag: "gone" });
    if (notify)
      runFork(manager.close({ threadId: tab.threadId, tabId: tab.tabId }).pipe(Effect.ignore));
    const work = tab.control
      .close()
      .then(async () => {
        // An adoption in flight closes its window through this page.
        await adoptionsOf(tab);
        await tab.stream.close().finally(() => tab.page.close());
      })
      .catch(Function.constVoid)
      .finally(() => closing.delete(work));
    closing.add(work);
    return work;
  };
  yield* manager.registerBeforeClose((targets) =>
    Effect.forEach(
      targets,
      (target) =>
        Effect.promise(async () => {
          const key = tabKey(target.threadId, target.tabId);
          if (target.runtime === "server") closingTabs.add(key);
          const tab = tabs.get(key);
          if (tab) await dropTab(tab, false);
        }),
      { discard: true, concurrency: "unbounded" },
    ),
  );
  const refresh = async (tab: ServerTab, timeoutMs?: number) => {
    try {
      await updateStatus(tab, timeoutMs);
    } catch (error) {
      if (isGone(error)) void dropTab(tab, true);
      else {
        if (error instanceof Error && error.name === "TimeoutError") tab.loading = true;
        throw error;
      }
    }
  };
  const targetExists = async (tab: ServerTab) => {
    const { tabId, targetId } = tab.page.target;
    if (tabId !== null) return tab.page.cli.hasTab(tabId, tab.page.target.profile);
    try {
      return (await tab.page.pages(STATUS_REFRESH_MS)).some((page) => page.targetId === targetId);
    } catch (error) {
      if (isGone(error)) return false;
      throw error;
    }
  };
  const stillOpen = async (tab: ServerTab) => {
    const current = await host.acquire();
    if (current === tab.page.cli && (await targetExists(tab))) return true;
    void dropTab(tab, true);
    return false;
  };
  const disconnected = async (tab: ServerTab) => {
    if (!tabs.has(tabKey(tab.threadId, tab.tabId))) return;
    if (await stillOpen(tab).catch(() => true))
      for (const viewer of tab.viewers) viewer.push({ _tag: "reconnect" });
  };
  const registry = yield* Effect.serviceOption(McpSessionRegistry);
  if (Option.isSome(registry) && registry.value.onRevoke) {
    const remove = registry.value.onRevoke((scope) => {
      const id = PreviewAutomationBroker.hostAssignmentKey(scope);
      for (const [key, pending] of pendingTabs)
        if (pending.agentId === id) {
          closingTabs.add(key);
          pending.cancel?.();
        }
      for (const tab of tabs.values())
        if (tab.control.agentId === id && tab.control.controller === null) void dropTab(tab, true);
    });
    yield* Effect.addFinalizer(() => Effect.sync(remove));
  }
  const popupTargets = new Map<string, { readonly targetId: string; readonly opener: ServerTab }>();
  const createTab = async (snapshot: PreviewSessionSnapshot) => {
    const key = tabKey(snapshot.threadId, snapshot.tabId);
    const popup = popupTargets.get(key);
    popupTargets.delete(key);
    const native = snapshot.ardiaProfile;
    if (!native || (snapshot.openerTabId && !popup))
      throw new PreviewProfileError({ reason: "unavailable" });
    const profileId = snapshot.profileId ?? native.id;
    const cli = await host.acquire();
    const page = new ArdiaPage(
      cli,
      popup ? await cli.adopt(popup.targetId, popup.opener.page.target) : await cli.open(native.id),
    );
    const viewers = new Set<Viewer>();
    const tab: ServerTab = {
      threadId: ThreadId.make(snapshot.threadId),
      tabId: snapshot.tabId,
      profileId,
      page,
      viewers,
      control: new SessionControl(snapshot.automationOwner ?? null),
      stream: new ArdiaStream(
        page,
        (data) => {
          for (const viewer of viewers)
            if (!viewer.paused) viewer.push({ _tag: "frame", data, ack: Effect.void });
        },
        () => {
          void disconnected(tab);
        },
      ),
      createdAt: Date.now(),
      usedAt: Date.now(),
      setting: snapshot.viewport ?? FILL_PREVIEW_VIEWPORT,
      size: { width: 1280, height: 800 },
      url: "about:blank",
      title: "",
      loading: false,
      dialog: null,
      openerTabId: snapshot.openerTabId,
      blockedPopups: [],
    };
    try {
      if (closingTabs.has(key))
        throw new ServerBrowserTabNotFoundError({ threadId: tab.threadId, tabId: tab.tabId });
      await page.blockBrowserUi().catch((cause: unknown) => {
        runFork(Effect.logWarning("Could not block browser prompts in the Ardia tab.", { cause }));
      });
      await applySetting(tab, tab.setting);
      if (popup) await page.arm();
      await page.diagnostics();
      await applyRendering(tab, snapshot);
      if (closingTabs.has(key))
        throw new ServerBrowserTabNotFoundError({ threadId: tab.threadId, tabId: tab.tabId });
      const committed =
        snapshot.navStatus._tag === "Idle" ||
        (await page.navigate(normalizePreviewUrl(snapshot.navStatus.url)));
      if (closingTabs.has(key))
        throw new ServerBrowserTabNotFoundError({ threadId: tab.threadId, tabId: tab.tabId });
      tabs.set(key, tab);
      reportLiveTabs();
      if (committed) await refresh(tab).catch(Function.constVoid);
      else tab.loading = true;
      return tab;
    } catch (error) {
      await page.close().catch(Function.constVoid);
      throw error;
    }
  };
  const cancelOpening = (snapshot: PreviewSessionSnapshot) => () => {
    runFork(
      manager
        .close({ threadId: ThreadId.make(snapshot.threadId), tabId: snapshot.tabId })
        .pipe(Effect.ignore),
    );
  };
  const ensureTab = (snapshot: PreviewSessionSnapshot): Promise<ServerTab> => {
    const key = tabKey(snapshot.threadId, snapshot.tabId);
    if (closingTabs.has(key))
      return Promise.reject(
        new ServerBrowserTabNotFoundError({ threadId: snapshot.threadId, tabId: snapshot.tabId }),
      );
    const pending = pendingTabs.get(key);
    if (pending?.promise) return pending.promise;
    const existing = tabs.get(key);
    if (existing) return Promise.resolve(existing);
    const opening = createTab(snapshot)
      .catch((cause: unknown) => {
        runFork(
          Effect.logWarning(
            isHostSetupError(cause) ? cause.message : "server preview tab failed to start",
            { cause },
          ),
        );
        throw cause;
      })
      .finally(() => {
        pendingTabs.delete(key);
        closingTabs.delete(key);
      });
    pendingTabs.set(key, {
      agentId: snapshot.automationOwner ?? null,
      promise: opening,
      cancel: cancelOpening(snapshot),
    });
    return opening;
  };

  const findTab = Effect.fn("ServerBrowser.findTab")(function* (threadId: string, tabId: string) {
    const existing = tabs.get(tabKey(threadId, tabId));
    if (existing) return existing;
    const { sessions } = yield* manager.list({ threadId: ThreadId.make(threadId) });
    const snapshot = sessions.find(
      (session) => session.tabId === tabId && session.runtime === "server",
    );
    if (!snapshot) return yield* new ServerBrowserTabNotFoundError({ threadId, tabId });
    return yield* Effect.tryPromise({
      try: () => ensureTab(snapshot),
      catch: (cause) => (isTabNotFound(cause) ? cause : new ServerBrowserLaunchError({ cause })),
    });
  });

  const openingReservations = () =>
    [...pendingTabs.entries()].filter(([key]) => !tabs.has(key)).map(([, pending]) => pending);
  const serverAtTabLimit = () => tabs.size + openingReservations().length >= SERVER_TAB_LIMIT;
  const agentAtTabLimit = (agentSessionId: string) =>
    [...tabs.values()].filter((tab) => tab.control.agentId === agentSessionId).length +
      openingReservations().filter((pending) => pending.agentId === agentSessionId).length >=
    AGENT_TAB_LIMIT;
  const atTabLimit = (agentSessionId: string) =>
    serverAtTabLimit() || agentAtTabLimit(agentSessionId);

  const assertTabCapacity = (agentSessionId: string) => {
    if (atTabLimit(agentSessionId))
      throw new BrowserControlInterrupted({
        message: `Too many server browser tabs are open (${AGENT_TAB_LIMIT} per agent session, ${SERVER_TAB_LIMIT} per server). Close one with preview_close or reuse one from preview_status tabs.`,
        reason: "tabLimit",
      });
  };

  const reclaimingTabs = new Set<ServerTab>();
  const idleAgentTabs = () => {
    const cutoff = Date.now() - AGENT_TAB_IDLE_MS;
    return [...tabs.values()].filter(
      (tab) =>
        tab.control.agentId !== null &&
        !reclaimingTabs.has(tab) &&
        !isVisible(tab) &&
        tab.usedAt < cutoff,
    );
  };

  const freeIdleAgentSlot = async (agentSessionId: string) => {
    if (!serverAtTabLimit() || agentAtTabLimit(agentSessionId)) return;
    const longestIdle = idleAgentTabs().sort((left, right) => left.usedAt - right.usedAt)[0];
    if (longestIdle) {
      reclaimingTabs.add(longestIdle);
      try {
        await runPromise(
          manager.close({ threadId: longestIdle.threadId, tabId: longestIdle.tabId }),
        );
      } finally {
        reclaimingTabs.delete(longestIdle);
      }
    }
  };

  const openTab = Effect.fn("ServerBrowser.openTab")(function* (
    input: Parameters<typeof manager.open>[0],
    options: { readonly reclaimIdleSlot?: boolean; readonly signal?: AbortSignal | undefined } = {},
  ) {
    let key: string = NodeCrypto.randomUUID();
    const reservation = { agentId: input.automationOwner ?? null };
    return yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: async () => {
          if (input.automationOwner !== undefined) {
            while (
              options.reclaimIdleSlot &&
              serverAtTabLimit() &&
              !agentAtTabLimit(input.automationOwner) &&
              idleAgentTabs().length > 0
            ) {
              await freeIdleAgentSlot(input.automationOwner);
            }
            assertTabCapacity(input.automationOwner);
          }
          pendingTabs.set(key, reservation);
        },
        catch: ServerBrowserPage.toOperationError,
      }),
      () =>
        manager
          .open({
            ...input,
            beforePublish: (snapshot) => {
              const previous = key;
              pendingTabs.delete(key);
              key = tabKey(snapshot.threadId, snapshot.tabId);
              if (closingTabs.delete(previous) || options.signal?.aborted) closingTabs.add(key);
              pendingTabs.set(key, reservation);
              input.beforePublish?.(snapshot);
            },
          })
          .pipe(
            Effect.flatMap((snapshot) =>
              Effect.tryPromise({
                try: () => {
                  options.signal?.throwIfAborted();
                  options.signal?.addEventListener("abort", cancelOpening(snapshot), {
                    once: true,
                  });
                  return ensureTab(snapshot);
                },
                catch: ServerBrowserPage.toOperationError,
              }).pipe(
                Effect.onError(() =>
                  manager
                    .close({ threadId: ThreadId.make(snapshot.threadId), tabId: snapshot.tabId })
                    .pipe(Effect.ignore),
                ),
              ),
            ),
          ),
      () =>
        Effect.sync(() => {
          // Once a viewer or the event mirror starts the CLI, ensureTab owns cleanup.
          if (pendingTabs.get(key) !== reservation) return;
          pendingTabs.delete(key);
          closingTabs.delete(key);
        }),
    );
  }, Effect.uninterruptible);
  const assertPopupCapacity = (opener: ServerTab) => {
    if (opener.control.agentId !== null) return;
    const siblings = [...tabs.values()].filter((tab) => tab.openerTabId === opener.tabId);
    if (serverAtTabLimit() || siblings.length >= AGENT_TAB_LIMIT)
      throw new Error("This page has too many popups open.");
  };
  const adoptPopup = (opener: ServerTab, targetId: string) => {
    if (popups.has(targetId)) return;
    const openerOpen = () => tabs.has(tabKey(opener.threadId, opener.tabId));
    let key: string | undefined;
    const done = (async () => {
      const find = async () =>
        (await opener.page.pages(POPUP_CHECK_MS)).find((page) => page.targetId === targetId);
      let target = await find();
      // Ardia attaches to a new window only once it has an address.
      for (let wait = 0; openerOpen() && target?.url === "" && wait < POPUP_READY_CHECKS; wait++) {
        await delay(150);
        target = await find();
      }
      if (!target) return;
      if (!openerOpen()) {
        await opener.page.send("Target.closeTarget", { targetId }, POPUP_CHECK_MS);
        return;
      }
      if (target.url === "") {
        // Still connecting. The next background check tries again.
        popups.delete(targetId);
        return;
      }
      try {
        assertPopupCapacity(opener);
        const agentId = opener.control.agentId;
        const tab = await runPromise(
          openTab(
            {
              threadId: opener.threadId,
              profileId: opener.profileId,
              runtime: "server",
              openerTabId: opener.tabId,
              ...(agentId === null ? {} : { automationOwner: agentId, reveal: false }),
              beforePublish: (snapshot) => {
                key = tabKey(snapshot.threadId, snapshot.tabId);
                popupTargets.set(key, { targetId, opener });
              },
            },
            { reclaimIdleSlot: true },
          ),
        );
        if (!openerOpen()) {
          await dropTab(tab, true);
          return;
        }
        for (const viewer of opener.viewers)
          if (viewer.id === opener.control.controller)
            viewer.push({ _tag: "popup", tabId: tab.tabId });
      } catch (cause) {
        runFork(Effect.logWarning("Could not open a popup as a preview tab.", { cause }));
        noteBlockedPopups(opener, [target.url]);
        await opener.page.send("Target.closeTarget", { targetId }, POPUP_CHECK_MS);
      } finally {
        if (key !== undefined) popupTargets.delete(key);
      }
    })().catch(Function.constVoid);
    popups.set(targetId, { opener, done });
  };
  const noteBlockedPopups = (tab: ServerTab, urls: ReadonlyArray<string>) => {
    tab.blockedPopups = [...tab.blockedPopups, ...urls.map((url) => url.slice(0, 2048))].slice(
      -BLOCKED_POPUP_LIMIT,
    );
  };
  /** Adoption continues in the background when the deadline passes first. */
  const adoptOpenedPopups = async (tab: ServerTab, deadlineMs: number) => {
    const work = async () => {
      const { opened, blocked } = await tab.page.openedWindows(deadlineMs);
      noteBlockedPopups(tab, blocked);
      for (const targetId of opened) adoptPopup(tab, targetId);
      await adoptionsOf(tab);
    };
    await Promise.race([
      work().catch(Function.constVoid),
      delay(Math.max(0, deadlineMs - performance.now())),
    ]);
  };
  /** Runs a page action and says which popups it opened, or that it closed its own popup. */
  const actOnPage = async (tab: ServerTab, action: () => Promise<unknown>, deadlineMs: number) => {
    const before = new Set([...tabs.values()].map((item) => item.tabId));
    // Watching for popups must never use up the action's own time.
    const now = performance.now();
    await tab.page
      .ensureArmed(now + Math.min(POPUP_CHECK_MS, (deadlineMs - now) / 3))
      .then((earlier) => {
        if (!earlier) return;
        noteBlockedPopups(tab, earlier.blocked);
        for (const targetId of earlier.opened) adoptPopup(tab, targetId);
      })
      .catch(Function.constVoid);
    let result: unknown;
    try {
      result = await action();
    } catch (error) {
      if (!isPopup(tab) || (await stillOpen(tab).catch(() => true))) throw error;
      return { tabClosed: true };
    }
    // The action already ran, so a slow popup must not turn it into a timeout.
    await adoptOpenedPopups(tab, deadlineMs - 500);
    const opened = [...tabs.values()].filter(
      (item) =>
        item.threadId === tab.threadId && item.openerTabId === tab.tabId && !before.has(item.tabId),
    );
    const blocked = tab.blockedPopups;
    tab.blockedPopups = [];
    return {
      ...asRecord(result),
      ...(opened.length === 0
        ? {}
        : { popups: opened.map((item) => ({ tabId: item.tabId, url: item.url })) }),
      ...(blocked.length === 0 ? {} : { blockedPopups: blocked }),
    };
  };
  const closeIdleAgentTabs = async () => {
    await host.retryCleanup().catch(Function.constVoid);
    for (const tab of idleAgentTabs()) dropTab(tab, true);
  };
  const resolveNavigationUrl = (input: PreviewAutomationNavigateInput) => {
    if (input.url !== undefined) return normalizePreviewUrl(input.url);
    const target = input.target!;
    if (target.kind === "url") return normalizePreviewUrl(target.url);

    const path = target.path ?? "";
    return `${target.protocol ?? "http"}://localhost:${target.port}${path.startsWith("/") || path === "" ? path : `/${path}`}`;
  };
  const requireTab = async (request: PreviewAutomationRequest) => {
    if (!request.agentSessionId)
      throw new BrowserControlInterrupted({
        message: "The agent session is missing. Reconnect the provider.",
      });
    const owned = [...tabs.values()].filter(
      (tab) => tab.threadId === request.threadId && tab.control.agentId === request.agentSessionId,
    );
    if (!request.tabIdExplicit && owned.length > 1)
      throw new BrowserControlInterrupted({
        message:
          "Multiple tabs belong to this agent session. Pass a tabId from preview_open or preview_status tabs.",
        reason: "tabRequired",
      });
    const tab =
      request.tabId === undefined
        ? latestThreadTab(request.threadId, request.agentSessionId)
        : await runPromise(
            findTab(request.threadId, request.tabId).pipe(
              Effect.catch((error) =>
                error._tag === "ServerBrowserLaunchError" && isControlOff(error.cause)
                  ? Effect.fail(error.cause)
                  : Effect.void,
              ),
            ),
          );
    if (!tab) {
      throw new ServerBrowserPage.ServerBrowserOperationError({
        tag: "PreviewAutomationTabNotFoundError",
        message: "No server preview tab is open for this thread. Call preview_open first.",
      });
    }
    if (!READ_OPERATIONS.has(request.operation) && !tab.control.agentMayAct(request.agentSessionId))
      throw new BrowserControlInterrupted({
        message:
          "This tab belongs to another agent session. You can read it, but open your own tab to act.",
        reason: "agentMismatch",
      });
    if (!READ_OPERATIONS.has(request.operation) && tab.control.agentId !== request.agentSessionId)
      throw new BrowserControlInterrupted({
        message: "Open your own Ardia tab with preview_open. Human tabs are read-only.",
        reason: "notYourTab",
      });
    return tab;
  };

  const markUsed = (request: PreviewAutomationRequest) => {
    const now = Date.now();
    for (const tab of tabs.values()) {
      if (
        tab.threadId === request.threadId &&
        (tab.control.agentId === request.agentSessionId || tab.tabId === request.tabId)
      )
        tab.usedAt = now;
    }
  };
  const revealTab = async (
    tab: ServerTab,
    reveal: boolean | undefined,
    _deadlineMs: number,
  ): Promise<void> => {
    if (reveal === false) return;
    await runPromise(
      manager.requestReveal({ threadId: tab.threadId, tabId: tab.tabId, force: reveal === true }),
    );
  };
  const status = async (
    tab: ServerTab | undefined,
    agentId?: string,
    includeProfiles = false,
  ): Promise<PreviewAutomationStatus> => {
    const sessions = tab
      ? (await runPromise(manager.list({ threadId: tab.threadId }))).sessions
      : [];
    const ardiaProfiles = includeProfiles ? await runPromise(listProfiles) : undefined;
    return {
      ...(ardiaProfiles ? { ardiaProfiles } : {}),
      available: true,
      visible: !!tab && isVisible(tab),
      tabId: tab?.tabId ?? null,
      url: tab?.url ?? null,
      title: tab?.title ?? null,
      loading: tab?.loading ?? false,
      dialog: tab?.dialog ?? null,
      ...profileStatus(),
      ...(tab
        ? {
            control: {
              owner: tabOwner(tab),
              ownedByCaller: tab.control.agentId === agentId,
              generation: tab.control.generation,
            },
            viewportSetting: tab.setting,
            viewport: tab.size,
            ...(tab.blockedPopups.length === 0 ? {} : { blockedPopups: tab.blockedPopups }),
            tabs: [...tabs.values()]
              .filter((item) => item.threadId === tab.threadId)
              .map((item) => ({
                tabId: item.tabId,
                url: item.url,
                ...(item.openerTabId === undefined ? {} : { openerTabId: item.openerTabId }),
                owner: tabOwner(item),
                ownedByCaller: item.control.agentId === agentId,
                visible: isVisible(item),
                profileId: item.profileId,
                ardiaProfile: sessions.find((session) => session.tabId === item.tabId)
                  ?.ardiaProfile,
              })),
          }
        : {}),
    };
  };
  const runOperation = async (
    request: PreviewAutomationRequest & {
      readonly [PreviewAutomationBroker.openSignal]?: AbortSignal;
    },
    deadlineMs: number,
  ) => {
    const agent = request.agentSessionId;
    if (request.operation === "status") {
      const tab =
        (request.tabId ? tabs.get(tabKey(request.threadId, request.tabId)) : undefined) ??
        (request.tabIdExplicit ? undefined : latestThreadTab(request.threadId, agent));
      if (tab) {
        if (!(await stillOpen(tab))) return status(undefined, agent, true);
        await adoptOpenedPopups(tab, performance.now() + STATUS_REFRESH_MS);
        await refresh(tab, STATUS_REFRESH_MS).catch(Function.constVoid);
      }
      return status(tab, agent, true);
    }
    if (!agent) throw new BrowserControlInterrupted({ message: "Missing agent session." });
    if (request.operation === "open") {
      const signal = request[PreviewAutomationBroker.openSignal];
      signal?.throwIfAborted();
      const input = request.input as PreviewAutomationOpenInput;
      const url = input.url ? normalizePreviewUrl(input.url) : undefined;
      if (
        !request.tabIdExplicit &&
        input.reuseExistingTab !== false &&
        [...tabs.values()].filter(
          (item) => item.threadId === request.threadId && item.control.agentId === agent,
        ).length > 1
      )
        throw new BrowserControlInterrupted({
          message: "Multiple agent tabs are open. Pass a tabId or reuseExistingTab=false.",
          reason: "tabRequired",
        });
      let existing = request.tabIdExplicit
        ? await requireTab(request)
        : input.reuseExistingTab === false
          ? undefined
          : latestOwnTab(request.threadId, agent);
      if (existing && !(await stillOpen(existing))) {
        if (request.tabIdExplicit)
          throw new ServerBrowserTabNotFoundError({
            threadId: existing.threadId,
            tabId: existing.tabId,
          });
        existing = undefined;
      }
      if (input.profileId !== undefined && input.ardiaProfileId !== undefined)
        throw new PreviewProfileError({ reason: "unavailable" });
      const profileId =
        input.ardiaProfileId ?? resolveOpenProfile(input.profileId) ?? DEFAULT_BROWSER_PROFILE_ID;
      if (existing && existing.control.agentId !== agent)
        throw new BrowserControlInterrupted({
          message: "Open an agent window instead of reusing a human tab.",
        });
      const reuse =
        existing &&
        (input.ardiaProfileId !== undefined
          ? input.ardiaProfileId === existing.page.target.profile
          : ((request.tabIdExplicit || existing.profileId === existing.page.target.profile) &&
              input.profileId === undefined) ||
            existing.profileId === profileId)
          ? existing
          : undefined;
      if (request.tabIdExplicit && !reuse) throw new PreviewProfileError({ reason: "unavailable" });
      const tab =
        reuse ??
        (await runPromise(
          openTab(
            {
              threadId: request.threadId,
              ...(url ? { url } : {}),
              ...(input.ardiaProfileId ? { ardiaProfileId: input.ardiaProfileId } : { profileId }),
              ...(input.exclusive === undefined ? {} : { exclusive: input.exclusive }),
              runtime: "server",
              reveal: false,
              automationOwner: agent,
            },
            { reclaimIdleSlot: true, signal },
          ),
        ));
      return tab.control.agent(
        agent,
        async () => {
          signal?.throwIfAborted();
          if (reuse && input.exclusive !== undefined) {
            const previous = (
              await runPromise(manager.list({ threadId: tab.threadId }))
            ).sessions.find((s) => s.tabId === tab.tabId)?.ardiaProfile;
            signal?.throwIfAborted();
            await runPromise(
              manager.adjust({
                threadId: tab.threadId,
                tabId: tab.tabId,
                exclusive: input.exclusive,
              }),
            );
            if (input.exclusive && previous && !previous.exclusive) {
              const release = () =>
                runFork(
                  manager
                    .adjust({ threadId: tab.threadId, tabId: tab.tabId, exclusive: false })
                    .pipe(Effect.ignore),
                );
              if (signal?.aborted) release();
              else signal?.addEventListener("abort", release, { once: true });
            }
          }
          signal?.throwIfAborted();
          if (reuse && url) {
            await tab.page.navigate(url, "load", deadlineMs);
            await refresh(tab);
          }
          await revealTab(tab, input.open ?? input.show, deadlineMs);
          return status(tab, agent);
        },
        deadlineMs,
      );
    }
    const tab = await requireTab(request);
    if (request.operation === "dialog" && tab.control.agentCanActNow(agent)) {
      await tab.page.operate(request, deadlineMs);
      await refresh(tab);
      return status(tab, agent);
    }
    if (request.operation === "close") {
      if (tab.control.agentId !== agent || tab.control.controller !== null)
        throw new BrowserControlInterrupted({
          message: "Only your own unattended tab can be closed.",
        });
      await runPromise(manager.close({ threadId: tab.threadId, tabId: tab.tabId }));
      return {};
    }
    const run = async () => {
      const input = request.input;
      switch (request.operation) {
        case "navigate": {
          const navigation = input as PreviewAutomationNavigateInput;
          await tab.page.navigate(
            resolveNavigationUrl(navigation),
            navigation.readiness,
            deadlineMs,
          );
          await refresh(tab);
          return status(tab, agent);
        }
        case "resize": {
          const setting = resolvePreviewViewport(input as PreviewAutomationResizeInput);
          await runPromise(
            manager.resize({ threadId: tab.threadId, tabId: tab.tabId, viewport: setting }),
          );
          await applySetting(tab, setting);
          return { tabId: tab.tabId, setting, viewport: tab.size };
        }
        case "setColorScheme": {
          const { colorScheme } = input as PreviewAutomationSetColorSchemeInput;
          await applyRendering(
            tab,
            await runPromise(
              manager.adjust({ threadId: tab.threadId, tabId: tab.tabId, colorScheme }),
            ),
          );
          return { tabId: tab.tabId, colorScheme };
        }
        case "recordingStart": {
          const id = PENDING_ATTACHMENT_THREAD_SEGMENT + "-" + NodeCrypto.randomUUID() + "-webm";
          await NodeFSP.mkdir(config.attachmentsDir, { recursive: true });
          await tab.stream.record(
            id,
            NodePath.join(config.attachmentsDir, id + ".webm"),
            recordingFrameRate,
          );
          return { tabId: tab.tabId, recording: true, startedAt: new Date().toISOString() };
        }
        case "recordingStop":
          return { tabId: tab.tabId, ...(await tab.stream.stop()) };
        case "snapshot":
        case "waitFor":
        case "evaluate":
          return tab.page.operate(request, deadlineMs);
        default:
          return actOnPage(tab, () => tab.page.operate(request, deadlineMs), deadlineMs);
      }
    };
    return READ_OPERATIONS.has(request.operation)
      ? tab.control.observe(run)
      : tab.control.agent(agent, run, deadlineMs);
  };
  const handleRequest = (connectionId: string, request: PreviewAutomationRequest) =>
    Effect.tryPromise({
      try: () =>
        runOperation(request, performance.now() + request.timeoutMs).finally(() =>
          markUsed(request),
        ),
      catch: ServerBrowserPage.toOperationError,
    }).pipe(
      Effect.match({
        onSuccess: (result) => ({ ok: true as const, result }),
        onFailure: (error) => ({
          ok: false as const,
          error: {
            _tag: error.tag,
            message: error.message,
            ...(error.detail === undefined ? {} : { detail: error.detail }),
          },
        }),
      }),
      Effect.flatMap((outcome) =>
        broker.respond({
          clientId: SERVER_HOST_CLIENT_ID,
          connectionId,
          requestId: request.requestId,
          ...outcome,
        }),
      ),
      Effect.ignore,
    );

  const mirrorManagerEvent = (event: PreviewEvent) =>
    Effect.promise(async () => {
      if (event.type === "opened" && event.snapshot.runtime === "server") {
        const key = tabKey(event.snapshot.threadId, event.snapshot.tabId);
        if (
          !(
            await runPromise(manager.list({ threadId: ThreadId.make(event.threadId) }))
          ).sessions.some((s) => s.tabId === event.tabId)
        )
          return;
        if (event.snapshot.automationOwner === undefined || pendingTabs.has(key) || tabs.has(key))
          await ensureTab(event.snapshot).catch(() =>
            runPromise(
              manager
                .close({ threadId: ThreadId.make(event.threadId), tabId: event.tabId })
                .pipe(Effect.ignore),
            ),
          );
        return;
      }
      const key = tabKey(event.threadId, event.tabId);
      const tab = tabs.get(key);
      if (event.type === "closed" && !pendingTabs.has(key)) closingTabs.delete(key);
      if (!tab) return;
      if (event.type === "closed") {
        await dropTab(tab, false);
        return;
      }
      if (event.type === "resized")
        await tab.control
          .system(async () => {
            const setting = event.snapshot.viewport ?? FILL_PREVIEW_VIEWPORT;
            if (!NodeUtil.isDeepStrictEqual(setting, tab.setting)) await applySetting(tab, setting);
            await applyRendering(tab, event.snapshot);
            const request = event.request;
            if (request?.clear === "cookies") await tab.page.send("Network.clearBrowserCookies");
            if (request?.clear === "cache") await tab.page.send("Network.clearBrowserCache");
            if (request?.hardReload) await tab.page.send("Page.reload", { ignoreCache: true });
          })
          .catch(Function.constVoid);
    });
  const viewerInput = async (tab: ServerTab, viewer: Viewer, message: Record<string, unknown>) => {
    const x = num(message.x),
      y = num(message.y),
      modifiers = modifiersOf(message);
    const page = tab.page;
    switch (message.type) {
      case "mouse":
      case "wheel": {
        const eventType =
          message.type === "wheel"
            ? "mouseWheel"
            : message.action === "down"
              ? "mousePressed"
              : message.action === "up"
                ? "mouseReleased"
                : "mouseMoved";
        tab.stream.send({
          type: "input_mouse",
          eventType,
          x,
          y,
          modifiers,
          button: message.button ?? "none",
          buttons: num(message.buttons),
          clickCount: num(message.clickCount, eventType === "mouseMoved" ? 0 : 1),
          deltaX: num(message.deltaX),
          deltaY: num(message.deltaY),
        });
        if (eventType === "mouseReleased")
          void delay(300)
            .then(() => adoptOpenedPopups(tab, performance.now() + POPUP_CHECK_MS))
            .catch(Function.constVoid);
        return;
      }
      case "key": {
        const down = message.action !== "up";
        const text = down && typeof message.text === "string" ? message.text : undefined;
        tab.stream.send({
          type: "input_keyboard",
          eventType: down ? (text ? "keyDown" : "rawKeyDown") : "keyUp",
          key: message.key,
          code: message.code,
          modifiers,
          text,
          windowsVirtualKeyCode: num(message.keyCode),
        });
        return;
      }
      case "text":
        if (typeof message.text === "string")
          await page.send("Input.insertText", { text: message.text.slice(0, 10000) });
        return;
      case "resize": {
        const width = Math.min(3840, Math.round(num(message.width))),
          height = Math.min(2160, Math.round(num(message.height)));
        if (
          tab.setting._tag === "fill" &&
          width >= 100 &&
          height >= 100 &&
          (width !== tab.size.width || height !== tab.size.height)
        )
          await resize(tab, { width, height });
        return;
      }
      case "viewport": {
        const setting = decodeViewportSetting(message.setting);
        await runPromise(
          manager.resize({ threadId: tab.threadId, tabId: tab.tabId, viewport: setting }),
        );
        await applySetting(tab, setting);
        return;
      }
      case "navigate":
        if (
          typeof message.url === "string" &&
          !(await page.navigate(normalizePreviewUrl(message.url), "none"))
        ) {
          tab.loading = true;
          return;
        }
        break;
      case "history":
        await page.browse(num(message.delta) < 0 ? "back" : "forward");
        break;
      case "reload":
        await page.send("Page.reload", { ignoreCache: message.ignoreCache === true });
        break;
      case "stopLoading":
        await page.send("Page.stopLoading");
        break;
      case "dialog":
        await page.send("Page.handleJavaScriptDialog", {
          accept: message.accept === true,
          promptText: message.promptText,
        });
        return;
      case "probe":
        viewer.push({
          _tag: "probe",
          x,
          y,
          editable:
            (await page.evaluate(
              `!!document.elementFromPoint(${x},${y})?.closest("input,textarea,[contenteditable=true]")`,
            )) === true,
        });
        return;
      default:
        return;
    }
    await refresh(tab);
  };
  const attachViewer: ServerBrowser["Service"]["attachViewer"] = Effect.fn(
    "ServerBrowser.attachViewer",
  )(function* (input) {
    const tab = yield* findTab(input.threadId, input.tabId);
    const output = yield* Queue.sliding<ServerBrowserViewerOutput>(12);
    const viewer: Viewer = {
      id: NodeCrypto.randomUUID(),
      canOperate: input.canOperate,
      paused: input.paused ?? false,
      push: (message) => {
        Queue.offerUnsafe(output, message);
      },
    };
    tab.viewers.add(viewer);
    const updateStream = () => tab.stream.watch([...tab.viewers].some((item) => !item.paused));
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        tab.viewers.delete(viewer);
        await tab.control.disconnect(viewer.id).catch(Function.constVoid);
        if (tabs.has(tabKey(tab.threadId, tab.tabId)))
          await tab.control.system(updateStream).catch(Function.constVoid);
        broadcastControl(tab);
        reportLiveTabs();
      }),
    );
    if (viewer.canOperate && tab.control.agentId === null && tab.control.controller === null)
      yield* Effect.promise(() => tab.control.take(viewer.id));
    viewer.push({ _tag: "viewport", ...tab.size });
    broadcastControl(tab);
    reportLiveTabs();
    yield* Effect.tryPromise({
      try: () =>
        tab.control.system(async () => {
          if (isPopup(tab)) await tab.page.arm();
          await updateStream();
        }),
      catch: (cause) => new ServerBrowserLaunchError({ cause }),
    });
    return {
      output,
      setPaused: (paused) =>
        Effect.promise(async () => {
          viewer.paused = paused;
          await tab.control.system(updateStream).catch(Function.constVoid);
        }),
      setFrameCap: () => Effect.void,
      input: (raw) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) =>
            Effect.promise(async () => {
              const message = asRecord(raw);
              if (!message || !viewer.canOperate) return;
              tab.usedAt = now;
              try {
                if (message.type === "takeControl") await tab.control.take(viewer.id);
                else if (message.type === "releaseControl") await tab.control.release(viewer.id);
                else {
                  if (message.type === "dialog" && tab.control.controller === viewer.id)
                    await viewerInput(tab, viewer, message);
                  else await tab.control.human(viewer.id, () => viewerInput(tab, viewer, message));
                  return;
                }
              } catch {
                broadcastControl(tab);
                return;
              }
              broadcastControl(tab);
            }),
          ),
        ),
    } satisfies ServerBrowserViewer;
  });
  // Subscribed before the fork, so an open published while the fiber starts is not lost.
  const managerEvents = yield* manager.subscribeEvents;
  yield* Stream.fromSubscription(managerEvents).pipe(
    Stream.runForEach(mirrorManagerEvent),
    Effect.forkScoped,
  );
  yield* Effect.promise(closeIdleAgentTabs).pipe(
    Effect.repeat(Schedule.spaced(IDLE_SWEEP_INTERVAL)),
    Effect.forkScoped,
  );
  const environmentId = yield* environment.getEnvironmentId;
  const hostSession = broker
    .connect(
      {
        clientId: SERVER_HOST_CLIENT_ID,
        environmentId,
        supportedOperations: [...PREVIEW_AUTOMATION_SERVER_OPERATIONS],
      },
      { preferred: true },
    )
    .pipe(
      Effect.flatMap((events) =>
        events.pipe(
          Stream.runForEach((event) => {
            if (event.type === "connected") {
              hostConnectionId = event.connectionId;
              return Effect.sync(reportLiveTabs);
            }
            return handleRequest(event.connectionId, event.request).pipe(
              Effect.forkScoped,
              Effect.asVoid,
            );
          }),
        ),
      ),
    );
  // The broker disconnects timed-out hosts, including slow first installs. Reconnect.
  yield* hostSession.pipe(
    Effect.exit,
    Effect.andThen(Effect.sleep(HOST_RECONNECT_DELAY)),
    Effect.forever,
    Effect.forkScoped,
  );
  const refreshViewers = async () => {
    if (!tabs.size) return;
    const candidates = [...tabs.values()];
    const current = await host.acquire().catch(() => null);
    if (!current) return;
    const profiles = await current.tabProfiles().catch(() => null);
    if (!profiles) return;
    const adopted = [...popups.keys()];
    const source =
      candidates.find(
        (tab) =>
          !isPopup(tab) &&
          !tab.loading &&
          profiles.get(tab.page.target.tabId!) === tab.page.target.profile,
      ) ?? candidates[0]!;
    const pages = await source.page.pages(STATUS_REFRESH_MS).catch((error: unknown) => {
      if (isGone(error)) void dropTab(source, true);
      return null;
    });
    const targetIds = pages && new Set(pages.map((page) => page.targetId));
    for (const targetId of adopted)
      if (targetIds && !targetIds.has(targetId)) popups.delete(targetId);
    for (const { targetId, openerId } of pages ?? []) {
      const opener = candidates.find((tab) => tab.page.target.targetId === openerId);
      if (opener) adoptPopup(opener, targetId);
    }
    for (const tab of candidates) {
      const { tabId, targetId } = tab.page.target;
      if (isPopup(tab)) tab.url = pages?.find((page) => page.targetId === targetId)?.url ?? tab.url;
      const open =
        tabId === null
          ? (targetIds?.has(targetId) ?? true)
          : profiles.get(tabId) === tab.page.target.profile;
      if (tab.page.cli !== current || !open) void dropTab(tab, true);
      else if (isVisible(tab)) await refresh(tab, STATUS_REFRESH_MS).catch(Function.constVoid);
    }
  };
  yield* Effect.promise(refreshViewers).pipe(
    Effect.repeat(Schedule.spaced("2 seconds")),
    Effect.forkScoped,
  );
  const shutdown = async () => {
    for (const key of pendingTabs.keys()) closingTabs.add(key);
    await Promise.allSettled([...pendingTabs.values()].map((item) => item.promise));
    for (const tab of tabs.values()) dropTab(tab, false);
    await Promise.allSettled(closing);
    await host.close();
  };
  yield* Effect.addFinalizer(() => Effect.promise(shutdown));
  const clearProfile = Effect.fn("ServerBrowser.clearProfile")(
    function* (profileId: string) {
      const native = yield* Effect.tryPromise({
        try: () => resolveNative(profileId, true),
        catch: profileError,
      });
      if (!native) return;
      yield* manager.beginClear(native.id);
      yield* Effect.tryPromise({
        try: async () => {
          const cli = await host.acquire();
          const page = new ArdiaPage(cli, await cli.open(native.id));
          try {
            await page.send("Network.clearBrowserCookies");
            await page.send("Network.clearBrowserCache");
          } finally {
            await page.close();
          }
        },
        catch: (cause) => new PreviewClearProfileError({ profileId, cause }),
      }).pipe(Effect.uninterruptible);
    },
    Effect.scoped,
    (effect, profileId) =>
      effect.pipe(
        Effect.mapError((cause) =>
          cause._tag === "PreviewClearProfileError"
            ? cause
            : new PreviewClearProfileError({ profileId, cause }),
        ),
      ),
  );
  return ServerBrowser.of({
    controlOffHost: Effect.promise(async () => (await host.controlIssue())?.host ?? null),
    attachViewer,
    clearProfile,
    profileReporter,
    openDownload: Effect.fn("ServerBrowser.openDownload")(() => Effect.succeedNone),
    answerFileChooser: Effect.fn("ServerBrowser.answerFileChooser")(() => Effect.succeed(false)),
  });
});
export const layer = Layer.effect(ServerBrowser, make);
