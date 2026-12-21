// oxlint-disable effecttsgo/node-builtin-import -- Vite reads public assets during bundling and in its Connect middleware.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Plugin } from "vite-plus";
import manifest from "./manifest.json" with { type: "json" };

function renderManifest(publicDir: string) {
  // Chromium skips icon downloads when the manifest's icons field is unchanged.
  const icons = manifest.icons.map((icon) => {
    const bytes = NodeFS.readFileSync(NodePath.join(publicDir, icon.src));
    const version = NodeCrypto.createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    return { ...icon, src: `${icon.src}?v=${version}` };
  });
  return JSON.stringify({ ...manifest, icons });
}

export function pwaManifestPlugin(): Plugin {
  const fileName = "manifest.webmanifest";
  return {
    name: "iglo:pwa-manifest",
    configureServer(server) {
      server.middlewares.use(`/${fileName}`, (_req, res) => {
        res.setHeader("Content-Type", "application/manifest+json");
        res.end(renderManifest(server.config.publicDir));
      });
    },
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName,
        source: renderManifest(this.environment.config.publicDir),
      });
    },
  };
}
