import type { Content } from "./api";

type Media = Extract<Content, { type: "image" | "audio" }>;

export const isMedia = (c: Content): c is Media => c.type === "image" || c.type === "audio";

/** An image or audio part from its base64 data. */
export function MediaView({ c }: { c: Media }) {
  const src = `data:${c.mime_type};base64,${c.data}`;
  return c.type === "image" ? <img className="msg-img" src={src} /> : <audio controls src={src} />;
}

/** The audio parts of a tool result, playable under its tool block. */
export function ResultAudio({ content }: { content?: Content[] }) {
  return <>{content?.filter((c) => c.type === "audio").map((c, i) => <MediaView key={i} c={c} />)}</>;
}
