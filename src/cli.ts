import { parseArgs } from "node:util";
import { check, exitCode, type Report } from "./check.ts";
import { type Message, readOutbox } from "./outbox.ts";
import { readSession } from "./session.ts";

const USAGE = "usage: npm run check -- <outbox.jsonl> <session.jsonl> [--ended]";

function wrongInput(reason: string): never {
  console.error(`${reason}\n${USAGE}`);
  process.exit(2);
}

function readArguments() {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: { ended: { type: "boolean", default: false } } });
    return { ended: values.ended, files: positionals };
  } catch (error) {
    return wrongInput((error as Error).message);
  }
}

function readMessages(file: string): Message[] {
  try {
    return readOutbox(file);
  } catch (error) {
    return wrongInput((error as Error).message);
  }
}

/** One line per message: a text with line breaks must not look like two messages. */
const show = ({ message, verdict, reason }: Report) =>
  `${verdict.padEnd(10)}  ${message.id.slice(0, 8)}  ${message.text.replace(/\p{Cc}+/gu, " ").slice(0, 40)}  (${reason})`;

const { ended, files: [outboxFile, sessionFile, ...extra] } = readArguments();
if (!outboxFile || !sessionFile || extra.length > 0) wrongInput("two files are needed");
const reports = check(readMessages(outboxFile), readSession(sessionFile), ended);
for (const report of reports) console.log(show(report));
process.exitCode = exitCode(reports);
