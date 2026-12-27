import { useSearch } from "@tanstack/react-router";
import "../../index.css";
import type { BotCardRecord, BotCardEnrichment } from "@t3tools/contracts/bots";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import type { BotCommands } from "../../state/bots";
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
    unavailable: false,
    canEdit: true,
  };
}
function Dashboard(props: React.ComponentProps<typeof DashboardView>) {
  const { card } = useSearch({ strict: false });
  return <DashboardView {...props} selectedCardId={card} />;
}
const button = (name: string) => page.getByRole("button", { name, exact: true });

it("limits the inbox to open cards and restores Later and Dismissed cards", async () => {
  await page.viewport(1200, 820);
  const data = fixture([card("a"), card("history", { status: "answered", title: "Past answer" })]);
  await using screen = await render(<Dashboard data={data} />);
  expect(screen.container.textContent).not.toMatch(/Working threads|Idle threads|Past answer/);
  for (const status of ["later", "dismissed"] as const) {
    data.commands.status.mockResolvedValueOnce({ card: card("a", { status }), version: 1 });
    await button("More actions").click();
    await page
      .getByRole("menuitem", { name: status === "later" ? "Later" : "Dismiss", exact: true })
      .click();
    expect(data.commands.status).toHaveBeenLastCalledWith({ cardId: "a", status });
    await expect.poll(() => screen.router!.state.location.searchStr).toBe("");
    await screen.rerender(<Dashboard data={{ ...data, cards: [card("a", { status })] }} />);
    expect(screen.container.textContent).not.toContain("Choose a rollout");
    await button(status === "later" ? "Later (1)" : "Dismissed (1)").click();
    await page.getByRole("menuitem", { name: "Choose a rollout strategy" }).click();
    await button("Move back to Open").click();
    expect(data.commands.status).toHaveBeenLastCalledWith({ cardId: "a", status: "open" });
    await screen.rerender(<Dashboard data={data} />);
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
  await page.getByRole("menuitem", { name: bot.name }).click();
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
  for (const text of ["Allow 48 hours", "Start with staff"]) {
    await button("Comment").first().click();
    await userEvent.keyboard(text + "{Enter}");
    await expect.element(button("Send")).toBeEnabled();
  }
  const surface = screen.container.querySelector("[data-chat-composer-main-surface]");
  expect(surface?.textContent).toContain("Allow 48 hours");
  expect(surface?.textContent).toContain("Start with staff");
  await screen
    .getByRole("button", { name: /Start with staff/ })
    .last()
    .click();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByPlaceholder("Add a comment…")).not.toBeInTheDocument();
  const source = screen.getByText("Studio 2.4", { exact: true }).element();
  const range = document.createRange();
  range.selectNodeContents(source);
  source.dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, shiftKey: true }),
  );
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(range);
  await button("Cite selection in composer").click();
  await userEvent.keyboard("Verify build number{Enter}");
  expect(surface?.textContent).toContain("Verify build number");
  await button("Send").click();
  expect(data.commands.answer).toHaveBeenLastCalledWith({
    cardId: "release",
    answer: {
      itemComments: { note: "Allow 48 hours", pilot: "Start with staff" },
      freeText: '> "Studio 2.4"\nVerify build number',
    },
  });
  await screen.getByRole("radio").first().click();
  await screen.getByRole("textbox").click();
  await userEvent.keyboard("Monday{Enter}");
  expect(data.commands.answer).toHaveBeenLastCalledWith({
    cardId: "release",
    answer: expect.objectContaining({
      selectedOptionIds: ["pilot"],
      freeText: '> "Studio 2.4"\nVerify build number\n\nMonday',
    }),
  });
});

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
  await button("@ Topic").click();
  await button("Review timing").click();
  data.commands.status.mockResolvedValueOnce({ card: card("b", { status: "later" }), version: 1 });
  await button("More actions").click();
  await page.getByRole("menuitem", { name: "Later" }).click();
  await expect.element(screen.getByRole("heading", { name: "Review cost" })).toBeVisible();
  await button("@ Topic").click();
  await button("Choose a rollout strategy").click();
  await expect.element(screen.getByRole("textbox")).toHaveTextContent("Keep Monday");
  await page.viewport(1200, 820);
});

it.each(["single", "multi"] as const)(
  "keeps formatted %s choices clickable and citable",
  async (selectionMode) => {
    await page.viewport(selectionMode === "single" ? 1200 : 390, 844);
    const data = fixture([
      card("a", {
        title: "Roll out `checkout`?",
        selectionMode,
        items: [
          {
            id: "orders",
            kind: "option",
            label: "Enable `orders`",
            recommended: true,
            description: "**What's included:** `Confirming` [Details](https://example.com)",
          },
        ],
      }),
    ]);
    await using screen = await render(<Dashboard data={data} />);
    const article = screen.getByRole("article");
    expect(article.element().textContent).not.toMatch(/\*\*|`/);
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
    await expect.element(button("Cite selection in composer")).toBeVisible();
    await expect.element(control).not.toBeChecked();
    window.getSelection()?.removeAllRanges();
    await description.click();
    await expect.element(control).toBeChecked();
    if (selectionMode === "multi") {
      await label.click();
      await expect.element(control).not.toBeChecked();
    }
  },
);
