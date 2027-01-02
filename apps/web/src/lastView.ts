import {
  readRememberedPrimary,
  rememberedPrimaryAtStartup,
} from "./environments/primary/remembered";
import {
  getClientSettings,
  isClientSettingsHydrated,
  subscribeClientSettings,
} from "./hooks/useSettings";
import { hasBrowserDatabases, openBrowserDatabase } from "./browserStorage";

const DATABASE = "iglo-code:last-view:v1";
const STORE = "views";

/** What tells an open chat apart from one still loading. The saved view stays up until all it had are back. */
const LANDMARKS = [
  "[data-chat-composer-form]",
  "[data-timeline-row-id]",
  '[data-testid^="sidebar-row"]',
];
/** How long the app may take to show those after it replaced the splash, such as for a deleted thread. */
const REPLACE_TIMEOUT_MS = 6_000;
const SETTLE_MS = 2_000;
/** Chromium moves a value over 64 KB to a file, and loses it if the page is being left. */
const PIECE_LENGTH = 16_000;
/** They run code, fetch, or draw outside the markup, so only their boxes are kept. */
const REPLACED =
  "iframe,object,embed,webview,video,audio,canvas,script,meta,base,img:not([src^='data:'])";
const ROOT_DATA = ["chatWidth", "diffColorScheme", "htmlPreviewWidth"] as const;

/** Read by the inline script in index.html that shows it, which cannot import this type. */
interface LastView {
  readonly environmentId: string;
  readonly path: string;
  readonly width: number;
  readonly dark: boolean;
  readonly themeId: string | undefined;
  readonly rootVariables: ReadonlyArray<readonly [name: string, value: string]>;
  readonly rootData: Record<string, string>;
  readonly stylesheet: string;
  readonly landmarks: ReadonlyArray<string>;
}

declare global {
  interface Window {
    /** Settles once index.html has shown the saved view, or has none to show. */
    lastViewShown?: Promise<void>;
  }
}

const views = new Promise<IDBDatabase | null>((resolve) => {
  if (!hasBrowserDatabases()) return resolve(null);
  const request = openBrowserDatabase(DATABASE, 1);
  request.onupgradeneeded = () => request.result.createObjectStore(STORE);
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => resolve(null);
});
let database: IDBDatabase | null = null;

const isChat = (path: string) => /^\/(?:draft|[0-9a-f-]{36})\/[^/]+$/.test(path);

function serialize(root: HTMLElement): string {
  // A document without a window neither fetches the copied images nor starts custom elements.
  const copy = document.implementation.createHTMLDocument("").importNode(root, true);
  const originals = root.querySelectorAll<HTMLElement>("*");
  const copies = copy.querySelectorAll<HTMLElement>("*");
  for (let index = 0; index < originals.length; index++) {
    const original = originals[index]!;
    const element = copies[index]!;
    if (original.matches(REPLACED) || original.shadowRoot) {
      const box = copy.ownerDocument.createElement("span");
      const { display, position } = getComputedStyle(original);
      box.className = original.className;
      box.style.cssText = `${original.style.cssText};display:${display === "inline" ? "inline-block" : display};position:${position};width:${original.offsetWidth}px;height:${original.offsetHeight}px;visibility:hidden`;
      element.replaceWith(box);
      continue;
    }
    if (original.scrollTop > 0) element.dataset.scrollTop = String(original.scrollTop);
    for (const name of element.getAttributeNames()) {
      // React mirrors what is typed into `value`, which can be a password or token.
      if (name.startsWith("on") || name === "value") element.removeAttribute(name);
    }
    if (original.localName === "textarea") element.textContent = "";
  }
  return copy.outerHTML;
}

/** `home` is what opening the app at `/` leads to, `last` the chat to come back to. */
function saveLastView(key: "home" | "last"): void {
  const root = document.getElementById("root");
  const path = window.location.pathname;
  const primary = readRememberedPrimary();
  const stylesheet = document.querySelector<HTMLLinkElement>(
    'link[rel="stylesheet"][href*="/assets/"]',
  );
  // Broadcast mode masks text with code, which a picture is shown without.
  if (!isClientSettingsHydrated() || getClientSettings().broadcastMode) return;
  if (!database || !root || !isChat(path) || !primary || !stylesheet || isLastViewShown()) return;
  const landmarks = LANDMARKS.filter((selector) => root.querySelector(selector));
  if (!landmarks.includes(LANDMARKS[0]!)) return;
  const html = document.documentElement;
  const view: LastView = {
    environmentId: primary.environmentId,
    path,
    width: window.innerWidth,
    dark: html.classList.contains("dark"),
    themeId: html.dataset.themeId,
    rootVariables: [...html.style]
      .filter((name) => name.startsWith("--"))
      .map((name) => [name, html.style.getPropertyValue(name)]),
    rootData: Object.fromEntries(ROOT_DATA.map((name) => [name, html.dataset[name] ?? ""])),
    stylesheet: stylesheet.href,
    landmarks,
  };
  const markup = serialize(root);
  const write = database.transaction(STORE, "readwrite");
  const store = write.objectStore(STORE);
  store.delete(IDBKeyRange.bound([key], [key, Infinity]));
  store.put(view, [key, 0]);
  for (let start = 0; start < markup.length; start += PIECE_LENGTH)
    store.put(markup.slice(start, start + PIECE_LENGTH), [key, 1 + start / PIECE_LENGTH]);
  write.commit();
}

const isLastViewShown = () => document.getElementById("last-view") !== null;

function hideLastView(): void {
  document.getElementById("last-view")?.remove();
}

function forgetLastViews(): void {
  hideLastView();
  database?.transaction(STORE, "readwrite").objectStore(STORE).clear();
}

/** Opening the app at `/` continues to a draft. Any other move means the saved chat is not coming back. */
const hasLeft = (startPath: string) => {
  const { pathname } = window.location;
  if (startPath === "/") return pathname !== "/" && !pathname.startsWith("/draft/");
  return decodeURIComponent(pathname) !== decodeURIComponent(startPath);
};

/** Calls back once the app shows these parts or another page, or has failed to for a while. */
function whenDrawn(
  root: HTMLElement,
  startPath: string,
  landmarks: ReadonlyArray<string>,
  drawn: () => void,
): void {
  let timeout: number | undefined;
  const finish = () => {
    observer.disconnect();
    window.clearTimeout(timeout);
    drawn();
  };
  const check = () => {
    if (document.getElementById("boot-shell")) return;
    timeout ??= window.setTimeout(finish, REPLACE_TIMEOUT_MS);
    if (hasLeft(startPath) || landmarks.every((selector) => root.querySelector(selector))) finish();
  };
  const observer = new MutationObserver(check);
  observer.observe(root, { childList: true, subtree: true });
  check();
}

/**
 * Keeps a picture of the open chat for the next start, which index.html shows before any of the
 * app's code has run. It holds what the cached threads next to it already hold.
 */
export function startLastView(): void {
  const root = document.getElementById("root");
  if (!root || window.desktopBridge) return;
  const startPath = window.location.pathname;
  void Promise.resolve(window.lastViewShown).then(() => {
    const shown = document.getElementById("last-view")?.dataset.landmarks;
    whenDrawn(root, startPath, shown?.split("|") ?? LANDMARKS.slice(0, 1), () => {
      if (hasLeft(startPath)) return forgetLastViews();
      requestAnimationFrame(hideLastView);
      if (startPath !== "/") return;
      // The next start opens an empty draft again, so one with text in it is no picture of that.
      window.setTimeout(() => {
        const isEmptyDraft =
          window.location.pathname.startsWith("/draft/") &&
          root.querySelector("[data-chat-composer-form] [contenteditable]")?.textContent === "";
        if (isEmptyDraft) saveLastView("home");
      }, SETTLE_MS);
    });
  });
  void views.then((opened) => {
    database = opened;
    // Nobody is signed in here, or this page is about to change who is.
    if (rememberedPrimaryAtStartup() === null) forgetLastViews();
    const forgetWhileMasking = () => {
      if (getClientSettings().broadcastMode) forgetLastViews();
    };
    subscribeClientSettings(forgetWhileMasking);
    forgetWhileMasking();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") saveLastView("last");
  });
}
