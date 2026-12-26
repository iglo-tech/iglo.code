import "../../index.css";
import type { BotCardRecord, BotCardEnrichment } from "@t3tools/contracts/bots";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import type { BotCommands } from "../../state/bots";
import { Dashboard } from "./BotDashboardPage";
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
    unavailable: false,
    canEdit: true,
  };
}
const button = (name: string) => page.getByRole("button", { name, exact: true });
it("limits the inbox to open cards and restores Later and Dismissed cards", async () => {
  const data = fixture([card("a"), card("history", { status: "answered", title: "Past answer" })]);
  await using screen = await render(<Dashboard data={data} />);
  expect(screen.container.textContent).not.toMatch(/Working threads|Idle threads|Past answer/);
  for (const status of ["later", "dismissed"] as const) {
    await button("More actions").click();
    await page
      .getByRole("menuitem", { name: status === "later" ? "Later" : "Dismiss", exact: true })
      .click();
    expect(data.commands.status).toHaveBeenLastCalledWith({ cardId: "a", status });
    await screen.rerender(<Dashboard data={{ ...data, cards: [card("a", { status })] }} />);
    expect(screen.container.textContent).not.toContain("Choose a rollout");
    await button(status === "later" ? "Later (1)" : "Dismissed (1)").click();
    await button("Move back to Open").click();
    expect(data.commands.status).toHaveBeenLastCalledWith({ cardId: "a", status: "open" });
    await screen.rerender(<Dashboard data={data} />);
  }
});
it("keeps collapsed comments and submits exact option and point feedback on Cmd+Enter", async () => {
  const data = fixture();
  await using screen = await render(<Dashboard data={data} />);
  await screen.getByRole("radio").first().click();
  await button("Comment").first().click();
  await screen.getByRole("textbox", { name: "Comment on Gradual rollout" }).fill("Start Monday");
  await userEvent.keyboard("{Escape}");
  expect(screen.getByRole("textbox").all()).toHaveLength(1);
  await button("Comment").last().click();
  await screen.getByRole("textbox", { name: /Comment on The rollback/ }).fill("Double it");
  await userEvent.keyboard("{Meta>}{Enter}{/Meta}");
  expect(data.commands.answer).toHaveBeenCalledWith({
    cardId: "a",
    answer: {
      selectedOptionIds: ["pilot"],
      itemComments: { pilot: "Start Monday", note: "Double it" },
    },
  });
});
it("submits two staged answers together and keeps them after a failure", async () => {
  const data = fixture([
    card("a"),
    card("b", { title: "Confirm timing", kind: "question", items: [] }),
  ]);
  await using screen = await render(<Dashboard data={data} />);
  await screen.getByRole("radio").first().click();
  await button("Stage").first().click();
  await screen.getByPlaceholder("Add a note…").last().fill("Monday");
  await button("Stage").click();
  await button("Send 2 answers").click();
  expect(data.commands.batch).toHaveBeenCalledWith({
    entries: [
      { cardId: "a", answer: { selectedOptionIds: ["pilot"] } },
      { cardId: "b", answer: { freeText: "Monday" } },
    ],
  });
  expect(button("Edit").all()).toHaveLength(2);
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
    if (action === "explain") await expect.element(screen.getByText("Pilot first")).toBeVisible();
    else
      expect(
        screen.container.querySelector("article iframe[sandbox='']")?.getAttribute("srcdoc"),
      ).toContain(enrichment.content);
  }
});
it("archives and reopens bot settings from the archive", async () => {
  const data = fixture();
  await using screen = await render(<Dashboard data={data} botId={bot.id} />);
  await button("Settings").click();
  await button("Archive").click();
  expect(data.commands.archive).toHaveBeenCalledWith({ id: bot.id, archived: true });
  await userEvent.keyboard("{Escape}");
  await screen.rerender(<Dashboard data={{ ...data, bots: [{ ...bot, archived: true }] }} />);
  await screen.getByText("Archived").click();
  await button(bot.name).click();
  await button("Unarchive").click();
  expect(data.commands.archive).toHaveBeenLastCalledWith({ id: bot.id, archived: false });
});

it("routes intake automatically unless New thread is checked, and acknowledges without a reply", async () => {
  const data = fixture([card("done", { kind: "done", items: [] })]);
  await using screen = await render(<Dashboard data={data} botId={bot.id} />);
  await screen.getByPlaceholder(/Ask or assign/).fill("Ship the release");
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
  await button("Ack").click();
  expect(data.commands.answer).toHaveBeenCalledWith({ cardId: "done", answer: { action: "ack" } });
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
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("Release desk");
  await page.getByRole("textbox", { name: "Slug", exact: true }).fill("release");
  await button("Save").click();
  expect(data.commands.upsert).toHaveBeenCalledWith({
    name: "Release desk",
    slug: "release",
    projectRepo: null,
    defaultEnvironmentId: null,
    memoryPath: null,
    brief: "",
    models: null,
  });
});

it("anchors Reply and Ack above the follow-up and preserves a collapsed draft", async () => {
  const data = fixture([card("done", { kind: "done", items: [] })]);
  await using screen = await render(<Dashboard data={data} />);
  const reply = button("Reply"),
    ack = button("Ack");
  const left = reply.element().getBoundingClientRect().left;
  await reply.click();
  expect(reply.element().getBoundingClientRect().left).toBe(left);
  expect(button("Send").element().getBoundingClientRect().top).toBeGreaterThan(
    ack.element().getBoundingClientRect().bottom,
  );
  const note = screen.getByPlaceholder("Add a note…");
  await note.fill("What changed?");
  await reply.click();
  await expect.element(reply).toHaveAttribute("aria-pressed", "false");
  await expect.element(note).not.toBeInTheDocument();
  await reply.click();
  await expect.element(reply).toHaveAttribute("aria-pressed", "true");
  await expect.element(note).toHaveValue("What changed?");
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
