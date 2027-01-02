import { expect, it, vi } from "vite-plus/test";

import indexHtml from "../index.html?raw";
import { startLastView } from "./lastView";
import { __resetRememberedPrimaryForTests } from "./environments/primary/remembered";

const PRIMARY_KEY = "iglo-code:primary-environment:v1";
const SERVER = "3f2c8f0e-0000-4000-8000-000000000001";
const OTHER_SERVER = "3f2c8f0e-0000-4000-8000-000000000002";
const STYLESHEET = "data:text/css,/*/assets/*/p{color:red}";

const showScript = [...indexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].find(([, code]) =>
  code?.includes("window.lastViewShown"),
)![1]!;

const remember = (environmentId: string) =>
  localStorage.setItem(PRIMARY_KEY, JSON.stringify({ environmentId, label: "Server" }));

function setup() {
  const previousPath = window.location.pathname;
  const root = document.createElement("div");
  root.id = "root";
  root.innerHTML = `<form data-chat-composer-form="true"></form>
    <p data-timeline-row-id="1" id="row" onclick="alert(1)">Saved message</p>
    <iframe title="preview"></iframe>`;
  const stylesheet = document.createElement("link");
  stylesheet.rel = "stylesheet";
  stylesheet.href = STYLESHEET;
  document.head.append(stylesheet);
  document.body.append(root);
  remember(SERVER);
  __resetRememberedPrimaryForTests();
  window.history.replaceState(null, "", `/${SERVER}/thread-1`);
  return {
    root,
    [Symbol.dispose]() {
      root.remove();
      stylesheet.remove();
      document.getElementById("last-view")?.remove();
      for (const link of document.querySelectorAll("link[data-last-view]")) link.remove();
      localStorage.removeItem(PRIMARY_KEY);
      __resetRememberedPrimaryForTests();
      window.history.replaceState(null, "", previousPath);
    },
  };
}

/** What the next page load shows before the app's code runs. */
async function startAgain(root: HTMLElement) {
  document.getElementById("last-view")?.remove();
  root.innerHTML = `<div id="boot-shell"></div>`;
  new Function(showScript)();
  await window.lastViewShown;
  return document.getElementById("last-view");
}

it("shows the chat as it was left, and only to the browser still signed in to that server", async () => {
  using page = setup();
  const drawn = page.root.innerHTML;
  startLastView();
  using _hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const view = await vi.waitFor(async () => {
    page.root.innerHTML = drawn;
    document.dispatchEvent(new Event("visibilitychange"));
    const shown = await startAgain(page.root);
    expect(shown).not.toBeNull();
    return shown!;
  });

  expect(view.textContent).toContain("Saved message");
  expect(view.inert).toBe(true);
  expect(view.querySelector("iframe, [onclick], #row")).toBeNull();

  remember(OTHER_SERVER);
  expect(await startAgain(page.root)).toBeNull();

  // A rejected session forgets the server.
  localStorage.removeItem(PRIMARY_KEY);
  expect(await startAgain(page.root)).toBeNull();

  remember(SERVER);
  window.history.replaceState(null, "", `/${SERVER}/thread-2`);
  expect(await startAgain(page.root)).toBeNull();
});
