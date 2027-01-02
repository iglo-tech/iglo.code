#!/usr/bin/env bun
// oxlint-disable effecttsgo/node-builtin-import, t3code/no-low-value-comments -- Measures a real browser against a server from outside, without Effect services.
/**
 * Times how the web client starts, against any running iglo.code server:
 *
 *   bun apps/web/scripts/measure-startup.ts --url '<pairing URL>' --thread /<environmentId>/<threadId>
 *
 * The browser reaches the server through an HTTP/2 + TLS proxy that holds every byte for half the
 * round trip in each direction, like a phone on Tailscale Serve. CPU throttling is Chromium's.
 * Pass --url and --thread once per server to compare builds: their visits alternate, so other work
 * on the host slows them alike. See docs/operations/00_development.md.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { chromium, type BrowserContext } from "playwright";

const { values: args } = NodeUtil.parseArgs({
  options: {
    url: { type: "string", multiple: true, default: [] },
    thread: { type: "string", multiple: true, default: [] },
    runs: { type: "string", default: "5" },
    rtt: { type: "string", default: "150" },
    cpu: { type: "string", default: "4" },
    width: { type: "string", default: "412" },
    only: { type: "string", default: "" },
    out: { type: "string" },
  },
});
if (args.url.length === 0 || args.url.length !== args.thread.length)
  throw new Error("Pass --url <pairing URL> and --thread <path>, once per server.");

const listen = (server: NodeNet.Server) =>
  new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as NodeNet.AddressInfo).port));
  });

/** HTTP/2 for requests and HTTP/1.1 upgrades for sockets, as Tailscale Serve answers. */
async function startTlsFront(directory: string, upstream: { host: string; port: number }) {
  const key = NodePath.join(directory, "key.pem");
  const cert = NodePath.join(directory, "cert.pem");
  NodeChildProcess.execFileSync(
    "openssl",
    [
      ..."req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2".split(" "),
      "-keyout",
      key,
      "-out",
      cert,
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost",
    ],
    { stdio: "ignore" },
  );
  const spki = NodeChildProcess.execSync(
    `openssl x509 -in ${cert} -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | openssl base64`,
    { encoding: "utf8" },
  ).trim();
  const server = NodeHttp2.createSecureServer({
    key: await NodeFSP.readFile(key),
    cert: await NodeFSP.readFile(cert),
    allowHTTP1: true,
  });
  const forwardedHeaders = (request: NodeHttp2.Http2ServerRequest | NodeHttp.IncomingMessage) => ({
    ...Object.fromEntries(Object.entries(request.headers).filter(([name]) => name[0] !== ":")),
    host: String(request.headers[":authority"] ?? request.headers.host),
    "x-forwarded-proto": "https",
  });
  server.on("request", (request, response) => {
    const forwarded = NodeHttp.request(
      {
        ...upstream,
        method: request.method,
        path: request.url,
        headers: forwardedHeaders(request),
      },
      (answer) => {
        const headers = { ...answer.headers };
        for (const name of ["connection", "keep-alive", "transfer-encoding"]) delete headers[name];
        response.writeHead(answer.statusCode ?? 502, headers);
        answer.pipe(response);
      },
    );
    forwarded.on("error", () => response.destroy());
    response.on("close", () => forwarded.destroy());
    request.pipe(forwarded);
  });
  server.on("upgrade", (request: NodeHttp.IncomingMessage, client: NodeNet.Socket) => {
    const socket = NodeNet.connect(upstream.port, upstream.host, () => {
      const headers = Object.entries(forwardedHeaders(request));
      socket.write(
        `GET ${request.url} HTTP/1.1\r\n${headers.map(([name, value]) => `${name}: ${String(value)}\r\n`).join("")}\r\n`,
      );
      socket.pipe(client);
      client.pipe(socket);
    });
    for (const [one, other] of [
      [socket, client],
      [client, socket],
    ] as const) {
      one.on("error", () => other.destroy());
      one.on("close", () => other.destroy());
    }
  });
  return { port: await listen(server), spki };
}

/** Holds bytes in both directions, and the first ones a round trip longer for the TCP handshake. */
async function startDelay(target: number) {
  const delay = { rtt: 0 };
  const open = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer((client) => {
    open.add(client);
    client.on("close", () => open.delete(client));
    const { rtt } = delay;
    const socket = NodeNet.connect(target, "127.0.0.1");
    const openedAt = performance.now() + rtt;
    const pipe = (from: NodeNet.Socket, to: NodeNet.Socket) => {
      from.on("data", (chunk) => {
        const wait = Math.max(0, openedAt - performance.now()) + rtt / 2;
        setTimeout(() => !to.destroyed && to.write(chunk), wait);
      });
      from.on("close", () => setTimeout(() => to.destroy(), rtt));
      from.on("error", () => to.destroy());
    };
    pipe(client, socket);
    pipe(socket, client);
  });
  /** The browser would reuse a connection of the last visit, with the delay that one had. */
  const startDelaying = (rtt: number) => {
    delay.rtt = rtt;
    for (const client of open) client.destroy();
  };
  return { startDelaying, port: await listen(server) };
}

interface Marks {
  /** The saved picture of the chat is up, before the app itself: see src/lastView.ts. */
  lastView?: number;
  sidebar?: number;
  thread?: number;
  composer?: number;
  live?: number;
  longTasks: number;
  lastLongTask: number;
}

/** Runs in the page before its own scripts. */
function observeStartup() {
  const marks: Marks = { longTasks: 0, lastLongTask: 0 };
  Object.assign(globalThis, { __startup: marks });
  new PerformanceObserver((list) => {
    for (const { startTime, duration } of list.getEntries()) {
      marks.longTasks += duration;
      marks.lastLongTask = startTime + duration;
    }
  }).observe({ type: "longtask", buffered: true });
  const shown = (selector: string) =>
    [...document.querySelectorAll(`#root ${selector}`)].some((element) =>
      element.checkVisibility(),
    );
  const check = () => {
    const now = performance.now();
    // The phone layout keeps the thread list in a closed drawer, so presence counts there.
    if (!marks.lastView && document.getElementById("last-view")?.style.visibility)
      marks.lastView = now;
    if (!marks.sidebar && document.querySelector('[data-testid^="sidebar-row"]'))
      marks.sidebar = now;
    if (!marks.thread && shown("[data-timeline-row-id]")) marks.thread = now;
    if (!marks.composer && shown("[data-chat-composer-form]")) marks.composer = now;
    requestAnimationFrame(check);
  };
  requestAnimationFrame(check);
  const Native = globalThis.WebSocket;
  globalThis.WebSocket = class extends Native {
    constructor(...input: ConstructorParameters<typeof Native>) {
      super(...input);
      if (new URL(this.url).host !== location.host) return;
      this.addEventListener("message", ({ data }) => {
        // The thread subscription tells the client when it has caught up.
        if (!marks.live && typeof data === "string" && data.includes('"synchronized"'))
          marks.live = performance.now();
      });
    }
  };
}

async function visit(context: BrowserContext, url: string, cpu: number, coldCache: boolean) {
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  if (coldCache) await cdp.send("Network.clearBrowserCache");
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
  const requests: Array<{ path: string; at: number }> = [];
  const startedAt = performance.now();
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    requests.push({ path: pathname, at: performance.now() - startedAt });
  });
  await page.goto(url, { waitUntil: "commit" });
  await page
    .waitForFunction(
      () => {
        const { sidebar, thread, composer, live, lastLongTask } = (
          globalThis as unknown as { __startup: Marks }
        ).__startup;
        return (
          sidebar &&
          thread &&
          composer &&
          live &&
          performance.now() - Math.max(live, lastLongTask) > 1000
        );
      },
      undefined,
      { timeout: 30_000, polling: 250 },
    )
    .catch(() => undefined);
  const result = await page.evaluate(() => {
    const { __startup: marks } = globalThis as unknown as { __startup: Marks };
    const resources = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
    const scripts = resources.filter(({ name }) => name.endsWith(".js"));
    return {
      splash: performance.getEntriesByName("first-contentful-paint")[0]?.startTime,
      ...marks,
      usable:
        marks.sidebar && marks.thread && marks.composer
          ? Math.max(marks.sidebar, marks.thread, marks.composer)
          : undefined,
      scripts: scripts.length,
      scriptMB: scripts.reduce((sum, { decodedBodySize }) => sum + decodedBodySize, 0) / 1e6,
    };
  });
  const count = (path: string) => requests.filter((request) => request.path === path).length;
  await page.close();
  return {
    ...result,
    session: count("/api/auth/session"),
    descriptor: count("/.well-known/t3/environment"),
  };
}

const median = (numbers: ReadonlyArray<number | undefined>) => {
  const sorted = numbers.filter((value) => value !== undefined).sort((a, b) => a - b);
  return sorted.length * 2 < numbers.length ? undefined : sorted[Math.floor(sorted.length / 2)];
};

async function openServer(pairingUrl: URL, threadPath: string) {
  const scratch = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "web-startup-"));
  const front = await startTlsFront(scratch, {
    host: pairingUrl.hostname,
    port: Number(pairingUrl.port || 80),
  });
  const { startDelaying, port } = await startDelay(front.port);
  const origin = `https://localhost:${port}`;
  const executablePath = process.env.T3_WEB_REGRESSION_BROWSER;
  const context = await chromium.launchPersistentContext(NodePath.join(scratch, "profile"), {
    ...(executablePath ? { executablePath } : { channel: "chromium" }),
    headless: true,
    viewport: { width: Number(args.width), height: 915 },
    args: [`--ignore-certificate-errors-spki-list=${front.spki}`],
  });
  const close = async () => {
    await context.close();
    await NodeFSP.rm(scratch, { recursive: true, force: true });
  };
  await context.addInitScript(observeStartup);
  const url = `${origin}${threadPath}`;
  const pairing = await context.newPage();
  await pairing.goto(`${origin}${pairingUrl.pathname}${pairingUrl.search}${pairingUrl.hash}`);
  await pairing.waitForURL(({ pathname }) => pathname !== "/pair", { timeout: 60_000 });
  await pairing.goto(url);
  // The first save of the shell and thread comes seconds after they arrive.
  await pairing.waitForTimeout(8_000);
  await pairing.close();
  // Chromium writes its compiled-code cache over the first few visits.
  for (let index = 0; index < 2; index++) await visit(context, url, 1, false);
  return { name: pairingUrl.host, context, startDelaying, url, close };
}

const servers = await Promise.all(
  args.url.map((url, index) => openServer(new URL(url), args.thread[index]!)),
);
try {
  const cpu = Number(args.cpu);
  const rtt = Number(args.rtt);
  const scenarios = [
    { name: "warm 1x", cpu: 1, rtt: 0, cold: false },
    { name: `warm ${cpu}x ${rtt}ms`, cpu, rtt, cold: false },
    { name: "after release 1x", cpu: 1, rtt: 0, cold: true },
    { name: `after release ${cpu}x ${rtt}ms`, cpu, rtt, cold: true },
  ].filter(({ name }) => name.startsWith(args.only));
  const rows: Record<string, Record<string, number | string>> = {};
  const raw: Record<string, Array<Awaited<ReturnType<typeof visit>>>> = {};
  for (const scenario of scenarios) {
    // Cold runs vary less and cost several times more.
    const runs = Math.max(1, scenario.cold ? Math.ceil(Number(args.runs) / 2) : Number(args.runs));
    for (let run = 0; run < runs; run++)
      for (const { name, context, startDelaying, url } of servers) {
        startDelaying(scenario.rtt);
        (raw[`${scenario.name} ${name}`] ??= []).push(
          await visit(context, url, scenario.cpu, scenario.cold),
        );
      }
  }
  for (const [name, results] of Object.entries(raw)) {
    const usable = results.flatMap((result) => result.usable ?? []);
    rows[name] = Object.fromEntries(
      (Object.keys(results[0]!) as Array<keyof (typeof results)[0]>).map((key) => {
        const value = median(results.map((result) => result[key]));
        return [key, value === undefined ? "never" : Math.round(value * 10) / 10];
      }),
    );
    rows[name].fastestUsable = usable.length > 0 ? Math.round(Math.min(...usable)) : "never";
  }
  console.log(
    `load average ${NodeOS.loadavg()[0]!.toFixed(1)} on ${NodeOS.availableParallelism()} cores`,
  );
  console.table(rows);
  if (args.out) await NodeFSP.writeFile(args.out, JSON.stringify(raw, null, 2));
} finally {
  await Promise.all(servers.map(({ close }) => close()));
}
process.exit(0);
