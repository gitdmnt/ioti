// Pure rules of an MCP server's approval form (`mcp_input.rs`, `views/Forms.tsx`): the fields of an elicitation's
// `requestedSchema` and the content the user's draft makes, kept apart so they can be tested without a webview.

export type FieldKind = "choice" | "multi" | "boolean" | "text" | "number" | "integer";
export interface Choice { value: string; label: string }
export interface Field { name: string; label: string; description: string; kind: FieldKind; options: Choice[]; required: boolean }
export type FieldValue = string | string[] | boolean;
/** What the user filled in, field by field. */
export type FieldDraft = Record<string, FieldValue>;

type Schema = Record<string, unknown>;
const obj = (v: unknown): Schema => (v && typeof v === "object" && !Array.isArray(v) ? (v as Schema) : {});
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** The values a property allows, with their labels: `enum` (labelled by `enumNames`), or the `const` and `title`
 * of each `oneOf` / `anyOf`. Empty when it lists none. */
function choices(p: Schema): Choice[] {
  if (Array.isArray(p.enum)) {
    const names = Array.isArray(p.enumNames) ? p.enumNames : [];
    return p.enum.map((v, i) => ({ value: String(v), label: str(names[i]) || String(v) }));
  }
  const list = Array.isArray(p.oneOf) ? p.oneOf : Array.isArray(p.anyOf) ? p.anyOf : [];
  return list.map(obj).filter((o) => o.const !== undefined).map((o) => ({ value: String(o.const), label: str(o.title) || String(o.const) }));
}

/** The fields of a `requestedSchema`, in its order. */
export function fieldsOf(schema: unknown): Field[] {
  const s = obj(schema);
  const required = Array.isArray(s.required) ? s.required : [];
  return Object.entries(obj(s.properties)).map(([name, v]) => {
    const p = obj(v);
    const options = p.type === "array" ? choices(obj(p.items)) : choices(p);
    const kind: FieldKind =
      p.type === "array" ? "multi"
      : p.type === "boolean" ? "boolean"
      : p.type === "number" || p.type === "integer" ? p.type
      : options.length ? "choice" : "text";
    return { name, label: str(p.title) || name, description: str(p.description), kind, options, required: required.includes(name) };
  });
}

/** The draft the form starts with: each field's `default`, when the schema gives one; a box left unticked is `false`. */
export function initialDraft(schema: unknown): FieldDraft {
  const out: FieldDraft = {};
  for (const [name, v] of Object.entries(obj(obj(schema).properties))) {
    const d = obj(v).default;
    if (typeof d === "string" || typeof d === "boolean") out[name] = d;
    else if (obj(v).type === "boolean") out[name] = false;
    else if (typeof d === "number") out[name] = String(d);
    else if (Array.isArray(d)) out[name] = d.map(String);
  }
  return out;
}

const empty = (v: FieldValue | undefined) => v === undefined || v === "" || (Array.isArray(v) && v.length === 0);

/** The required fields the draft leaves empty (a number that does not parse counts as empty). */
export function missing(fields: Field[], draft: FieldDraft): Field[] {
  const content = contentOf(fields, draft);
  return fields.filter((f) => f.required && !(f.name in content));
}

/** The elicitation's `content`: each filled field as its type wants it; empty fields are left out. */
export function contentOf(fields: Field[], draft: FieldDraft): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const v = draft[f.name];
    if (f.kind === "boolean") {
      if (typeof v === "boolean") out[f.name] = v;
      continue;
    }
    if (empty(v)) continue;
    if (f.kind === "number" || f.kind === "integer") {
      const n = Number(v);
      if (Number.isFinite(n) && (f.kind === "number" || Number.isInteger(n))) out[f.name] = n;
    } else out[f.name] = v;
  }
  return out;
}
