import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ResultAudio } from "./media";

describe("ResultAudio", () => {
  test("a tool result's audio plays from its data, its text and images do not show", () => {
    const html = renderToStaticMarkup(
      <ResultAudio content={[
        { type: "text", text: "WAV audio (audio/wav), 1 s" },
        { type: "image", mime_type: "image/png", data: "iVBO" },
        { type: "audio", mime_type: "audio/wav", data: "UklGRg==" },
      ]} />,
    );
    expect(html).toBe('<audio controls="" src="data:audio/wav;base64,UklGRg=="></audio>');
    expect(renderToStaticMarkup(<ResultAudio />)).toBe("");
  });
});
