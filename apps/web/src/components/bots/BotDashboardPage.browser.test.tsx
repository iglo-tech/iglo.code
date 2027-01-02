import { CustomSnoozeDialogHost } from "../LazyRootDialogs";
import { SidebarBotRow } from "../sidebar/SidebarBotRow";
import { randomUUID } from "../../lib/utils";
import { useSearch } from "@tanstack/react-router";
import "../../index.css";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { RunId } from "@t3tools/contracts/baseSchemas";
import { stuckCardKey, type BotCardRecord, type BotCardEnrichment } from "@t3tools/contracts/bots";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { fakeTimers, render } from "../../../test/render";
import { updateClientSettings } from "../../hooks/useSettings";
import {
  applyPreviewServerEvent,
  reconcilePreviewServerSessions,
  resetPreviewStateForTests,
} from "../../previewStateStore";
import { useRightPanelStore } from "../../rightPanelStore";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import type { BotCommands } from "../../state/bots";
import { startAgentOpenedPreviews } from "../preview/agentOpenedPreviews";
import { Dashboard as DashboardView } from "./BotDashboardPage";
import { bot, card } from "../../../test/fixtures/botFixtures";

function fixture(cards: BotCardRecord[] = [card("a")]) {
  const commands = {
    answer: vi.fn<BotCommands["answer"]>().mockResolvedValue(null),
    batch: vi.fn<BotCommands["batch"]>().mockResolvedValue(null),
    status: vi.fn<BotCommands["status"]>().mockResolvedValue(null),
    action: vi.fn<BotCommands["action"]>().mockResolvedValue(null),
    archive: vi.fn<BotCommands["archive"]>().mockResolvedValue(null),
    upsert: vi.fn<BotCommands["upsert"]>().mockResolvedValue(null),
    intake: vi.fn<BotCommands["intake"]>().mockResolvedValue(null),
  };
  return {
    cards,
    bots: [bot],
    commands,
    loading: false,
    error: null,
    schemaError: false,
    pageBehindVersion: null as string | null,
    unavailable: false,
    canEdit: true,
    draftScope: randomUUID(),
  };
}
function Dashboard(props: React.ComponentProps<typeof DashboardView>) {
  const { card } = useSearch({ strict: false });
  return <DashboardView {...props} selectedCardId={card} />;
}
const button = (name: string) => page.getByRole("button", { name, exact: true });

it("limits the inbox to open cards and restores dismissed cards", async () => {
  await page.viewport(1200, 820);
  const data = fixture([card("a"), card("history", { status: "answered", title: "Past answer" })]);
  await using screen = await render(<Dashboard data={data} />);
  expect(screen.container.textContent).not.toMatch(/Working threads|Idle threads|Past answer/);
  await expect
    .element(screen.getByRole("link", { name: "Open thread" }))
    .toHaveAttribute("href", "/local/thread");
  const dismissed = card("a", { status: "dismissed" });
  data.commands.status.mockResolvedValueOnce({ card: dismissed, version: 1 });
  await button("More actions").click();
  await page.getByRole("menuitem", { name: "Dismiss", exact: true }).click();
  expect(data.commands.status).toHaveBeenLastCalledWith({ cardId: "a", status: "dismissed" });
  await expect.poll(() => screen.router!.state.location.searchStr).toBe("");
  await screen.rerender(<Dashboard data={{ ...data, cards: [dismissed] }} />);
  expect(screen.container.textContent).not.toContain("Choose a rollout");
  await button("Dismissed (1)").click();
  await page.getByRole("menuitem", { name: "Choose a rollout strategy" }).click();
  await button("Move back to Open").click();
  expect(data.commands.status).toHaveBeenLastCalledWith({ cardId: "a", status: "open" });
});

it("offers Retry only on a card about stuck work, with no model chosen", async () => {
  const stuck = card("stuck", {
    kind: "blocker",
    items: [],
    selectionMode: "none",
    dedupeKey: stuckCardKey(RunId.make("run")),
  });
  const data = fixture([stuck]);
  await using screen = await render(<Dashboard data={data} />);
  await expect.element(screen.getByText("Choose another model")).toBeVisible();
  await button("Retry").click();
  expect(data.commands.answer).toHaveBeenLastCalledWith({
    cardId: "stuck",
    answer: {},
    resume: {},
  });
  const setupKey = stuckCardKey(RunId.make("run"), 1);
  await screen.rerender(
    <Dashboard data={{ ...data, cards: [{ ...stuck, dedupeKey: setupKey }] }} />,
  );
  await expect.element(button("Retry")).toBeVisible();
  await expect.element(screen.getByText("Choose another model")).not.toBeInTheDocument();
  await screen.rerender(
    <Dashboard data={{ ...data, cards: [{ ...stuck, dedupeKey: "other" }] }} />,
  );
  await expect.element(button("Retry")).not.toBeInTheDocument();
});

it("resnoozes a legacy card with a preset or custom duration and wakes it in place", async () => {
  using _clock = fakeTimers();
  vi.setSystemTime(new Date("2026-01-15T10:00:00Z"));
  const data = fixture([card("a", { status: "later" }), card("b", { title: "Next card" })]);
  const view = (cards: BotCardRecord[]) => (
    <>
      <Dashboard data={{ ...data, cards }} />
      <CustomSnoozeDialogHost />
    </>
  );
  await using screen = await render(view(data.cards), { router: "/bots?card=a" });
  await expect.element(button("Later (1)")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Snoozed")).toBeVisible();
  const snooze = async () => {
    await button("More actions").click();
    await page.getByRole("menuitem", { name: "Snooze", exact: true }).click();
  };
  await snooze();
  await page.getByRole("menuitem", { name: /In 1 hour/ }).click();
  const first = data.commands.status.mock.calls[0]![0];
  expect(first).toMatchObject({ cardId: "a", status: "later" });
  const wakeMinute = (ms: number | null | undefined) => new Date(ms!).toISOString().slice(0, 16);
  expect(wakeMinute(first.snoozedUntil)).toBe("2026-01-15T11:00");
  const timed = card("a", first);
  await screen.rerender(view([timed, ...data.cards.slice(1)]));
  await expect.element(screen.getByText("1h", { exact: true })).toBeVisible();
  data.commands.status.mockResolvedValueOnce({ card: timed, version: 2 });
  await snooze();
  await page.getByRole("menuitem", { name: "Custom…" }).click();
  await expect.element(page.getByRole("dialog", { name: "Custom snooze" })).toBeVisible();
  await button("Duration").click();
  await button("Snooze").click();
  await expect.poll(() => data.commands.status.mock.calls.length).toBe(2);
  expect(wakeMinute(data.commands.status.mock.calls[1]?.[0].snoozedUntil)).toBe("2026-01-15T12:00");
  await button("Unsnooze").click();
  expect(data.commands.status).toHaveBeenLastCalledWith({ cardId: "a", status: "open" });
  expect(screen.router!.state.location.searchStr).toBe("?card=a");
});
it("expands Markdown and sandboxed HTML in the source card", async () => {
  const data = fixture();
  await using screen = await render(<Dashboard data={data} />);
  const enrichments: BotCardEnrichment[] = [];
  for (const action of ["explain", "visualize"] as const) {
    const enrichment: BotCardEnrichment = {
      id: action,
      action,
      createdAt: 0,
      format: action === "explain" ? "markdown" : "html",
      content: action === "explain" ? "**Pilot first**" : "<h1>Rollout</h1>",
    };
    enrichments.push(enrichment);
    const updated = card("a", { enrichments: [...enrichments] });
    data.commands.action.mockResolvedValueOnce({ card: updated, enrichment, version: 1 });
    await button(action === "explain" ? "Explain" : "Visualize").click();
    expect(data.commands.action).toHaveBeenLastCalledWith({ cardId: "a", action });
    await screen.rerender(<Dashboard data={{ ...data, cards: [updated] }} />);
    if (action === "explain") {
      await cite(screen.getByText("Pilot first").element());
      await userEvent.keyboard("Check the pilot");
      await button("Done").click();
    } else
      expect(
        screen.container.querySelector("article iframe[sandbox='']")?.getAttribute("srcdoc"),
      ).toContain(enrichment.content);
  }
});

it.each(["card", "menu"])("opens the underlying worker from its %s", async (entry) => {
  await page.viewport(390, 840);
  await using screen = await render(<Dashboard data={fixture()} botId={bot.id} />, {
    router: "/bots/release",
  });
  if (entry === "menu") {
    await button("Threads").click();
    await page.getByRole("menuitem", { name: "Choose a rollout strategy" }).click();
  } else await screen.getByRole("link", { name: "Open thread" }).click();
  await expect.poll(() => screen.router!.state.location.pathname).toBe("/local/thread");
});

it("archives and reopens bot settings from the archive", async () => {
  await page.viewport(1200, 820);
  const data = fixture();
  await using screen = await render(<Dashboard data={data} botId={bot.id} />);
  await button("Settings").click();
  await button("Archive").click();
  expect(data.commands.archive).toHaveBeenCalledWith({ id: bot.id, archived: true });
  await userEvent.keyboard("{Escape}");
  await screen.rerender(<Dashboard data={{ ...data, bots: [{ ...bot, archived: true }] }} />);
  await screen.getByText("Archived").click();
  await page.getByRole("menuitem", { name: bot.name }).click();
  await button("Unarchive").click();
  expect(data.commands.archive).toHaveBeenLastCalledWith({ id: bot.id, archived: false });
});

it("routes intake automatically unless New thread is checked, and acknowledges without a reply", async () => {
  const data = fixture([card("done", { kind: "done", selectionMode: "none", items: [] })]);
  await using screen = await render(<Dashboard data={data} botId={bot.id} />);
  await button("New task").click();
  await screen.getByRole("textbox").click();
  await userEvent.keyboard("Ship the release");
  await button("Send").click();
  expect(data.commands.intake).toHaveBeenLastCalledWith({
    botId: bot.id,
    text: "Ship the release",
    forceNewThread: false,
  });
  await screen.getByRole("switch").click();
  await button("Send").click();
  expect(data.commands.intake).toHaveBeenLastCalledWith({
    botId: bot.id,
    text: "Ship the release",
    forceNewThread: true,
  });
  await button("@ Topic").click();
  await button("Choose a rollout strategy").click();
  await userEvent.upload(
    screen.container.querySelector<HTMLInputElement>('input[type="file"]')!,
    await imageFile("done.png"),
  );
  await expect.element(button("Remove done.png")).toBeVisible();
  await button("New task").click();
  await expect.element(button("Ack")).not.toBeInTheDocument();
  await button("@ Topic").click();
  await button("Choose a rollout strategy").click();
  await button("Remove done.png").click();
  await button("Ack").click();
  expect(data.commands.answer).toHaveBeenCalledWith({ cardId: "done", answer: { action: "ack" } });
});
it("acknowledges an informational reply unless the user writes a follow-up", async () => {
  const data = fixture([card("reply", { kind: "reply", selectionMode: "none", items: [] })]);
  await using screen = await render(<Dashboard data={data} botId={bot.id} />);
  await button("Ack").click();
  expect(data.commands.answer).toHaveBeenLastCalledWith({
    cardId: "reply",
    answer: { action: "ack" },
  });
  await userEvent.upload(
    screen.container.querySelector<HTMLInputElement>('input[type="file"]')!,
    await imageFile("reply.png"),
  );
  await expect.element(button("Ack")).not.toBeInTheDocument();
  await button("Send").click();
  expect(data.commands.answer).toHaveBeenLastCalledWith({
    cardId: "reply",
    answer: {},
    attachments: [expect.objectContaining({ name: "reply.png" })],
  });
  await button("Remove reply.png").click();
  await screen.getByRole("textbox").click();
  await userEvent.keyboard("Check the rollout");
  await expect.element(button("Ack")).not.toBeInTheDocument();
  await button("Send").click();
  expect(data.commands.answer).toHaveBeenLastCalledWith({
    cardId: "reply",
    answer: { freeText: "Check the rollout" },
  });
});

it("creates a bot from an empty inbox and points unconfigured servers to Fleet", async () => {
  const data = { ...fixture([]), bots: [] };
  await using screen = await render(
    <Dashboard data={{ ...data, unavailable: true, error: "Offline" }} />,
  );
  await expect
    .element(screen.getByRole("link", { name: "Fleet setup" }))
    .toHaveAttribute(
      "href",
      "https://github.com/iglo-tech/iglo.code/tree/main/infra/fleet-settings#readme",
    );
  await screen.rerender(<Dashboard data={data} />);
  await button("New bot").click();
  const dialog = page.getByRole("dialog");
  expect(dialog.element().textContent).not.toMatch(/Slug|UUID|Provider instance ID|environment ID/);
  await expect.element(dialog.getByRole("combobox", { name: "Machine" })).toBeVisible();
  await expect.element(dialog.getByRole("combobox", { name: "Project" })).toBeVisible();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("Release desk");
  await button("Save").click();
  expect(data.commands.upsert).toHaveBeenCalledWith({
    name: "Release desk",
    slug: "release-desk",
    projectRepo: null,
    defaultEnvironmentId: null,
    memoryPath: null,
    brief: "",
    models: null,
  });
});

it("shows archived settings without an open count and clears corrected validation errors", async () => {
  const data = { ...fixture([]), bots: [{ ...bot, archived: true }] };
  await using screen = await render(<Dashboard data={data} botId={bot.id} />);
  await expect.element(screen.getByText("This bot is archived.")).toBeVisible();
  expect(screen.container.textContent).not.toContain("0 open");
  await button("Bot settings").click();
  const name = page.getByRole("textbox", { name: "Name", exact: true });
  await name.fill(" ");
  await button("Save").click();
  await expect.element(page.getByRole("alert")).toBeVisible();
  await name.fill("Release desk");
  await button("Save").click();
  expect(data.commands.upsert).toHaveBeenCalledOnce();
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
});
it("opens a linked card without a queue and sends independent comments and a citation", async () => {
  await page.viewport(1200, 820);
  const data = fixture([card("other", { title: "Check timing" }), card("release")]);
  await using screen = await render(<Dashboard data={data} botId={bot.id} />, {
    router: "/bots/release?card=release",
  });
  expect(screen.container.querySelector("aside")).toBeNull();
  await expect
    .element(screen.getByRole("heading", { name: "Choose a rollout strategy" }))
    .toBeVisible();
  await button("Additional context (1)").click();
  for (const text of ["Allow 48 hours", "Start with staff"]) {
    await button("Comment").first().click();
    await userEvent.keyboard(text);
    await expect.element(button("Send")).toBeEnabled();
    await button("Done").click();
  }
  const surface = screen.container.querySelector("[data-chat-composer-main-surface]");
  expect(surface?.textContent).not.toContain("Allow 48 hours");
  await button("Edit comment").last().click();
  const comment = page.getByPlaceholder("Add a comment…");
  await comment.fill("Discard this change");
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByText("Start with staff")).toBeVisible();
  await button("Remove").last().click();
  await button("Send").click();
  expect(data.commands.answer).toHaveBeenLastCalledWith({
    cardId: "release",
    answer: { itemComments: { note: "Allow 48 hours" } },
  });
  await cite(screen.getByText("Studio 2.4", { exact: true }).element());
  await userEvent.keyboard("Verify build number");
  await button("Done").click();
  await cite(screen.getByText("Gradual rollout", { exact: true }).element());
  await userEvent.keyboard("Limit to staff");
  await button("Edit comment").first().click();
  await comment.first().fill("Check version");
  expect(surface?.textContent).not.toContain("Verify build number");
  await button("Send").click();
  expect(data.commands.answer).toHaveBeenLastCalledWith({
    cardId: "release",
    answer: {
      itemComments: { note: "Allow 48 hours" },
      freeText: '> "Studio 2.4"\nCheck version\n\n> "Gradual rollout"\nLimit to staff',
    },
  });
  await button("Remove").first().click();
  await button("Send").click();
  expect(data.commands.answer).toHaveBeenLastCalledWith({
    cardId: "release",
    answer: {
      itemComments: { note: "Allow 48 hours" },
      freeText: '> "Gradual rollout"\nLimit to staff',
    },
  });
});

async function cite(source: Element) {
  const range = document.createRange();
  range.selectNodeContents(source);
  source.dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, shiftKey: true }),
  );
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(range);
  await button("Cite").click();
}

it("advances from a deferred middle card and restores a draft when switching topics on phones", async () => {
  await page.viewport(390, 844);
  const data = fixture([
    card("a"),
    card("b", { title: "Review timing" }),
    card("c", { title: "Review cost" }),
  ]);
  await using screen = await render(<Dashboard data={data} botId={bot.id} />);
  await screen.getByRole("textbox").click();
  await userEvent.keyboard("Keep Monday");
  await screen.getByRole("radio").first().click();
  await button("Additional context (1)").click();
  await button("Comment").first().click();
  await userEvent.keyboard("In progress");
  await button("@ Topic").click();
  await button("Review timing").click();
  await expect.element(button("Additional context (1)")).toHaveAttribute("aria-expanded", "false");
  await expect.element(page.getByPlaceholder("Add a comment…")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("radio").first()).not.toBeChecked();
  data.commands.status.mockResolvedValueOnce({ card: card("b", { status: "later" }), version: 1 });
  await button("More actions").click();
  await page.getByRole("menuitem", { name: "Snooze", exact: true }).click();
  await page.getByRole("menuitem", { name: "Indefinitely" }).click();
  expect(data.commands.status).toHaveBeenCalledWith({
    cardId: "b",
    status: "later",
    snoozedUntil: null,
  });
  await expect.element(screen.getByRole("heading", { name: "Review cost" })).toBeVisible();
  await button("@ Topic").click();
  await button("Choose a rollout strategy").click();
  await expect.element(page.getByPlaceholder("Add a comment…")).toHaveValue("In progress");
  await expect.element(screen.getByRole("radio").first()).toBeChecked();
  await button("Send").click();
  expect(data.commands.answer).toHaveBeenCalledWith({
    cardId: "a",
    answer: {
      freeText: "Keep Monday",
      itemComments: { note: "In progress" },
      selectedOptionIds: ["pilot"],
    },
  });

  await page.viewport(1200, 820);
});

it("keeps cited context visible when other notes collapse and when the draft reopens", async () => {
  const data = fixture([
    card("legacy", {
      selectionMode: "multi",
      items: [...card("a").items, { id: "region", kind: "point", label: "All regions" }],
    }),
  ]);
  const rollback = page.getByText("The rollback window is 24 hours.", { exact: true });
  {
    await using screen = await render(<Dashboard data={data} />);
    await expect.element(rollback).not.toBeInTheDocument();
    await screen.getByRole("checkbox").first().click();
    await button("Additional context (2)").click();
    await cite(rollback.element());
    await userEvent.keyboard("Check the window");
    await button("Done").click();
    await button("Additional context (1)").click();
    await expect.element(screen.getByText("All regions")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Check the window")).toBeVisible();
  }
  await using screen = await render(<Dashboard data={data} />);
  await expect.element(rollback).toBeVisible();
  await expect.element(screen.getByText("Check the window")).toBeVisible();
  await button("Edit comment").click();
  await userEvent.keyboard(" first");
  await button("Send").click();
  expect(data.commands.answer).toHaveBeenCalledWith({
    cardId: "legacy",
    answer: {
      selectedOptionIds: ["pilot"],
      freeText: '> "The rollback window is 24 hours."\nCheck the window first',
    },
  });
});

it.each(["single", "multi"] as const)(
  "keeps formatted %s choices clickable and citable",
  async (selectionMode) => {
    await page.viewport(selectionMode === "single" ? 1200 : 390, 844);
    const data = fixture([
      card("a", {
        title: "1. **Ship** `checkout`?",
        selectionMode,
        items: [
          {
            id: "orders",
            kind: "option",
            label: "2) Enable `orders`",
            recommended: true,
            description: "**What's included:** `Confirming` [Details](https://example.com)",
          },
        ],
      }),
    ]);
    await using screen = await render(<Dashboard data={data} />);
    const article = screen.getByRole("article");
    expect(article.element().textContent).not.toMatch(/\*\*|`/);
    expect(article.element().querySelector("h2")?.textContent).toBe("1. Ship checkout?");
    expect(article.element().querySelector("h2 strong")?.textContent).toBe("Ship");
    expect(article.element().textContent).toContain("2) Enable orders");
    expect(article.element().querySelector("h2 code")?.textContent).toBe("checkout");
    const label = article.getByText("orders", { exact: true });
    const description = article.getByText("Confirming", { exact: true });
    expect(label.element().tagName).toBe("CODE");
    expect(description.element().tagName).toBe("CODE");
    expect(description.element().closest("p")?.querySelector("strong")?.textContent).toBe(
      "What's included:",
    );
    const control = article.getByRole(selectionMode === "single" ? "radio" : "checkbox");
    const link = article.getByRole("link", { name: "Details" });
    link.element().addEventListener("click", (event) => event.preventDefault(), { once: true });
    await link.click();
    await expect.element(control).not.toBeChecked();
    const source = selectionMode === "single" ? label : description;
    await userEvent.dragAndDrop(source, source, {
      sourcePosition: { x: 2, y: 6 },
      targetPosition: { x: source.element().getBoundingClientRect().width - 2, y: 6 },
    });
    await expect.element(button("Cite")).toBeVisible();
    await expect.element(control).not.toBeChecked();
    window.getSelection()?.removeAllRanges();
    await description.click();
    await expect.element(control).toBeChecked();
    const composer = screen.container.querySelector("[data-chat-composer-main-surface]");
    expect(composer?.textContent).toContain("2) Enable orders");
    expect(composer?.textContent).not.toContain("`");
    if (selectionMode === "multi") {
      await label.click();
      await expect.element(control).not.toBeChecked();
    }
  },
);

it("restores unfinished edits across routes and only clears the submitted card after success", async () => {
  const data = fixture([card("progress"), card("b", { title: "Review timing" })]);
  const comment = page.getByPlaceholder("Add a comment…");
  {
    await using screen = await render(<Dashboard data={data} botId={bot.id} />);
    await button("Additional context (1)").click();
    await button("Comment").first().click();
    await userEvent.keyboard("Keep these words");
    await button("Done").click();
    await button("Edit comment").click();
    await comment.fill("  Edited words ");
    await cite(screen.getByText("Studio 2.4", { exact: true }).element());
    await userEvent.keyboard("In progress");
    await button("New task").click();
    await screen.getByRole("textbox").last().click();
    await userEvent.keyboard("Separate task");
    await screen.getByRole("switch").click();
  }
  {
    await using screen = await render(<Dashboard data={{ ...data, draftScope: randomUUID() }} />);
    await expect.element(comment).not.toBeInTheDocument();
    await expect.element(button("Send")).toBeDisabled();
    const other = { ...bot, id: "other" };
    await screen.rerender(
      <Dashboard
        data={{ ...data, bots: [other], cards: [card("progress", { botId: other.id })] }}
      />,
    );
    await expect.element(comment).not.toBeInTheDocument();
    await expect.element(button("Send")).toBeDisabled();
  }
  await using screen = await render(
    <Dashboard data={{ ...data, draftScope: null, canEdit: false, loading: true }} />,
  );
  await screen.rerender(<Dashboard data={data} />);
  await expect.element(comment.first()).toHaveValue("In progress");
  await expect.element(comment.last()).toHaveValue("  Edited words ");
  await button("Send").click();
  expect(data.commands.answer).toHaveBeenCalledWith({
    cardId: "progress",
    answer: { itemComments: { note: "Edited words" }, freeText: '> "Studio 2.4"\nIn progress' },
  });
  await expect.element(comment.first()).toHaveValue("In progress");
  await button("Cancel").last().click();
  await expect.element(screen.getByText("Keep these words")).toBeVisible();
  data.commands.answer.mockResolvedValueOnce({
    card: card("progress", { status: "answered" }),
    version: 1,
    deliveredTo: null,
  });
  await button("Send").click();
  await expect.element(screen.getByRole("heading", { name: "Review timing" })).toBeVisible();
  await screen.rerender(<Dashboard data={data} botId={bot.id} />);
  await button("@ Topic").click();
  await button("Choose a rollout strategy").click();
  await expect.element(comment).not.toBeInTheDocument();
  await expect.element(button("Send")).toBeDisabled();
  await button("New task").click();
  await expect.element(screen.getByRole("textbox")).toHaveTextContent("Separate task");
  await expect.element(screen.getByRole("switch")).toBeChecked();
});

it("keeps feedback as a quote when a refreshed card removes the selected item", async () => {
  const data = fixture();
  await using screen = await render(<Dashboard data={data} />);
  await screen.getByRole("radio").first().click();
  await button("Comment").first().click();
  await userEvent.keyboard("Keep staff first{ArrowRight}{Home}{End}");
  await expect.element(page.getByPlaceholder("Add a comment…")).toHaveFocus();
  await expect.element(screen.getByRole("radio").first()).toBeChecked();
  await screen.getByRole("radio").first().click();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(screen.getByRole("radio").last()).toBeChecked();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(screen.getByRole("radio").first()).toBeChecked();
  const comment = page.getByPlaceholder("Add a comment…").element() as HTMLTextAreaElement;
  comment.focus();
  comment.setSelectionRange(4, 4);
  expect([comment.selectionStart, comment.selectionEnd]).toEqual([4, 4]);
  await screen.rerender(<Dashboard data={{ ...data, cards: [card("a", { items: [] })] }} />);
  await expect.element(screen.getByText("“Gradual rollout”")).toBeVisible();
  await userEvent.keyboard(" all");
  await expect.element(button("Send")).toBeDisabled();
  await button("Remove unavailable choices").click();
  await button("Send").click();
  expect(data.commands.answer).toHaveBeenCalledWith({
    cardId: "a",
    answer: { freeText: '> "Gradual rollout"\nKeep all staff first' },
  });
});

it("keeps the active comment through background reordering until an explicit topic switch", async () => {
  const data = fixture();
  await using screen = await render(<Dashboard data={data} />, { router: "/bots" });
  await button("Comment").first().click();
  await userEvent.keyboard("Half a sen");
  const blocker = card("b", { kind: "blocker", title: "New blocker" });
  await screen.rerender(<Dashboard data={{ ...data, cards: [blocker, ...data.cards] }} />);
  await userEvent.keyboard("tence");
  await expect.element(page.getByPlaceholder("Add a comment…")).toHaveValue("Half a sentence");
  expect(screen.router!.state.location.href).toBe("/bots?card=a");
  await button("@ Topic").click();
  await button("New blocker").click();
  await expect.element(screen.getByRole("heading", { name: "New blocker" })).toBeVisible();
});

it("keeps Settings fully visible beside a long bot name on a phone", async () => {
  await page.viewport(390, 844);
  const data = {
    ...fixture([card("a"), card("b", { status: "dismissed" })]),
    bots: [{ ...bot, name: "Release desk for the desktop and server builds" }],
  };
  await using _screen = await render(<Dashboard data={data} botId={bot.id} />);
  const settings = button("Settings").element();
  const box = settings.getBoundingClientRect();
  expect(box.width).toBeGreaterThan(0);
  expect(
    document.elementFromPoint(box.right - 2, box.top + box.height / 2)?.closest("button"),
  ).toBe(settings);
});

it("keeps a new task focused when the first card arrives in the background", async () => {
  await page.viewport(390, 844);
  const data = fixture([]);
  await using screen = await render(<Dashboard data={data} botId={bot.id} />, {
    router: "/bots/release",
  });
  await screen.getByRole("textbox").click();
  await userEvent.keyboard("Ship the ");
  await screen.rerender(<Dashboard data={{ ...data, cards: [card("a")] }} botId={bot.id} />);
  await screen.rerender(
    <Dashboard
      data={{ ...data, cards: [card("a"), card("b", { kind: "blocker", title: "New blocker" })] }}
      botId={bot.id}
    />,
  );
  await userEvent.keyboard("release");
  await button("Send").click();
  expect(data.commands.intake).toHaveBeenCalledWith({
    botId: bot.id,
    text: "Ship the release",
    forceNewThread: false,
  });
  expect(data.commands.answer).not.toHaveBeenCalled();
  await button("@ Topic").click();
  await button("New blocker").click();
  await expect.element(screen.getByRole("heading", { name: "New blocker" })).toBeVisible();
});

it("appends typing immediately on Edit, including a restored comment", async () => {
  const data = fixture();
  {
    await using screen = await render(<Dashboard data={data} />);
    await screen.getByRole("button", { name: "Comment", exact: true }).first().click();
    await userEvent.keyboard("First");
    await button("Done").click();
    await button("Edit comment").click();
    await userEvent.keyboard(" more");
    await expect.element(page.getByPlaceholder("Add a comment…")).toHaveValue("First more");
    await button("Done").click();
  }
  await using screen = await render(<Dashboard data={data} />);
  await button("Edit comment").click();
  await userEvent.keyboard(" again");
  await expect.element(screen.getByPlaceholder("Add a comment…")).toHaveValue("First more again");
});

it("warns while comment edits are only in memory and clears the warning on recovery", async () => {
  const data = fixture();
  await using screen = await render(<Dashboard data={data} />);
  await button("Comment").first().click();
  const warning = screen.getByText(/This draft is only in this tab/);
  await expect.element(warning).not.toBeInTheDocument();
  {
    const setItem = Storage.prototype.setItem;
    using _quota = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key,
      value,
    ) {
      if (key.includes(data.draftScope))
        throw new DOMException("Storage is full", "QuotaExceededError");
      setItem.call(this, key, value);
    });
    await userEvent.keyboard("A");
    await expect.element(warning).toBeVisible();
  }
  await userEvent.keyboard("B");
  await expect.element(warning).not.toBeInTheDocument();
  await expect.element(page.getByPlaceholder("Add a comment…")).toHaveValue("AB");
});

it("keeps the sidebar and reload on the displayed card when a blocker arrives", async () => {
  const data = fixture();
  const blocker = card("b", {
    kind: "blocker",
    title: "# Urgent",
    items: [{ id: "x", kind: "point", label: "- **Check** this" }],
  });
  function Inbox({ cards }: { cards: BotCardRecord[] }) {
    const { card: selectedCardId } = useSearch({ strict: false });
    return (
      <>
        <ul>
          <SidebarBotRow
            bot={bot}
            variant="flat"
            openCards={cards}
            workingThreads={[]}
            searching={false}
            selectedCardId={selectedCardId}
            isActive
          />
        </ul>
        <Dashboard data={{ ...data, cards }} botId={bot.id} />
      </>
    );
  }
  const cards = [blocker, ...data.cards];
  let href: string;
  {
    await using screen = await render(<Inbox cards={data.cards} />, { router: "/bots/release" });
    await button("Comment").first().click();
    await userEvent.keyboard("Half");
    await screen.rerender(<Inbox cards={cards} />);
    await userEvent.keyboard(" done");
    await expect.element(page.getByPlaceholder("Add a comment…")).toHaveValue("Half done");
    expect(
      screen.container
        .querySelector('[data-sidebar-row="bot-card:a"]')
        ?.getAttribute("aria-current"),
    ).toBe("page");
    href = screen.router!.state.location.href;
    expect(href).toBe("/bots/release?card=a");
  }
  await using screen = await render(<Inbox cards={cards} />, { router: href });
  await expect.element(screen.getByRole("article")).toHaveAttribute("id", "bot-card-a");
  await expect.element(page.getByPlaceholder("Add a comment…")).toHaveValue("Half done");
  await screen.getByRole("link", { name: "Urgent" }).click();
  await expect.element(screen.getByRole("heading", { name: "Urgent" })).toBeVisible();
  expect(screen.getByText("Check", { exact: true }).element().tagName).toBe("STRONG");
});

it.each(["sent", "pending", "cleared"])(
  "routes replies after an implicit task is %s",
  async (mode) => {
    const data = fixture([]);
    const first = card("first");
    const result = {
      routedTo: "new" as const,
      title: "Ship",
      threadId: first.threadId,
      environmentId: first.environmentId,
    };
    const pending = Promise.withResolvers<typeof result>();
    data.commands.intake.mockReturnValueOnce(pending.promise);
    await using screen = await render(<Dashboard data={data} botId={bot.id} />, {
      router: "/bots/release",
    });
    const input = screen.getByRole("textbox");
    await input.click();
    await userEvent.keyboard("Ship it");
    if (mode === "cleared") {
      await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
    } else {
      await button("Send").click();
      if (mode === "sent") {
        pending.resolve(result);
        await expect.element(input).toHaveTextContent("");
        await expect.element(screen.getByRole("switch")).toBeEnabled();
      }
    }
    await screen.rerender(<Dashboard data={{ ...data, cards: [first] }} botId={bot.id} />);
    if (mode === "pending") pending.resolve(result);
    await expect.element(button("New task")).toBeVisible();
    await input.click();
    await userEvent.keyboard("Go gradual");
    await button("Send").click();
    expect(data.commands.answer).toHaveBeenCalledWith({
      cardId: "first",
      answer: { freeText: "Go gradual" },
    });
    expect(data.commands.intake).toHaveBeenCalledTimes(mode === "cleared" ? 0 : 1);
  },
);

it.each(["implicit", "explicit"])(
  "keeps an %s task focused when a refresh replaces a stale card URL",
  async (mode) => {
    const data = fixture();
    await using screen = await render(<Dashboard data={data} botId={bot.id} />, {
      router: "/bots/release",
    });
    await expect.poll(() => screen.router!.state.location.searchStr).toBe("?card=a");
    if (mode === "implicit") {
      await screen.rerender(<Dashboard data={{ ...data, cards: [] }} botId={bot.id} />);
    } else {
      await button("New task").click();
    }
    await screen.getByRole("textbox").click();
    await userEvent.keyboard("Ship the ");
    await screen.rerender(<Dashboard data={{ ...data, cards: [card("b")] }} botId={bot.id} />);
    await expect.poll(() => screen.router!.state.location.searchStr).toBe("?card=b");
    await userEvent.keyboard("release");
    expect(screen.getByRole("textbox").element().textContent).toBe("Ship the release");
    await button("Send").click();
    expect(data.commands.intake).toHaveBeenCalledWith({
      botId: bot.id,
      text: "Ship the release",
      forceNewThread: false,
    });
    expect(data.commands.answer).not.toHaveBeenCalled();
  },
);

it("accepts a reply immediately after clearing an implicit task with a card open", async () => {
  const data = fixture([]);
  await using screen = await render(<Dashboard data={data} botId={bot.id} />, {
    router: "/bots/release",
  });
  await screen.getByRole("textbox").click();
  await userEvent.keyboard("Ship");
  await screen.rerender(<Dashboard data={{ ...data, cards: [card("b")] }} botId={bot.id} />);
  await expect.poll(() => screen.router!.state.location.searchStr).toBe("?card=b");
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}Deploy");
  expect(screen.getByRole("textbox").element().textContent).toBe("Deploy");
  await button("Send").click();
  expect(data.commands.answer).toHaveBeenCalledWith({
    cardId: "b",
    answer: { freeText: "Deploy" },
  });
  expect(data.commands.intake).not.toHaveBeenCalled();
});

it.each(["replacement", "later", "empty", "still open"])(
  "guards the reply recipient on refresh (%s)",
  async (mode) => {
    const data = fixture();
    const beta = card("b", { kind: "blocker", title: "Beta" });
    await using screen = await render(
      <Dashboard data={{ ...data, cards: [beta, ...data.cards] }} botId={bot.id} />,
      { router: "/bots/release?card=b" },
    );
    const input = screen.getByRole("textbox");
    await input.click();
    await userEvent.keyboard("Beta draft");
    await button("@ Topic").click();
    await button("Choose a rollout strategy").click();
    await expect.poll(() => screen.router!.state.location.searchStr).toBe("?card=a");
    await input.click();
    await userEvent.keyboard("No, do not ");
    const cards =
      mode === "still open"
        ? [card("b", { ...beta, updatedAt: 2 }), ...data.cards]
        : mode === "replacement"
          ? [beta]
          : mode === "later"
            ? [card("a", { status: "later" })]
            : [];
    await screen.rerender(<Dashboard data={{ ...data, cards }} botId={bot.id} />);
    await userEvent.keyboard("ship it{Enter}");
    expect(data.commands.intake).not.toHaveBeenCalled();
    if (mode === "still open") {
      expect(data.commands.answer).toHaveBeenCalledWith({
        cardId: "a",
        answer: { freeText: "No, do not ship it" },
      });
      return;
    }
    expect(data.commands.answer).not.toHaveBeenCalled();
    await expect.element(input).not.toHaveFocus();
    expect(input.element().textContent).toBe(mode === "replacement" ? "Beta draft" : "");
    await screen.rerender(<Dashboard data={data} botId={bot.id} />);
    expect(input.element().textContent).toBe("No, do not ");
  },
);

it.each(["completed", "pending", "newer edit", "failed"])(
  "routes an explicit task across card replacement (%s)",
  async (mode) => {
    const data = fixture();
    const beta = card("b");
    const result = {
      routedTo: "new" as const,
      title: "Ship",
      threadId: beta.threadId,
      environmentId: beta.environmentId,
    };
    const pending = Promise.withResolvers<typeof result | null>();
    data.commands.intake.mockReturnValueOnce(pending.promise);
    await using screen = await render(<Dashboard data={data} botId={bot.id} />, {
      router: "/bots/release?card=a",
    });
    const input = screen.getByRole("textbox");
    await button("New task").click();
    await input.click();
    await userEvent.keyboard("Ship it{Enter}");
    expect(data.commands.intake).toHaveBeenCalledTimes(1);
    if (mode === "completed") {
      pending.resolve(result);
      await expect.element(button("Send")).toBeDisabled();
      await expect.poll(() => input.element().textContent).toBe("");
    }
    await screen.rerender(<Dashboard data={{ ...data, cards: [beta] }} botId={bot.id} />);
    await expect.poll(() => screen.router!.state.location.searchStr).toBe("?card=b");
    if (mode === "newer edit") {
      const key = Object.keys(localStorage).find((key) => key.includes(data.draftScope))!;
      const draft = JSON.parse(localStorage.getItem(key)!);
      localStorage.setItem(key, JSON.stringify({ ...draft, freeText: "New task" }));
      window.dispatchEvent(new StorageEvent("storage", { key, storageArea: localStorage }));
    }
    pending.resolve(mode === "failed" ? null : result);
    if (mode === "newer edit" || mode === "failed") {
      await expect.element(button("Send")).toBeEnabled();
      await expect.element(input).toHaveTextContent(mode === "failed" ? "Ship it" : "New task");
      await expect.element(screen.getByRole("switch")).toBeVisible();
      return;
    }
    await expect.element(button("New task")).toBeVisible();
    await input.click();
    await userEvent.keyboard("Reply to beta{Enter}");
    expect(data.commands.answer).toHaveBeenCalledWith({
      cardId: "b",
      answer: { freeText: "Reply to beta" },
    });
    expect(data.commands.intake).toHaveBeenCalledTimes(1);
  },
);

async function imageFile(name: string) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 96;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#e0e7ff";
  context.fillRect(0, 0, 96, 96);
  context.fillStyle = "#4f46e5";
  for (const [index, height] of [15, 33, 24, 48, 65].entries()) {
    context.fillRect(12 + index * 15, 82 - height, 10, height);
  }
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve));
  return new File([blob!], name, { type: "image/png" });
}

it("keeps image replies scoped to the card through a failed send and a separate image-only task", async () => {
  await page.viewport(390, 844);
  const data = fixture();
  await using screen = await render(<Dashboard data={data} botId={bot.id} />);
  const input = screen.getByRole("textbox");
  const clipboardData = new DataTransfer();
  clipboardData.items.add(await imageFile("rollout.png"));
  input
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
  await expect.element(screen.getByAltText("rollout.png")).toBeVisible();
  await button("Send").click();
  expect(data.commands.answer).toHaveBeenCalledWith({
    cardId: "a",
    answer: {},
    attachments: [expect.objectContaining({ name: "rollout.png" })],
  });
  await expect.element(button("Remove rollout.png")).toBeVisible();
  await button("New task").click();
  await expect.element(button("Remove rollout.png")).not.toBeInTheDocument();
  await expect.element(button("Send")).toBeDisabled();
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(await imageFile("drop.png"));
  input
    .element()
    .dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
  await button("Remove drop.png").click();
  await expect.element(button("Send")).toBeDisabled();
  const picker = screen.container.querySelector<HTMLInputElement>('input[type="file"]')!;
  const open = vi.fn((event: Event) => event.preventDefault());
  picker.addEventListener("click", open);
  await button("Attach files").click();
  expect(open).toHaveBeenCalledOnce();
  picker.removeEventListener("click", open);
  await userEvent.upload(picker, await imageFile("task.png"));
  await expect.element(screen.getByAltText("task.png")).toBeVisible();
  const { threadId, environmentId } = card("a");
  data.commands.intake.mockResolvedValueOnce({
    threadId,
    environmentId,
    title: "Image message",
    routedTo: "new",
  });
  await button("Send").click();
  expect(data.commands.intake).toHaveBeenCalledWith({
    botId: bot.id,
    text: "",
    forceNewThread: false,
    attachments: [expect.objectContaining({ name: "task.png" })],
  });
  await expect.element(button("Remove rollout.png")).toBeVisible();
  await button("New task").click();
  await expect.element(button("Remove task.png")).not.toBeInTheDocument();
  await button("@ Topic").click();
  await button("Choose a rollout strategy").click();
  await screen.getByRole("radio").first().click();
  await input.click();
  await userEvent.keyboard("Please review");
  await button("Send").click();
  expect(data.commands.answer).toHaveBeenLastCalledWith({
    cardId: "a",
    answer: { selectedOptionIds: ["pilot"], freeText: "Please review" },
    attachments: [expect.objectContaining({ name: "rollout.png" })],
  });
  await button("Remove rollout.png").click();
});

it("offers Reload on schema decode errors and omits Ack when a reply card has choices", async () => {
  await page.viewport(1200, 820);
  const data = fixture([card("choice-reply", { kind: "reply", selectionMode: "single" })]);
  await using screen = await render(
    <Dashboard
      botId={bot.id}
      data={{
        ...data,
        cards: [],
        error: "This page could not read the server's response. Reload to update.",
        schemaError: true,
        pageBehindVersion: "1.9.0",
      }}
    />,
    { router: "/bots/release" },
  );
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("iglo.code 1.9.0 is installed. Reload to use it.");
  await expect.element(button("Reload")).toBeVisible();

  await screen.rerender(
    <Dashboard
      botId={bot.id}
      data={{
        ...data,
        cards: [],
        error: "Cannot reach Fleet.",
        schemaError: false,
        pageBehindVersion: null,
      }}
    />,
  );
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Cannot reach Fleet.");
  await expect.element(button("Reload")).not.toBeInTheDocument();

  await screen.rerender(<Dashboard botId={bot.id} data={data} />);
  await expect.element(button("Ack")).not.toBeInTheDocument();
  await expect.element(button("Send")).toBeDisabled();
  await screen.getByRole("radio").first().click();
  await expect.element(button("Send")).toBeEnabled();
});

it("inserts a newline on mobile touch Enter and honors sendShortcut in Bots", async () => {
  await page.viewport(390, 844);
  const originalMatchMedia = window.matchMedia.bind(window);
  using _coarse = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
    const result = originalMatchMedia(query);
    if (query === "(pointer: coarse)") {
      return {
        ...result,
        matches: true,
        media: query,
        addEventListener: result.addEventListener.bind(result),
        removeEventListener: result.removeEventListener.bind(result),
      };
    }
    return result;
  });

  const data = fixture();
  await using screen = await render(<Dashboard data={data} botId={bot.id} />);
  const input = screen.getByRole("textbox");
  await input.click();
  await userEvent.keyboard("First line @{Enter}Second line");
  expect(data.commands.answer).not.toHaveBeenCalled();
  expect(data.commands.intake).not.toHaveBeenCalled();
  await button("Send").click();
  expect(data.commands.answer).toHaveBeenCalledWith({
    cardId: "a",
    answer: { freeText: "First line @\nSecond line" },
  });

  _coarse[Symbol.dispose]();
  await page.viewport(1200, 820);
  updateClientSettings({ sendShortcut: "mod-enter" });
  try {
    const desktopData = fixture();
    await using desktop = await render(<Dashboard data={desktopData} botId={bot.id} />);
    const desktopInput = desktop.getByRole("textbox");
    await desktopInput.click();
    await userEvent.keyboard("Alpha{Enter}Beta");
    expect(desktopData.commands.answer).not.toHaveBeenCalled();
    await userEvent.keyboard("{ControlOrMeta>}{Enter}{/ControlOrMeta}");
    expect(desktopData.commands.answer).toHaveBeenCalledWith({
      cardId: "a",
      answer: { freeText: "Alpha\nBeta" },
    });
  } finally {
    updateClientSettings({ sendShortcut: "enter" });
  }
});

it("attaches arbitrary files, mixed media, and large pasted text in Bots", async () => {
  await page.viewport(1200, 820);
  const data = fixture();
  await using screen = await render(<Dashboard data={data} botId={bot.id} />);
  const picker = screen.container.querySelector<HTMLInputElement>('input[type="file"]')!;
  expect(picker.getAttribute("accept")).toBeNull();

  const pdfFile = new File(["%PDF-1.4\n%test"], "release-plan.pdf", { type: "application/pdf" });
  const pngFile = await imageFile("diagram.png");
  await userEvent.upload(picker, [pdfFile, pngFile]);
  await expect.element(screen.getByAltText("diagram.png")).toBeVisible();
  await expect.element(screen.getByText("release-plan.pdf")).toBeVisible();

  // Clicking an attached file opens the shared preview dialog.
  await screen.getByRole("button", { name: "release-plan.pdf" }).click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await userEvent.keyboard("{Escape}");

  // Large pasted text (> 32 KiB) folds into a pasted-text attachment.
  const input = screen.getByRole("textbox");
  await input.click();
  const largePaste = Array.from(
    { length: 1200 },
    (_, i) => `log line ${i + 1}: payload content`,
  ).join("\n");
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", largePaste);
  input
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
  await expect.element(screen.getByText("pasted-text.txt")).toBeVisible();

  await button("Send").click();
  expect(data.commands.answer).toHaveBeenCalledWith({
    cardId: "a",
    answer: {},
    attachments: [
      expect.objectContaining({ type: "image", name: "diagram.png" }),
      expect.objectContaining({
        type: "file",
        name: "release-plan.pdf",
        mimeType: "application/pdf",
      }),
      expect.objectContaining({
        type: "file",
        name: "pasted-text.txt",
        source: { _tag: "pasted-text" },
      }),
    ],
  });

  await button("Remove diagram.png").click();
  await button("Remove release-plan.pdf").click();
  await button("Remove pasted-text.txt").click();
});

it("integrates ChatRightPanel and Browser Preview on desktop and mobile in Bots", async () => {
  resetPreviewStateForTests();
  useRightPanelStore.setState({ byThreadKey: {} });
  using _following = { [Symbol.dispose]: startAgentOpenedPreviews() };

  const activeCard = card("a");
  const threadRef = scopeThreadRef(activeCard.environmentId, activeCard.threadId);
  reconcilePreviewServerSessions(threadRef, {
    sessions: [],
    serverEpoch: "epoch-bot",
    revision: 1,
  });

  await page.viewport(1280, 800);
  const data = fixture([activeCard]);
  await using screen = await render(
    <AppAtomRegistryProvider>
      <Dashboard data={data} botId={bot.id} />
    </AppAtomRegistryProvider>,
    {
      router: "/bots/release",
    },
  );

  // Panel is closed initially; header toggle is present.
  expect(screen.container.querySelector("[data-preview-panel-mode]")).toBeNull();
  await expect.element(page.getByRole("button", { name: "Toggle right panel" })).toBeVisible();

  // Bot worker calls preview_open -> panel reconciles browser surface and opens on reveal.
  applyPreviewServerEvent(threadRef, {
    type: "opened",
    threadId: activeCard.threadId,
    tabId: "tab-bot-1",
    createdAt: "2026-01-01T00:00:01.000Z",
    serverEpoch: "epoch-bot",
    revision: 2,
    snapshot: {
      threadId: activeCard.threadId,
      tabId: "tab-bot-1",
      navStatus: { _tag: "Success", url: "https://example.com/deploy", title: "Deploy Dashboard" },
      canGoBack: false,
      canGoForward: false,
      updatedAt: "2026-01-01T00:00:01.000Z",
      runtime: "server",
      reveal: true,
    },
  });

  // Opening the right panel shows the inline desktop panel with the bot's browser tab and titlebar controls.
  await page.getByRole("button", { name: "Toggle right panel" }).click();
  await expect
    .poll(() => document.querySelector('[data-preview-panel-mode="inline"]')?.textContent ?? "")
    .toContain("Deploy Dashboard");
  await expect.element(page.getByRole("button", { name: "Maximize panel" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Toggle right panel" })).toBeVisible();

  // Mobile viewport switches the same panel to sheet layout.
  await page.viewport(390, 844);
  await expect
    .poll(() => document.querySelector('[data-preview-panel-mode="sheet"]'))
    .not.toBeNull();

  // Clean up right panel store for subsequent tests.
  useRightPanelStore.getState().close(threadRef);
  resetPreviewStateForTests();
});
