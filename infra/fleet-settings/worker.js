import { DurableObject } from "cloudflare:workers";

function authenticate(request, env) {
  const header = request.headers.get("authorization");
  return Object.entries(JSON.parse(env.HOST_TOKENS)).find(
    ([name, token]) =>
      /^[a-z0-9-]+$/.test(name) &&
      typeof token === "string" &&
      token.length >= 32 &&
      header === `Bearer ${token}`,
  )?.[0];
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/health" && request.method === "GET") return Response.json({ ok: true });
    const settings = path === "/v1/settings" && request.method === "POST";
    if (!settings && !/^\/v1\/(bots|cards)(?:\/|$)/.test(path))
      return new Response(null, { status: 404 });
    const host = authenticate(request, env);
    if (!host) return new Response(null, { status: 401 });
    if (!settings) return env.BOTS.getByName("bots").fetch(request);
    const input = await request.json().catch(() => null);
    if (!input || !["read", "write", "import"].includes(input.operation)) {
      return new Response(null, { status: 400 });
    }
    if (
      input.operation !== "read" &&
      (!input.values ||
        typeof input.values !== "object" ||
        Array.isArray(input.values) ||
        Object.keys(input.values).some((key) => !/^(shared|host|client)\.[a-zA-Z0-9]+$/.test(key)))
    ) {
      return new Response(null, { status: 400 });
    }
    const reply = await env.FLEET.getByName("settings").sync(host, input);
    return reply === null ? new Response(null, { status: 413 }) : Response.json(reply);
  },
};

export class Fleet extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS settings (scope TEXT PRIMARY KEY, version INTEGER, data TEXT)",
    );
  }

  // No await between read and commit. A host can only address its own private scope.
  sync(host, input) {
    const read = (scope) =>
      this.sql.exec("SELECT version, data FROM settings WHERE scope=?", scope).toArray()[0] ?? {
        version: 0,
        data: "{}",
      };
    const shared = read("*");
    const own = read(host);
    const version = shared.version + own.version;
    if (input.operation === "read" && input.version === version) return { version };
    const values = { ...JSON.parse(shared.data), ...JSON.parse(own.data) };
    if (input.operation === "read") return { version, values };
    const next = { ...values };
    for (const [key, value] of Object.entries(input.values)) {
      if (input.operation === "write" || !Object.hasOwn(values, key)) next[key] = value;
    }
    const entries = Object.entries(next);
    const parts = [
      [shared, "*", false],
      [own, host, true],
    ]
      .map(([row, scope, privateScope]) => ({
        row,
        scope,
        data: JSON.stringify(
          Object.fromEntries(entries.filter(([key]) => key.startsWith("host.") === privateScope)),
        ),
      }))
      .filter(({ row, data }) => data !== row.data);
    if (parts.some(({ data }) => new TextEncoder().encode(data).length > 1024 * 1024)) return null;
    this.ctx.storage.transactionSync(() => {
      for (const { row, scope, data } of parts) {
        this.sql.exec(
          "INSERT OR REPLACE INTO settings (scope, version, data) VALUES (?, ?, ?)",
          scope,
          row.version + 1,
          data,
        );
      }
    });
    return { version: version + parts.length, values: next };
  }
}

const error = (message, status = 400) => Response.json({ error: message }, { status });
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nonempty = (value) => typeof value === "string" && value.trim().length > 0;
const optionalString = (value) => value === undefined || typeof value === "string";
const bytes = (value) => new TextEncoder().encode(JSON.stringify(value)).length;

async function readBody(request) {
  const limit = 512 * 1024;
  if (Number(request.headers.get("content-length")) > limit) return error("Body too large", 413);
  const chunks = [];
  let length = 0;
  if (request.body) {
    for await (const chunk of request.body) {
      length += chunk.byteLength;
      if (length > limit) return error("Body too large", 413);
      chunks.push(chunk);
    }
  }
  const input = await new Response(new Blob(chunks)).json().catch(() => null);
  return object(input) ? input : error("Expected a JSON object");
}

function validItems(items) {
  if (!Array.isArray(items) || items.length > 30) return false;
  const ids = new Set();
  for (const item of items) {
    if (
      !object(item) ||
      !nonempty(item.id) ||
      item.id.length > 64 ||
      ids.has(item.id) ||
      !nonempty(item.label) ||
      !optionalString(item.description) ||
      !["option", "point"].includes(item.kind) ||
      (item.recommended !== undefined && typeof item.recommended !== "boolean")
    )
      return false;
    ids.add(item.id);
  }
  return true;
}

function validAnswer(answer, card) {
  if (!object(answer)) return false;
  const { selectedOptionIds = [], itemComments = {}, freeText, action } = answer;
  const items = new Map(card.items.map((item) => [item.id, item.kind]));
  return (
    Array.isArray(selectedOptionIds) &&
    selectedOptionIds.every((id) => items.get(id) === "option") &&
    new Set(selectedOptionIds).size === selectedOptionIds.length &&
    (card.selectionMode !== "none" || !selectedOptionIds.length) &&
    (card.selectionMode !== "single" || selectedOptionIds.length <= 1) &&
    object(itemComments) &&
    Object.entries(itemComments).every(
      ([id, comment]) => items.has(id) && typeof comment === "string",
    ) &&
    optionalString(freeText) &&
    (action === undefined || ["submit", "ack", "decline"].includes(action))
  );
}

function record(row) {
  const result = {};
  for (const [column, value] of Object.entries(row)) {
    const key = column.replace(/_json$/, "").replace(/_([a-z])/g, (_, c) => c.toUpperCase());
    result[key] = column.endsWith("_json") ? JSON.parse(value) : value;
  }
  if ("archived" in result) result.archived = Boolean(result.archived);
  return result;
}

const threadKey = ({ environmentId, threadId }) => `${environmentId}:${threadId}`;

export class Bots extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.storage.transactionSync(() => {
      const previous = this.first(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='bot_cards'",
      );
      const migrate = previous && !previous.sql.includes("'reply'");
      if (migrate) this.sql.exec("ALTER TABLE bot_cards RENAME TO bot_cards_old");
      this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bots (
        id TEXT PRIMARY KEY,
        slug TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        project_repo TEXT,
        default_environment_id TEXT,
        memory_path TEXT,
        brief TEXT NOT NULL DEFAULT '',
        models_json TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bot_threads (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL REFERENCES bots(id),
        environment_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK(status IN ('active', 'closed')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(environment_id, thread_id)
      );

      CREATE TABLE IF NOT EXISTS bot_cards (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL REFERENCES bots(id),
        environment_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        dedupe_key TEXT,
        kind TEXT NOT NULL CHECK(kind IN ('decision', 'question', 'blocker', 'reply', 'done')),
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        items_json TEXT NOT NULL DEFAULT '[]',
        selection_mode TEXT NOT NULL DEFAULT 'single' CHECK(selection_mode IN ('none', 'single', 'multi')),
        status TEXT NOT NULL CHECK(status IN ('open', 'later', 'answered', 'dismissed')),
        answer_json TEXT,
        enrichments_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        verified_for INTEGER
      );
    `);
      if (migrate) {
        this.sql.exec("INSERT INTO bot_cards SELECT *, NULL FROM bot_cards_old");
        this.sql.exec("DROP TABLE bot_cards_old");
      }
      this.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_bot_threads_bot_status ON bot_threads(bot_id, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bot_cards_bot_status ON bot_cards(bot_id, status, updated_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_cards_open_dedupe
        ON bot_cards(bot_id, environment_id, thread_id, dedupe_key)
        WHERE dedupe_key IS NOT NULL AND status IN ('open', 'later');
      INSERT OR IGNORE INTO meta(key,value) VALUES ('version',0);
    `);
      const columns = this.sql.exec("PRAGMA table_info(bot_cards)").toArray();
      for (const name of ["snoozed_at", "snoozed_until"]) {
        if (!columns.some((column) => column.name === name))
          this.sql.exec(`ALTER TABLE bot_cards ADD COLUMN ${name} INTEGER`);
      }
      this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_bot_cards_wake ON bot_cards(snoozed_until)
      WHERE status='later' AND snoozed_until IS NOT NULL`);
    });
  }

  first(query, ...args) {
    return this.sql.exec(query, ...args).toArray()[0];
  }

  bumpVersion() {
    return this.first(
      "UPDATE meta SET value=value+1 WHERE key='version' RETURNING value AS version",
    ).version;
  }

  wakeCards() {
    const now = Date.now();
    const expired = this.first(
      `UPDATE bot_cards SET status='open',snoozed_at=NULL,snoozed_until=NULL,updated_at=?
       WHERE status='later' AND snoozed_until IS NOT NULL AND snoozed_until<=? RETURNING id`,
      now,
      now,
    );
    if (expired) this.bumpVersion();
  }

  async fetch(request) {
    const { pathname, searchParams } = new URL(request.url);
    const route = /^\/v1\/(bots|cards)(?:\/([^/]+)\/(archive|threads|answer|status|enrich))?$/.exec(
      pathname,
    );
    if (!route) return error("Unknown route", 404);
    const [, resource, segment, action] = route;
    let id;
    if (segment) {
      try {
        id = decodeURIComponent(segment);
      } catch {
        return error("Invalid ID");
      }
    }
    if (action && (resource === "bots") !== ["archive", "threads"].includes(action))
      return error("Unknown route", 404);
    if (request.method === "GET" && (!action || action === "threads")) {
      this.ctx.storage.transactionSync(() => this.wakeCards());
      const { version } = this.first("SELECT value AS version FROM meta WHERE key='version'");
      const result = this.list(resource, id, searchParams, version);
      return result instanceof Response ? result : Response.json({ version, ...result });
    }
    if (request.method !== "POST") return error("Unknown route", 404);
    const input = await readBody(request);
    if (input instanceof Response) return input;
    return this.ctx.storage.transactionSync(() => {
      this.wakeCards();
      if (
        input.expectedVersion !== undefined &&
        input.expectedVersion !== this.first("SELECT value FROM meta WHERE key='version'").value
      )
        return error("Bot cards changed. Check pending work and retry.", 409);
      const result =
        resource === "bots" ? this.writeBot(id, action, input) : this.writeCard(id, action, input);
      if (result instanceof Response) return result;
      const version = this.bumpVersion();
      if (
        (resource === "cards" && !id && input.automaticResult !== true) ||
        (action === "threads" &&
          input.ensureOnly !== true &&
          input.preserveStatus !== true &&
          input.status === "closed")
      ) {
        const key = threadKey(input);
        const runId = nonempty(input.reportRunId) ? input.reportRunId : null;
        this.sql.exec(
          "INSERT OR REPLACE INTO meta(key,value) VALUES (?,?), (?,?)",
          "report:" + key,
          version,
          "run-report:" + JSON.stringify([key, runId]),
          version,
        );
        if (runId === null)
          this.sql.exec(
            "INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)",
            "untagged-at:" + key,
            (result.card ?? result.thread).updatedAt,
          );
      }
      return Response.json({ version, ...result });
    });
  }

  list(resource, id, params, version) {
    if (resource === "bots" && !id) {
      const include = params.get("includeArchived") ?? "0";
      if (!["0", "1"].includes(include)) return error("Invalid includeArchived");
      const bots = this.sql.exec(
        `
        SELECT bots.*,
          (SELECT count(*) FROM bot_cards WHERE bot_id=bots.id AND status='open') AS open_card_count,
          (SELECT count(*) FROM bot_cards WHERE bot_id=bots.id AND status='later') AS later_card_count
        FROM bots WHERE archived=0 OR ?=1 ORDER BY slug`,
        Number(include),
      );
      return { bots: bots.toArray().map(record) };
    }
    const botId = id ?? params.get("botId");
    const status = params.get("status") ?? (id ? "active" : "open");
    if (botId !== null && !this.first("SELECT id FROM bots WHERE id=?", botId))
      return error("Unknown bot", 404);
    if (id) {
      if (!["active", "closed", "all"].includes(status)) return error("Invalid thread status");
      const runs = params.getAll("reportRunId");
      // Older senders have no run id. Include their unscoped reports during a rolling update.
      const reports = runs.length
        ? `, (SELECT value FROM meta WHERE key='untagged-at:' || bot_threads.id) AS untagged_report_at,
             (SELECT json_group_array(json_object('runId',run.value,'version',report.value))
             FROM json_each(?) run
             JOIN meta report ON report.key='run-report:' || json_array(bot_threads.id,run.value)) AS run_reports_json`
        : "";
      const threads = this.sql.exec(
        `SELECT bot_threads.*, COALESCE(meta.value,0) AS last_report_version${reports}
        FROM bot_threads LEFT JOIN meta ON meta.key='report:' || bot_threads.id
        WHERE bot_id=? AND (?='all' OR status=?)
        ORDER BY updated_at DESC`,
        ...(runs.length ? [JSON.stringify([...runs, null])] : []),
        id,
        status,
        status,
      );
      return {
        threads: threads.toArray().map((row) => {
          const thread = record(row);
          if (thread.runReports)
            thread.runReportVersion = thread.runReports.reduce(
              (last, report) => Math.max(last, report.version),
              0,
            );
          return thread;
        }),
      };
    }
    if (!["open", "later", "answered", "dismissed", "all"].includes(status))
      return error("Invalid card status");
    const since = params.get("sinceVersion");
    if (since !== null) {
      if (!/^\d+$/.test(since) || !Number.isSafeInteger(Number(since)))
        return error("Invalid sinceVersion");
      if (Number(since) === version) return { unchanged: true };
    }
    const environmentId = params.get("environmentId");
    const threadId = params.get("threadId");
    const cards = this.sql.exec(
      `SELECT * FROM bot_cards WHERE (? IS NULL OR bot_id=?) AND (?='all' OR status=?)
      AND (? IS NULL OR environment_id=?) AND (? IS NULL OR thread_id=?)
      ORDER BY CASE kind WHEN 'blocker' THEN 0 WHEN 'decision' THEN 1 WHEN 'question' THEN 2 WHEN 'reply' THEN 3 ELSE 4 END,
      updated_at DESC`,
      botId,
      botId,
      status,
      status,
      environmentId,
      environmentId,
      threadId,
      threadId,
    );
    return { cards: cards.toArray().map(record) };
  }

  writeBot(id, action, input) {
    const now = Date.now();
    if (id) {
      if (!this.first("SELECT id FROM bots WHERE id=?", id)) return error("Unknown bot", 404);
      if (action === "archive") {
        if (typeof input.archived !== "boolean") return error("Invalid archived flag");
        return {
          bot: record(
            this.first(
              "UPDATE bots SET archived=?, updated_at=? WHERE id=? RETURNING *",
              Number(input.archived),
              now,
              id,
            ),
          ),
        };
      }
      return this.registerThread(id, input, now, input.ensureOnly === true);
    }
    const {
      id: botId = crypto.randomUUID(),
      slug,
      name,
      projectRepo = null,
      defaultEnvironmentId = null,
      memoryPath = null,
      brief = "",
      models = null,
    } = input;
    if (
      !nonempty(botId) ||
      typeof slug !== "string" ||
      !/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug) ||
      !nonempty(name) ||
      ![projectRepo, defaultEnvironmentId, memoryPath].every(
        (value) => value === null || typeof value === "string",
      ) ||
      typeof brief !== "string" ||
      (models !== null && (!object(models) || bytes(models) > 16 * 1024))
    )
      return error("Invalid bot");
    if (this.first("SELECT id FROM bots WHERE slug=? AND id<>?", slug, botId))
      return error("Slug already exists");
    const bot = this.first(
      `INSERT INTO bots
      (id,slug,name,project_repo,default_environment_id,memory_path,brief,models_json,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET slug=excluded.slug,name=excluded.name,
      project_repo=excluded.project_repo,default_environment_id=excluded.default_environment_id,
      memory_path=excluded.memory_path,brief=excluded.brief,models_json=excluded.models_json,updated_at=excluded.updated_at
      RETURNING *`,
      botId,
      slug,
      name,
      projectRepo,
      defaultEnvironmentId,
      memoryPath,
      brief,
      models === null ? null : JSON.stringify(models),
      now,
      now,
    );
    return { bot: record(bot) };
  }

  registerThread(botId, input, now, ensureOnly = false) {
    const { environmentId, threadId, title, summary = "", status = "active" } = input;
    if (
      ![environmentId, threadId, title].every(nonempty) ||
      typeof summary !== "string" ||
      !["active", "closed"].includes(status)
    )
      return error("Invalid thread");
    const id = threadKey(input);
    const existing = this.first("SELECT * FROM bot_threads WHERE id=?", id);
    if (
      existing &&
      (existing.bot_id !== botId ||
        existing.environment_id !== environmentId ||
        existing.thread_id !== threadId)
    ) {
      return error("Thread already registered", 409);
    }
    if (existing && ensureOnly) return { thread: record(existing) };
    const row = this.first(
      `INSERT INTO bot_threads(id,bot_id,environment_id,thread_id,title,summary,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title, summary=excluded.summary,
      status=excluded.status,updated_at=excluded.updated_at RETURNING *`,
      id,
      botId,
      environmentId,
      threadId,
      title,
      summary,
      input.preserveStatus === true && existing ? existing.status : status,
      now,
      now,
    );
    return { thread: record(row) };
  }

  matchingCard({ botId, environmentId, threadId, dedupeKey, automaticResult }) {
    if (dedupeKey == null) return undefined;
    const pending = automaticResult === true ? "" : " AND status IN ('open','later')";
    return this.first(
      `SELECT * FROM bot_cards WHERE bot_id=? AND environment_id=? AND thread_id=?
      AND dedupe_key=?${pending} LIMIT 1`,
      botId,
      environmentId,
      threadId,
      dedupeKey,
    );
  }

  writeCard(id, action, input) {
    const now = Date.now();
    if (!id) {
      const {
        botId,
        environmentId,
        threadId,
        dedupeKey = null,
        kind,
        title,
        body,
        items = [],
        selectionMode = kind === "reply" || kind === "done" ? "none" : "single",
      } = input;
      if (
        ![botId, environmentId, threadId, title].every(nonempty) ||
        typeof body !== "string" ||
        !optionalString(input.dedupeKey) ||
        !["decision", "question", "blocker", "reply", "done"].includes(kind) ||
        !validItems(items) ||
        !["none", "single", "multi"].includes(selectionMode)
      )
        return error("Invalid card");
      if (
        (kind === "reply" || kind === "done") &&
        (selectionMode !== "none" || items.some((item) => item.kind === "option"))
      )
        return error(
          'Use kind "decision" or "question" for choices. Reply and done require selectionMode "none" and no options.',
        );
      if (items.some((item) => item.kind !== items[0].kind))
        return error(
          "Never mix option and point items. Use one option per choice with its details in the description and only shared context in the body. Use points alone for standalone facts or omit items.",
        );
      if (!this.first("SELECT id FROM bots WHERE id=?", botId)) return error("Unknown bot", 404);
      const thread = this.registerThread(botId, { environmentId, threadId, title }, now, true);
      if (thread instanceof Response) return thread;
      const existing = this.matchingCard(input);
      if (existing && input.automaticResult === true)
        return { card: record(existing), created: false };
      if (kind !== "done" && input.automaticResult !== true && thread.thread.status === "closed")
        this.sql.exec(
          "UPDATE bot_threads SET status='active', updated_at=? WHERE id=?",
          now,
          thread.thread.id,
        );
      const row = this.first(
        `INSERT INTO bot_cards
        (id,bot_id,environment_id,thread_id,dedupe_key,kind,title,body,items_json,selection_mode,status,created_at,updated_at,verified_for)
        VALUES (?,?,?,?,?,?,?,?,?,?,'open',?,?,?) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,verified_for=excluded.verified_for,
        title=excluded.title,body=excluded.body,items_json=excluded.items_json,selection_mode=excluded.selection_mode,
        updated_at=excluded.updated_at RETURNING *`,
        existing?.id ?? crypto.randomUUID(),
        botId,
        environmentId,
        threadId,
        dedupeKey,
        kind,
        title,
        body,
        JSON.stringify(items),
        selectionMode,
        now,
        now,
        kind === "done" && Number.isSafeInteger(input.verifiedFor) ? input.verifiedFor : null,
      );
      return { card: record(row), created: !existing };
    }

    const row = this.first("SELECT * FROM bot_cards WHERE id=?", id);
    if (!row) return error("Unknown card", 404);
    const card = record(row);
    if (action === "answer") {
      if (["answered", "dismissed"].includes(card.status)) return error("Card is closed", 409);
      if (!validAnswer(input.answer, card)) return error("Invalid answer");
      const answered = this.first(
        `UPDATE bot_cards SET status='answered',answer_json=?,snoozed_at=NULL,snoozed_until=NULL,
         updated_at=? WHERE id=? RETURNING *`,
        JSON.stringify(input.answer),
        now,
        id,
      );
      return { card: record(answered) };
    }
    if (action === "status") {
      const { status } = input;
      if (!["open", "later", "dismissed"].includes(status)) return error("Invalid status");
      if (card.status === "answered") return error("Card already answered", 409);
      if (status !== "dismissed" && card.status === "dismissed" && this.matchingCard(card))
        return error("Duplicate pending card", 409);
      const until = status === "later" ? (input.snoozedUntil ?? null) : null;
      if (
        until !== null &&
        (!Number.isSafeInteger(until) ||
          until <= now ||
          !Number.isFinite(new Date(until).getTime()))
      )
        return error("Expected snoozedUntil to be a future Unix timestamp in milliseconds");
      const updated = this.first(
        "UPDATE bot_cards SET status=?,snoozed_at=?,snoozed_until=?,updated_at=? WHERE id=? RETURNING *",
        status,
        status === "later" ? now : null,
        until,
        now,
        id,
      );
      return { card: record(updated) };
    }
    const { action: kind, itemId, format, content } = input;
    if (
      !["explain", "describe", "recommend", "visualize"].includes(kind) ||
      (itemId !== undefined && !card.items.some((item) => item.id === itemId)) ||
      !(format === "markdown" || (format === "html" && kind === "visualize")) ||
      !nonempty(content)
    )
      return error("Invalid enrichment");
    const enrichment = {
      id: crypto.randomUUID(),
      action: kind,
      itemId,
      format,
      content,
      createdAt: now,
    };
    const enrichments = [...card.enrichments.slice(-19), enrichment];
    this.sql.exec(
      "UPDATE bot_cards SET enrichments_json=?,updated_at=? WHERE id=?",
      JSON.stringify(enrichments),
      now,
      id,
    );
    return { card: { ...card, enrichments, updatedAt: now }, enrichment };
  }
}
