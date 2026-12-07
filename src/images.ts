import { defaultUrlTransform, type UrlTransform } from "react-markdown";
import { isAbsolutePath, pathParts } from "./paths";

const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
/** A Windows drive path as a Markdown link carries it: `C:/a`, or `C:\a` with the backslash percent-encoded. */
const DRIVE_SRC = /^[a-z]:([\\/]|%5C)/i;

/** Markdown URLs as react-markdown filters them, except that an image may name a local file: a `file://` URL
 *  or a Windows drive path, whose `C:` the default filter takes for an unknown URL scheme. Links never may. */
export const imageUrlTransform: UrlTransform = (url, key, node) =>
  key === "src" && node.tagName === "img" && (/^file:\/\//i.test(url) || DRIVE_SRC.test(url)) ? url : defaultUrlTransform(url);

/** The absolute path of a local image link, or null (URLs and relative paths). A `file://` URL of a Windows
 *  path (`file:///C:/a/b.png`) gives the path from its drive letter on (`C:/a/b.png`). */
export function localImagePath(src: string): string | null {
  const url = /^file:\/\//i.test(src);
  try {
    const decoded = decodeURIComponent(url ? src.slice(7) : src);
    const path = url && /^\/[a-z]:[\\/]/i.test(decoded) ? decoded.slice(1) : decoded;
    return isAbsolutePath(path) && IMAGE.test(path) ? path : null;
  } catch { return null; }
}

/** Whether a line of an `image_generate` result is a saved image the transcript shows: the absolute path of
 *  an image file under a `tool-outputs` folder (`dir` copies are not repeated). */
export const isGeneratedImagePath = (line: string) =>
  isAbsolutePath(line) && IMAGE.test(line) && pathParts(line).slice(0, -1).includes("tool-outputs");
