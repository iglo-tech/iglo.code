import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { assert, it } from "@effect/vitest";
import * as B from "@t3tools/contracts/bots";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { bot, layer, post, target } from "../../testkit/Bots.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import {
  makeThread,
  threadCreatedEvent,
  TEST_PROVIDER_DRIVER,
  TEST_PROVIDER_INSTANCE_ID,
} from "../../testkit/PersistenceFixtures.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import {
  attachmentFileExtension,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerHttp from "../http.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../peer/PeerLinks.testkit.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as BotAnswerDelivery from "./BotAnswerDelivery.ts";
import * as BotIntakeRouter from "./BotIntakeRouter.ts";
import { makeRemote, makeSend } from "./BotThreads.ts";
import { WorkerdBotsClient } from "./WorkerdBotsClient.ts";

it.effect(
  "lets the paired link cap user-initiated bot calls independently of local launch defaults",
  () =>
    Effect.gen(function* () {
      const remote = makeRemote(
        {
          call: ({ limits }) => {
            assert.deepEqual(limits, { runtimeMode: "full-access", interactionMode: "default" });
            return Effect.fail(
              new OrchestratorMcpFailure({ code: "capability_denied", message: "Peer refused" }),
            );
          },
        },
        {},
      );
      const refusal = yield* Effect.flip(
        remote(
          target.environmentId,
          "thread_send",
          { threadId: target.threadId, message: "Retry" },
          OrchestratorMcpThreadSendResult,
        ),
      );
      assert.equal(refusal.message, "Peer refused");
    }),
);

const image = {
  type: "image",
  name: "shot.png",
  mimeType: "image/png",
  sizeBytes: 600_000,
} as const;

const pdf = {
  type: "file",
  name: "brief.pdf",
  mimeType: "application/pdf",
  sizeBytes: 128,
} as const;

const pastedText = {
  type: "file",
  name: "pasted-text-1.txt",
  mimeType: "text/plain",
  sizeBytes: 64,
  source: { _tag: "pasted-text" as const },
} as const;

it("validates image and file attachments on both bot RPCs", () => {
  const intake = Schema.is(B.IntakeInput);
  const answer = Schema.is(B.AnswerInput);
  assert.isFalse(intake({ botId: bot.id, text: "" }));
  const valid = { ...image, id: createPendingAttachmentId() };
  const validPdf = { ...pdf, id: createPendingAttachmentId(attachmentFileExtension(pdf.name)) };
  const validPasted = {
    ...pastedText,
    id: createPendingAttachmentId(attachmentFileExtension(pastedText.name)),
  };
  assert.isTrue(intake({ botId: bot.id, text: "", attachments: [valid] }));
  assert.isTrue(intake({ botId: bot.id, text: "", attachments: [validPdf, validPasted] }));
  assert.isTrue(answer({ cardId: "card", answer: {}, attachments: [valid, validPdf] }));
  for (const attachments of [
    [{ ...valid, mimeType: "image/svg+xml" }],
    [{ ...valid, sizeBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1 }],
    [{ ...validPdf, sizeBytes: 0 }],
    Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS + 1 }, () => valid),
    Array.from({ length: 9 }, () => ({ ...valid, sizeBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES })),
  ]) {
    assert.isFalse(intake({ botId: bot.id, text: "Check", attachments }));
    assert.isFalse(answer({ cardId: "card", answer: {}, attachments }));
  }
});

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const bytes = new Uint8Array(image.sizeBytes);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  const stage = Effect.fn(function* () {
    const attachment = { ...image, id: createPendingAttachmentId() };
    yield* fs.writeFile(resolveAttachmentPath({ attachmentsDir, attachment })!, bytes);
    return [attachment];
  });
  const pdfBytes = new Uint8Array(pdf.sizeBytes).fill(65);
  const pastedBytes = new Uint8Array(pastedText.sizeBytes).fill(66);
  const stageFile = Effect.fn(function* (
    spec: Omit<Extract<B.BotAttachment, { type: "file" }>, "id">,
    content: Uint8Array,
  ) {
    const attachment = {
      ...spec,
      id: createPendingAttachmentId(attachmentFileExtension(spec.name)),
    };
    yield* fs.writeFile(resolveAttachmentPath({ attachmentsDir, attachment })!, content);
    return attachment;
  });
  return {
    fs,
    attachmentsDir,
    bytes,
    pdfBytes,
    pastedBytes,
    stage,
    stageFile,
    client: yield* WorkerdBotsClient,
  };
});

const support = McpToolkitSupport.makeMcpTestBaseLayer({
  adapterRegistry: ProviderAdapterRegistry.layerSingle(
    McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId: TEST_PROVIDER_INSTANCE_ID,
      driver: TEST_PROVIDER_DRIVER,
      model: "gpt-5.4",
      cwd: process.cwd(),
      capabilities: CodexProviderCapabilities,
      turns: [],
    }),
  ),
});
const testLayer = Layer.mergeAll(layer, DocumentText.layer.pipe(Layer.provideMerge(support)));

it.effect(
  "claims local task and reply uploads into the worker before storing compact answers",
  () =>
    Effect.gen(function* () {
      const { client, fs, attachmentsDir, bytes, stage } = yield* setup;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const sink = yield* EventSink.EventSinkV2;
      const send = yield* makeSend(target.environmentId, () => Effect.die("unexpected remote"));
      const intake = yield* BotIntakeRouter.make(
        {
          launch: () =>
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              yield* sink
                .write({
                  events: [threadCreatedEvent("bot:worker", makeThread(target.threadId, now), now)],
                })
                .pipe(Effect.orDie);
              return target;
            }),
          send,
        },
        () => Effect.die("unexpected generation"),
      );
      const delivery = yield* BotAnswerDelivery.make(send, () => Effect.void);
      const first = yield* intake({ botId: bot.id, text: "", attachments: yield* stage() });
      assert.equal(first.title, "Image message");
      yield* intake({
        botId: bot.id,
        text: "Compare",
        targetThread: target,
        attachments: yield* stage(),
      });
      for (const answer of [
        {},
        { freeText: "Ship" },
        { selectedOptionIds: ["a"], itemComments: { b: "Later" } },
      ]) {
        const { card } = yield* client.post(post);
        const result = yield* delivery.answer({
          cardId: card.id,
          answer,
          attachments: yield* stage(),
        });
        assert.deepEqual(result.card.answer, {
          ...answer,
          freeText: answer.freeText ?? "[1 image attached]",
        });
      }
      const reply = yield* client.post({ ...post, kind: "reply", items: [] });
      const replyResult = yield* delivery.answer({
        cardId: reply.card.id,
        answer: {},
        attachments: yield* stage(),
      });
      assert.deepEqual(replyResult.card.answer, { freeText: "[1 image attached]" });
      const { messages } = yield* threads.getThreadRecords(target.threadId, ["messages"]);
      assert.lengthOf(messages, 6);
      assert.includeMembers(
        messages.map((message) => message.text),
        [
          "Image message",
          "Compare",
          "## Choose (question)\nNote: Ship",
          "## Choose (question)\nSelected: One\n- [Two]: Later\nNote: [1 image attached]",
          "## Choose (reply)\nNote: [1 image attached]",
        ],
      );
      for (const message of messages) {
        assert.lengthOf(message.attachments, 1);
        const attachment = message.attachments[0]!;
        assert.isTrue(attachment.id.startsWith("worker-"));
        const stored = yield* fs.readFile(resolveAttachmentPath({ attachmentsDir, attachment })!);
        assert.isTrue(Buffer.from(stored).equals(bytes));
      }

      // Non-image files, pasted text, and mixed image+file attachments.
      const { pdfBytes, pastedBytes, stageFile } = yield* setup;
      const fileIntake = yield* intake({
        botId: bot.id,
        text: "",
        targetThread: target,
        attachments: [yield* stageFile(pdf, pdfBytes)],
      });
      assert.equal(fileIntake.threadId, target.threadId);
      const fileCard = yield* client.post({ ...post, kind: "reply", items: [] });
      const fileReply = yield* delivery.answer({
        cardId: fileCard.card.id,
        answer: {},
        attachments: [yield* stageFile(pastedText, pastedBytes)],
      });
      assert.deepEqual(fileReply.card.answer, { freeText: "[1 file attached]" });
      const mixedCard = yield* client.post({ ...post, kind: "reply", items: [] });
      const mixedReply = yield* delivery.answer({
        cardId: mixedCard.card.id,
        answer: {},
        attachments: [...(yield* stage()), yield* stageFile(pdf, pdfBytes)],
      });
      assert.deepEqual(mixedReply.card.answer, { freeText: "[2 attachments]" });

      const afterFiles = (yield* threads.getThreadRecords(target.threadId, ["messages"])).messages;
      assert.lengthOf(afterFiles, 9);
      const pdfMsg = afterFiles.find((m) => m.text === "Attachment message");
      assert.isDefined(pdfMsg);
      assert.equal(pdfMsg!.attachments[0]?.type, "file");
      assert.equal(pdfMsg!.attachments[0]?.name, "brief.pdf");
      const pastedMsg = afterFiles.find((m) => m.text.includes("[1 file attached]"));
      assert.isDefined(pastedMsg);
      const pastedAttachment = pastedMsg!.attachments[0];
      assert.deepEqual(
        pastedAttachment && "source" in pastedAttachment ? pastedAttachment.source : undefined,
        { _tag: "pasted-text" },
      );
      const mixedMsg = afterFiles.find((m) => m.text.includes("[2 attachments]"));
      assert.isDefined(mixedMsg);
      assert.lengthOf(mixedMsg!.attachments, 2);
    }).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("unexpected HTTP")),
      ),
      Effect.provide(testLayer),
    ),
);

it.live(
  "delivers images over a paired link and leaves a reply open on upload or send failure",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { client, bytes, pdfBytes, pastedBytes, stage, stageFile } = yield* setup;
        const remote = descriptorOf("peer", "Peer");
        const { environmentId } = remote;
        const box = yield* Layer.build(
          AssetSigner.layer.pipe(Layer.provideMerge(testLayer), Layer.fresh),
        );
        const boxLayer = Layer.succeedContext(box);
        const served = yield* servePeer(
          remote,
          McpHttpServer.layerAttachmentToolkit.pipe(Layer.provide(boxLayer)),
          ServerHttp.layerAttachmentUploadRoute,
        ).pipe(Effect.provide(boxLayer));
        const context = yield* Layer.build(
          layerLinkingEnvironment(descriptorOf(target.environmentId, "Local")),
        );
        const links = Context.get(context, PeerLinks.PeerLinks);
        const peer = Context.get(context, PeerMcpClient.PeerMcpClient);
        yield* linkTo(links, served, "full-access");
        const now = yield* DateTime.now;
        const sink = Context.get(box, EventSink.EventSinkV2);
        yield* sink.write({
          events: [threadCreatedEvent("bot:worker", makeThread(target.threadId, now), now)],
        });
        let fail: "upload" | "send" | undefined;
        const http = yield* HttpClient.HttpClient;
        const send = yield* makeSend(
          target.environmentId,
          makeRemote(
            {
              call: (input) =>
                peer.call(
                  fail === "send" && input.tool === "thread_send_attachments"
                    ? {
                        ...input,
                        limits: { runtimeMode: "approval-required", interactionMode: "default" },
                      }
                    : input,
                ),
            },
            links,
          ),
        ).pipe(
          Effect.provideService(PeerLinks.PeerLinks, links),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              assert.isTrue(request.url.startsWith(served.url + "/api/attachments/upload/"));
              assert.isUndefined(request.headers.authorization);
              assert.isTrue(request.body._tag === "Uint8Array");
              if (fail === "upload")
                return Effect.succeed(
                  HttpClientResponse.fromWeb(request, new Response(null, { status: 413 })),
                );
              return http.execute(request);
            }),
          ),
        );
        const intake = yield* BotIntakeRouter.make(
          { launch: () => Effect.succeed({ ...target, environmentId }), send },
          () => Effect.die("unexpected generation"),
        );
        yield* intake({
          botId: bot.id,
          text: "Look",
          forceNewThread: true,
          attachments: yield* stage(),
        });
        const delivery = yield* BotAnswerDelivery.make(send, () => Effect.void);
        const { card } = yield* client.post({ ...post, environmentId, kind: "done", items: [] });
        const entry = {
          cardId: card.id,
          answer: { action: "ack" as const },
          attachments: yield* stage(),
        };
        for (fail of ["upload", "send"] as const) {
          yield* Effect.flip(delivery.answer(entry));
          assert.equal((yield* client.getCard(card.id)).status, "open");
        }
        fail = undefined;
        const result = yield* delivery.answer(entry);
        assert.deepEqual(result.card.answer, { action: "ack", freeText: "[1 image attached]" });
        const threads = Context.get(box, ThreadManagement.ThreadManagementService);
        const { messages } = yield* threads.getThreadRecords(target.threadId, ["messages"]);
        assert.deepEqual(
          messages.map((message) => message.text),
          ["Look", "## Choose (done)\nAction: ack\nNote: [1 image attached]"],
        );
        assert.equal(messages[0]?.context?.botReplyTo?.intakeBotId, bot.id);
        assert.deepEqual(messages[1]?.context?.botReplyTo?.cardIds, [card.id]);
        for (const message of messages) {
          assert.lengthOf(message.attachments, 1);
          assert.include(message.attachments[0]!, image);
          assert.isTrue(message.attachments[0]!.id.startsWith("worker-"));
        }

        // Non-image files & pasted-text attachments over paired link.
        const remoteFileCard = yield* client.post({
          ...post,
          environmentId,
          kind: "reply",
          items: [],
        });
        const remoteFileResult = yield* delivery.answer({
          cardId: remoteFileCard.card.id,
          answer: {},
          attachments: [yield* stageFile(pdf, pdfBytes), yield* stageFile(pastedText, pastedBytes)],
        });
        assert.deepEqual(remoteFileResult.card.answer, { freeText: "[2 files attached]" });
        const remoteMessages = (yield* threads.getThreadRecords(target.threadId, ["messages"]))
          .messages;
        assert.lengthOf(remoteMessages, 3);
        assert.lengthOf(remoteMessages[2]?.attachments ?? [], 2);
        assert.include(remoteMessages[2]!.attachments[0]!, {
          type: "file",
          name: "brief.pdf",
          mimeType: "application/pdf",
          sizeBytes: pdf.sizeBytes,
        });
        assert.include(remoteMessages[2]!.attachments[1]!, {
          type: "file",
          name: "pasted-text-1.txt",
          mimeType: "text/plain",
          sizeBytes: pastedText.sizeBytes,
        });
        const remotePasted = remoteMessages[2]!.attachments[1];
        assert.deepEqual(
          remotePasted && "source" in remotePasted ? remotePasted.source : undefined,
          { _tag: "pasted-text" },
        );

        // Oversized direct file (>50 MiB) fails clearly before uploading to a linked environment.
        const oversizedId = createPendingAttachmentId(".bin");
        const oversized: B.BotAttachment = {
          type: "file",
          id: oversizedId,
          name: "huge.bin",
          mimeType: "application/octet-stream",
          sizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1,
        };
        const oversizedErr = yield* Effect.flip(
          send({ environmentId, threadId: target.threadId }, "Too big", undefined, [oversized]),
        );
        assert.include(oversizedErr.message, "Linked environments accept files up to 50 MiB.");
        assert.isTrue(bytes.byteLength > 0);
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(testLayer, NodeHttpServer.layerTest, FetchHttpClient.layer)),
    ),
);
