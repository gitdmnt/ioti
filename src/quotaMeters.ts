import type { QuotaStatus } from "./api";
import { unreported } from "./pace";

const windows = ["5h", "weekly", "gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"];
export const isSidebarQuota = (q: QuotaStatus): boolean => windows.includes(q.window) && !unreported(q);


export function sidebarQuotaRows(quota: QuotaStatus[]): QuotaStatus[] {
  return quota.filter(isSidebarQuota)
    .sort((a, b) => windows.indexOf(a.window) - windows.indexOf(b.window));
}

export function sidebarQuotaGroup(window: string): string | null {
  if (window.startsWith("gemini-")) return "Gemini";
  if (window.startsWith("3p-")) return "Claude / GPT";
  return null;
}

export function sidebarQuotaWindow(window: string): string {
  return window.replace(/^(gemini|3p)-/, "");
}
