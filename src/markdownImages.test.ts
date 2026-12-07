import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import { imageUrlTransform, localHtmlPath, localImagePath } from "./images";

describe("Markdown images", () => {
  test("encoded absolute paths and file URLs reach the local image loader decoded", () => {
    const paths: (string | null)[] = [];
    for (const path of ["/Users/a/Library/Application%20Support/bots/3/image.png", "file:///Users/a/My%20cat.png"]) {
      renderToStaticMarkup(createElement(Markdown, {
        urlTransform: imageUrlTransform,
        components: { img: ({ src }) => { paths.push(localImagePath(String(src))); return null; } },
        children: `![image](${path})`,
      }));
    }
    expect(paths).toEqual(["/Users/a/Library/Application Support/bots/3/image.png", "/Users/a/My cat.png"]);
  });

  test("unsafe URLs do not reach an image or link", () => {
    const html = renderToStaticMarkup(createElement(Markdown, {
      urlTransform: imageUrlTransform,
      children: "![image](javascript:alert%281%29) [link](javascript:alert%281%29)",
    }));
    expect(html).not.toContain('src="javascript:');
    expect(html).not.toContain('href="javascript:');
  });

  test("local HTML links reach the HTML opener decoded", () => {
    const paths: (string | null)[] = [];
    for (const path of ["file:///Users/a/Application%20Support/tool-outputs/3/report-1-1.html", "</Users/a/b c/r.HTML>", "https://example.com/r.html"]) {
      renderToStaticMarkup(createElement(Markdown, {
        urlTransform: imageUrlTransform,
        components: { a: ({ href }) => { paths.push(localHtmlPath(String(href))); return null; } },
        children: `[report](${path})`,
      }));
    }
    expect(paths).toEqual(["/Users/a/Application Support/tool-outputs/3/report-1-1.html", "/Users/a/b c/r.HTML", null]);
  });
});
