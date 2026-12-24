import { ProjectId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestratorMcpThreadImportInput } from "@t3tools/contracts/orchestratorMcp";

import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import { createPendingAttachmentId } from "../../attachmentStore.ts";
import * as HandoffImport from "./HandoffImport.ts";
import { makeMcpTestBaseLayer } from "../../../testkit/McpToolkitSupport.ts";

const layer = Layer.merge(HandoffImport.layer, PendingUploadOwners.layer).pipe(
  Layer.provideMerge(makeMcpTestBaseLayer()),
);

it.effect("checks bundle ownership before looking up the upload", () =>
  Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const owners = yield* PendingUploadOwners.PendingUploadOwners;
    const attachmentId = createPendingAttachmentId("bundle");
    yield* owners.record(attachmentId, "client:sender");

    const failure = yield* handoffs
      .applyBundle({
        projectId: ProjectId.make("project-1"),
        repoRoot: "/unused",
        handoffId: "handoff",
        uploadOwner: "client:other",
        fenced: false,
        bundle: { attachmentId, branch: null, tip: "", snapshot: "" },
      })
      .pipe(Effect.flip);

    expect(failure).toMatchObject({
      code: "invalid_request",
      message: "Only the caller that prepared a pending upload can import it.",
    });
    expect(owners.owns(attachmentId, "client:sender")).toBe(true);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "only a full-access move with a safe destination and its own upload may provision a project",
  () =>
    Effect.gen(function* () {
      const handoffs = yield* HandoffImport.HandoffImport;
      const owners = yield* PendingUploadOwners.PendingUploadOwners;
      const attachmentId = createPendingAttachmentId("bundle");
      yield* owners.record(attachmentId, "sender");
      const input = {
        title: "Test",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
        source: {
          environmentId: EnvironmentId.make("source"),
          threadId: ThreadId.make("thread"),
          handoffId: "test",
        },
        messages: [],
        provisionProject: { title: "app" },
        bundle: { attachmentId, branch: null, tip: "tip", snapshot: "snapshot" },
      };
      const refusal = (
        change: Partial<OrchestratorMcpThreadImportInput>,
        fenced = false,
        owner = "sender",
      ) =>
        handoffs
          .destination({ ...input, ...change }, owner, fenced, () =>
            Effect.die("unexpected import"),
          )
          .pipe(Effect.flip);
      expect(yield* refusal({}, true)).toMatchObject({ code: "capability_denied" });
      for (const change of [
        { projectId: ProjectId.make("existing") },
        { scratch: "scratch" },
        { worktreePath: "/checkout" },
        { bundle: undefined },
      ]) {
        expect((yield* refusal(change)).message).toContain("Provisioning requires");
      }
      for (const unsafe of [
        ...[
          "file:///tmp/x",
          "file:x",
          "/tmp/x",
          "../local",
          "-x",
          "ext::command",
          "foo_bar::cmd",
          "1::cmd",
          "git@host::/tmp/repo",
          "C:\\path",
          "https://host/name\nother",
        ].map((remoteUrl) => ({ remoteUrl })),
        ...["../escape", ".git/config", "/escape", "a\\b", "C:/escape", "a/./b"].map(
          (subdirectory) => ({ subdirectory }),
        ),
      ]) {
        expect(yield* refusal({ provisionProject: { title: "app", ...unsafe } })).toMatchObject({
          code: "invalid_request",
          message: "Invalid repository URL or project subdirectory.",
        });
      }
      expect((yield* refusal({}, false, "other")).message).toBe(HandoffImport.UPLOAD_OWNER_REFUSAL);
      expect((yield* refusal({})).message).toContain("upload was not found");
    }).pipe(Effect.provide(layer)),
);
