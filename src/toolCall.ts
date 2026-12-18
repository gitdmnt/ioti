// How a tool call reads in the transcript. A tool group (`memory`, `routine`, `schedule`, `task`, `project`,
// `dev_server`, `bot`) takes `{ action, args }`: its call reads as the action with the action's own arguments.

/** The tool groups of core and the app. */
const GROUPS = new Set(["memory", "routine", "schedule", "task", "project", "dev_server", "bot"]);

/** The call's label (`task create` for a group's action) and the arguments to show. A group call without an
 * action (it asks for the actions' definitions) keeps the group's name. */
export function toolCall(name: string, args: unknown): { label: string; args: unknown } {
  const a = args as { action?: unknown; args?: unknown } | null | undefined;
  if (!GROUPS.has(name) || typeof a?.action !== "string" || !a.action) return { label: name, args };
  return { label: `${name} ${a.action}`, args: a.args ?? {} };
}
