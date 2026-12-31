import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import * as z from "zod";
import type { Verdict } from "../src/check.ts";

/** What the scripted model does with a request: answer, answer with a tool call, or never answer. */
export type Move = "text" | "tool" | "hang";
/** The ground truth: which messages were in a request, and whether that request got a full answer. */
export type ModelRequest = { ids: string[]; answered: boolean };

/** The verdict that follows from what the model received, without a look at the session file. */
export const truthOf = (id: string, requests: ModelRequest[]): Verdict => {
  const having = requests.filter((request) => request.ids.includes(id));
  return having.some((request) => request.answered) ? "seen" : having.length > 0 ? "unanswered" : "lost";
};

const Body = z.object({ model: z.string(), messages: z.array(z.unknown()) });

/** A model on 127.0.0.1 that follows a script. It is the only far end that the recorder has. */
export async function startFakeModel(script: Move[], toolCommand: (call: number) => string) {
  const requests: ModelRequest[] = [];
  const problems: string[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const move = script[requests.length];
    if (request.method !== "POST" || !request.url?.startsWith("/v1/messages?") || move === undefined) {
      problems.push(`unexpected request: ${request.method} ${request.url}`);
      return void response.writeHead(500).end();
    }
    const { model, messages } = Body.parse(JSON.parse(body));
    const ids = new Set(Array.from(JSON.stringify(messages).matchAll(/\[message-id: ([\w-]+)\]/g), (match) => match[1] ?? ""));
    const entry: ModelRequest = { ids: [...ids], answered: false };
    const call = requests.push(entry);
    if (move === "hang") return;

    const [block, delta] = move === "text"
      ? [{ type: "text", text: "" }, { type: "text_delta", text: "Done." }]
      : [{ type: "tool_use", id: `toolu_${call}`, name: "Bash", input: {} },
        { type: "input_json_delta", partial_json: JSON.stringify({ command: toolCommand(call) }) }];
    const usage = { input_tokens: 1, output_tokens: 1 };
    const message = { id: `msg_${call}`, type: "message", role: "assistant", model, content: [], stop_reason: null, usage };
    const events = [
      { type: "message_start", message },
      { type: "content_block_start", index: 0, content_block: block },
      { type: "content_block_delta", index: 0, delta },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: move === "text" ? "end_turn" : "tool_use" }, usage },
      { type: "message_stop" },
    ];
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      () => { entry.answered = true; });
  });
  // The recorder names this server as the proxy too, so a call to any other host ends here and spoils the recording.
  server.on("connect", (request, socket) => { problems.push(`call to ${request.url}`); socket.destroy(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, requests, problems, stop: () => { server.closeAllConnections(); server.close(); } };
}
