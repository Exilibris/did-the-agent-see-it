import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { check, type Verdict } from "../src/check.ts";
import { readOutbox, stamp, stamped } from "../src/outbox.ts";
import { parseRecord, parseSession } from "../src/session.ts";
import { type Move, startFakeModel, truthOf } from "./fake-model.ts";

type Room = Awaited<ReturnType<typeof enter>>;

/** Runs one story in a throwaway folder: the real `claude`, the scripted model, nothing else. */
async function enter(script: Move[]) {
  const root = mkdtempSync(join(tmpdir(), "record-"));
  const at = (name: string) => join(root, name);
  for (const folder of ["home", "config", "work"]) mkdirSync(at(folder));
  // Tool call N runs until the file busy-N is gone. Deleting the folder ends a call that outlived its agent.
  const model = await startFakeModel(script, (call) => `while test -e busy-${call}; do sleep 0.1; done`);
  const session = randomUUID();
  const children: ChildProcess[] = [];
  const env = {
    PATH: process.env.PATH, HOME: at("home"), CLAUDE_CONFIG_DIR: at("config"), TMPDIR: root,
    ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: "fake-key", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    HTTPS_PROXY: model.url, HTTP_PROXY: model.url, NO_PROXY: "127.0.0.1",
  };
  const raw = () => globSync(join(at("config"), "projects", "*", `${session}.jsonl`)).map((file) => readFileSync(file, "utf8")).join("");

  async function until(what: string, done: () => boolean) {
    for (const start = Date.now(); !done(); await sleep(50)) {
      if (model.problems.length > 0) throw new Error(model.problems.join("; "));
      if (Date.now() - start > 60_000) throw new Error(`waited too long for ${what}`);
    }
  }

  /** Starts `claude` on the session and waits until it has loaded the history. */
  async function open(how: "--session-id" | "--resume") {
    const flags = ["--input-format", "stream-json", "--output-format", "stream-json", "--tools", "Bash", "--allowedTools", "Bash"];
    const child = spawn("claude", ["-p", "--verbose", ...flags, how, session],
      { cwd: at("work"), env, detached: true, stdio: ["pipe", "pipe", "inherit"] });
    children.push(child);
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    const write = (line: object) => child.stdin.write(`${JSON.stringify(line)}\n`);
    write({ type: "control_request", request_id: "ready", request: { subtype: "initialize" } });
    await until("the start of claude", () => output.includes('"control_response"'));
    return {
      /** Sends a message and waits until its text is in the session file. */
      send: async (text: string) => {
        const content = stamp(at("outbox.jsonl"), text);
        write({ type: "user", message: { role: "user", content } });
        await until(`"${text}" in the file`, () => raw().includes(JSON.stringify(content)));
      },
      turnEnd: () => until("the end of the turn", () => output.includes('"type":"result"')),
      kill: async () => { process.kill(-child.pid!, "SIGKILL"); await once(child, "exit"); },
      leave: async () => { child.stdin.end(); await once(child, "exit"); },
    };
  }

  return {
    model, open, raw, at,
    received: (count: number) => until(`request ${count}`, () => model.requests.length >= count),
    answered: (count: number) => until(`answer ${count}`, () => model.requests[count - 1]?.answered === true),
    busy: (call: number) => writeFileSync(at(`work/busy-${call}`), ""),
    finish: (call: number) => rmSync(at(`work/busy-${call}`)),
    close: () => {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid!, "SIGKILL");
      model.stop();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const stories: Record<string, { script: Move[]; expected: Verdict[]; play: (room: Room) => Promise<void> }> = {
  story: {
    script: ["tool", "tool", "text", "hang"],
    expected: ["seen", "seen", "lost", "seen", "unanswered"],
    play: async (room) => {
      room.busy(1);
      room.busy(2);
      const first = await room.open("--session-id");
      await first.send("fix the login page");
      await room.answered(1);
      await first.send("add a test");
      room.finish(1);
      await room.answered(2);
      await first.send("update the changelog");
      await first.kill();
      const second = await room.open("--resume");
      await second.send("bump the version");
      await second.turnEnd();
      await second.send("write the release note");
      await room.received(4);
      await second.kill();
    },
  },
  "no-answer": {
    script: ["hang", "hang"],
    expected: ["unanswered", "unanswered"],
    play: async (room) => {
      for (const [index, text] of ["check the backup", "clean the cache"].entries()) {
        const agent = await room.open(index === 0 ? "--session-id" : "--resume");
        await agent.send(text);
        await room.received(index + 1);
        await agent.kill();
      }
    },
  },
  "two-writers": {
    script: ["text", "hang", "text"],
    expected: ["seen", "unanswered", "seen"],
    play: async (room) => {
      const opener = await room.open("--session-id");
      await opener.send("list the open bugs");
      await opener.turnEnd();
      await opener.leave();
      const [left, right] = [await room.open("--resume"), await room.open("--resume")];
      await left.send("close the oldest bug");
      await room.received(2);
      await right.send("label the newest bug");
      await right.turnEnd();
      await left.kill();
      await right.leave();
    },
  },
};

/** Keeps every line in its place with only the fields that the check reads, and blanks every text that is not ours. */
function shorten(raw: string, ours: string[]): string {
  const keep = (key: string, value: unknown) =>
    ["text", "content", "prompt"].includes(key) && typeof value === "string" && !ours.includes(value) ? "" : value;
  return raw.trimEnd().split("\n").map((line) => `${JSON.stringify(parseRecord(JSON.parse(line)).kept, keep)}\n`).join("");
}

for (const [name, { script, expected, play }] of Object.entries(stories)) {
  const room = await enter(script);
  try {
    await play(room);
    const outbox = readOutbox(room.at("outbox.jsonl"));
    const raw = room.raw();
    const short = shorten(raw, outbox.map(stamped));
    const truth = outbox.map((message) => truthOf(message.id, room.model.requests));
    for (const [what, verdicts] of Object.entries({
      "the story": expected,
      "the raw file": check(outbox, parseSession(raw), true).map((report) => report.verdict),
      "the shortened file": check(outbox, parseSession(short), true).map((report) => report.verdict),
    })) if (verdicts.join() !== truth.join()) throw new Error(`${name}: ${what} says ${verdicts}, the model says ${truth}`);
    const folder = join(import.meta.dirname, "..", "recordings", name);
    mkdirSync(folder, { recursive: true });
    cpSync(room.at("outbox.jsonl"), join(folder, "outbox.jsonl"));
    writeFileSync(join(folder, "session.jsonl"), short);
    writeFileSync(join(folder, "truth.json"), `${JSON.stringify(room.model.requests, null, 2)}\n`);
    console.log(`${name}: ${truth.join(", ")}`);
  } finally {
    room.close();
  }
}
