import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Content } from "./api";
import { ResultAudio } from "./media";

const html = (content?: Content[]) => renderToStaticMarkup(createElement(ResultAudio, { content }));

describe("ResultAudio", () => {
  test("a tool result's audio plays from its data, its text and images do not show", () => {
    expect(html([
      { type: "text", text: "WAV audio (audio/wav), 1 s" },
      { type: "image", mime_type: "image/png", data: "iVBO" },
      { type: "audio", mime_type: "audio/wav", data: "UklGRg==" },
    ])).toBe('<audio controls="" src="data:audio/wav;base64,UklGRg=="></audio>');
    expect(html()).toBe("");
  });
});
