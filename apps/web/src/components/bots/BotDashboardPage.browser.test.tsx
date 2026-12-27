import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { makeThreadFixture } from "../../test-fixtures";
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
  await page.viewport(1200, 820);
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
    await screen
      .getByRole("complementary")
      .getByRole("button", { name: /Needs you/ })
      .first()
      .click();
  }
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
  await page.viewport(1200, 820);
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
it("keeps the queue at the right and replies from one editor with choices and quotes", async () => {
  await page.viewport(1200, 820);
  const data = fixture([
    card("a"),
    card("b", { title: "Confirm timing", kind: "question", items: [] }),
  ]);
  await using screen = await render(<Dashboard data={data} botId={bot.id} />);
  const article = screen.getByRole("article").element();
  expect(article.querySelector("textarea")).toBeNull();
  expect(screen.container.textContent).not.toMatch(/Open thread|Stage/);
  expect(article.textContent).toMatch(
    /Assumptions & notes.*rollback.*Choose an option.*Gradual rollout/,
  );
  const panel = screen.getByRole("complementary");
  expect(panel.element().getBoundingClientRect().left).toBeGreaterThan(
    article.getBoundingClientRect().right,
  );
  await screen.getByRole("radio").first().click();
  await expect.element(button("Send")).toBeEnabled();
  await button("Comment").first().click();
  const surface = screen.container.querySelector("[data-chat-composer-main-surface]");
  expect(surface?.textContent).toMatch(/Replying to.*Gradual rollout.*rollback/);
  await screen.getByRole("textbox").click();
  await userEvent.keyboard("Monday{Enter}");
  expect(data.commands.answer).toHaveBeenCalledWith({
    cardId: "a",
    answer: { selectedOptionIds: ["pilot"], itemComments: { note: "Monday" }, freeText: "Monday" },
  });
  await button("New task").click();
  await screen.getByRole("textbox").click();
  await userEvent.keyboard("@");
  await page.getByText("New task for Release desk").click();
  await expect.element(button("Send")).toBeDisabled();
  await button("@ Topic").click();
  await button("Confirm timing").click();
  expect(surface?.textContent).toContain("Replying to: Confirm timing");
  for (const cards of [[card("a")], []]) {
    await screen.rerender(<Dashboard data={{ ...data, cards }} botId={bot.id} />);
    await expect.element(panel).toBeVisible();
  }
  await expect.element(screen.getByText("Nothing waiting")).toBeVisible();
  expect(surface?.textContent).toContain("Message Release desk…");
  expect(surface?.textContent).not.toContain("type @");
});
it("opens the queue as a sheet on phones", async () => {
  await page.viewport(390, 844);
  await using screen = await render(<Dashboard data={fixture()} botId={bot.id} />);
  await button("Needs you").click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /Choose a rollout/ })
    .click();
  await expect.element(screen.getByRole("article")).toBeVisible();
  await page.viewport(1200, 820);
});

it("advances from a deferred middle card and restores a draft when switching topics", async () => {
  await page.viewport(1200, 820);
  const data = fixture([
    card("a"),
    card("b", { title: "Review timing" }),
    card("c", { title: "Review cost" }),
  ]);
  await using screen = await render(<Dashboard data={data} botId={bot.id} />);
  const queue = screen.getByRole("complementary");
  await screen.getByRole("textbox").click();
  await userEvent.keyboard("Keep Monday");
  await queue.getByText("Review timing").click();
  data.commands.status.mockResolvedValueOnce({ card: card("b", { status: "later" }), version: 1 });
  await button("More actions").click();
  await page.getByRole("menuitem", { name: "Later" }).click();
  await expect.element(screen.getByRole("heading", { name: "Review cost" })).toBeVisible();
  await queue.getByText("Choose a rollout strategy").click();
  await expect.element(screen.getByRole("textbox")).toHaveTextContent("Keep Monday");
});

it("acknowledges only empty Done replies and sends quoted or selected items without text", async () => {
  const data = fixture([card("finished", { kind: "done" })]);
  await using screen = await render(<Dashboard data={data} botId={bot.id} />);
  await button("Send").click();
  expect(data.commands.answer).toHaveBeenLastCalledWith({
    cardId: "finished",
    answer: { action: "ack" },
  });
  await button("Comment").first().click();
  await button("Send").click();
  expect(data.commands.answer).toHaveBeenLastCalledWith({
    cardId: "finished",
    answer: { itemComments: { note: "✓" } },
  });
  await button("Comment").first().click();
  await screen.getByRole("radio").first().click();
  await button("Send").click();
  expect(data.commands.answer).toHaveBeenLastCalledWith({
    cardId: "finished",
    answer: { selectedOptionIds: ["pilot"] },
  });
});

it("pins collapsible read-only worker status below the queue and returns to idle", async () => {
  await page.viewport(1200, 820);
  const worker = makeThreadFixture({
    title: "Preparing release",
    botId: bot.id,
    remoteWorking: true,
    runningSubagentCount: 1,
  });
  const data = fixture([]);
  await using screen = await render(<Dashboard data={data} workingThreads={[worker]} />);
  const panel = screen.getByRole("complementary");
  const toggle = panel.getByRole("button", { name: /Working/ });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  expect(toggle.element().textContent).toContain("1");
  expect(toggle.element().getBoundingClientRect().top).toBeGreaterThan(
    panel.element().getBoundingClientRect().bottom - 150,
  );
  await expect.element(panel.getByText(worker.title)).toBeVisible();
  expect(panel.element().textContent).toContain("Release desk · 1 subagent");
  expect(panel.element().querySelector("a")).toBeNull();
  await toggle.click();
  await expect.element(panel.getByText(worker.title)).not.toBeInTheDocument();
  await toggle.click();
  const child = makeThreadFixture({
    environmentId: EnvironmentId.make("peer"),
    title: "Check deployment",
    remoteWorking: true,
    updatedAt: "2026-03-01T00:00:00Z",
    delegatedFrom: {
      environmentId: worker.environmentId,
      threadId: worker.id,
      title: worker.title,
    },
  });
  await screen.rerender(
    <Dashboard
      data={data}
      botId={bot.id}
      workingThreads={[{ ...worker, remoteWorking: false, runtime: null }, child]}
    />,
  );
  expect(panel.element().textContent).toContain(child.title);
  expect(panel.element().querySelector("time")?.dateTime).toBe(child.updatedAt);
  expect(panel.element().textContent).not.toContain(bot.name);
  await screen.rerender(<Dashboard data={data} botId={bot.id} />);
  await expect.element(panel.getByText("Idle")).toBeVisible();
  expect(toggle.element().textContent).toContain("0");
});
