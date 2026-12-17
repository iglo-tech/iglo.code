// oxlint-disable effecttsgo/node-builtin-import -- Native calls run in a short-lived copy of the service process outside Effect.
import * as NodeOS from "node:os";
import * as NodeFS from "node:fs";
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import type { Permission } from "./servicePermissions.ts";

// Keep Bun's FFI types local to this macOS-only entry point.
type Native = {
  dlopen(
    path: string,
    symbols: Record<string, { args: string[]; returns: string }>,
  ): {
    symbols: Record<string, (...args: (number | Buffer | null)[]) => number>;
  };
};

function nativePermissions() {
  const { dlopen } = NodeModule.createRequire(import.meta.url)("bun:ffi") as Native;
  const api = dlopen(
    "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
    {
      AXIsProcessTrustedWithOptions: { args: ["ptr"], returns: "bool" },
      CGRequestScreenCaptureAccess: { args: [], returns: "bool" },
      CFDictionaryCreate: { args: ["ptr", "ptr", "ptr", "i64", "ptr", "ptr"], returns: "ptr" },
      CFRelease: { args: ["ptr"], returns: "void" },
    },
  ).symbols;
  const { dlsym } = dlopen("/usr/lib/libSystem.B.dylib", {
    dlsym: { args: ["i64", "ptr"], returns: "ptr" },
  }).symbols;
  // dlsym returns the addresses of the CF pointer constants, exactly the
  // one-element key and value arrays CFDictionaryCreate expects.
  const key = dlsym!(-2, Buffer.from("kAXTrustedCheckOptionPrompt\0"));
  const value = dlsym!(-2, Buffer.from("kCFBooleanTrue\0"));
  if (!key || !value) throw new Error("Missing macOS Accessibility constants.");
  const options = api.CFDictionaryCreate!(null, key, value, 1, null, null);
  if (!options) throw new Error("Cannot create Accessibility options.");
  return {
    accessibility: () => Boolean(api.AXIsProcessTrustedWithOptions!(options)),
    screen: () => Boolean(api.CGRequestScreenCaptureAccess!()),
    close: () => api.CFRelease!(options),
  };
}

function fullDiskAccess() {
  // Opening the protected database registers the service. Never read its contents.
  try {
    NodeFS.closeSync(NodeFS.openSync("/Library/Application Support/com.apple.TCC/TCC.db", "r"));
    return true;
  } catch {
    return false;
  }
}

export function stalePermissions(
  baseDir: string,
  rows: readonly { service: string; client: string }[],
) {
  const prefix = baseDir + "/runtime/versions/";
  return rows.filter(
    ({ client }) =>
      client.startsWith(prefix) &&
      /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?\/iglo\.code$/.test(client.slice(prefix.length)),
  );
}

const paneNames = new Map([
  ["Accessibility", "Accessibility (Device Control and Data Access)"],
  ["SystemPolicyAllFiles", "Full Disk Access"],
  ["ScreenCapture", "Screen & System Audio Recording"],
  ["MediaLibrary", "Media & Apple Music"],
  ["AppleEvents", "Automation"],
  ["SystemPolicyAppBundles", "App Management"],
  ["LocalNetwork", "Local Network"],
  ["BluetoothAlways", "Bluetooth"],
]);
function paneName(service: string) {
  const key = service.replace(/^kTCCService/, "");
  if (/^SystemPolicy(Desktop|Documents|Downloads|Network|Removable)/.test(key))
    return "Files & Folders";
  return paneNames.get(key) ?? key;
}

function reviewPermissions(baseDir: string, open: boolean) {
  const rows: string[] = [];
  let incomplete = false;
  for (const root of [NodeOS.homedir(), ""]) {
    try {
      const output = NodeChildProcess.execFileSync(
        "/usr/bin/sqlite3",
        [
          "-init",
          "/dev/null",
          "-readonly",
          "-json",
          root + "/Library/Application Support/com.apple.TCC/TCC.db",
          "SELECT DISTINCT service,client FROM access WHERE client_type=1 AND client LIKE '%/runtime/versions/%/iglo.code' ORDER BY service,client",
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1000 },
      );
      const matches = stalePermissions(baseDir, JSON.parse(output.trim() || "[]"));
      for (const { service, client } of matches) rows.push(paneName(service) + "  " + client);
    } catch {
      incomplete = true;
    }
  }
  if (!open) return "iglo.code: " + (rows.length ? "stale" : incomplete ? "unknown" : "clean");
  if (!rows.length && !incomplete) return "iglo.code: No old permission entries found.";
  const result = ["iglo.code: Review Privacy & Security in System Settings.", ...rows];
  if (incomplete)
    result.push(
      "Some privacy records are unavailable. Check Accessibility (Device Control and Data Access), Full Disk Access, Screen & System Audio Recording, Files & Folders, Photos, Media & Apple Music, App Management, Automation, Local Network, Bluetooth and Camera.",
    );
  result.push(
    "Use Show in Finder to verify each path. Remove only " +
      baseDir +
      "/runtime/versions/<version>/iglo.code with the minus button where available. Keep runtime/launcher/iglo.code, browser apps and any entry you cannot identify.",
  );
  try {
    NodeChildProcess.execFileSync(
      "/usr/bin/open",
      ["x-apple.systempreferences:com.apple.preference.security"],
      { timeout: 3000 },
    );
  } catch {
    result.push("Open System Settings manually.");
  }
  return result.join("\n");
}

export function promptForPermissions(permission: Permission, baseDir: string) {
  if (permission === "cleanup" || permission === "audit")
    return reviewPermissions(baseDir, permission === "cleanup");
  const api = nativePermissions();
  try {
    const results: string[] = [];
    for (const [name, label, pane, request] of [
      ["accessibility", "Accessibility", "Accessibility", api.accessibility],
      ["screen", "Screen Recording", "ScreenCapture", api.screen],
      ["files", "Full Disk Access", "AllFiles", fullDiskAccess],
    ] as const) {
      if (permission !== "all" && permission !== name) continue;
      const granted = request();
      results.push(
        label +
          (granted
            ? " enabled"
            : " needs approval (iglo.code service permissions --only " + name + ")"),
      );
      if (!granted && (permission !== "all" || name === "files")) {
        NodeChildProcess.execFileSync("/usr/bin/open", [
          "x-apple.systempreferences:com.apple.preference.security?Privacy_" + pane,
        ]);
      }
    }
    return "iglo.code: " + results.join(", ") + ".";
  } finally {
    api.close();
  }
}
