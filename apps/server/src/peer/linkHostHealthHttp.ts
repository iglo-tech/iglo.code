import { HostHealthRange } from "@t3tools/contracts/hostHealth";
import {
  PEER_LINK_HOST_CHECK_ROUTE,
  PEER_LINK_LOCAL_JOB_LOG_ROUTE,
  PEER_LINK_LOCAL_JOBS_ROUTE,
  PEER_LINK_HOST_HEALTH_HISTORY_ROUTE,
  PEER_LINK_HOST_HEALTH_SNAPSHOT_ROUTE,
} from "@t3tools/contracts/peerLink";
import { LocalJobLogInput } from "@t3tools/contracts/localJobs";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as HostHealthService from "../hostHealth/HostHealthService.ts";
import { withWorkingAgents } from "../hostHealth/workingAgents.ts";
import * as LocalJobRunner from "../localJobs/LocalJobRunner.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { admitLinkSession, NO_STORE, refusal, withLinkExpiry } from "./linkThreadHttp.ts";

const decodeRange = Schema.decodeUnknownOption(HostHealthRange);
const decodeLogInput = Schema.decodeUnknownOption(LocalJobLogInput);

const snapshotRoute = HttpRouter.add(
  "GET",
  PEER_LINK_HOST_HEALTH_SNAPSHOT_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLinkSession;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const hostHealth = yield* HostHealthService.HostHealthService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const snapshot = yield* withWorkingAgents(threads, yield* hostHealth.latest);
    return withLinkExpiry(
      HttpServerResponse.jsonUnsafe(snapshot, { headers: NO_STORE }),
      admitted.linkExpiresAt,
    );
  }),
);

const historyRoute = HttpRouter.add(
  "GET",
  PEER_LINK_HOST_HEALTH_HISTORY_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLinkSession;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const range = decodeRange(admitted.params.get("range"));
    if (range._tag === "None") return refusal(400, "invalid_request");
    const hostHealth = yield* HostHealthService.HostHealthService;
    const history = yield* hostHealth.readHistory({ range: range.value });
    return withLinkExpiry(
      HttpServerResponse.jsonUnsafe(history, { headers: NO_STORE }),
      admitted.linkExpiresAt,
    );
  }),
);

const checkRoute = HttpRouter.add(
  "POST",
  PEER_LINK_HOST_CHECK_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLinkSession;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const hostHealth = yield* HostHealthService.HostHealthService;
    return withLinkExpiry(
      HttpServerResponse.jsonUnsafe(yield* hostHealth.check, { headers: NO_STORE }),
      admitted.linkExpiresAt,
    );
  }),
);

const localJobsRoute = HttpRouter.add(
  "GET",
  PEER_LINK_LOCAL_JOBS_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLinkSession;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const runner = yield* LocalJobRunner.LocalJobRunner;
    const snapshot = yield* runner.snapshot;
    return withLinkExpiry(
      HttpServerResponse.jsonUnsafe(snapshot, { headers: NO_STORE }),
      admitted.linkExpiresAt,
    );
  }),
);

const localJobLogRoute = HttpRouter.add(
  "GET",
  PEER_LINK_LOCAL_JOB_LOG_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLinkSession;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const tailLines = admitted.params.get("tailLines");
    const input = decodeLogInput({
      jobId: admitted.params.get("jobId"),
      ...(tailLines === null ? {} : { tailLines: Number(tailLines) }),
    });
    if (input._tag === "None") return refusal(400, "invalid_request");
    const runner = yield* LocalJobRunner.LocalJobRunner;
    const log = yield* runner.log(input.value).pipe(Effect.option);
    if (log._tag === "None") return refusal(404, "job_not_found");
    return withLinkExpiry(
      HttpServerResponse.jsonUnsafe(log.value, { headers: NO_STORE }),
      admitted.linkExpiresAt,
    );
  }),
);

/** What an environment serves of its host health and job queue to the environments linked to it. */
export const layer = Layer.mergeAll(
  snapshotRoute,
  historyRoute,
  checkRoute,
  localJobsRoute,
  localJobLogRoute,
);
