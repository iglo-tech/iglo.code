import type { PostInput } from "@t3tools/contracts/bots";

const namedReference = /\b(?:(?:prs?|pull\s+requests?|issues?)\b\s*(?:#\s*)?|gh-)\d+\b/i;
const repositoryReference = /(?<![\w./-])[\w-]+\/[\w.-]+#\d+\b/;
const githubReference = /\bgithub\.com\/[\w-]+\/[\w.-]+\/(?:pull|issues)\/\d+\b/i;

// Numeric hex colors look like issue numbers. Exempt the color value only, even inside code.
const cssColor =
  /(?:\b(?:color|background|fill|stroke|border|outline)|(?<![\w-])--[\w-]+)\s*[:=]\s*(?:[\d.]+[a-z%]*\s+)?(?:(?:solid|dashed|dotted|double)\s+)?[`'"]?#(?:\d{3,4}|\d{6}|\d{8})\b/gi;
const urlFragment = /\bhttps?:\/\/[^\s#<>()]+#\d+\b/gi;
const hashNumber = /(?<![\p{L}\p{N}_])#\d+\b/u;

function hasReference(text: string) {
  return (
    namedReference.test(text) ||
    repositoryReference.test(text) ||
    githubReference.test(text) ||
    hashNumber.test(text.replace(urlFragment, " ").replace(cssColor, " "))
  );
}

export function botCardReferenceField(input: typeof PostInput.Type) {
  if (hasReference(input.title)) return "title";
  if (hasReference(input.body)) return "body";
  for (const [index, item] of (input.items ?? []).entries()) {
    if (hasReference(item.label)) return `items[${index}].label`;
    if (item.description && hasReference(item.description)) return `items[${index}].description`;
  }
  return undefined;
}
