import { describe, expect, test } from "bun:test";
import { isAbsolutePath, isRelativeInside, pathParts } from "./paths";

describe("paths", () => {
  test("absolute paths of every OS are absolute", () => {
    for (const p of ["/vault", "/", "C:\\Users\\a\\vault", "c:/Users/a/vault", "\\\\server\\share\\vault"]) expect(isAbsolutePath(p)).toBe(true);
    for (const p of ["", "vault", "./vault", "~/vault", "C:vault", "C:", "\\vault", "https://example.com/a"]) expect(isAbsolutePath(p)).toBe(false);
  });

  test("both separators split a path", () => {
    expect(pathParts("a/b/c.md")).toEqual(["a", "b", "c.md"]);
    expect(pathParts("a\\b\\c.md")).toEqual(["a", "b", "c.md"]);
    expect(pathParts("C:\\Users/a")).toEqual(["C:", "Users", "a"]);
  });

  test("a relative path inside its folder has no root, drive or parent part", () => {
    for (const p of ["", "notes", "notes/a.md", "notes\\a.md", "a..b/c"]) expect(isRelativeInside(p)).toBe(true);
    for (const p of ["/etc", "\\etc", "C:\\etc", "C:etc", "../out", "a/../../out", "a\\..\\..\\out", "\\\\server\\share"]) expect(isRelativeInside(p)).toBe(false);
  });
});
