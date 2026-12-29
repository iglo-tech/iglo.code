import type { PostInput } from "@t3tools/contracts/bots";

const refLabel =
  "(?:(?:pr|mr)(?:s|-(?:a|y|u|em|ze|ów|ach|ami|om))?|(?:pull|merge)[ \\t-]+requests?|issues?|gh|zg[łl]osze(?:ni(?:e|a|u|em|om|ach|ami)|[ńn]))";
const bareNumberUnit =
  "(?:times?|hours?|hrs?|minutes?|mins?|seconds?|secs?|days?|weeks?|months?|years?|ms|ago|razy|raz|godzin[yęa]?|godz\\.?|minut[yęa]?|sekund[yęa]?|dni|dzień|dnia|tygodni[ea]?|tydzień|miesi[ęą]c[ye]?|lat[a]?|temu)";
const namedReference = new RegExp(
  `(?<![\\p{L}\\p{N}_])${refLabel}(?:(?:[ \\t]*#[ \\t]*|-(?=[1-9])|:[ \\t]*#?[ \\t]*|[ \\t]+nr(?:\\.[ \\t]*|[ \\t]+)(?:#[ \\t]*)?)[1-9]\\d*(?![\\p{L}\\p{N}_])|[ \\t]+[1-9]\\d*(?![\\p{L}\\p{N}_]|\\.\\d|[ \\t]*%|[ \\t]+${bareNumberUnit}(?![\\p{L}\\p{N}_])))`,
  "iu",
);
const repositoryReference = /(?<![\w./-])[\w-]+\/[\w.-]+#[1-9]\d*(?![\p{L}\p{N}_])/u;
const forgePathReference =
  /\/(?:pulls?|pull-requests|merge_requests|issues?)\/[1-9]\d*(?![\p{L}\p{N}_])/iu;

// Numeric hex colors look like issue numbers. Exempt the color value only, even inside code.
const cssColor =
  /(?:\b(?:color|(?:background|border|outline|column-rule|text-decoration)(?:-[\w-]+)?|fill|stroke|(?:box|text)-shadow)|(?<![\w-])--[\w-]+)[ \t]*[:=][ \t]*(?:(?:-?[\d.]+[a-z%]*|solid|dashed|dotted|double|groove|ridge|inset|outset|thin|medium|thick|underline|overline|line-through|wavy)[ \t]+)*[`'"]?#(?:\d{3,4}|\d{6}|\d{8})\b/gi;
const urlFragment = /\bhttps?:\/\/[^\s#<>()]+#\d+\b/gi;
const hashNumber = /(?<![\p{L}\p{N}_])#[1-9]\d*(?![\p{L}\p{N}_])/u;

function hasReference(text: string) {
  return (
    namedReference.test(text) ||
    repositoryReference.test(text) ||
    forgePathReference.test(text) ||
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
