// Arenas (`src-tauri/src/tasks/arena.rs`): the posts of a task's lead and members, as `arena_say` returns them and
// as a member's thread receives them (`<post from="name">`).

export const ARENA_SAY = "arena_say";
/** The writer of a post by the lead or from the user. */
export const LEAD = "lead";
export const USER = "user";

export interface Post { from: string; text: string }

const POST = /<post from="([^"]*)">\n([\s\S]*?)\n<\/post>/g;

/** An `arena_say` result: the members' posts in order, and the harness's lines between them (a member that did
 * not speak, a handover past the cap). */
export function parseSay(out: string): { posts: Post[]; notes: string[] } {
  const posts = [...out.matchAll(POST)].map((m) => ({ from: m[1], text: m[2] }));
  const notes = out.replace(POST, "").split("\n\n").map((l) => l.trim()).filter(Boolean);
  return { posts, notes };
}

/** A user row that is one post (a member's thread), else null. */
export function postOf(text: string): Post | null {
  const m = /^<post from="([^"]*)">\n([\s\S]*)\n<\/post>$/.exec(text.trim());
  return m && { from: m[1], text: m[2] };
}
