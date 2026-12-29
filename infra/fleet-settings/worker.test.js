import * as NodeModule from "node:module";
import * as NodeSqlite from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

// Only workerd supplies this built-in. Limit the Node adapter to loading the worker.
const hooks = NodeModule.registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== "cloudflare:workers") return next(specifier, context);
    return {
      shortCircuit: true,
      url: "data:text/javascript,export function DurableObject(ctx) { this.ctx = ctx }",
    };
  },
});
const { default: worker, Bots, Fleet } = NodeModule.createRequire(import.meta.url)("./worker.js");
hooks.deregister();

const token = "a".repeat(32);
const other = "b".repeat(32);
let env;
const databases = [];

function binding(Type, db = new NodeSqlite.DatabaseSync(":memory:")) {
  if (!databases.includes(db)) databases.push(db);
  const storage = {
    sql: {
      exec(query, ...args) {
        if (query.trimStart().startsWith("CREATE")) {
          db.exec(query);
          return;
        }
        const rows = db.prepare(query).all(...args);
        return { toArray: () => rows };
      },
    },
    transactionSync(fn) {
      db.exec("BEGIN");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (cause) {
        db.exec("ROLLBACK");
        throw cause;
      }
    },
  };
  const instance = new Type({ storage }, {});
  return { db, getByName: () => instance };
}

beforeEach(() => {
  env = {
    HOST_TOKENS: JSON.stringify({ first: token, second: other }),
    FLEET: binding(Fleet),
    BOTS: binding(Bots),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
});

async function request(path, data, status = 200, auth = token) {
  const response = await worker.fetch(
    new Request("https://fleet/v1/" + path, {
      method: data === undefined ? "GET" : "POST",
      headers: auth ? { authorization: "Bearer " + auth } : {},
      body: typeof data === "string" ? data : JSON.stringify(data),
    }),
    env,
  );
  expect(response.status, path).toBe(status);
  if (status === 401) return;
  const result = await response.json();
  if (status === 400) expect(result).toEqual({ error: expect.any(String) });
  return result;
}

const bot = { id: "one", slug: "one", name: "One" };
const thread = { environmentId: "host", threadId: "t", title: "Worker" };
const card = {
  ...thread,
  botId: "one",
  kind: "question",
  title: "Choose",
  body: "Details",
  dedupeKey: "topic",
  items: [
    { id: "a", label: "One", kind: "option", recommended: true },
    { id: "b", kind: "option", label: "Two", description: "Why" },
  ],
};
const enrich = { action: "explain", itemId: "a", format: "markdown", content: "Because" };

it("keeps Fleet imports, revisions and host isolation independent of Bots", async () => {
  await request("settings", { operation: "read" }, 401, "");
  const values = { "shared.foo": 1, "host.x": 2 };
  expect(await request("settings", { operation: "write", values })).toEqual({ version: 2, values });
  expect(
    await request("settings", {
      operation: "import",
      values: { "shared.foo": 3, "client.bar": 4 },
    }),
  ).toEqual({ version: 3, values: { ...values, "client.bar": 4 } });
  await request("bots", bot);
  expect(await request("settings", { operation: "read", version: 3 })).toEqual({ version: 3 });
  expect(await request("settings", { operation: "read" }, 200, other)).toEqual({
    version: 2,
    values: { "shared.foo": 1, "client.bar": 4 },
  });
  expect(await request("cards")).toEqual({ version: 1, cards: [] });
});

it("authenticates every route before parsing input or looking up IDs", async () => {
  for (const path of ["bots", "bots/x/threads", "cards"]) await request(path, undefined, 401, "");
  for (const path of [
    "bots",
    "bots/x/archive",
    "bots/x/threads",
    "cards",
    "cards/x/answer",
    "cards/x/status",
    "cards/x/enrich",
  ]) {
    await request(path, "{", 401, "wrong");
  }
});

it("creates UUIDs, upserts by ID, rejects slug collisions and reverses archiving", async () => {
  const models = { primary: { model: "example" } };
  const { bot: created } = await request("bots", { slug: "test", name: "Test", models });
  expect(created).toMatchObject({ id: expect.any(String), models, archived: false });
  await request("bots", { ...bot, slug: "test" }, 400);
  const updated = {
    id: created.id,
    slug: "renamed",
    name: "Renamed",
    brief: "Brief",
    memoryPath: "memory",
    defaultEnvironmentId: "env",
    projectRepo: "org/repo",
  };
  expect(await request("bots", updated)).toMatchObject({
    version: 2,
    bot: { ...updated, createdAt: created.createdAt },
  });
  const path = "bots/" + created.id + "/archive";
  await request(path, { archived: true });
  expect(await request("bots")).toEqual({ version: 3, bots: [] });
  expect(await request("bots?includeArchived=1")).toMatchObject({ bots: [{ archived: true }] });
  await request(path, { archived: false });
  expect(await request("bots?includeArchived=0")).toMatchObject({
    version: 4,
    bots: [{ archived: false }],
  });
});

it("keeps one mapping per environment and thread, including closed threads", async () => {
  await request("bots", bot);
  await request("bots", { id: "two", name: "Two", slug: "two" });
  const path = "bots/one/threads";
  expect(await request(path, thread)).toMatchObject({ thread: { id: "host:t", status: "active" } });
  await request(path, { ...thread, environmentId: "other" });
  const closed = await request(path, { ...thread, status: "closed", summary: "Finished" });
  expect(await request(path, { ...thread, ensureOnly: true })).toMatchObject({
    thread: { status: "closed", summary: "Finished" },
  });
  await request("bots/two/threads", thread, 409);
  await request("cards", { ...card, botId: "two" }, 409);
  expect((await request(path + "?status=all")).threads).toHaveLength(2);
  expect(await request(path + "?status=active")).toMatchObject({ threads: [{ id: "other:t" }] });
  expect(await request(path + "?status=closed")).toMatchObject({
    threads: [{ ...thread, summary: "Finished", lastReportVersion: closed.version }],
  });
  await request("cards", card);
  expect((await request(path)).threads).toContainEqual(
    expect.objectContaining({ ...thread, summary: "Finished", status: "active" }),
  );
});

it("rejects mixed items before registering a thread or replacing a pending card", async () => {
  await request("bots", bot);
  const mixed = { ...card, items: [card.items[0], { ...card.items[1], kind: "point" }] };
  expect((await request("cards", mixed, 400)).error).toMatch(/option.*description.*body/i);
  expect(await request("bots/one/threads")).toEqual({ version: 1, threads: [] });
  const { card: first } = await request("cards", card);
  await request("cards", { ...mixed, selectionMode: "none" }, 400);
  expect(await request("cards")).toEqual({ version: 2, cards: [first] });
});

it("deduplicates pending cards across hosts and polls a single committed revision", async () => {
  await request("bots", bot);
  const { card: first, created } = await request("cards", card);
  expect(created).toBe(true);
  expect(await request("bots/one/threads")).toMatchObject({
    version: 2,
    threads: [{ ...thread, title: card.title, status: "active" }],
  });
  expect(await request("cards", card)).toMatchObject({ created: false, card: { id: first.id } });
  const path = "cards/" + first.id;
  const { enrichment } = await request(path + "/enrich", enrich);
  await request(path + "/status", { status: "later" });
  expect(await request("bots/one/threads")).toMatchObject({
    version: 5,
    threads: [{ lastReportVersion: 3 }],
  });
  const update = await request("cards", { ...card, title: "Updated" }, 200, other);
  expect(update).toMatchObject({
    version: 6,
    created: false,
    card: {
      id: first.id,
      status: "later",
      snoozedUntil: null,
      title: "Updated",
      enrichments: [enrichment],
    },
  });
  expect(await request("cards?sinceVersion=6")).toEqual({ version: 6, unchanged: true });
  expect(await request("cards?sinceVersion=5&botId=one&status=later")).toEqual({
    version: 6,
    cards: [update.card],
  });
  await request("cards", { ...card, threadId: "other" });
  const { threads } = await request("bots/one/threads");
  expect(threads.find((row) => row.threadId === card.threadId).lastReportVersion).toBe(6);
  expect(await request("bots")).toMatchObject({ bots: [{ openCardCount: 1, laterCardCount: 1 }] });
  await request(path + "/status", { status: "open" });
  expect(await request("bots")).toMatchObject({ bots: [{ openCardCount: 2, laterCardCount: 0 }] });
});

it("keeps automatic delivery idempotent after a dismissal or acknowledgement", async () => {
  await request("bots", bot);
  for (const status of ["dismissed", "answered"]) {
    const result = {
      ...card,
      dedupeKey: "result:" + status,
      kind: "reply",
      items: [],
      automaticResult: true,
    };
    const { card: first } = await request("cards", result);
    const path = "cards/" + first.id;
    if (status === "answered") await request(path + "/answer", { answer: { action: "ack" } });
    else await request(path + "/status", { status });
    expect(await request("cards", result)).toMatchObject({
      created: false,
      card: { id: first.id, status },
    });
  }
  expect((await request("cards?status=all")).cards).toHaveLength(2);
});

it("attributes reports to the exact thread and originating runs across retries and closures", async () => {
  await request("bots", bot);
  const path = "bots/one/threads";
  const reports = async (...runs) => {
    const query = new URLSearchParams({ status: "all" });
    for (const run of runs) query.append("reportRunId", run);
    const { threads } = await request(path + "?" + query);
    return threads.find((row) => row.environmentId === thread.environmentId).runReportVersion;
  };
  const { version } = await request("cards", { ...card, reportRunId: "schedule" });
  await request("cards", { ...card, environmentId: "remote", reportRunId: "budget" });
  await request("cards", { ...card, dedupeKey: "auto", automaticResult: true });
  expect(await reports("budget")).toBe(0);
  expect(await reports("schedule", "resume")).toBe(version);
  const repost = await request("cards", { ...card, reportRunId: "resume" });
  expect(await reports("schedule", "resume")).toBe(repost.version);
  const closure = await request(path, { ...thread, status: "closed", reportRunId: "budget" });
  expect(await reports("budget")).toBe(closure.version);
  expect(await reports("schedule")).toBe(version);
  expect(await reports()).toBeUndefined();
  const legacy = await request("cards", card);
  expect(await reports("budget")).toBe(legacy.version);
  const { threads } = await request(path + "?status=all&reportRunId=budget&reportRunId=schedule");
  const row = threads.find((item) => item.environmentId === thread.environmentId);
  expect(row.runReports).toEqual([
    { runId: "budget", version: closure.version },
    { runId: "schedule", version },
    { runId: null, version: legacy.version },
  ]);
});

it("keeps legacy later cards indefinitely snoozed across upgrades and restarts", async () => {
  await request("bots", bot);
  const { card: first } = await request("cards", card);
  const { db } = env.BOTS;
  db.exec("DROP INDEX idx_bot_cards_wake");
  db.exec("ALTER TABLE bot_cards DROP COLUMN snoozed_at");
  db.exec("ALTER TABLE bot_cards DROP COLUMN snoozed_until");
  db.exec("UPDATE bot_cards SET status='later'");
  for (let restart = 0; restart < 2; restart++) {
    env.BOTS = binding(Bots, db);
    expect(await request("cards?status=later")).toEqual({
      version: 2,
      cards: [{ ...first, status: "later", snoozedAt: null, snoozedUntil: null }],
    });
  }
});

it("reschedules across hosts and wakes before comparing the poll version", async () => {
  const now = Date.parse("2026-01-01T10:00:00Z");
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  await request("bots", bot);
  const { card: first } = await request("cards", card);
  const path = "cards/" + first.id + "/status";
  const snooze = (snoozedUntil) => ({ status: "later", snoozedUntil });
  for (const invalid of [-1, now, now + 0.1, String(now + 1), Number.MAX_SAFE_INTEGER])
    await request(path, snooze(invalid), 400);
  expect(await request(path, snooze(now + 60000))).toMatchObject({
    card: { snoozedAt: now, snoozedUntil: now + 60000 },
  });
  clock.mockReturnValue(now + 1);
  const wake = now + 90123;
  const { version, card: moved } = await request(path, snooze(wake), 200, other);
  expect(moved).toMatchObject({ snoozedAt: now + 1, snoozedUntil: wake });
  const poll = "cards?sinceVersion=" + version;
  clock.mockReturnValue(wake - 1);
  expect(await request(poll)).toEqual({ version, unchanged: true });
  clock.mockReturnValue(wake);
  expect(await request(poll, undefined, 200, other)).toEqual({
    version: version + 1,
    cards: [{ ...first, updatedAt: wake }],
  });
  expect(await request("bots")).toMatchObject({
    version: version + 1,
    bots: [{ openCardCount: 1, laterCardCount: 0 }],
  });
  await request(path, snooze(wake + 10));
  expect(await request(path, snooze(null))).toMatchObject({
    card: { status: "later", snoozedAt: wake, snoozedUntil: null },
  });
  const { version: beforeWake } = await request(path, snooze(wake + 10));
  clock.mockReturnValue(wake + 10);
  await request("cards", { ...card, expectedVersion: beforeWake }, 409);
  expect(await request("cards", card)).toMatchObject({
    created: false,
    card: { ...first, updatedAt: wake + 10 },
  });
});

it("clears snooze metadata on reopen, dismissal and answer", async () => {
  await request("bots", bot);
  const { card: first } = await request("cards", card);
  const path = "cards/" + first.id;
  for (const status of ["open", "dismissed", "answered"]) {
    const until = Date.parse("2099-01-01T10:00:00Z");
    await request(path + "/status", { status: "later", snoozedUntil: until });
    const result =
      status === "answered"
        ? await request(path + "/answer", { answer: { freeText: "OK" } })
        : await request(path + "/status", { status });
    expect(result.card).toMatchObject({ status, snoozedAt: null, snoozedUntil: null });
    expect(await request("cards?status=" + status)).toMatchObject({ cards: [result.card] });
  }
});

it("orders by priority then newest update and does not deduplicate without a key", async () => {
  await request("bots", bot);
  for (const kind of ["done", "reply", "question", "decision", "blocker", "question"]) {
    await request("cards", { ...card, kind, items: [], dedupeKey: undefined });
  }
  const { cards } = await request("cards");
  expect(cards.map((c) => c.kind)).toEqual([
    "blocker",
    "decision",
    "question",
    "question",
    "reply",
    "done",
  ]);
  expect(cards[2].updatedAt).toBeGreaterThanOrEqual(cards[3].updatedAt);
});

it("reopens dismissed cards, prevents double answers and frees the key after closing", async () => {
  await request("bots", bot);
  const { card: first } = await request("cards", card);
  const legacyItems = [card.items[0], { ...card.items[1], kind: "point" }];
  env.BOTS.getByName("bots").sql.exec(
    "UPDATE bot_cards SET items_json=? WHERE id=?",
    JSON.stringify(legacyItems),
    first.id,
  );
  const path = "cards/" + first.id;
  await request(path + "/answer", { answer: { selectedOptionIds: ["b"] } }, 400);
  const answer = {
    selectedOptionIds: ["a"],
    itemComments: { a: "Yes", b: "Skip" },
    freeText: "Note",
    action: "submit",
  };
  await request(path + "/status", { status: "dismissed" });
  await request(path + "/answer", { answer }, 409);
  await request(path + "/status", { status: "open" });
  await request(path + "/answer", { answer });
  await request(path + "/answer", { answer: {} }, 409);
  expect(await request("cards?status=answered")).toMatchObject({
    version: 5,
    cards: [{ status: "answered", answer }],
  });
  const replacement = await request("cards", card);
  expect(replacement.created).toBe(true);
  const status = "cards/" + replacement.card.id + "/status";
  await request(status, { status: "dismissed" });
  await request("cards", card);
  await request(status, { status: "open" }, 409);
  expect((await request("cards?status=all")).cards).toHaveLength(3);
});

it("retains the newest twenty enrichments in append order", async () => {
  await request("bots", bot);
  const { card: first } = await request("cards", card);
  const entries = [];
  for (let i = 0; i < 21; i++) {
    const input = { ...enrich, action: "visualize", format: "html", content: String(i) };
    const { enrichment } = await request("cards/" + first.id + "/enrich", input);
    expect(enrichment).toMatchObject({
      ...input,
      id: expect.any(String),
      createdAt: expect.any(Number),
    });
    entries.push(enrichment);
  }
  expect(await request("cards")).toMatchObject({
    version: 23,
    cards: [{ enrichments: entries.slice(1) }],
  });
});

it("rejects malformed or oversized bodies and invalid fields without advancing the version", async () => {
  for (const data of [
    "{",
    "null",
    [],
    { ...bot, slug: "Bad" },
    { ...bot, slug: "a".repeat(64) },
    { ...bot, name: " " },
    { ...bot, models: [] },
    { ...bot, models: { key: "é".repeat(8192) } },
  ])
    await request("bots", data, 400);
  const padded = JSON.stringify(bot).padEnd(512 * 1024);
  await request("bots", padded + " ", 413);
  await request("bots", padded);
  await request("bots/one/archive", { archived: 1 }, 400);
  await request("bots/one/threads", { ...thread, status: "unknown" }, 400);
  for (const path of [
    "bots?includeArchived=yes",
    "bots/one/threads?status=open",
    "cards?status=closed",
    "cards?sinceVersion=-1",
  ]) {
    await request(path, undefined, 400);
  }
  for (const patch of [
    { kind: "todo" },
    { body: 1 },
    { threadId: "" },
    { selectionMode: "many" },
    { items: null },
    { items: [card.items[0], card.items[0]] },
    { items: [{ ...card.items[0], id: "x".repeat(65) }] },
    { items: Array.from({ length: 31 }, (_, i) => ({ ...card.items[0], id: String(i) })) },
  ]) {
    await request("cards", { ...card, ...patch }, 400);
  }
  const { card: first } = await request("cards", card);
  const path = "cards/" + first.id;
  for (const answer of [
    null,
    { selectedOptionIds: ["missing"] },
    { itemComments: { missing: "?" } },
    { action: "yes" },
    { freeText: 1 },
  ]) {
    await request(path + "/answer", { answer }, 400);
  }
  await request(path + "/status", { status: "answered" }, 400);
  await request(path + "/enrich", { ...enrich, format: "html" }, 400);
  await request(path + "/enrich", { ...enrich, action: "other" }, 400);
  await request(path + "/enrich", { ...enrich, itemId: "missing" }, 400);
  expect(await request("cards")).toEqual({ version: 2, cards: [first] });
});

it("reports missing bots and cards without creating orphan rows", async () => {
  await request("bots/x/archive", { archived: true }, 404);
  await request("bots/x/threads", undefined, 404);
  await request("bots/x/threads", thread, 404);
  await request("cards?botId=x", undefined, 404);
  await request("cards", card, 404);
  for (const action of ["answer", "status", "enrich"]) await request("cards/x/" + action, {}, 404);
  expect(await request("cards")).toEqual({ version: 0, cards: [] });
});

it("upgrades four-kind cards without changing answers, enrichments, pending keys or version", async () => {
  await request("bots", bot);
  const { db } = env.BOTS;
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE name='bot_cards'").get().sql;
  db.exec("DROP TABLE bot_cards");
  db.exec(schema.replace("'reply', ", "").replace(/,\s*verified_for INTEGER[^)]*/, ""));
  db.exec(`CREATE INDEX idx_bot_cards_bot_status ON bot_cards(bot_id,status,updated_at DESC);
    CREATE UNIQUE INDEX idx_bot_cards_open_dedupe ON bot_cards(bot_id,environment_id,thread_id,dedupe_key)
    WHERE dedupe_key IS NOT NULL AND status IN ('open','later')`);
  const answer = { selectedOptionIds: ["a"] };
  db.prepare(
    `INSERT INTO bot_cards VALUES ('a','one','host','t','k','question','Title','Body',?,'single','answered',?,?,1,2)`,
  ).run(JSON.stringify(card.items), JSON.stringify(answer), JSON.stringify([enrich]));
  db.exec(
    `INSERT INTO bot_cards VALUES ('b','one','host','t','k','blocker','Help','Body','[]','none','later',NULL,'[]',3,4)`,
  );
  env.BOTS = binding(Bots, db);
  expect(await request("cards?status=all")).toMatchObject({
    version: 1,
    cards: [
      { id: "b", status: "later", verifiedFor: null, snoozedAt: null, snoozedUntil: null },
      { id: "a", status: "answered", items: card.items, answer, enrichments: [enrich] },
    ],
  });
  expect(
    db
      .prepare("SELECT name FROM sqlite_master WHERE name LIKE 'idx_bot_cards_%' ORDER BY name")
      .all()
      .map((row) => row.name),
  ).toEqual(["idx_bot_cards_bot_status", "idx_bot_cards_open_dedupe", "idx_bot_cards_wake"]);
  expect(
    await request("cards", { ...card, dedupeKey: "k", kind: "reply", items: [] }),
  ).toMatchObject({ created: false, card: { id: "b", kind: "reply", selectionMode: "none" } });
});

it("rejects choices on replies and completions before registering a thread", async () => {
  await request("bots", bot);
  for (const kind of ["reply", "done"]) {
    for (const input of [
      { items: card.items },
      { items: [], selectionMode: "single" },
      { items: [], selectionMode: "multi" },
    ])
      expect((await request("cards", { ...card, kind, ...input }, 400)).error).toMatch(
        /decision.*question/,
      );
  }
  expect(await request("bots/one/threads")).toEqual({ version: 1, threads: [] });
});
