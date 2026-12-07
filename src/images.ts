import { defaultUrlTransform, type UrlTransform } from "react-markdown";
import { isAbsolutePath, pathParts } from "./paths";

const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
const HTML = /\.html$/i;
/** A Windows drive path as a Markdown link carries it: `C:/a`, or `C:\a` with the backslash percent-encoded. */
const DRIVE_SRC = /^[a-z]:([\\/]|%5C)/i;

/** Markdown URLs as react-markdown filters them, except that an image may name a local file and a link a
 *  local HTML file (`localHtmlPath`), which the transcript shows as a button: a `file://` URL or a Windows
 *  drive path, whose `C:` the default filter takes for an unknown URL scheme. No other link may name a file. */
export const imageUrlTransform: UrlTransform = (url, key, node) =>
  (/^file:\/\//i.test(url) || DRIVE_SRC.test(url)) && ((key === "src" && node.tagName === "img") || (key === "href" && node.tagName === "a" && localHtmlPath(url) != null))
    ? url
    : defaultUrlTransform(url);

/** The absolute path of a local file link with an extension `ext` matches, or null (URLs and relative paths).
 *  A `file://` URL of a Windows path (`file:///C:/a/b.png`) gives the path from its drive letter on (`C:/a/b.png`). */
function localPath(src: string, ext: RegExp): string | null {
  const url = /^file:\/\//i.test(src);
  try {
    const decoded = decodeURIComponent(url ? src.slice(7) : src);
    const path = url && /^\/[a-z]:[\\/]/i.test(decoded) ? decoded.slice(1) : decoded;
    return isAbsolutePath(path) && ext.test(path) ? path : null;
  } catch { return null; }
}

/** The absolute path of a local image link, or null (URLs and relative paths). */
export const localImagePath = (src: string) => localPath(src, IMAGE);

/** The absolute path of a local HTML file link, or null (URLs and relative paths). */
export const localHtmlPath = (href: string) => localPath(href, HTML);

/** Whether a line of an `image_generate` result is a saved image the transcript shows: the absolute path of
 *  an image file under a `tool-outputs` folder (`dir` copies are not repeated). */
export const isGeneratedImagePath = (line: string) =>
  isAbsolutePath(line) && IMAGE.test(line) && pathParts(line).slice(0, -1).includes("tool-outputs");
