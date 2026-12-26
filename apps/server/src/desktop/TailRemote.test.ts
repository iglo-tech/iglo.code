import { expect, it } from "vite-plus/test";
import { privateViewerUrl, viewerRoute } from "./TailRemote.ts";

it("requires a sole private foreground HTTPS proxy and preserves unrelated Serve routes", () => {
  const host = "lab.example.ts.net:17443";
  const web = (url: string) => ({ Handlers: { "/": { Proxy: url } } });
  const route = { TCP: { 17443: { HTTPS: true } }, Web: { [host]: web("http://127.0.0.1:17442") } };
  const existing = {
    TCP: { 7443: { HTTPS: true } },
    Web: { "lab.example.ts.net:7443": web("http://127.0.0.1:7442") },
  };
  const config = { ...existing, Foreground: { viewer: route } };
  expect(viewerRoute(JSON.stringify(existing))).toBe("free");
  expect(viewerRoute(JSON.stringify(config))).toEqual({ url: "https://lab.example.ts.net:17443/" });
  expect(viewerRoute(JSON.stringify(route))).toBe("busy");
  expect(viewerRoute(JSON.stringify({ ...config, AllowFunnel: { [host]: true } }))).toBe("unsafe");
  expect(
    viewerRoute(JSON.stringify({ ...config, Web: { "other:443": web("http://localhost:17442") } })),
  ).toBe("busy");
  expect(
    viewerRoute(
      JSON.stringify({ Foreground: { viewer: { ...route, TCP: { 17443: { HTTPS: false } } } } }),
    ),
  ).toBe("busy");
  expect(viewerRoute("not a Serve config")).toBe("unsafe");
  const status = {
    url: `https://${host}`,
    networkError: "",
    direct: { enabled: false },
    screenRecording: true,
    displays: [{ id: "HEADLESS-1" }],
  };
  expect(privateViewerUrl(JSON.stringify(status))).toBe(`https://${host}/`);
  expect(privateViewerUrl(JSON.stringify({ ...status, networkError: "offline" }))).toBeNull();
  expect(privateViewerUrl(JSON.stringify({ ...status, backend: "x11" }))).toBeNull();
  expect(privateViewerUrl(JSON.stringify({ ...status, direct: { enabled: true } }))).toBeNull();
  expect(privateViewerUrl(JSON.stringify({ ...status, displays: [{ id: "HDMI-1" }] }))).toBeNull();
});
