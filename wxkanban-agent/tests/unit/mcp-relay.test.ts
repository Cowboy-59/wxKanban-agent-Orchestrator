// [SCOPE 148 / T017] BEGIN — the Autopilot Worker MCP relay (SPEC-148 FR-016)
/**
 * A Worker's session fixes its MCP address and header when it starts, and every token renewal
 * revokes the token before it. The relay is what lets an Autopilot run outlive a token: the
 * Worker holds a run secret, the relay holds the live token. These tests stand a real HTTP
 * server in for the MCP, with the real server's rule (a mint revokes the token before it), and
 * end with the real MCP client talking through the relay across a rotation.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "http";
import type { AddressInfo } from "net";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { McpTokenHolder } from "../../apps/remote-bridge/src/mcp-token";
import {
  RELAY_MAX_BODY_BYTES,
  startMcpRelay,
  workerMcpSource,
  type McpRelay,
} from "../../apps/remote-bridge/src/mcp-relay";

const HOUR = 60 * 60 * 1000;
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!().catch(() => undefined);
});

interface Seen {
  method: string;
  url: string;
  auth: string;
  body: string;
  headers: IncomingMessage["headers"];
}

/**
 * A stand-in MCP: it accepts only the tokens in `live`, and records every call that reaches it.
 * `answer` handles an accepted call; the default returns a small JSON body.
 */
async function fakeMcp(
  answer: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void> = (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  },
) {
  const seen: Seen[] = [];
  const live = new Set<string>(["tok-0"]);
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      const body = Buffer.concat(parts).toString("utf8");
      const auth = String(req.headers.authorization ?? "");
      seen.push({ method: req.method ?? "", url: req.url ?? "", auth, body, headers: req.headers });
      if (!live.has(auth.replace(/^Bearer /, ""))) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "token revoked" }));
        return;
      }
      void answer(req, res, body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(
    () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  );
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, live };
}

/** A real holder whose renewals mint tok-1, tok-2, … and, like the server, revoke the one before. */
function holder(live: Set<string>, opts: { expiresInMs?: number; fail?: boolean } = {}) {
  let mints = 0;
  const tokens = new McpTokenHolder({
    initial: { token: "tok-0", expiresAt: new Date(Date.now() + (opts.expiresInMs ?? 12 * HOUR)).toISOString() },
    renew: async () => {
      if (opts.fail) throw new Error("project agent room refused (403): remote_not_allowed");
      mints += 1;
      live.clear();
      live.add(`tok-${mints}`);
      return { token: `tok-${mints}`, expiresAt: new Date(Date.now() + 12 * HOUR).toISOString() };
    },
    onRenewFailed: () => undefined,
  });
  return { tokens, mints: () => mints };
}

async function relayFor(upstream: string, tokens: McpTokenHolder): Promise<McpRelay> {
  const relay = await startMcpRelay({ upstream, tokens });
  closers.push(() => relay.close());
  return relay;
}

const call = (relay: McpRelay, path = "/mcp", init: RequestInit = {}, secret = relay.secret) =>
  fetch(`${relay.url}${path}`, {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, ...(init.headers ?? {}) },
  });

describe("workerMcpSource (SPEC-148 FR-016)", () => {
  const agent = { mcpUrl: "https://mcp.test", mcpToken: "tok" };

  it("gives a Worker the relay's address and the run secret, never the bound token", () => {
    const source = workerMcpSource(agent, { url: "http://127.0.0.1:4100", secret: "run-secret" });
    expect(source).toEqual({ mcpUrl: "http://127.0.0.1:4100", mcpToken: "run-secret" });
    expect(JSON.stringify(source)).not.toContain("tok\"");
  });

  it("falls back to the connect token when there is no relay", () => {
    expect(workerMcpSource(agent)).toEqual(agent);
  });
});

describe("the Autopilot Worker MCP relay (SPEC-148 FR-016)", () => {
  it("listens on 127.0.0.1 only, at a port the system picked, with a fresh secret per run", async () => {
    const mcp = await fakeMcp();
    const a = await relayFor(mcp.url, holder(mcp.live).tokens);
    const b = await relayFor(mcp.url, holder(mcp.live).tokens);
    expect(a.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(a.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(b.secret).not.toBe(a.secret);
    expect(b.url).not.toBe(a.url);
  });

  it("refuses a call without the run secret, and nothing reaches the MCP", async () => {
    const mcp = await fakeMcp();
    const relay = await relayFor(mcp.url, holder(mcp.live).tokens);
    const none = await fetch(`${relay.url}/mcp`, { method: "POST", body: "{}" });
    const wrong = await call(relay, "/mcp", {}, "0".repeat(64));
    const boundToken = await call(relay, "/mcp", {}, "tok-0"); // the real token is not a way in either
    expect([none.status, wrong.status, boundToken.status]).toEqual([401, 401, 401]);
    expect(mcp.seen).toEqual([]);
  });

  it("sends a Worker's call on with the holder's token, and never the run secret", async () => {
    const mcp = await fakeMcp();
    const relay = await relayFor(mcp.url, holder(mcp.live).tokens);
    const res = await call(relay, "/mcp", { headers: { "mcp-protocol-version": "2025-06-18" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mcp.seen).toHaveLength(1);
    expect(mcp.seen[0].auth).toBe("Bearer tok-0");
    expect(mcp.seen[0].method).toBe("POST");
    expect(mcp.seen[0].url).toBe("/mcp");
    expect(JSON.parse(mcp.seen[0].body)).toEqual({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect(mcp.seen[0].headers["mcp-protocol-version"]).toBe("2025-06-18");
    expect(JSON.stringify(mcp.seen)).not.toContain(relay.secret);
  });

  it("forwards the MCP path only", async () => {
    const mcp = await fakeMcp();
    const relay = await relayFor(mcp.url, holder(mcp.live).tokens);
    const statuses: number[] = [];
    for (const path of ["/", "/api/companies", "/mcpx", "/.well-known/oauth-authorization-server"]) {
      statuses.push((await call(relay, path)).status);
    }
    expect(statuses).toEqual([404, 404, 404, 404]);
    expect(mcp.seen).toEqual([]);
    expect((await call(relay, "/mcp?x=1")).status).toBe(200);
    expect(mcp.seen.map((s) => s.url)).toEqual(["/mcp?x=1"]);
  });

  it("a token revoked under the run (a mint elsewhere) is renewed once and the call retried once", async () => {
    const mcp = await fakeMcp();
    const h = holder(mcp.live);
    const relay = await relayFor(mcp.url, h.tokens);
    mcp.live.clear(); // what a mint by another renewal does to the token the holder still has
    const res = await call(relay);
    expect(res.status).toBe(200);
    expect(h.mints()).toBe(1);
    expect(mcp.seen.map((s) => s.auth)).toEqual(["Bearer tok-0", "Bearer tok-1"]);
    expect(mcp.seen[1].body).toBe(mcp.seen[0].body); // the retry carries the same request
    // The next call uses the renewed token straight away: no second renewal.
    expect((await call(relay)).status).toBe(200);
    expect(h.mints()).toBe(1);
    expect(mcp.seen).toHaveLength(3);
  });

  it("a second 401 goes back to the Worker: one renewal and one retry, never a loop", async () => {
    const mcp = await fakeMcp();
    let mints = 0;
    const tokens = new McpTokenHolder({
      initial: { token: "tok-0", expiresAt: new Date(Date.now() + 12 * HOUR).toISOString() },
      renew: async () => ({ token: `dead-${++mints}`, expiresAt: new Date(Date.now() + 12 * HOUR).toISOString() }),
      onRenewFailed: () => undefined,
    });
    const relay = await relayFor(mcp.url, tokens);
    mcp.live.clear();
    const res = await call(relay);
    expect(res.status).toBe(401);
    expect(mints).toBe(1);
    expect(mcp.seen.map((s) => s.auth)).toEqual(["Bearer tok-0", "Bearer dead-1"]);
  });

  it("when the renewal itself fails, the 401 goes back as it is and the call is not repeated", async () => {
    const mcp = await fakeMcp();
    const relay = await relayFor(mcp.url, holder(mcp.live, { fail: true }).tokens);
    mcp.live.clear();
    expect((await call(relay)).status).toBe(401);
    expect(mcp.seen).toHaveLength(1);
  });

  it("a token close to expiry is renewed before the call, so the Worker never sees the gap", async () => {
    const mcp = await fakeMcp();
    const h = holder(mcp.live, { expiresInMs: 60_000 });
    const relay = await relayFor(mcp.url, h.tokens);
    expect((await call(relay)).status).toBe(200);
    expect(h.mints()).toBe(1);
    expect(mcp.seen.map((s) => s.auth)).toEqual(["Bearer tok-1"]);
  });

  it("passes a streamed (text/event-stream) answer through as it arrives", async () => {
    let sendSecond: () => void = () => undefined;
    const mcp = await fakeMcp((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: one\n\n");
      sendSecond = () => res.end("data: two\n\n");
    });
    const relay = await relayFor(mcp.url, holder(mcp.live).tokens);
    const res = await call(relay);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toBe("data: one\n\n"); // arrived while the MCP still holds the stream open
    sendSecond();
    let rest = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += new TextDecoder().decode(value);
    }
    expect(rest).toBe("data: two\n\n");
  });

  it("refuses a request body over the limit without calling the MCP", async () => {
    const mcp = await fakeMcp();
    const relay = await relayFor(mcp.url, holder(mcp.live).tokens);
    const res = await call(relay, "/mcp", { body: Buffer.alloc(RELAY_MAX_BODY_BYTES + 1, 0x61) });
    expect(res.status).toBe(413);
    expect(mcp.seen).toEqual([]);
  });

  it("answers 502 when the MCP cannot be reached, and says nothing of the token or the secret", async () => {
    const mcp = await fakeMcp();
    const dead = mcp.url;
    await closers.pop()!(); // the MCP is gone
    const relay = await relayFor(dead, holder(mcp.live).tokens);
    const res = await call(relay);
    const text = await res.text();
    expect(res.status).toBe(502);
    expect(text).not.toContain("tok-0");
    expect(text).not.toContain(relay.secret);
  });

  it("is gone once the run closes it", async () => {
    const mcp = await fakeMcp();
    const relay = await startMcpRelay({ upstream: mcp.url, tokens: holder(mcp.live).tokens });
    expect((await call(relay)).status).toBe(200);
    await relay.close();
    await expect(call(relay)).rejects.toThrow();
    expect(mcp.seen).toHaveLength(1);
  });
});

describe("a real MCP client through the relay (SPEC-148 FR-016)", () => {
  /** A stateless MCP, as the hosted one is: a new server and transport for every POST. */
  async function realMcp() {
    return fakeMcp(async (req, res, body) => {
      if (req.method !== "POST") {
        res.writeHead(405, { allow: "POST" });
        res.end();
        return;
      }
      const server = new McpServer({ name: "relay-test", version: "1.0.0" });
      server.tool("ping", async () => ({ content: [{ type: "text" as const, text: "pong" }] }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, JSON.parse(body));
    });
  }

  async function connect(url: string, bearer: string): Promise<Client> {
    const client = new Client({ name: "worker", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${bearer}` } },
    });
    await client.connect(transport);
    closers.push(() => client.close());
    return client;
  }

  const pong = async (client: Client): Promise<string> => {
    const result = (await client.callTool({ name: "ping", arguments: {} })) as { content: Array<{ text: string }> };
    return result.content[0].text;
  };

  it("the same Worker session keeps working after the token is renewed twice under it", async () => {
    const mcp = await realMcp();
    const h = holder(mcp.live);
    const relay = await relayFor(mcp.url, h.tokens);
    const worker = await connect(relay.url, relay.secret);
    expect(await pong(worker)).toBe("pong");

    mcp.live.clear(); // a mint elsewhere revokes the run's token
    expect(await pong(worker)).toBe("pong");
    expect(h.mints()).toBe(1);

    mcp.live.clear(); // and again, as a long run sees many times
    expect(await pong(worker)).toBe("pong");
    expect(h.mints()).toBe(2);

    expect(new Set(mcp.seen.map((s) => s.auth)).has(`Bearer ${relay.secret}`)).toBe(false);
  });

  it("without the relay, the same renewal strands the Worker (the fault this fixes)", async () => {
    const mcp = await realMcp();
    const h = holder(mcp.live);
    const worker = await connect(mcp.url, "tok-0"); // the connect token, as Workers had it before
    expect(await pong(worker)).toBe("pong");
    await h.tokens.renewAfterRejection("tok-0"); // any renewal: tok-0 is revoked
    await expect(pong(worker)).rejects.toThrow();
  });
});
// [SCOPE 148 / T017] END
