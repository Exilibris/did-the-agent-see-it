import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import * as z from "zod";

const Message = z.object({ id: z.uuid(), text: z.string(), time: z.iso.datetime() });
export type Message = z.infer<typeof Message>;

/** The text as the agent gets it: the last line carries the id. */
export const stamped = (message: Pick<Message, "id" | "text">) => `${message.text}\n[message-id: ${message.id}]`;

/** Writes the message down first, then returns the text to send. A crash in between leaves a trace, not a gap. */
export function stamp(outboxFile: string, text: string): string {
  const message: Message = { id: randomUUID(), text, time: new Date().toISOString() };
  appendFileSync(outboxFile, `${JSON.stringify(message)}\n`);
  return stamped(message);
}

/** Throws on wrong input. An empty outbox is wrong too: "all seen" about nothing would be a lie. */
export function readOutbox(outboxFile: string): Message[] {
  const lines = readFileSync(outboxFile, "utf8").split("\n").filter((line) => line !== "");
  const messages = lines.map((line, index) => {
    try {
      return Message.parse(JSON.parse(line));
    } catch (error) {
      throw new Error(`outbox line ${index + 1} is not a message`, { cause: error });
    }
  });
  if (messages.length === 0) throw new Error("the outbox is empty");
  if (new Set(messages.map((message) => message.id)).size < messages.length) throw new Error("the outbox repeats an id");
  return messages;
}
