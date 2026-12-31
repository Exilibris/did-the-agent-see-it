import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type ModelRequest, truthOf } from "../record/fake-model.ts";
import { check } from "../src/check.ts";
import { type Message, readOutbox, stamp, stamped } from "../src/outbox.ts";
import { parseSession, readSession, TESTED_VERSIONS } from "../src/session.ts";

const root = join(import.meta.dirname, "..");
const temporary = mkdtempSync(join(tmpdir(), "did-the-agent-see-it-"));
after(() => rmSync(temporary, { recursive: true, force: true }));

const recording = (name: string) => {
  const folder = join(root, "recordings", name);
  const requests: ModelRequest[] = JSON.parse(readFileSync(join(folder, "truth.json"), "utf8"));
  const messages = readOutbox(join(folder, "outbox.jsonl"));
  return { requests, messages, session: join(folder, "session.jsonl"), text: readFileSync(join(folder, "session.jsonl"), "utf8") };
};
const story = recording("story");
const [first, , third, , fifth] = story.messages as [Message, Message, Message, Message, Message];
const STORY = ["seen", "seen", "lost", "seen", "unanswered"];
const ALL_UNKNOWN = STORY.map(() => "unknown");

const verdicts = (text: string, messages = story.messages, ended = true) =>
  check(messages, parseSession(text), ended).map((report) => report.verdict);
const newMessage = (text: string): Message => ({ id: randomUUID(), text, time: new Date().toISOString() });

// Invented records in the shape of the recorded ones.
const lines = (...records: object[]) => records.map((record) => `${JSON.stringify(record)}\n`).join("");
const history = (uuid: string, parentUuid: string | null) => ({ uuid, parentUuid, version: TESTED_VERSIONS[0] });
const user = (uuid: string, parent: string | null, content: unknown, more: object = {}) =>
  ({ type: "user", ...history(uuid, parent), message: { content }, ...more });
const answer = (uuid: string, parent: string, model = "claude-test") =>
  ({ type: "assistant", ...history(uuid, parent), message: { model, content: [{ type: "text", text: "Done." }] } });
const queued = (content: unknown) => ({ type: "queue-operation", operation: "enqueue", content });

for (const name of ["story", "no-answer", "two-writers"]) {
  test(`A1: ${name} gives exactly what the model received and answered`, () => {
    const { messages, requests, text } = recording(name);
    assert.deepEqual(verdicts(text, messages), messages.map((message) => truthOf(message.id, requests)));
  });
}

test("A1: the story holds every kind of end, one message was handed over in the middle of a turn", () => {
  assert.deepEqual(verdicts(story.text), STORY);
  assert.match(story.text, /"queued_command"/);
});

test("A2: an answer that the program wrote itself proves nothing", () => {
  const { messages, text } = recording("no-answer");
  assert.match(text, /"<synthetic>"/);
  assert.equal(verdicts(text, messages)[0], "unanswered");
});

test("A3: a later answer on another branch proves nothing", () => {
  const { messages, text } = recording("two-writers");
  assert.deepEqual(verdicts(text, messages), ["seen", "unanswered", "seen"]);
  assert.ok(text.lastIndexOf('"assistant"') > text.lastIndexOf(messages[1]!.id), "a real answer comes later in the file");
});

test("A4: reading the id in a tool result, a summary or an answer is not getting the message", () => {
  const copy = stamped(third);
  const places = {
    toolResult: user("r1", null, [{ type: "tool_result", content: copy }], { toolUseResult: { stdout: copy } }),
    toolResultInBlocks: user("r1", null, [{ type: "tool_result", content: [{ type: "text", text: copy }] }]),
    summary: user("r1", null, copy, { isCompactSummary: true }),
    summaryWithOtherWords: user("r1", null, `The user wrote ${third.id}.`, { isCompactSummary: true }),
    answer: { ...answer("r1", null!), message: { model: "claude-test", content: [{ type: "text", text: copy }] } },
  };
  for (const [place, record] of Object.entries(places))
    assert.deepEqual(verdicts(story.text + lines(record, answer("r2", "r1"))), STORY, place);
});

test("A5: one untested version, broken line, missing parent or changed field makes everything unknown", () => {
  const last = story.text.split("\n").length;
  const bad: Record<string, string> = {
    version: lines({ ...answer("x", null!), version: "0.0.1" }),
    noVersion: lines({ ...answer("x", null!), version: undefined }),
    otherKindVersion: lines({ type: "system", ...history("x", null), version: "3.0.0" }),
    brokenLine: `{"type":"user","uu\n`,
    emptyLine: "\n",
    notARecord: "[]\n",
    parent: lines(answer("x", "nobody")),
    noParentField: lines({ ...answer("x", null!), parentUuid: undefined }),
    uuid: lines({ ...answer("x", null!), uuid: undefined }),
    model: lines({ ...answer("x", null!), message: {} }),
    content: lines(user("x", null, { text: "hello" })),
    textBlock: lines(user("x", null, [{ type: "text", value: "hello" }])),
    summaryFlag: lines(user("x", null, "hello", { isCompactSummary: "yes" })),
    prompt: lines({ type: "attachment", ...history("x", null), attachment: { type: "queued_command", text: "hello" } }),
    queue: lines(queued(undefined)),
  };
  for (const [what, line] of Object.entries(bad)) {
    // Whole lines follow, so that a broken one is not taken for the end of a file that is still being written.
    const reports = check(story.messages, parseSession(story.text + line + lines(user("z", null, "later"))), true);
    assert.deepEqual(reports.map((report) => report.verdict), ALL_UNKNOWN, what);
    assert.match(reports[0]!.reason, new RegExp(`line ${last}\\b`), what);
  }
});

test("A5: a file that cannot be opened, or that names no version, makes everything unknown", () => {
  const reports = check(story.messages, readSession(join(temporary, "missing.jsonl")), true);
  assert.deepEqual(reports.map((report) => report.verdict), ALL_UNKNOWN);
  assert.deepEqual(verdicts(""), ALL_UNKNOWN);
  assert.deepEqual(verdicts(lines(queued(stamped(first)))), ALL_UNKNOWN);
});

test("A6: a changed text makes that message unknown, given or queued", () => {
  const given = story.text.replaceAll(JSON.stringify(stamped(fifth)), JSON.stringify(stamped({ ...fifth, text: "write it" })));
  assert.deepEqual(verdicts(given), STORY.with(4, "unknown"));
  const onlyQueued = story.text.replaceAll(JSON.stringify(stamped(third)), JSON.stringify(stamped({ ...third, text: "update" })));
  assert.deepEqual(verdicts(onlyQueued), STORY.with(2, "unknown"));
});

test("A6: an id that is only in an unknown kind of record makes that message unknown", () => {
  const message = newMessage("call the printer");
  const strange = { type: "mailbox", body: stamped(message) };
  const attachment = { type: "attachment", ...history("x", null), attachment: { type: "mailbox", body: stamped(message) } };
  for (const record of [strange, attachment])
    assert.deepEqual(verdicts(story.text + lines(record), [...story.messages, message]), [...STORY, "unknown"]);
});

test("A6: a cut last line turns lost into unknown, and only with --ended", () => {
  const cut = `${story.text}{"type":"user","uuid":"x","mess`;
  assert.deepEqual(verdicts(cut), STORY.with(2, "unknown"));
  assert.deepEqual(verdicts(cut, story.messages, false), ["seen", "seen", "waiting", "seen", "waiting"]);
  assert.deepEqual(verdicts(story.text.trimEnd()), STORY, "a whole last line without a line break is not cut");
});

test("A7: nothing is lost until the caller says that the session has ended", () => {
  assert.deepEqual(verdicts(story.text, story.messages, false), ["seen", "seen", "waiting", "seen", "waiting"]);
});

test("A7: lost names the queue and its line, or says that there is no trace", () => {
  const line = story.text.split("\n").findIndex((text) => text.includes(third.id)) + 1;
  const reports = check([third, newMessage("never sent")], parseSession(story.text), true);
  assert.deepEqual(reports.map((report) => report.verdict), ["lost", "lost"]);
  assert.match(reports[0]!.reason, new RegExp(`the queue, line ${line}$`));
  assert.match(reports[1]!.reason, /last trace: none/);
});

test("A8: two equal texts get two ids, and one can be seen while the other is lost", () => {
  const outbox = join(temporary, "equal.jsonl");
  const text = 'say "hi"\n\tto C:\\everyone';
  const sent = [stamp(outbox, text), stamp(outbox, text)];
  const messages = readOutbox(outbox);
  assert.notEqual(messages[0]!.id, messages[1]!.id);
  assert.deepEqual(messages.map(stamped), sent);
  assert.match(sent[0]!, /\n\[message-id: [0-9a-f-]{36}\]$/);
  const session = lines(queued(sent[0]), user("u1", null, sent[0]), queued(sent[1]), answer("a1", "u1"));
  assert.deepEqual(verdicts(session, messages), ["seen", "lost"]);
  const joined = lines(user("u1", null, [{ type: "text", text: sent.join("\n") }]), answer("a1", "u1"));
  assert.deepEqual(verdicts(joined, messages), ["seen", "seen"], "one record can hold several messages");
});

test("A8: without an outbox line there is no text to send", () => {
  assert.throws(() => stamp(join(temporary, "no-folder", "outbox.jsonl"), "hello"));
});

test("A8: the command exits 0 when all are seen, 1 when one is not, 2 when it cannot say", () => {
  const file = (name: string, content: string) => {
    writeFileSync(join(temporary, name), content);
    return join(temporary, name);
  };
  const run = (...args: string[]) => spawnSync(process.execPath, [join(root, "src/cli.ts"), ...args], { encoding: "utf8" });
  const outbox = join(root, "recordings/story/outbox.jsonl");
  const one = file("one.jsonl", lines(first));
  assert.equal(run(one, story.session, "--ended").status, 0);
  const ended = run(outbox, story.session, "--ended");
  assert.equal(ended.status, 1);
  assert.deepEqual(ended.stdout.trimEnd().split("\n").map((line) => line.split(" ")[0]), STORY);
  assert.match(run(outbox, story.session).stdout, /^waiting /m);
  const oneUnknown = file("cut.jsonl", `${story.text}{"type":`);
  const wrong = [[outbox, oneUnknown, "--ended"], [outbox, "missing.jsonl"], ["missing.jsonl", story.session], [outbox],
    [outbox, story.session, "--end"], [outbox, story.session, "more"], [file("empty.jsonl", ""), story.session],
    [file("twice.jsonl", lines(first, first)), story.session], [story.session, outbox]];
  for (const args of wrong) assert.equal(run(...args).status, 2, args.join(" "));
});

test("A9: the demo prints its story and exits 0", () => {
  const demo = spawnSync(process.execPath, [join(root, "demo/demo.ts")], { encoding: "utf8" });
  assert.equal(demo.status, 0);
  assert.match(demo.stdout, /Text found in the file: 5 of 5\. Seen: 3 of 5\./);
  assert.equal(demo.stdout.match(/^\d unknown /gm)?.length, 5);
});
