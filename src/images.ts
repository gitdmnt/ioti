import { defaultUrlTransform, type UrlTransform } from "react-markdown";

export const imageUrlTransform: UrlTransform = (url, key, node) =>
  ((key === "src" && node.tagName === "img") || (key === "href" && node.tagName === "a")) && /^file:\/\//i.test(url)
    ? url
    : defaultUrlTransform(url);

/** The absolute path of a local file link with an extension `ext` matches, or null (URLs and relative paths). */
function localPath(src: string, ext: RegExp): string | null {
  const p = /^file:\/\//i.test(src) ? src.slice(7) : src;
  if (!p.startsWith("/")) return null;
  try {
    const path = decodeURIComponent(p);
    return ext.test(path) ? path : null;
  } catch { return null; }
}

/** The absolute path of a local image link, or null (URLs and relative paths). */
export const localImagePath = (src: string) => localPath(src, /\.(png|jpe?g|webp|gif)$/i);

/** The absolute path of a local HTML file link, or null (URLs and relative paths). */
export const localHtmlPath = (href: string) => localPath(href, /\.html$/i);
