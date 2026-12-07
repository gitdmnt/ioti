import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import { imageUrlTransform, localImagePath } from "./images";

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

  test("Windows paths and their file URLs reach the local image loader", () => {
    const paths: (string | null)[] = [];
    for (const path of ["C:/Users/a/AppData/Roaming/bots/3/My%20cat.png", "C:\\Users\\a\\b.png", "<C:\\Users\\a\\My cat.png>", "file:///C:/Users/a/My%20cat.png"]) {
      renderToStaticMarkup(createElement(Markdown, {
        urlTransform: imageUrlTransform,
        components: { img: ({ src }) => { paths.push(localImagePath(String(src))); return null; } },
        children: `![image](${path})`,
      }));
    }
    expect(paths).toEqual(["C:/Users/a/AppData/Roaming/bots/3/My cat.png", "C:\\Users\\a\\b.png", "C:\\Users\\a\\My cat.png", "C:/Users/a/My cat.png"]);
  });

  test("unsafe URLs do not reach an image or link", () => {
    const html = renderToStaticMarkup(createElement(Markdown, {
      urlTransform: imageUrlTransform,
      children: "![image](javascript:alert%281%29) ![image](x:alert%281%29) [link](file:///secret) [link](C:/secret.png) [link](C:\\secret.png)",
    }));
    expect(html).not.toContain('src="javascript:');
    expect(html).not.toContain('src="x:');
    expect(html).not.toContain('href="file:');
    expect(html).not.toContain('href="C:');
  });
});
