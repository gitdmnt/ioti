import { describe, expect, test } from "bun:test";
import type { QuotaStatus } from "./api";
import { sidebarQuotaGroup, sidebarQuotaRows, sidebarQuotaWindow } from "./quotaMeters";

const quota = (window: string) => ({ window } as QuotaStatus);

describe("sidebar quota windows", () => {
  test("selects and orders the existing and Antigravity windows without changing the input", () => {
    const input = ["3p-weekly", "weekly", "gemini-weekly", "monthly", "3p-5h", "5h", "gemini-5h"].map(quota);
    expect(sidebarQuotaRows(input).map((q) => q.window)).toEqual(["5h", "weekly", "gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);
    expect(input[0].window).toBe("3p-weekly");
  });

  test("hides unreported windows but keeps reported zero and nonzero usage", () => {
    const missing = { ...quota("5h"), used_fraction: 0, resets_at: null };
    const zero = { ...quota("weekly"), used_fraction: 0, resets_at: 2_000 };
    const used = { ...quota("gemini-5h"), used_fraction: 0.4, resets_at: 2_000 };
    expect(sidebarQuotaRows([missing, zero, used])).toEqual([zero, used]);
    expect(sidebarQuotaRows([missing])).toEqual([]);
  });

  test("distinguishes model groups while retaining the short window labels", () => {
    expect(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"].map(sidebarQuotaGroup)).toEqual(["Gemini", "Gemini", "Claude / GPT", "Claude / GPT"]);
    expect(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly", "5h", "weekly"].map(sidebarQuotaWindow)).toEqual(["5h", "weekly", "5h", "weekly", "5h", "weekly"]);
    expect(sidebarQuotaGroup("5h")).toBeNull();
    expect(sidebarQuotaGroup("weekly")).toBeNull();
  });
});
