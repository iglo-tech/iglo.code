import { parseTailscaleServeRoutesTo } from "@t3tools/tailscale";
import * as Schema from "effect/Schema";

// Foreground Serve owns only this port. In particular, 7442/7443 may belong to the X11 follower.
export const localPort = 17442;
export const httpsPort = 17443;
export const proxy = `http://127.0.0.1:${localPort}`;

const Routes = Schema.Struct({
  TCP: Schema.optional(
    Schema.Record(Schema.String, Schema.Struct({ HTTPS: Schema.optional(Schema.Boolean) })),
  ),
  Web: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        Handlers: Schema.Record(
          Schema.String,
          Schema.Struct({ Proxy: Schema.optional(Schema.String) }),
        ),
      }),
    ),
  ),
  AllowFunnel: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
});
const decodeRoutes = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.NullOr(
      Schema.Struct({
        ...Routes.fields,
        Foreground: Schema.optional(Schema.Record(Schema.String, Routes)),
      }),
    ),
  ),
);

export function viewerRoute(raw: string): "free" | "busy" | "unsafe" | { url: string } {
  const decoded = decodeRoutes(raw);
  if (decoded._tag === "None") return "unsafe";
  const config = decoded.value ?? {};
  const forwards = parseTailscaleServeRoutesTo(raw, { host: "127.0.0.1", port: localPort });
  if (!forwards) return "unsafe";
  const foreground = Object.values(config.Foreground ?? {});
  const atPort = (host: string) => host.endsWith(`:${httpsPort}`);
  const configs = [config, ...foreground];
  if (
    configs.some((item) =>
      Object.entries(item.AllowFunnel ?? {}).some(([host, enabled]) => enabled && atPort(host)),
    )
  )
    return "unsafe";
  const holders = configs.filter(
    (item) => item.TCP?.[httpsPort] || Object.keys(item.Web ?? {}).some(atPort),
  );
  if (holders.length === 0 && forwards.length === 0) return "free";
  const [route] = holders;
  if (
    !route ||
    route === config ||
    holders.length !== 1 ||
    forwards.length !== 1 ||
    !route.TCP?.[httpsPort]?.HTTPS
  )
    return "busy";
  const sites = Object.entries(route.Web ?? {}).filter(([host]) => atPort(host));
  const site = sites[0];
  if (!site || sites.length !== 1) return "unsafe";
  const [host, { Handlers }] = site;
  if (
    !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+\.ts\.net:\d+$/i.test(host) ||
    Object.keys(Handlers).length !== 1 ||
    Handlers["/"]?.Proxy !== proxy
  )
    return "unsafe";
  return { url: `https://${host}/` };
}

const decodeStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      backend: Schema.optional(Schema.String),
      url: Schema.String,
      networkError: Schema.String,
      screenRecording: Schema.Boolean,
      direct: Schema.Struct({ enabled: Schema.Boolean }),
      displays: Schema.Array(Schema.Struct({ id: Schema.String })),
    }),
  ),
);

export function privateViewerUrl(raw: string) {
  const decoded = decodeStatus(raw);
  if (decoded._tag === "None") return null;
  const { backend, url, networkError, screenRecording, direct, displays } = decoded.value;
  return screenRecording &&
    !networkError &&
    !direct.enabled &&
    (backend === undefined || backend === "wayland") &&
    displays.length === 1 &&
    displays[0]?.id === "HEADLESS-1" &&
    url.startsWith("https://") &&
    url.endsWith(`.ts.net:${httpsPort}`)
    ? `${url}/`
    : null;
}
