import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { remarkEmbeds } from "./embeds";

const components = { "file-embed": ({ target }: { target: string }) => createElement("section", null, `[${target}]`) } as Components;
const html = (text: string) =>
  renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm, remarkEmbeds], components }, text));

describe("remarkEmbeds", () => {
  test("an embed is a block of its own, splitting its paragraph", () => {
    expect(html("中身です:\n![[/Users/a/my_notes/_draft_.md#L2-L5]]\n以上")).toBe(
      "<p>中身です:</p>\n<section>[/Users/a/my_notes/_draft_.md#L2-L5]</section>\n<p>以上</p>",
    );
    expect(html("![[/x/www.example.com/a b.txt|別名]]")).toBe("<section>[/x/www.example.com/a b.txt|別名]</section>");
    expect(html("- ![[/a.md]]\n- **b** ![[/b.rs]] c")).toBe(
      "<ul>\n<li>\n<section>[/a.md]</section>\n</li>\n<li><strong>b</strong>\n<section>[/b.rs]</section>\nc</li>\n</ul>",
    );
  });

  test("a Windows path keeps its backslashes and drive letter", () => {
    expect(html("![[C:\\Users\\a\\my_notes\\_draft_.md#L2-L5]]")).toBe("<section>[C:\\Users\\a\\my_notes\\_draft_.md#L2-L5]</section>");
    expect(html("![[C:/Users/a/notes/a b.txt|別名]]")).toBe("<section>[C:/Users/a/notes/a b.txt|別名]</section>");
  });

  test("code, images and broken embeds stay as they were", () => {
    expect(html("`![[/a.md]]`\n\n```\n![[/a.md]]\n```")).toBe("<p><code>![[/a.md]]</code></p>\n<pre><code>![[/a.md]]\n</code></pre>");
    expect(html("![x](https://e.com/a.png) ![[/a.md] ![[]]")).toContain('<p><img src="https://e.com/a.png" alt="x"/> ![[/a.md] ![[]]</p>');
  });

  test("without the plugin the text is literal", () => {
    expect(renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm] }, "![[/a.md]]"))).toBe("<p>![[/a.md]]</p>");
  });
});
