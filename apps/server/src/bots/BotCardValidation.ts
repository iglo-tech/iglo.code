import type { PostInput } from "@t3tools/contracts/bots";

const singularRefLabel =
  "(?:(?:pr|mr)(?:-(?:a|u|em|ze))?|(?:pull|merge)[ \\t-]+request|issue|gh|zg[łl]oszeni(?:e|u|em))";
const pluralRefLabel =
  "(?:(?:pr|mr)(?:s|-(?:y|ów|ach|ami|om))|(?:pull|merge)[ \\t-]+requests|issues|zg[łl]osze(?:ni(?:a|om|ach|ami)|[ńn]))";
const refLabel = `(?:${pluralRefLabel}|${singularRefLabel})`;
const pluralLabelPattern = new RegExp(`^${pluralRefLabel}$`, "iu");
const summaryQualifier =
  "(?:open|known|remaining|active|unresolved|resolved|closed|found|fixed|total|pending|blocking|critical|new|merged|draft|otwart(?:e|ych)|znan(?:e|ych)|pozosta[łl](?:e|ych)|aktywn(?:e|ych)|rozwi[ąa]zan(?:e|ych)|zamkni[ęe]t(?:e|ych)|znalezion(?:e|ych)|naprawion(?:e|ych)|oczekuj[ąa]c(?:e|ych)|blokuj[ąa]c(?:e|ych)|krytyczn(?:e|ych)|now(?:e|ych))";
const summaryCountWord = new RegExp(
  `^[ \\t]+(?:${summaryQualifier}|approved|left|logged|reported|detected|[łl][ąa]cznie)(?![\\p{L}\\p{N}_])`,
  "iu",
);
const bareNumberUnit =
  "(?:times?|hours?|hrs?|minutes?|mins?|seconds?|secs?|days?|weeks?|months?|years?|ms|ago|razy|raz|godzin[yęa]?|godz\\.?|minut[yęa]?|sekund[yęa]?|dni|dzień|dnia|tygodni[ea]?|tydzień|miesi[ęą]c[ye]?|lat[a]?|temu)";
const bareNumberSuffix = new RegExp(
  `^(?:\\.\\d|[ \\t]*%|[ \\t]+${bareNumberUnit}(?![\\p{L}\\p{N}_]))`,
  "iu",
);
const idListContinuation = /^(?:[ \t]*[,/+&][ \t]*|[ \t]+(?:and|or|i|oraz)[ \t]+)#?[1-9]\d*/iu;
const namedReference = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:(${summaryQualifier})[ \\t]+)?(${refLabel})(?:(:?[ \\t]*#[ \\t]*|-(?=[1-9])|[ \\t]+nr(?:\\.[ \\t]*|[ \\t]+)(?:#[ \\t]*)?)|(:[ \\t]*|[ \\t]+))([1-9]\\d*)(?![\\p{L}\\p{N}_])`,
  "giu",
);
const repositoryReference = /(?<![\w./-])[\w-]+\/[\w.-]+#[1-9]\d*(?![\p{L}\p{N}_])/u;
const forgePathReference =
  /\/(?:pulls?|pull-requests|merge_requests|issues?)\/[1-9]\d*(?![\p{L}\p{N}_])/iu;

// Numeric hex colors look like issue numbers. Exempt the color value only, even inside code.
const cssColor =
  /(?:\b(?:color|(?:background|border|outline|column-rule|text-decoration)(?:-[\w-]+)?|fill|stroke|(?:box|text)-shadow)|(?<![\w-])--[\w-]+)[ \t]*[:=][ \t]*(?:(?:-?[\d.]+[a-z%]*|solid|dashed|dotted|double|groove|ridge|inset|outset|thin|medium|thick|underline|overline|line-through|wavy)[ \t]+)*[`'"]?#(?:\d{3,4}|\d{6}|\d{8})\b/gi;
const urlFragment = /\bhttps?:\/\/[^\s#<>()]+#\d+\b/gi;
const hashNumber = /(?<![\p{L}\p{N}_])#[1-9]\d*(?![\p{L}\p{N}_])/u;

function isExemptBareNumber(
  qualifier: string | undefined,
  label: string,
  bareSep: string,
  digits: string,
  rest: string,
) {
  if (bareNumberSuffix.test(rest)) return true;
  const plural = pluralLabelPattern.test(label);
  if (digits === "1" && (plural ? /^(?:\.|\))\s/ : /^\)\s/).test(rest)) return true;
  if (!plural || !bareSep.startsWith(":")) return false;
  if (summaryCountWord.test(rest)) return true;
  return qualifier !== undefined && !idListContinuation.test(rest);
}

function hasNamedReference(text: string) {
  for (const match of text.matchAll(namedReference)) {
    const [, qualifier, label = "", explicitSep, bareSep = "", digits = ""] = match;
    if (explicitSep !== undefined) return true;
    const rest = text.slice(match.index + match[0].length);
    if (!isExemptBareNumber(qualifier, label, bareSep, digits, rest)) return true;
  }
  return false;
}

function hasReference(text: string) {
  return (
    hasNamedReference(text) ||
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
