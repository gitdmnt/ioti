// The text fields of a dev server's settings, read into what `dev_server_save` takes.

/** `KEY=VALUE` lines to variables (blank lines skipped); the first line that is not one comes back as `bad`. */
export function parseEnv(text: string): { env: Record<string, string> } | { bad: string } {
  const env: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const at = line.indexOf("=");
    if (at <= 0) return { bad: line };
    env[line.slice(0, at).trim()] = line.slice(at + 1);
  }
  return { env };
}

/** null: left empty; undefined: not a port. */
export function parsePort(text: string): number | null | undefined {
  const v = text.trim();
  if (!v) return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : undefined;
}
