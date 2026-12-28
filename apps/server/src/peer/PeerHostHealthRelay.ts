import {
  HostCheckResult,
  HostHealthHistory,
  HostHealthSnapshot,
  type PeerLinkHostHealthHistoryInput,
  type PeerLinkHostHealthInput,
  PeerLinkHostHealthReadError,
} from "@t3tools/contracts/hostHealth";
import {
  PEER_LINK_HOST_CHECK_ROUTE,
  PEER_LINK_LOCAL_JOB_LOG_ROUTE,
  PEER_LINK_LOCAL_JOBS_ROUTE,
  PEER_LINK_HOST_HEALTH_HISTORY_ROUTE,
  PEER_LINK_HOST_HEALTH_SNAPSHOT_ROUTE,
  type PeerLinkError,
} from "@t3tools/contracts/peerLink";
import * as Cause from "effect/Cause";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import {
  LocalJobLog,
  LocalJobQueueSnapshot,
  type PeerLinkLocalJobLogInput,
  type PeerLinkLocalJobsInput,
} from "@t3tools/contracts/localJobs";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PeerLinks from "./PeerLinks.ts";

/**
 * Reads a linked environment's host health for a client of this environment, over the link this
 * environment already holds. Read only, and nothing is kept here between reads.
 */
export class PeerHostHealthRelay extends Context.Service<
  PeerHostHealthRelay,
  {
    readonly check: (
      input: PeerLinkHostHealthInput,
    ) => Effect.Effect<HostCheckResult, PeerLinkHostHealthReadError>;
    readonly snapshot: (
      input: PeerLinkHostHealthInput,
    ) => Effect.Effect<HostHealthSnapshot, PeerLinkHostHealthReadError>;
    readonly history: (
      input: PeerLinkHostHealthHistoryInput,
    ) => Effect.Effect<HostHealthHistory, PeerLinkHostHealthReadError>;
    readonly localJobs: (
      input: PeerLinkLocalJobsInput,
    ) => Effect.Effect<LocalJobQueueSnapshot, PeerLinkHostHealthReadError>;
    readonly localJobLog: (
      input: PeerLinkLocalJobLogInput,
    ) => Effect.Effect<LocalJobLog, PeerLinkHostHealthReadError>;
  }
>()("t3/peer/PeerHostHealthRelay") {}

const decodeCheck = Schema.decodeUnknownEffect(HostCheckResult);
const decodeSnapshot = Schema.decodeUnknownEffect(HostHealthSnapshot);
const decodeHistory = Schema.decodeUnknownEffect(HostHealthHistory);
const decodeLocalJobs = Schema.decodeUnknownEffect(LocalJobQueueSnapshot);
const decodeLocalJobLog = Schema.decodeUnknownEffect(LocalJobLog);
const decodeRefusal = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String }));

const unreachable = (label: string) =>
  new PeerLinkHostHealthReadError({
    reason: "unreachable",
    label,
    message: `${label} did not answer.`,
  });

const incompatible = (label: string, what = "host health") =>
  new PeerLinkHostHealthReadError({
    reason: "incompatible",
    label,
    message: `${label} runs a version that does not share ${what} over a link. Update it to see it here.`,
  });

const fromLinkError = (error: PeerLinkError, label: string) =>
  new PeerLinkHostHealthReadError({
    reason:
      error.reason === "unknown_link" ||
      error.reason === "expired" ||
      error.reason === "incompatible"
        ? error.reason
        : "unreachable",
    label,
    message: `${label} is unavailable.`,
  });

const fromStatus = (status: number, code: string | undefined, label: string) => {
  if (code === "job_not_found") {
    return new PeerLinkHostHealthReadError({
      reason: "unreachable",
      label,
      message: `${label} no longer keeps that job.`,
    });
  }
  if (status === 404) return incompatible(label);
  if (status === 401 || status === 403) {
    return new PeerLinkHostHealthReadError({
      reason: "rejected",
      label,
      message:
        code === "linked_environments_off"
          ? `${label} has Linked environments turned off. Turn it on in its Settings → Labs.`
          : `${label} refused the read. Its link may have been revoked there; link it again.`,
    });
  }
  return unreachable(label);
};

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;

  const read = Effect.fn("PeerHostHealthRelay.read")(function* <A>(
    input: PeerLinkHostHealthInput,
    route: string,
    params: Record<string, string>,
    decode: (body: unknown) => Effect.Effect<A, Schema.SchemaError>,
    capability: keyof ExecutionEnvironmentCapabilities = "linkHostHealth",
  ) {
    if (links.disabled !== undefined) {
      return yield* new PeerLinkHostHealthReadError({
        reason: "disabled",
        label: null,
        message: links.disabled,
      });
    }
    const link = yield* links.get(input.environmentId).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Could not read the host health link.", { reason: error.reason }),
      ),
      Effect.mapError(
        () =>
          new PeerLinkHostHealthReadError({
            reason: "unreachable",
            label: null,
            message: "This environment could not read its links.",
          }),
      ),
    );
    if (Option.isNone(link)) {
      return yield* new PeerLinkHostHealthReadError({
        reason: "unknown_link",
        label: null,
        message: "This environment is no longer linked to that one.",
      });
    }
    const { label } = link.value;
    const resolved = yield* links
      .resolve(input.environmentId)
      .pipe(Effect.mapError((error) => fromLinkError(error, label)));
    const checking = route === PEER_LINK_HOST_CHECK_ROUTE;
    if (
      resolved.capabilities[capability] !== true ||
      (checking && resolved.capabilities.hostCheck !== true)
    )
      return yield* incompatible(label, capability === "localJobs" ? "its job queue" : undefined);
    // Never pass a decode error or HTTP request carrying the peer bearer to a client.
    const readError = (error: unknown) =>
      checking && Cause.isTimeoutError(error)
        ? new PeerLinkHostHealthReadError({
            reason: "timeout",
            label,
            message: `${label} did not answer in time.`,
          })
        : unreachable(label);
    const timeout = checking ? "65 seconds" : PeerLinks.probeTimeout(resolved.url);
    const query = new URLSearchParams(params);
    const response = yield* httpClient
      .execute(
        (checking ? HttpClientRequest.post : HttpClientRequest.get)(
          `${resolved.url}${route}?${query}`,
        ).pipe(HttpClientRequest.setHeaders({ authorization: `Bearer ${resolved.token}` })),
      )
      .pipe(
        Effect.timeout(timeout),
        Effect.mapError(readError),
        Effect.tapError((error) =>
          links.recordOutcome(input.environmentId, { error: error.message }),
        ),
      );
    if (response.status !== 200) {
      const refused = yield* response.json.pipe(
        Effect.timeout(timeout),
        Effect.map(decodeRefusal),
        Effect.orElseSucceed(() => Option.none()),
      );
      const code = Option.getOrUndefined(refused)?.error;
      const failure = fromStatus(response.status, code, label);
      // A pruned job is an answer from a healthy link, not a link problem.
      yield* links.recordOutcome(input.environmentId, {
        error: code === "job_not_found" ? null : failure.message,
      });
      return yield* failure;
    }
    yield* links.recordOutcome(input.environmentId, { error: null });
    // A peer renews a link each time it is used, and says when it now ends.
    const renewed = Option.flatMap(
      Option.fromNullishOr(response.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
      DateTime.make,
    );
    if (Option.isSome(renewed)) yield* links.recordExpiry(input.environmentId, renewed.value);
    return yield* response.json.pipe(
      Effect.timeout(timeout),
      Effect.flatMap(decode),
      Effect.mapError(readError),
    );
  });

  return PeerHostHealthRelay.of({
    check: Effect.fn("PeerHostHealthRelay.check")(function* (input) {
      return yield* read(input, PEER_LINK_HOST_CHECK_ROUTE, {}, decodeCheck);
    }),
    snapshot: Effect.fn("PeerHostHealthRelay.snapshot")(function* (input) {
      return yield* read(input, PEER_LINK_HOST_HEALTH_SNAPSHOT_ROUTE, {}, decodeSnapshot);
    }),
    history: Effect.fn("PeerHostHealthRelay.history")(function* (input) {
      const params = { range: input.range };
      return yield* read(input, PEER_LINK_HOST_HEALTH_HISTORY_ROUTE, params, decodeHistory);
    }),
    localJobs: Effect.fn("PeerHostHealthRelay.localJobs")(function* (input) {
      return yield* read(input, PEER_LINK_LOCAL_JOBS_ROUTE, {}, decodeLocalJobs, "localJobs");
    }),
    localJobLog: Effect.fn("PeerHostHealthRelay.localJobLog")(function* (input) {
      const params = {
        jobId: input.jobId,
        ...(input.tailLines === undefined ? {} : { tailLines: String(input.tailLines) }),
      };
      return yield* read(
        input,
        PEER_LINK_LOCAL_JOB_LOG_ROUTE,
        params,
        decodeLocalJobLog,
        "localJobs",
      );
    }),
  });
});

export const layer = Layer.effect(PeerHostHealthRelay, make);
