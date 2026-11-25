/** `ids` with `id` moved next to `target` (before it, or after when `after`). Unknown ids leave it unchanged. */
export function moveBefore(ids: number[], id: number, target: number, after = false): number[] {
  if (id === target || !ids.includes(id) || !ids.includes(target)) return ids;
  const rest = ids.filter((x) => x !== id);
  rest.splice(rest.indexOf(target) + (after ? 1 : 0), 0, id);
  return rest;
}

/** `ids` with `id` moved one step up (-1) or down (1); unchanged at the ends. */
export function moveStep(ids: number[], id: number, dir: -1 | 1): number[] {
  const i = ids.indexOf(id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= ids.length) return ids;
  const out = ids.slice();
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}
