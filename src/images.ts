/** The absolute path of a local image link, or null (URLs and relative paths). */
export function localImagePath(src: string): string | null {
  let p = src;
  if (/^file:\/\//i.test(p)) {
    try { p = decodeURI(p.slice(7)); } catch { return null; }
  }
  return p.startsWith("/") && /\.(png|jpe?g|webp|gif)$/i.test(p) ? p : null;
}
