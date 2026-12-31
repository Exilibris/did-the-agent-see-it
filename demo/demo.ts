import { readFileSync } from "node:fs";
import { join } from "node:path";
import { check, type Verdict } from "../src/check.ts";
import { readOutbox, stamped } from "../src/outbox.ts";
import { parseSession } from "../src/session.ts";

const EXPECTED: [string, Verdict][] = [
  ["fix the login page", "seen"],
  ["add a test, sent while a tool ran", "seen"],
  ["update the changelog, sent while a tool ran", "lost"],
  ["bump the version, sent after the restart", "seen"],
  ["write the release note", "unanswered"],
];

const story = join(import.meta.dirname, "..", "recordings", "story");
const messages = readOutbox(join(story, "outbox.jsonl"));
const text = readFileSync(join(story, "session.jsonl"), "utf8");
const reports = check(messages, parseSession(text), true);

console.log("Five messages to one agent. It was killed twice and restarted once.\n");
const row = (cells: string[]) => console.log(cells.map((cell, index) => cell.padEnd([47, 6, 6, 12][index] ?? 0)).join("").trimEnd());
row(["Message", "Sent", "Seen", "Verdict", "Why"]);
for (const [index, { verdict, reason }] of reports.entries())
  row([`${index + 1} ${EXPECTED[index]?.[0]}`, "yes", verdict === "seen" ? "yes" : "no", verdict, reason]);

const found = messages.filter((message) => text.includes(JSON.stringify(stamped(message)))).length;
const seen = reports.filter((report) => report.verdict === "seen").length;
console.log(`\nText found in the file: ${found} of ${messages.length}. Seen: ${seen} of ${messages.length}.`);

const untested = check(messages, parseSession(text.replaceAll(/"version":"[^"]*"/g, '"version":"0.0.0"')), true);
console.log("\nThe same file from a version of Claude Code that was never tested:");
for (const [index, { verdict, reason }] of untested.entries()) console.log(`${index + 1} ${verdict}  ${reason}`);

const asPlanned = reports.map((report) => report.verdict).join() === EXPECTED.map(([, verdict]) => verdict).join()
  && found === 5 && untested.every((report) => report.verdict === "unknown");
if (!asPlanned) console.error("\nThis is not the result that the recording should give.");
process.exitCode = asPlanned ? 0 : 1;
