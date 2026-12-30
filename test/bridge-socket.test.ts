// The real bridge/src/main.ts and the real Socket Mode client, against a local fake of Slack's WebSocket.
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

const posts = vi.hoisted(() => [] as Array<{ thread_ts: string; text: string }>);

// The bridge's own Web API calls. The Socket Mode client has its own copy, which calls fetch.
vi.mock("@slack/web-api", () => ({
  WebClient: class {
    token: string;
    constructor(token: string) {
      this.token = token;
    }
    auth = { test: async () => ({ user: "ops", user_id: this.token === "agent" ? "UAGENT" : "USERVER" }) };
    reactions = { add: async () => ({}) };
    chat = { postMessage: async (post: { thread_ts: string; text: string }) => posts.push(post) };
  },
}));

const dir = mkdtempSync(join(tmpdir(), "bridge-"));
const sockets: Duplex[] = [];
const acks: Array<{ on: number; id: string }> = [];
let server: Server;

/** One unmasked text frame, up to 64 KB. */
function send(socket: Duplex | undefined, message: unknown): void {
  const body = Buffer.from(JSON.stringify(message));
  socket?.write(Buffer.concat([Buffer.from([0x81, 126, body.length >> 8, body.length & 255]), body]));
}

const mention = (id: string, ts: string) => ({
  type: "events_api",
  envelope_id: id,
  payload: { event: { type: "app_mention", user: "USERVER", text: "<@UAGENT> hi", channel: "C1", ts } },
});

beforeAll(async () => {
  server = createServer().on("upgrade", (req, socket: Duplex) => {
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const on = sockets.push(socket) - 1;
    socket.on("error", () => undefined);
    // The client masks each frame and sends none over 125 bytes here. A chunk can hold a part of a frame, or a ping and an ack.
    let bytes = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      bytes = Buffer.concat([bytes, chunk]);
      for (;;) {
        const end = 6 + ((bytes[1] ?? 0) & 127);
        if (bytes.length < end) return;
        const [opcode, mask, body] = [(bytes[0] ?? 0) & 15, bytes.subarray(2, 6), bytes.subarray(6, end)];
        bytes = bytes.subarray(end);
        if (opcode !== 1) continue;
        const text = Buffer.from(body.map((byte, i) => byte ^ (mask[i % 4] ?? 0))).toString();
        acks.push({ on, id: (JSON.parse(text) as { envelope_id: string }).envelope_id });
      }
    });
    send(socket, { type: "hello" });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubGlobal("fetch", async () => Response.json({ ok: true, url }));

  writeFileSync(join(dir, "claude"), `#!/bin/sh\ncat >/dev/null\necho '{"result":"done","session_id":"s1"}'\n`);
  chmodSync(join(dir, "claude"), 0o755);
  const env = { ENV_FILE: join(dir, "none"), DATA_DIR: dir, AGENT_DIR: dir, RUN_AS: "", RUNNER: "", PATH: `${dir}:${process.env.PATH}` };
  const slack = { AGENT_SLACK_BOT_TOKEN: "agent", AGENT_SLACK_APP_TOKEN: "app", SLACK_POST_TOKEN: "server", SLACK_CHANNEL: "C1" };
  for (const [name, value] of Object.entries({ ...env, ...slack })) vi.stubEnv(name, value);
  await import("../bridge/src/main.ts");
}, 30_000);

afterAll(() => {
  for (const socket of sockets) socket.destroy();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

it("acks a tag, replies in its thread, and moves to a new connection when Slack asks", async () => {
  send(sockets[0], mention("e1", "10.0"));
  await vi.waitFor(() => expect(posts).toMatchObject([{ thread_ts: "10.0", text: "done" }]), 10_000);
  expect(acks).toEqual([{ on: 0, id: "e1" }]);

  send(sockets[0], { type: "disconnect", reason: "warning" });
  await vi.waitFor(() => expect(sockets).toHaveLength(2), 10_000);
  send(sockets[1], mention("e2", "11.0"));
  await vi.waitFor(() => expect(posts).toHaveLength(2), 10_000);
  expect(acks[1]).toEqual({ on: 1, id: "e2" });
}, 40_000);
