// UI strings in English and Japanese. `t` is a live ES module binding: importers read the current language's
// dictionary, and <App> re-renders the whole tree when it changes (see `useLang`). Strings the model reads
// (tool descriptions, prompts) are not here; they stay English.
import { useSyncExternalStore } from "react";
import { en, type Messages } from "./en";
import { ja } from "./ja";

export type Lang = "en" | "ja";
export type LangPref = Lang | "system";
export const LANGS: Lang[] = ["ja", "en"];

const DICTS: Record<Lang, Messages> = { en, ja };
/** Settings key (src-tauri KEYS) and its localStorage cache, so the first paint is already in the right language. */
export const LANG_KEY = "ui_language";

const systemLang = (): Lang => (navigator.languages?.[0] ?? navigator.language ?? "en").toLowerCase().startsWith("ja") ? "ja" : "en";
const cachedPref = (): LangPref => {
  const v = localStorage.getItem(LANG_KEY);
  return v === "en" || v === "ja" ? v : "system";
};

let pref: LangPref = cachedPref();
export let lang: Lang = pref === "system" ? systemLang() : pref;
export let t: Messages = DICTS[lang];
/** BCP 47 tag for Intl and toLocale*String. */
export let locale = lang === "ja" ? "ja-JP" : "en-US";

const listeners = new Set<() => void>();
function apply() {
  const next = pref === "system" ? systemLang() : pref;
  document.documentElement.lang = next;
  if (next === lang) return;
  lang = next;
  t = DICTS[lang];
  locale = lang === "ja" ? "ja-JP" : "en-US";
  listeners.forEach((f) => f());
}

export const langPref = () => pref;
/** Switches the UI language without a reload. Saving it to settings is the caller's job (Settings, App start). */
export function setLangPref(p: LangPref) {
  pref = p;
  if (p === "system") localStorage.removeItem(LANG_KEY);
  else localStorage.setItem(LANG_KEY, p);
  apply();
}

/** Call once before the first render; follows OS language changes while the preference is "system". */
export function initLang() {
  document.documentElement.lang = lang;
  window.addEventListener("languagechange", apply);
}

/** The current language; a component using it re-renders on a switch (App uses it to re-render everything). */
export function useLang(): Lang {
  return useSyncExternalStore(
    (f) => {
      listeners.add(f);
      return () => void listeners.delete(f);
    },
    () => lang,
  );
}
