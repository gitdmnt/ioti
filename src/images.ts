import { defaultUrlTransform, type UrlTransform } from "react-markdown";

export const imageUrlTransform: UrlTransform = (url, key, node) =>
  key === "src" && node.tagName === "img" && /^file:\/\//i.test(url) ? url : defaultUrlTransform(url);

/** The absolute path of a local image link, or null (URLs and relative paths). */
export function localImagePath(src: string): string | null {
  const p = /^file:\/\//i.test(src) ? src.slice(7) : src;
  if (!p.startsWith("/")) return null;
  try {
    const path = decodeURIComponent(p);
    return /\.(png|jpe?g|webp|gif)$/i.test(path) ? path : null;
  } catch { return null; }
}
