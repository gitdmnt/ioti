/** Settings key (src-tauri KEYS): ids of the bots left out of the sidebar. Display only: they keep working. */
export const HIDDEN_BOTS_KEY = "hidden_bots";

/** The bot to show once `id` is hidden: the next one of `shown` (the sidebar's ids), else the one before it,
 *  else none. */
export function afterHide(shown: number[], id: number): number | null {
  const rest = shown.filter((x) => x !== id);
  const i = shown.indexOf(id);
  return rest[Math.min(Math.max(i, 0), rest.length - 1)] ?? null;
}
