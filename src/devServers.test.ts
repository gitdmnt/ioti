import { describe, expect, test } from "bun:test";
import { parseEnv, parsePort } from "./devServers";

describe("dev server settings fields", () => {
  test("environment lines", () => {
    expect(parseEnv("")).toEqual({ env: {} });
    expect(parseEnv(" PORT=1420 \n\nURL=http://a?b=c\n")).toEqual({ env: { PORT: "1420", URL: "http://a?b=c" } });
    expect(parseEnv("EMPTY=")).toEqual({ env: { EMPTY: "" } });
    expect(parseEnv("A=1\nnot a pair")).toEqual({ bad: "not a pair" });
    expect(parseEnv("=1")).toEqual({ bad: "=1" });
  });
  test("port", () => {
    expect(parsePort(" ")).toBeNull();
    expect(parsePort("5173")).toBe(5173);
    expect(parsePort("0")).toBeUndefined();
    expect(parsePort("70000")).toBeUndefined();
    expect(parsePort("51.5")).toBeUndefined();
    expect(parsePort("abc")).toBeUndefined();
  });
});
