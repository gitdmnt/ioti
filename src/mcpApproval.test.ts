import { describe, expect, test } from "bun:test";
import { contentOf, fieldsOf, initialDraft, missing } from "./mcpApproval";

// The approval Google Workspace MCP asks before it sends.
const approval = {
  type: "object",
  required: ["approval_choice"],
  properties: { approval_choice: { type: "string", title: "Approval", enum: ["ALLOW_ONCE", "DENY_ONCE"], enumNames: ["Allow once", "Deny"] } },
};

describe("fields of a requestedSchema", () => {
  test("enum choices are labelled by enumNames", () => {
    const [f] = fieldsOf(approval);
    expect(f).toEqual({
      name: "approval_choice", label: "Approval", description: "", kind: "choice", required: true,
      options: [{ value: "ALLOW_ONCE", label: "Allow once" }, { value: "DENY_ONCE", label: "Deny" }],
    });
  });
  test("oneOf constants, arrays, booleans, numbers and free text", () => {
    const fields = fieldsOf({
      type: "object",
      properties: {
        size: { type: "string", oneOf: [{ const: "s", title: "Small" }, { const: "l" }] },
        tags: { type: "array", items: { enum: ["x", "y"] } },
        ok: { type: "boolean", description: "Sure?" },
        n: { type: "integer" },
        note: { type: "string" },
      },
    });
    expect(fields.map((f) => [f.name, f.kind])).toEqual([["size", "choice"], ["tags", "multi"], ["ok", "boolean"], ["n", "integer"], ["note", "text"]]);
    expect(fields[0].options).toEqual([{ value: "s", label: "Small" }, { value: "l", label: "l" }]);
    expect(fields[2].description).toBe("Sure?");
  });
  test("a schema without properties has no fields", () => {
    expect(fieldsOf({ type: "object" })).toEqual([]);
    expect(fieldsOf(null)).toEqual([]);
  });
});

describe("the content a draft makes", () => {
  const fields = fieldsOf({
    type: "object",
    required: ["choice", "n"],
    properties: { choice: approval.properties.approval_choice, n: { type: "integer", default: 2 }, ok: { type: "boolean" }, note: { type: "string" } },
  });
  test("defaults fill the draft", () => {
    expect(initialDraft({ properties: { n: { default: 2 }, ok: { default: true }, no: { type: "boolean" } } })).toEqual({ n: "2", ok: true, no: false });
  });
  test("empty fields are left out and numbers are parsed", () => {
    expect(contentOf(fields, { choice: "ALLOW_ONCE", n: "3", note: "" })).toEqual({ choice: "ALLOW_ONCE", n: 3 });
    expect(contentOf(fields, { ok: false })).toEqual({ ok: false });
  });
  test("required fields left empty, or a number that does not parse, are missing", () => {
    expect(missing(fields, { n: "1.5" }).map((f) => f.name)).toEqual(["choice", "n"]);
    expect(missing(fields, { choice: "DENY_ONCE", n: "1" })).toEqual([]);
  });
});
