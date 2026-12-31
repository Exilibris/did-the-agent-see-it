# Did the agent see it?

You send a message to a busy coding agent. The send succeeds, the agent keeps working, and the task is never done: the message sat in a queue when the process died. "Sent" was taken for "read".

**What this example proves: a message to a Claude Code session is seen only when a real model answer stands below it in the session's own history. Its text in the file, or a later answer, proves nothing.** The rule is tested against what the model really received, not against our reading of the file.

```mermaid
flowchart LR
  sender["sender"] -->|"1. write down"| outbox[("outbox<br/>id, text, time")]
  sender -->|"2. send, any channel"| agent["agent session"]
  agent -->|"writes"| file[("session file")]
  outbox --> check["check"]
  file --> check
  check -->|"seen, waiting, lost,<br/>unanswered, unknown"| you["you"]
```

The check only reads, so it cannot send anything again.

## Run it

You need Node 22.18 or newer. No API key, no account, no `claude`.

```bash
npm ci
npm run demo
```

```
Five messages to one agent. It was killed twice and restarted once.

Message                                        Sent  Seen  Verdict     Why
1 fix the login page                           yes   yes   seen        a model answer stands below it; seen is not done
2 add a test, sent while a tool ran            yes   yes   seen        a model answer stands below it; seen is not done
3 update the changelog, sent while a tool ran  yes   no    lost        the model never had it; last trace: the queue, line 26
4 bump the version, sent after the restart     yes   yes   seen        a model answer stands below it; seen is not done
5 write the release note                       yes   no    unanswered  the model may have it; ask the agent before sending again

Text found in the file: 5 of 5. Seen: 3 of 5.
```

Message 4 shows why nobody notices message 3: the agent looks healthy. Then the demo reads the same file with an untested version number, and all five messages are `unknown`.

The same claims as tests: `npm test`. Types: `npm run typecheck`.

## Use it

Stamp every message, then send the returned text through any channel you like:

```ts
import { stamp } from "./src/outbox.ts";

const text = stamp("outbox.jsonl", "update the changelog"); // written down first, then returned
```

The agent gets your text with one more line, `[message-id: <random uuid>]`. Later, compare the outbox with the session file. Claude Code keeps it at `~/.claude/projects/<project>/<session-id>.jsonl`.

```bash
npm run check -- outbox.jsonl session.jsonl          # the agent may still be running
npm run check -- outbox.jsonl session.jsonl --ended  # you know that no process uses this session any more
```

| Verdict | When | What to do |
|---|---|---|
| `seen` | a real answer stands below the message | nothing; seen is not done |
| `waiting` | not seen, and you did not say `--ended` | check again later |
| `lost` | ended, and the message never entered the history | the model never had it; the report names the last trace |
| `unanswered` | ended, in the history, no real answer below | the model may have it, so ask the agent before you send again |
| `unknown` | the file does not allow an answer | read the printed reason |

The command exits with 0 when all messages are seen, 1 when one is not, and 2 for wrong input or any `unknown`.

## The rules

All tests are in `test/check.test.ts`.

| Rule | Where | Test |
|---|---|---|
| **The id makes the message.** Two equal texts stay two messages, and the outbox line is written before you get the text to send. | `stamp` in `src/outbox.ts` | A8 |
| **Given** means that the whole text, with the id, is in a user record or in a message handed over in the middle of a turn. The queue is not the model. A tool result, an answer or a summary with the id is not the message. | `parseRecord` in `src/session.ts` | A1, A4 |
| **Seen** means that the message is on the way from a real answer up to the root, parent by parent. | `answeredRecords` in `src/check.ts` | A1, A3 |
| **An answer that the program wrote itself does not count.** After a restart Claude Code adds one, with the model `<synthetic>` and without an error mark. | `parseRecord` in `src/session.ts` | A2 |
| **Only you can say that the session has ended.** The file cannot, so nothing is `lost` without `--ended`. | `judge` in `src/check.ts` | A7 |
| **What we cannot read is `unknown`, never `seen` and never `lost`.** | `parseSession` in `src/session.ts`, `judge` in `src/check.ts` | A5, A6 |

All messages are `unknown` when the file cannot be opened, a line is not JSON, a needed field has the wrong shape, a parent is missing, a record comes from an untested version, or no record names a version. One message is `unknown` when its id stands beside a changed text, or only in a kind of record we do not know. A cut last line is normal while the agent writes, so it is skipped. With `--ended` it turns `lost` into `unknown`, because the message could be in it.

## Where the recordings come from

`npm run record` starts the real `claude` against a scripted model on `127.0.0.1` (`record/fake-model.ts`), with a fake key and an empty config folder. It costs nothing. The scripted model writes down which message ids each request contained and which requests it answered in full. That is `truth.json`.

| Recording | Story |
|---|---|
| `story` | five messages, one kill in the middle of a tool call, one kill in the middle of a request |
| `no-answer` | a request is killed, the session is resumed, the next request is killed too |
| `two-writers` | two processes resume one session; one message gets no answer, another one gets its answer later in the same file |

The recorder keeps every line in its place, but only the fields that the check reads. It writes a recording only if the full file and the shortened file both give the verdicts that follow from the truth.

After an update of Claude Code, every verdict is `unknown`. Add the new version to `TESTED_VERSIONS` in `src/session.ts` and run `npm run record`. If it ends with an error, take the version out again.

## Decisions and what they cost

- **We read a format that is not a public contract.** The [documentation](https://code.claude.com/docs/en/sessions) says that it is internal and changes between versions. So only tested versions count; today that is 2.1.358. Cost: after an update everything is `unknown` until you record again.
- **An answer is the proof, not the prompt record.** The record is written before the request leaves. Cost: a request that arrived but failed counts as not seen.
- **We follow parents, not the order of lines.** With two writers, a real answer came later in the file, but its request did not contain the earlier message. Cost: the whole file is read.
- **We do not ask the agent to confirm.** That needs its cooperation, and a forgotten confirmation looks like a lost message. Cost: we need the session file.
- **`unanswered` is not `lost`.** After a resume the old message usually goes to the model again, so a second send could do the work twice. Cost: a person decides.
- **No loop and no rate limit.** There is no network interface. One check reads two local files once.

## Limits

- Seen means that the model answered with the message in its history. It does not mean understood, accepted or done.
- A wrong `--ended` gives a wrong `lost`. A channel with its own store may still deliver later.
- `unanswered` can become `seen` after a resume. Check again.
- Whoever can write the session file can fake it.
- The answers in the recordings come from a script. They show the program's behaviour, not a model's.
- Recorded on Linux without the interactive terminal. Messages between sessions, hooks, subagents and macOS were not tried.
- A channel that changes the text, for example by cutting spaces at its start, gives `unknown`.

Left out on purpose: sending, sending again, watching in a loop, subagent files and the formats of other agents.

## Similar projects

Checking the session file is not new. As of 2026-12-31, from public pages only; I ran none of this code.

- [Claude Code, issue 100003](https://github.com/anthropics/claude-code/issues/100003) reports the same loss: a queued message is gone after a resume, and only its queue record is left.
- [legion, pull request 15196](https://github.com/cybermonklabs/legion/pull/15196) is the closest. It waits for the message's row in the session file and delivers again if none appears. The row is the proof; we ask for an answer below it.
- [sidebots, pull request 135](https://github.com/rithwikshetty/sidebots/pull/135) reads the live output of a Claude Code process that it started. It marks a message as read when the program hands it to the model; before, it waited for the reply that names the message. We read the file, also after the process is gone.
- [conch, pull request 506](https://github.com/stupart/conch/pull/506) confirms a send when a prompt in the session file starts with the sent words.
- [tmux-agent-comms](https://github.com/law-strange/tmux-agent-comms) checks that the text left the input box, and says that this does not prove reading.
- [oxtail](https://github.com/d4j3y2k/oxtail) answers `delivered`, `pending` or `unknown` from its own record of messages.
- [MCP Agent Mail](https://github.com/Dicklesworthstone/mcp_agent_mail) is a full mail system in which the receiving agent confirms by a tool call. Its authors now continue it [in Rust](https://github.com/Dicklesworthstone/mcp_agent_mail_rust).

I found no project that asks for a model answer below the message in the session file and tests that against what the model received.

## License

MIT
