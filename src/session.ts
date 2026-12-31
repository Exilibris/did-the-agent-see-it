import { readFileSync } from "node:fs";
import * as z from "zod";

/** The session format is internal to Claude Code, so only versions that passed `npm run record` count. */
export const TESTED_VERSIONS = ["2.1.358"];
const SYNTHETIC = "<synthetic>";

// The fields we read, and no others: parsing drops the rest, and the recorder uses that to shorten its files.
const Block = z.object({ type: z.string(), text: z.string().optional() })
  .refine((block) => block.type !== "text" || block.text !== undefined, "a text block without text");
const Content = z.union([z.string(), z.array(Block)]);
const Head = z.object({
  type: z.string(), uuid: z.unknown().optional(), operation: z.unknown().optional(), attachment: z.object({ type: z.string() }).optional(),
});
const Other = z.object({ type: z.string() });
const History = Other.extend({ uuid: z.string(), parentUuid: z.string().nullable(), version: z.string() });
const User = History.extend({ isCompactSummary: z.boolean().optional(), message: z.object({ content: Content }) });
const Assistant = History.extend({ message: z.object({ model: z.string() }) });
const Queued = History.extend({ attachment: z.object({ type: z.string(), prompt: Content }) });
const Enqueue = Other.extend({ operation: z.string(), content: z.string() });

/** `ignored` is a kind we know and that never proves anything; `other` is a kind we do not know. */
type Kind = "queue" | "given" | "answer" | "ignored" | "other";
type Parsed = { kind: Kind; texts: string[]; kept: z.infer<typeof Other>; history?: z.infer<typeof History> };
export type Entry = Parsed & { line: number; raw: string };
export type Session = { entries: Entry[]; cut: boolean } | { problem: string };

const textsOf = (content: z.infer<typeof Content>) =>
  typeof content === "string" ? [content] : content.flatMap((block) => (block.type === "text" ? [block.text ?? ""] : []));

/** Sorts one record into its kind. Throws when a field that this kind needs has the wrong shape. */
export function parseRecord(raw: unknown): Parsed {
  const head = Head.parse(raw);
  if (head.type === "user") {
    const kept = User.parse(raw);
    if (kept.isCompactSummary) return { kind: "ignored", texts: [], kept, history: kept };
    return { kind: "given", texts: textsOf(kept.message.content), kept, history: kept };
  }
  if (head.type === "assistant") {
    const kept = Assistant.parse(raw);
    return { kind: kept.message.model === SYNTHETIC ? "ignored" : "answer", texts: [], kept, history: kept };
  }
  if (head.type === "attachment" && head.attachment?.type === "queued_command") {
    const kept = Queued.parse(raw);
    return { kind: "given", texts: textsOf(kept.attachment.prompt), kept, history: kept };
  }
  if (head.type === "queue-operation" && head.operation === "enqueue") {
    const kept = Enqueue.parse(raw);
    return { kind: "queue", texts: [kept.content], kept };
  }
  if (head.uuid === undefined) return { kind: "other", texts: [], kept: Other.parse(raw) };
  const kept = History.parse(raw);
  return { kind: "other", texts: [], kept, history: kept };
}

const isJson = (line: string) => {
  try { JSON.parse(line); return true; } catch { return false; }
};

/** Names the first problem instead of skipping it. Only a last line that is still being written may be left out. */
export function parseSession(text: string): Session {
  const lines = text.split("\n");
  const tail = lines.pop() ?? "";
  const cut = tail !== "" && !isJson(tail);
  if (tail !== "" && !cut) lines.push(tail);
  const entries: Entry[] = [];
  for (const [index, raw] of lines.entries()) {
    const line = index + 1;
    if (!isJson(raw)) return { problem: `line ${line} is not JSON` };
    try {
      entries.push({ ...parseRecord(JSON.parse(raw)), line, raw });
    } catch (error) {
      if (!(error instanceof z.ZodError)) throw error;
      return { problem: `line ${line} has an unexpected shape at "${error.issues[0]?.path.join(".")}"` };
    }
  }
  const history = entries.flatMap((entry) => (entry.history ? [{ line: entry.line, ...entry.history }] : []));
  const untested = history.find((record) => !TESTED_VERSIONS.includes(record.version));
  if (untested) return { problem: `line ${untested.line} comes from the untested version ${untested.version}` };
  const known = new Set(history.map((record) => record.uuid));
  const orphan = history.find((record) => record.parentUuid !== null && !known.has(record.parentUuid));
  if (orphan) return { problem: `the parent of line ${orphan.line} is missing` };
  if (history.length === 0) return { problem: "there is no history record, so the version is not known" };
  return { entries, cut };
}

export function readSession(file: string): Session {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { return { problem: "the session file cannot be opened" }; }
  return parseSession(text);
}
