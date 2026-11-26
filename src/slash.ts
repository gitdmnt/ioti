// Slash commands typed at the start of the message box (crates/core/src/slash.rs, design-skills 5.5). The core
// parses and runs them; this file only finds the candidates for what is typed, after omp's autocomplete.
import type { SlashEntry } from "./api";

/** The typed command name: the text from the leading `/` to the caret, when the box starts with `/` and the
 *  caret is on that first line. null = no list. */
export function slashQuery(text: string, caret: number): string | null {
  if (!text.startsWith("/") || caret < 1) return null;
  const head = text.slice(1, caret);
  if (head.includes("\n")) return null;
  return head;
}

/** omp's `subsequenceScore`: exact 100, prefix 80, substring 60, else 40 less 5 per gap; 0 = no match. */
export function subsequenceScore(query: string, target: string): number {
  if (!query) return 1;
  if (target === query) return 100;
  if (target.startsWith(query)) return 80;
  if (target.includes(query)) return 60;
  let qi = 0;
  let gaps = 0;
  let last = -1;
  for (let ti = 0; ti < target.length && qi < query.length; ti++) {
    if (query[qi] === target[ti]) {
      if (last >= 0 && ti - last > 1) gaps++;
      last = ti;
      qi++;
    }
  }
  return qi === query.length ? Math.max(1, 40 - gaps * 5) : 0;
}

/** omp's name tiers: exact 1000, prefix 900, else the subsequence score. */
function nameScore(query: string, name: string): number {
  if (name === query) return 1000;
  if (name.startsWith(query)) return 900;
  return subsequenceScore(query, name);
}

/** A skill's bare name (after `skill:`): exact 1000, prefix or the prefix of a hyphen-separated part 900. */
function bareNameTier(query: string, bare: string): number {
  if (bare === query) return 1000;
  if (bare.startsWith(query)) return 900;
  return bare.split("-").slice(1).some((part) => part.startsWith(query)) ? 900 : 0;
}

export const SKILL_PREFIX = "skill:";

/** The candidates for `query`, best first; ties keep the core's order (built-ins first, then skills by name).
 *  A name matches by prefix or subsequence, a skill also by its bare name; a description only by substring
 *  (half weight, so it never beats a name). */
export function rankSlash(entries: SlashEntry[], query: string): SlashEntry[] {
  const q = query.toLowerCase();
  if (!q) return entries;
  const scored = entries.map((e, i) => {
    const name = e.name.toLowerCase();
    let score = nameScore(q, name);
    if (name.startsWith(SKILL_PREFIX)) score = Math.max(score, bareNameTier(q, name.slice(SKILL_PREFIX.length)));
    if (e.description.toLowerCase().includes(q)) score = Math.max(score, 30);
    return { e, i, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((s) => s.e);
}

/** The box after choosing `e` with the caret at `caret`: the typed name is replaced, a space follows a command
 *  that takes text (omp), the rest of the box is kept. */
export function acceptSlash(text: string, caret: number, e: SlashEntry): { text: string; caret: number } {
  const head = `/${e.name}${e.takes_args ? " " : ""}`;
  const rest = text.slice(caret).replace(/^\S*/, "");
  const tail = e.takes_args ? rest.replace(/^ /, "") : rest;
  return { text: head + tail, caret: head.length };
}

/** The pieces of a stored user message that invoked a skill (core `slash::expand`): the skill's name, the
 *  loaded text, and the message as typed. null = not a skill invocation. */
export function splitSkillInvocation(text: string): { name: string; skill: string; typed: string } | null {
  const m = /^<skill-invocation name="([^"]+)">\n/.exec(text);
  if (!m) return null;
  const close = "\n</skill-invocation>\n\n";
  const end = text.lastIndexOf(close);
  if (end < m[0].length) return null;
  return { name: m[1], skill: text.slice(m[0].length, end), typed: text.slice(end + close.length) };
}
