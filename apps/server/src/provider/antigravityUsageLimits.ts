import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import type { AntigravitySettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { sortUsageWindows } from "@t3tools/shared/usageLimits";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  clampPercent,
  makeUnavailableUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

import {
  antigravityDeviceFileStorage,
  antigravityUsageEnvironment,
  resolveAntigravityCaBundle,
} from "./antigravityAuthSupport.ts";
import {
  antigravityAppDirectory,
  isAntigravityDeviceProfile,
} from "./acp/AntigravityProfilePaths.ts";
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";

/** The first release with `agy usage`. */
const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";

const UPDATE_MESSAGE = `Update Antigravity to ${ANTIGRAVITY_USAGE_MIN_VERSION} or newer to see limits.`;
const SIGN_IN_MESSAGE = "Sign in with Google to see Antigravity limits.";
const FAILED_MESSAGE = "Could not read Antigravity limits. Refresh provider status to retry.";

const UsageBucket = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.String),
});

const UsageOutput = Schema.Struct({
  status: Schema.String,
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          description: Schema.optional(Schema.Unknown),
          buckets: Schema.optional(Schema.Array(UsageBucket)),
        }),
      ),
    }),
  }),
});
const SignInRecord = Schema.Struct({ id_token_email: Schema.optional(Schema.String) });
const decodeSignInRecord = Schema.decodeUnknownOption(Schema.fromJsonString(SignInRecord));

/** The signed-in Google e-mail in agy's stored sign-in, which go-keyring encodes on macOS. */
export function antigravitySignInEmail(stored: string): string | undefined {
  const text = stored.trim();
  const encoded = /^go-keyring-(base64|encoded):/.exec(text);
  const json = encoded
    ? Buffer.from(
        text.slice(encoded[0].length),
        encoded[1] === "base64" ? "base64" : "hex",
      ).toString("utf8")
    : text;
  const email = Option.getOrUndefined(decodeSignInRecord(json))
    ?.id_token_email?.trim()
    .toLowerCase();
  return email || undefined;
}

const decodeUsageOutput = Schema.decodeUnknownOption(Schema.fromJsonString(UsageOutput));

const WINDOWS: Record<
  string,
  { kind: ServerProviderUsageWindow["kind"]; label: string; mins: number }
> = {
  "5h": { kind: "session", label: "Session", mins: 5 * 60 },
  weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
};

/** Maps `agy usage --json` output; groups such as Gemini and Claude/GPT are metered apart. */
function antigravityUsageOutputToLimits(
  stdout: string,
  checkedAt: string,
): ServerProviderUsageLimits {
  const decoded = decodeUsageOutput(stdout.trim());
  if (Option.isNone(decoded) || decoded.value.status !== "SUCCESS") {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: FAILED_MESSAGE,
    });
  }
  const { groups } = decoded.value.command.data;
  // Managed accounts can return SUCCESS with instructions instead of quota readings.
  // An unexplained empty result is still a failed probe, so it preserves the last good limits.
  if (
    groups.every((group) => group.buckets?.length === 0) &&
    groups.some(
      ({ description }) =>
        typeof description === "string" &&
        /contact your administrator for usage details/i.test(description),
    )
  ) {
    return {
      ...makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message:
          "Google does not report remaining quota for this account. Ask your administrator for usage details.",
      }),
      externalUsage: {
        label: "Antigravity quota",
        url: "https://docs.cloud.google.com/gemini-enterprise/client/team/admin/manage-antigravity",
      },
    };
  }
  const windows: ServerProviderUsageWindow[] = [];
  let skipped = false;
  for (const group of groups) {
    const name = group.name?.trim().replace(/^(gemini|claude and gpt)\s+models$/i, "$1");
    for (const bucket of group.buckets ?? []) {
      const fraction = bucket.remaining_fraction;
      if (fraction === undefined || !Number.isFinite(fraction)) continue;
      const window = WINDOWS[bucket.window ?? ""];
      const family =
        name ||
        (bucket.id.startsWith("gemini-")
          ? "Gemini"
          : bucket.id.startsWith("3p-")
            ? "Claude and GPT"
            : "Antigravity");
      const reset = DateTime.make(bucket.reset_time ?? "");
      // An untouched bucket reports the Unix epoch: its window has not started.
      const resetsAt =
        Option.isSome(reset) && DateTime.toEpochMillis(reset.value) > 0
          ? DateTime.formatIso(reset.value)
          : undefined;
      // Accounts without pooled quota, such as Pay-as-you-go, get a full per-model bucket with
      // no window or reset for every model. Those rows measure nothing.
      if (!bucket.window && !resetsAt && fraction >= 1) {
        skipped = true;
        continue;
      }
      // Treat <0.5% remaining (displayed as 0% left) as exhausted so recovery waits for reset.
      const used = clampPercent((1 - fraction) * 100);
      windows.push({
        id: bucket.id,
        kind: window?.kind ?? "other",
        label:
          window && family.toLowerCase() === "gemini"
            ? window.label
            : `${family} ${window?.kind ?? (bucket.name?.trim() || "quota")}`,
        usedPercent: used >= 99.5 ? 100 : used,
        ...(resetsAt ? { resetsAt } : {}),
        ...(window ? { windowDurationMins: window.mins } : {}),
      });
    }
  }
  return windows.length > 0
    ? { checkedAt, windows: sortUsageWindows(ProviderDriverKind.make("antigravity"), windows) }
    : skipped
      ? makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" })
      : makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message: "Antigravity did not return usable quota information.",
        });
}

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly environment: NodeJS.ProcessEnv;
  /** The executable sessions use, held for the duration of the read. */
  readonly executable: Effect.Effect<
    { readonly executablePath: string; readonly version: string | null },
    AntigravityInstallationError,
    Scope.Scope
  >;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const crypto = yield* Digest.Digest;
  const platform = yield* HostProcess.Platform;
  const userHome = yield* HostProcess.HomeDirectory;
  const caBundlePath = yield* resolveAntigravityCaBundle(platform, input.environment);
  const geminiHome = path.resolve(input.profileDirectory);
  const device = isAntigravityDeviceProfile(geminiHome);
  const usageHome = path.join(geminiHome, "usage-home");
  const cliDirectory = path.join(usageHome, ".gemini", "antigravity-cli");

  // Extra POSIX instances need a separate HOME to redirect `agy usage` to their file.
  const usageHomeFor = Effect.fn("AntigravityUsage.home")(function* () {
    if (device) return path.dirname(geminiHome);
    if (platform !== "linux" && platform !== "darwin") return userHome;
    const acpDirectory = antigravityAppDirectory(geminiHome);
    const linked = yield* fs.readLink(cliDirectory).pipe(Effect.option);
    if (Option.isNone(linked) || linked.value !== acpDirectory) {
      yield* fs.remove(cliDirectory, { recursive: true, force: true });
      yield* fs.makeDirectory(path.dirname(cliDirectory), { recursive: true, mode: 0o700 });
      yield* fs.symlink(acpDirectory, cliDirectory);
    }
    return usageHome;
  });
  const collect = Effect.fn("AntigravityUsage.collect")(function* (command: ChildProcess.Command) {
    const child = yield* spawner.spawn(command);
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: 256 * 1024 }),
        collectUint8StreamText({ stream: child.stderr, maxBytes: 16 * 1024 }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    return { stdout: stdout.text, stderr: stderr.text, exitCode: Number(exitCode) };
  });

  // agy reports no account, so readings pool across machines by a hash of the e-mail in the
  // session's stored sign-in; only that field is read, and nothing leaves this process.
  const storedSignIn = Effect.gen(function* () {
    if (!device) {
      if (platform !== "linux" && platform !== "darwin") return undefined;
      return yield* fs.readFileString(
        path.join(antigravityAppDirectory(geminiHome), "antigravity-oauth-token"),
      );
    }
    if (platform !== "darwin") return undefined;
    // go-keyring stores it through `security`, so reading it back the same way asks no permission.
    const result = yield* collect(
      ChildProcess.make(
        "/usr/bin/security",
        ["find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"],
        { shell: false, stdin: "ignore" },
      ),
    );
    return result.exitCode === 0 ? result.stdout : undefined;
  });
  const accountFingerprint = Effect.fn("AntigravityUsage.accountFingerprint")(
    function* (deviceEmail: string | undefined) {
      const email = device
        ? (deviceEmail ?? antigravitySignInEmail((yield* storedSignIn) ?? ""))
        : antigravitySignInEmail((yield* storedSignIn) ?? "");
      if (!email) return undefined;
      const digest = yield* crypto.digest(
        Digest.sha256,
        new TextEncoder().encode(`google-email\0${email}`),
      );
      return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
    },
    Effect.scoped,
    Effect.orElseSucceed(() => undefined),
  );

  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    // API-key and Agent Platform sign-ins have no account quota.
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    const executable = yield* input.executable;
    if (
      executable.version !== null &&
      compareSemverVersions(executable.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
    ) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: UPDATE_MESSAGE,
      });
    }
    const home = yield* usageHomeFor();
    const env = antigravityUsageEnvironment({
      platform,
      baseEnv: input.environment,
      deviceFileStorage: yield* antigravityDeviceFileStorage(
        platform,
        geminiHome,
        input.environment,
        spawner,
      ),
      geminiHome,
      home,
      authMethod: input.authMethod,
      caBundlePath,
    });
    const run = Effect.fn("AntigravityUsage.run")(function* (args: ReadonlyArray<string>) {
      const resolved = yield* resolveSpawnCommand(executable.executablePath, args, { env });
      return yield* collect(
        ChildProcess.make(resolved.command, resolved.args, {
          cwd: home,
          env,
          extendEnv: false,
          shell: resolved.shell,
          stdin: "ignore",
        }),
      );
    }, Effect.scoped);
    const { stdout, stderr, exitCode } = yield* run(["usage", "--json"]);
    if (exitCode === 0) {
      const limits = antigravityUsageOutputToLimits(stdout, checkedAt);
      if (limits.unavailable?.reason === "probeFailed") return limits;
      // agy can keep the device's sign-in in a keyring or one of two files.
      const status = device
        ? yield* run(["login", "--status"]).pipe(
            Effect.timeout("10 seconds"),
            Effect.orElseSucceed(() => undefined),
          )
        : undefined;
      const email =
        status?.exitCode === 0
          ? /^Signed in as (\S+@\S+)/m.exec(status.stdout)?.[1]?.toLowerCase()
          : undefined;
      const fingerprint = yield* accountFingerprint(email);
      return fingerprint ? { ...limits, credentialFingerprint: fingerprint } : limits;
    }
    if (/please sign in/i.test(stderr)) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    // A custom executable has no known version until it rejects the subcommand.
    if (/unexpected argument "usage"/.test(stderr)) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: UPDATE_MESSAGE,
      });
    }
    return yield* Effect.logWarning("Antigravity usage read failed.", { exitCode }).pipe(
      Effect.as(
        makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message: FAILED_MESSAGE }),
      ),
    );
  });

  return {
    probe: read.pipe(
      Effect.scoped,
      Effect.timeout("30 seconds"),
      Effect.catch(() =>
        Effect.map(DateTime.now, (now) =>
          makeUnavailableUsageLimits({
            checkedAt: DateTime.formatIso(now),
            reason: "probeFailed",
            message: FAILED_MESSAGE,
          }),
        ),
      ),
    ),
  };
});
