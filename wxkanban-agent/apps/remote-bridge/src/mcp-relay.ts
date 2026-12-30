// [SCOPE 148 / T017] BEGIN — the Autopilot Worker MCP relay (SPEC-148 FR-016)
//
// A Worker's session fixes its MCP address and header when it starts, so it cannot take a renewed
// token, and every renewal revokes the token it was given. A run of 50 scopes stopped after 6,
// 12 hours after the agent connected, for exactly that reason. So a Worker never holds the bound
// MCP token: it calls this relay on 127.0.0.1 with a secret made for the run, and the relay makes
// the real call with the token holder's current token. Renewal (by the clock or on a 401) then
// happens here, out of the Worker's sight, and a run lasts as long as its list does.
//
// The relay forwards the MCP path only, refuses a call without the run secret before anything
// leaves the machine, and never writes the token or the secret anywhere.
import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "http";
import type { AddressInfo } from "net";
import { Readable } from "stream";
import type { McpTokenHolder } from "./mcp-token";

/** A Worker's MCP request body is a JSON-RPC message; anything past this is refused. */
export const RELAY_MAX_BODY_BYTES = 16 * 1024 * 1024;

export interface McpRelayOptions {
  /** The MCP's base address, as the agent connection gives it (the relay adds the request path). */
  upstream: string;
  tokens: Pick<McpTokenHolder, "get" | "renewAfterRejection">;
  /** Test seam; production uses the global fetch. */
  fetchFn?: typeof fetch;
}

export interface McpRelay {
  /** The base address a Worker is given in place of the MCP's. */
  url: string;
  /** The run's secret, sent by a Worker as its bearer. Worthless off this machine and after close(). */
  secret: string;
  close(): Promise<void>;
}

/** What a Worker step is told to call: the relay when there is one, else the connect token as before. */
export function workerMcpSource(
  agent: { mcpUrl: string; mcpToken: string },
  relay?: Pick<McpRelay, "url" | "secret">,
): { mcpUrl: string; mcpToken: string } {
  return relay ? { mcpUrl: relay.url, mcpToken: relay.secret } : { mcpUrl: agent.mcpUrl, mcpToken: agent.mcpToken };
}

// Headers that describe one hop, or that the relay sets itself.
const DROP_REQUEST = new Set(["host", "connection", "keep-alive", "transfer-encoding", "content-length", "authorization", "accept-encoding", "expect", "upgrade", "proxy-authorization", "te", "trailer"]);
const DROP_RESPONSE = new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding", "trailer", "upgrade"]);

const digest = (s: string): Buffer => createHash("sha256").update(s).digest();

function isMcpPath(url: string | undefined): url is string {
  return typeof url === "string" && /^\/mcp(?:[/?]|$)/.test(url);
}

function refuse(res: ServerResponse, status: number, error: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error }));
}

function readBody(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk: Buffer) => {
      if (over) return; // the rest is read and dropped, so the refusal can still be answered
      size += chunk.length;
      if (size > RELAY_MAX_BODY_BYTES) {
        over = true;
        parts.length = 0;
        resolve(null);
        return;
      }
      parts.push(chunk);
    });
    req.on("end", () => {
      if (!over) resolve(Buffer.concat(parts));
    });
    req.on("error", reject);
  });
}

/** Starts the relay on 127.0.0.1 at a port the system picks. One per Autopilot run. */
export async function startMcpRelay(opts: McpRelayOptions): Promise<McpRelay> {
  const secret = randomBytes(32).toString("hex");
  const expected = digest(`Bearer ${secret}`);
  const base = opts.upstream.replace(/\/$/, "");
  const doFetch = opts.fetchFn ?? fetch;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!isMcpPath(req.url)) return refuse(res, 404, "relay: not the MCP path");
    if (!timingSafeEqual(digest(String(req.headers.authorization ?? "")), expected)) {
      return refuse(res, 401, "relay: run secret missing or wrong");
    }
    const method = req.method ?? "GET";
    const body = await readBody(req);
    if (body === null) return refuse(res, 413, "relay: request too large");

    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || DROP_REQUEST.has(name)) continue;
      headers[name] = Array.isArray(value) ? value.join(", ") : value;
    }
    const gone = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) gone.abort();
    });
    const send = (token: string): Promise<Response> =>
      doFetch(`${base}${req.url}`, {
        method,
        headers: { ...headers, authorization: `Bearer ${token}` },
        body: method === "GET" || method === "HEAD" || body.length === 0 ? undefined : new Uint8Array(body),
        redirect: "manual",
        signal: gone.signal,
      });

    const token = await opts.tokens.get();
    let upstream = await send(token);
    if (upstream.status === 401) {
      // Revoked early (a mint elsewhere, or by hand): renew once, retry once. A second 401 goes
      // back to the Worker as it is, which is the holder's own rule.
      const fresh = await opts.tokens.renewAfterRejection(token);
      if (fresh !== token) {
        await upstream.body?.cancel().catch(() => undefined);
        upstream = await send(fresh);
      }
    }

    const out: Record<string, string> = {};
    upstream.headers.forEach((value, name) => {
      if (!DROP_RESPONSE.has(name)) out[name] = value;
    });
    res.writeHead(upstream.status, out);
    if (!upstream.body || method === "HEAD") {
      res.end();
      return;
    }
    res.flushHeaders();
    const stream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => refuse(res, 502, "relay: the MCP could not be reached"));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.unref();
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    secret,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
// [SCOPE 148 / T017] END
