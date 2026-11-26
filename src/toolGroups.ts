/** What a transcript row is to tool grouping: a tool block, a thinking block, or anything else (null), which ends a run. */
export type Kind = "tool" | "thinking" | null;
/** A row's place in its group; a row outside any group has none. */
export type Group = "first" | "middle" | "last";

/** The group position of each row: a run of tool and thinking rows that holds a tool, and has more than one row, is one
 *  group (like an iOS list). A run of thinking rows alone is no group. */
export function toolGroups(kinds: Kind[]): (Group | undefined)[] {
  const out: (Group | undefined)[] = kinds.map(() => undefined);
  let start = 0;
  for (let i = 0; i <= kinds.length; i++) {
    if (i < kinds.length && kinds[i]) continue;
    if (i - start > 1 && kinds.slice(start, i).includes("tool"))
      for (let j = start; j < i; j++) out[j] = j === start ? "first" : j === i - 1 ? "last" : "middle";
    start = i + 1;
  }
  return out;
}

/** The run at the end (or start) of `kinds` as the one row that joins the same way: none, a tool, or thinking only.
 *  The stored transcript and the live turn render apart; each passes the other only its edge, and placing it next to
 *  their own rows gives the same groups as the whole sequence. */
export const tailEdge = (kinds: Kind[]) => edge(kinds.slice(kinds.lastIndexOf(null) + 1));
export const headEdge = (kinds: Kind[]) => edge(kinds.includes(null) ? kinds.slice(0, kinds.indexOf(null)) : kinds);
const edge = (run: Kind[]): Kind => (run.length === 0 ? null : run.includes("tool") ? "tool" : "thinking");
