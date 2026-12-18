/** `ids` with `id` moved next to `target` (before it, or after when `after`). Unknown ids leave it unchanged. */
export function moveBefore(ids: number[], id: number, target: number, after = false): number[] {
  if (id === target || !ids.includes(id) || !ids.includes(target)) return ids;
  const rest = ids.filter((x) => x !== id);
  rest.splice(rest.indexOf(target) + (after ? 1 : 0), 0, id);
  return rest;
}

/** `ids` with `id` moved one step up (-1) or down (1) past its neighbour in `shown` (the ids on screen, by
 *  default all), so ids not shown keep their place; unchanged at the ends. */
export function moveStep(ids: number[], id: number, dir: -1 | 1, shown = ids): number[] {
  const next = shown[shown.indexOf(id) + dir];
  return shown.includes(id) && next != null ? moveBefore(ids, id, next, dir === 1) : ids;
}
