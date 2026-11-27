// Fields that save themselves (src/autosave.ts): free text saves once typing pauses, values that are wrong
// half typed (numbers, names, paths, URLs) when the field is left or Enter is pressed, toggles at once.
import { useEffect, useRef, useState, type InputHTMLAttributes } from "react";
import { AutoSave, type AutoSaveOptions } from "./autosave";
import { useUi } from "./components";
import { errText } from "./util";

/** A queue owned by the component: failed writes show in the error banner; what is left is written when it unmounts. */
export function useAutoSave<T>(save: (value: T) => Promise<void>, options?: AutoSaveOptions<T>): AutoSave<T> {
  const ui = useUi();
  const saveRef = useRef(save);
  saveRef.current = save;
  const [q] = useState(() => new AutoSave<T>((v) => saveRef.current(v), options));
  q.error = (e) => ui.error(errText(e));
  useEffect(() => {
    q.open();
    return () => q.close();
  }, [q]);
  return q;
}

type CommitProps<T> = Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange"> & {
  value: T;
  /** The value the text stands for; undefined while it is not a valid one (leaving the field then shows `value` again). */
  parse: (text: string) => T | undefined;
  format?: (value: T) => string;
  /** A valid value that differs from `value`: on leaving the field, on Enter, or when the field unmounts mid-edit. */
  onCommit: (value: T) => void;
};

/** An input that keeps what is typed to itself until it is committed. */
export function CommitInput<T>({ value, parse, format = String, onCommit, onBlur, onKeyDown, ...rest }: CommitProps<T>) {
  /** What is typed while it differs from `value`; null = the field shows `value`. */
  const [text, setText] = useState<string | null>(null);
  const shown = format(value);
  const latest = useRef({ text, shown, parse, format, onCommit });
  latest.current = { text, shown, parse, format, onCommit };
  const commit = () => {
    const { text, shown, parse, format, onCommit } = latest.current;
    if (text == null) return;
    const v = parse(text);
    if (v === undefined || format(v) === shown) setText(null);
    else onCommit(v);
  };
  // `value` caught up with the text (or was changed elsewhere while nothing is typed).
  useEffect(() => {
    setText((cur) => {
      if (cur == null) return cur;
      const v = latest.current.parse(cur);
      return v !== undefined && latest.current.format(v) === shown ? null : cur;
    });
  }, [shown]);
  useEffect(() => () => commit(), []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <input
      {...rest}
      value={text ?? shown}
      onChange={(e) => setText(e.target.value)}
      onBlur={(e) => { commit(); onBlur?.(e); }}
      onKeyDown={(e) => { if (e.key === "Enter") commit(); onKeyDown?.(e); }}
    />
  );
}

/** Required text: trimmed, empty is not valid. */
export const required = (s: string) => s.trim() || undefined;
/** Optional text: trimmed. */
export const trimmed = (s: string) => s.trim();

/** An http(s) URL, or "" for an empty field. */
export const optionalUrl = (s: string) => {
  const v = s.trim();
  if (!v) return "";
  try {
    return ["http:", "https:"].includes(new URL(v).protocol) ? v : undefined;
  } catch {
    return undefined;
  }
};

/** A whole number from `min` (to `max`). */
export const whole = (min: number, max = Infinity) => (s: string) => {
  const n = Number(s.trim());
  return s.trim() !== "" && Number.isInteger(n) && n >= min && n <= max ? n : undefined;
};
/** A number from `min` to `max`. */
export const decimal = (min: number, max = Infinity) => (s: string) => {
  const n = Number(s.trim());
  return s.trim() !== "" && Number.isFinite(n) && n >= min && n <= max ? n : undefined;
};
/** A number from `min`, or null for an empty field. */
export const optionalDecimal = (min: number) => (s: string): number | null | undefined => (s.trim() === "" ? null : decimal(min)(s));
export const formatOptional = (v: number | null) => (v == null ? "" : String(v));
