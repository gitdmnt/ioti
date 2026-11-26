/** Obsidian's embed syntax in a bot's reply: `![[/absolute/path]]`, optionally `#L10` or `#L10-L20` and an
 *  alias after `|`. A remark plugin turns each into a `file-embed` element with the text between the brackets
 *  as `target`; the transcript reads the file when it shows it (see `core_lib::embed`). An embed in a paragraph
 *  becomes a block of its own there, splitting the paragraph; embeds in code stay as written. */

type Code = number | null;
type State = (code: Code) => State | undefined;
interface Effects { enter(type: string): unknown; exit(type: string): unknown; consume(code: Code): undefined }
interface Token { type: string }
interface CompileContext {
  stack: Node[];
  enter(node: Node, token: Token): undefined;
  exit(token: Token): undefined;
  sliceSerialize(token: Token): string;
}
interface Node { type: string; children?: Node[]; value?: string; target?: string; data?: { hName?: string; hProperties?: Record<string, string> } }

const BANG = 33, OPEN = 91, CLOSE = 93;

/** micromark: `![[`, one or more characters up to `]` on the line, `]]`. */
function tokenize(effects: Effects, ok: State, nok: State): State {
  const expect = (want: number, next: State): State => (code) => {
    if (code !== want) return nok(code);
    effects.consume(code);
    return next;
  };
  const end = (code: Code) => code === null || code < -2; // EOF or a line ending
  const target: State = (code) => {
    if (code === CLOSE) {
      effects.exit("fileEmbedTarget");
      effects.enter("fileEmbedMarker");
      return expect(CLOSE, expect(CLOSE, done))(code);
    }
    if (end(code) || code === OPEN) return nok(code);
    effects.consume(code);
    return target;
  };
  const begin: State = (code) => {
    if (end(code) || code === OPEN || code === CLOSE) return nok(code);
    effects.exit("fileEmbedMarker");
    effects.enter("fileEmbedTarget");
    return target(code);
  };
  const done: State = (code) => {
    effects.exit("fileEmbedMarker");
    effects.exit("fileEmbed");
    return ok(code);
  };
  return (code) => {
    effects.enter("fileEmbed");
    effects.enter("fileEmbedMarker");
    return expect(BANG, expect(OPEN, expect(OPEN, begin)))(code);
  };
}

const syntax = { text: { [BANG]: { name: "fileEmbed", tokenize, add: "before" } } };

const fromMarkdown = {
  enter: {
    fileEmbed(this: CompileContext, token: Token) {
      this.enter({ type: "fileEmbed", target: "" }, token);
    },
  },
  exit: {
    fileEmbedTarget(this: CompileContext, token: Token) {
      this.stack[this.stack.length - 1].target = this.sliceSerialize(token);
    },
    fileEmbed(this: CompileContext, token: Token) {
      const node = this.stack[this.stack.length - 1];
      node.data = { hName: "file-embed", hProperties: { target: node.target ?? "" } };
      this.exit(token);
    },
  },
};

/** Lifts embeds out of paragraphs: the text before and after stays as paragraphs of its own. */
function lift(node: Node) {
  if (!node.children) return;
  const out: Node[] = [];
  for (const child of node.children) {
    lift(child);
    if (child.type !== "paragraph" || !child.children?.some((c) => c.type === "fileEmbed")) {
      out.push(child);
      continue;
    }
    let run: Node[] = [];
    const flush = () => {
      trim(run);
      if (run.length) out.push({ ...child, children: run });
      run = [];
    };
    for (const c of child.children) {
      if (c.type === "fileEmbed") {
        flush();
        out.push(c);
      } else run.push(c);
    }
    flush();
  }
  node.children = out;
}

/** Drops the line breaks (and blank text) an embed leaves at the ends of a paragraph piece. */
function trim(run: Node[]) {
  const blank = (n?: Node) => n && ((n.type === "text" && !n.value?.trim()) || n.type === "break");
  while (blank(run[0])) run.shift();
  while (blank(run[run.length - 1])) run.pop();
  if (run[0]?.type === "text") run[0] = { ...run[0], value: run[0].value!.replace(/^\s+/, "") };
  const last = run.length - 1;
  if (run[last]?.type === "text") run[last] = { ...run[last], value: run[last].value!.replace(/\s+$/, "") };
}

/** The remark plugin. */
export function remarkEmbeds(this: { data(): object }) {
  const data = this.data() as Record<string, unknown[] | undefined>;
  (data.micromarkExtensions ??= []).push(syntax);
  (data.fromMarkdownExtensions ??= []).push(fromMarkdown);
  return (tree: Node) => lift(tree);
}
