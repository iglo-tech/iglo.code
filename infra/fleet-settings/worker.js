import { DurableObject } from "cloudflare:workers";

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/health" && request.method === "GET") return Response.json({ ok: true });
    if (path !== "/v1/settings" || request.method !== "POST") {
      return new Response(null, { status: 404 });
    }
    const header = request.headers.get("authorization");
    const host = Object.entries(JSON.parse(env.HOST_TOKENS)).find(
      ([name, token]) =>
        /^[a-z0-9-]+$/.test(name) &&
        typeof token === "string" &&
        token.length >= 32 &&
        header === `Bearer ${token}`,
    )?.[0];
    if (!host) return new Response(null, { status: 401 });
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
