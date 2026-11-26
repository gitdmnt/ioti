import { describe, expect, test } from "bun:test";
import { localImagePath } from "./images";

describe("localImagePath", () => {
  test("absolute paths and file URLs of images", () => {
    expect(localImagePath("/data/tool-outputs/3/image-1.png")).toBe("/data/tool-outputs/3/image-1.png");
    expect(localImagePath("file:///Users/a/My%20cat.JPG")).toBe("/Users/a/My cat.JPG");
    expect(localImagePath("/Users/a/Library/Application%20Support/bots/3/image.png")).toBe("/Users/a/Library/Application Support/bots/3/image.png");
    expect(localImagePath("/Users/a/a%23b%25c.png")).toBe("/Users/a/a#b%c.png");
  });
  test("URLs, relative paths and other files are not", () => {
    expect(localImagePath("https://example.com/x.png")).toBeNull();
    expect(localImagePath("cat.png")).toBeNull();
    expect(localImagePath("/data/notes.txt")).toBeNull();
    expect(localImagePath("file:///bad%E0%A4%A")).toBeNull();
    expect(localImagePath("/Users/a/bad%E0%A4%A.png")).toBeNull();
  });
});
