import { type Message, stamped } from "./outbox.ts";
import type { Entry, Session } from "./session.ts";

export type Verdict = "seen" | "waiting" | "lost" | "unanswered" | "unknown";
export type Report = { message: Message; verdict: Verdict; reason: string };

const holdsText = (message: Message) => (entry: Entry) => entry.texts.some((text) => text.includes(stamped(message)));

/** From every real answer up to the root: everything on such a path was in front of the model when it answered. */
function answeredRecords(entries: Entry[]): Set<string> {
  const parents = new Map(entries.flatMap(({ history }) => (history ? [[history.uuid, history.parentUuid]] : [])));
  const answered = new Set<string>();
  for (const { kind, history } of entries) {
    if (kind !== "answer") continue;
    let uuid: string | null | undefined = history?.uuid;
    while (uuid && !answered.has(uuid)) {
      answered.add(uuid);
      uuid = parents.get(uuid);
    }
  }
  return answered;
}

function judge(message: Message, entries: Entry[], answered: Set<string>, cut: boolean, ended: boolean): Omit<Report, "message"> {
  const intact = entries.filter(holdsText(message));
  const given = intact.filter((entry) => entry.kind === "given");
  if (given.some((entry) => entry.history && answered.has(entry.history.uuid)))
    return { verdict: "seen", reason: "a model answer stands below it; seen is not done" };

  // The id without the exact text, or in a place we cannot read, is a trace that we must not explain away.
  if (given.length === 0) {
    const changed = entries.find((entry) => !intact.includes(entry) && entry.texts.some((text) => text.includes(message.id)));
    if (changed) return { verdict: "unknown", reason: `line ${changed.line} has its id, but another text` };
    const strange = entries.find((entry) => entry.kind === "other" && entry.raw.includes(message.id));
    if (strange && intact.length === 0)
      return { verdict: "unknown", reason: `its id is only in line ${strange.line}, a kind of record we do not know` };
  }

  if (!ended) return { verdict: "waiting", reason: "no answer below it yet; check again later" };
  if (given.length > 0)
    return { verdict: "unanswered", reason: "the model may have it; ask the agent before sending again" };
  if (cut) return { verdict: "unknown", reason: "the last line of the file is cut, and the message could be in it" };
  const queued = intact.at(-1);
  const trace = queued ? `the queue, line ${queued.line}` : "none, not even in the queue";
  return { verdict: "lost", reason: `the model never had it; last trace: ${trace}` };
}

/** `ended` is the caller's word that no process writes this session any more; the file cannot tell. */
export function check(messages: Message[], session: Session, ended: boolean): Report[] {
  if ("problem" in session)
    return messages.map((message) => ({ message, verdict: "unknown", reason: session.problem }));
  const answered = answeredRecords(session.entries);
  return messages.map((message) => ({ message, ...judge(message, session.entries, answered, session.cut, ended) }));
}

/** 0: all seen. 1: at least one is not. 2: at least one cannot be judged. */
export const exitCode = (reports: Report[]) =>
  reports.some((report) => report.verdict === "unknown") ? 2 : reports.every((report) => report.verdict === "seen") ? 0 : 1;
