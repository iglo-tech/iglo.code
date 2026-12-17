// oxlint-disable effecttsgo/node-builtin-import -- Native calls run in a short-lived copy of the service process outside Effect.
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

export function promptForPermissions(permission: Permission) {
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
