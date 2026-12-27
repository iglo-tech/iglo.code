import { markdownPlainText } from "../chat/timelineMinimapItems";

// A numbered title is a single label, even when it starts like a Markdown list.
export function inlineCardSource(text: string) {
  return text.replace(/^\s*(?:[-+*]|#{1,6})\s+/, "").replace(/^(\s*\d+)([.)])(?=\s)/, "$1\\$2");
}

export function plainCardText(text: string) {
  return markdownPlainText(inlineCardSource(text));
}
