import { describe, expect, test } from "bun:test";
import { isGeneratedImagePath, localImagePath } from "./images";

describe("localImagePath", () => {
  test("absolute paths and file URLs of images", () => {
    expect(localImagePath("/data/tool-outputs/3/image-1.png")).toBe("/data/tool-outputs/3/image-1.png");
    expect(localImagePath("file:///Users/a/My%20cat.JPG")).toBe("/Users/a/My cat.JPG");
    expect(localImagePath("/Users/a/Library/Application%20Support/bots/3/image.png")).toBe("/Users/a/Library/Application Support/bots/3/image.png");
    expect(localImagePath("/Users/a/a%23b%25c.png")).toBe("/Users/a/a#b%c.png");
  });
  test("Windows paths and their file URLs", () => {
    expect(localImagePath("C:\\Users\\a\\b.png")).toBe("C:\\Users\\a\\b.png");
    expect(localImagePath("C:%5CUsers%5Ca%5Cb.png")).toBe("C:\\Users\\a\\b.png");
    expect(localImagePath("c:/Users/a/AppData/Roaming/app/bots/3/My%20cat.JPG")).toBe("c:/Users/a/AppData/Roaming/app/bots/3/My cat.JPG");
    expect(localImagePath("file:///C:/Users/a/My%20cat.png")).toBe("C:/Users/a/My cat.png");
    expect(localImagePath("file://C:/Users/a/My%20cat.png")).toBe("C:/Users/a/My cat.png");
    expect(localImagePath("file:///C:%5CUsers%5Ca%5Ca%23b%25c.png")).toBe("C:\\Users\\a\\a#b%c.png");
    expect(localImagePath("\\\\server\\share\\a.png")).toBe("\\\\server\\share\\a.png");
  });
  test("URLs, relative paths and other files are not", () => {
    expect(localImagePath("https://example.com/x.png")).toBeNull();
    expect(localImagePath("cat.png")).toBeNull();
    expect(localImagePath("/data/notes.txt")).toBeNull();
    expect(localImagePath("file:///bad%E0%A4%A")).toBeNull();
    expect(localImagePath("/Users/a/bad%E0%A4%A.png")).toBeNull();
    expect(localImagePath("C:cat.png")).toBeNull();
    expect(localImagePath("a\\cat.png")).toBeNull();
    expect(localImagePath("C:\\Users\\a\\notes.txt")).toBeNull();
    expect(localImagePath("file:///C:/Users/a/notes.txt")).toBeNull();
    expect(localImagePath("javascript:alert(1)//a.png")).toBeNull();
    expect(localImagePath("data:image/png;base64,AAAA")).toBeNull();
  });
});

describe("isGeneratedImagePath", () => {
  test("image files under a tool-outputs folder, on every OS", () => {
    expect(isGeneratedImagePath("/data/tool-outputs/3/image-1-1.png")).toBe(true);
    expect(isGeneratedImagePath("C:\\Users\\a\\AppData\\Roaming\\app\\tool-outputs\\3\\image-1-1.WEBP")).toBe(true);
    expect(isGeneratedImagePath("C:/Users/a/AppData/Roaming/app/tool-outputs/3/image-1-1.jpg")).toBe(true);
  });
  test("other lines of the result are not", () => {
    expect(isGeneratedImagePath("Saved 2 images:")).toBe(false);
    expect(isGeneratedImagePath("/work/art/image-1-1.png")).toBe(false);
    expect(isGeneratedImagePath("C:\\work\\art\\image-1-1.png")).toBe(false);
    expect(isGeneratedImagePath("tool-outputs/3/image-1-1.png")).toBe(false);
    expect(isGeneratedImagePath("/data/tool-outputs/3/c1.txt")).toBe(false);
    expect(isGeneratedImagePath("/data/x/tool-outputs.png")).toBe(false);
  });
});
