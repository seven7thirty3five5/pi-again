/** How well each effect of the failed attempt could be undone, from best to worst. */
export const TIERS = ["erased", "reversed", "manual", "permanent"] as const;
export type Report = Record<(typeof TIERS)[number], string[]> & {
  /** What was in the report but under no tier. */
  unread: string[];
};

export const emptyReport = (): Report => ({
  erased: [],
  reversed: [],
  manual: [],
  permanent: [],
  unread: [],
});

/** A tier's name, however it's decorated, and then a separator or the end of the line. */
const TIER =
  /^[\s>#*|_-]*(?:\d+[.)])?[\s*_]*(erased|reversed|manual|permanent)[*_]*\s*(?::[*_]*|\||\s[-\u2013\u2014]\s|$)\s*(.*)$/i;
const BULLET = /^(\s*)(?:[-*+\u2022]|\d+[.)])\s+/;
const EMPTY = /^[^\p{L}\p{N}]*(?:(?:none|nothing|n\/a)[^\p{L}\p{N}]*)?$/iu;

/** Reads the report at the end of a review, or returns undefined if there is none. */
export function findReport(reply: string): Report | undefined {
  if (!reply.includes("<undo-report>")) return undefined;
  const body =
    reply
      .split("<undo-report>")
      .at(-1)
      ?.split(/<\/undo-report>|<retry-note>/)[0] ?? "";
  const report = emptyReport();
  let tier: keyof Report = "unread";
  /** How far the bullets under a tier's name are indented, if its effects are listed that way. */
  let indent = -1;
  for (const line of body.split(/\r?\n/)) {
    const [, name, rest = ""] = line.match(TIER) ?? [];
    const text = (name ? rest : line).replace(/\s*\|?\s*$/, "");
    if (name) {
      tier = name.toLowerCase() as keyof Report;
      indent = EMPTY.test(text) ? Number.POSITIVE_INFINITY : -1;
    }
    if (EMPTY.test(text)) continue;
    const bullet = line.match(BULLET);
    const last = report[tier].length - 1;
    const isNew = name || last < 0 || indent === Number.POSITIVE_INFINITY;
    if (isNew || (bullet && (bullet[1] ?? "").length <= indent)) {
      if (!name) indent = bullet ? (bullet[1] ?? "").length : -1;
      report[tier].push((name ? text : text.replace(BULLET, "")).trim());
    } else {
      report[tier][last] += `\n   ${text.trim()}`;
    }
  }
  return report;
}
