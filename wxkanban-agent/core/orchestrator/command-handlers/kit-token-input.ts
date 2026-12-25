/**
 * SPEC-143 T043 (FR-030): how kit:configure gets the project token without it being on a command line,
 * where it would stay in the shell history and show in the process list.
 *
 *   --token-stdin           read it from standard input; at a terminal, ask with the hidden prompt
 *   no flag, a terminal     ask with the hidden prompt
 *   no flag, no terminal    no token: the command stops and names --token-stdin
 *   --token <token>         still works
 *
 * The prompt is node's own readline with its echo thrown away (D-0303). Nothing here prints a token.
 */
import { createInterface } from "readline";
import { Writable, type Readable } from "stream";

// [SCOPE 143 / T043] BEGIN — read the token from standard input or a hidden prompt (FR-030)
export interface TokenStreams {
  input: Readable & { isTTY?: boolean };
  /** Where the prompt's question goes: standard error, so standard output stays clean. */
  output: Writable;
}

const PROMPT = "Project API token (hidden as you type or paste): ";

async function readAll(input: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of input) chunks.push(typeof c === "string" ? Buffer.from(c) : (c as Buffer));
  return Buffer.concat(chunks).toString("utf-8").replace(/^\uFEFF/, "").trim();
}

/** One line typed at the terminal, nothing echoed. Empty when the person cancels (Ctrl-C, Ctrl-D). */
function askHidden({ input, output }: TokenStreams): Promise<string> {
  const nowhere = new Writable({ write: (_chunk, _encoding, done) => done() });
  return new Promise((resolve) => {
    output.write(PROMPT);
    // terminal: true puts the terminal in raw mode, so readline does the echoing, into `nowhere`.
    const rl = createInterface({ input, output: nowhere, terminal: true, historySize: 0 });
    let answer = "";
    rl.on("line", (line) => {
      answer = line.trim();
      rl.close();
    });
    rl.on("SIGINT", () => rl.close());
    rl.on("close", () => {
      output.write("\n");
      resolve(answer);
    });
  });
}

/**
 * The token for kit:configure, or `error`: one line, never a token. An empty token means none was given;
 * handleKitConfigureCommand answers that.
 */
export async function readTokenInput(
  flags: Record<string, unknown>,
  streams: TokenStreams = { input: process.stdin, output: process.stderr },
): Promise<{ token: string; error?: string }> {
  const given = flags["token"];
  const fromStdin = flags["token-stdin"] ?? flags["tokenStdin"];
  if (fromStdin !== undefined && fromStdin !== true && fromStdin !== "true") {
    return { token: "", error: "kit:configure: --token-stdin takes no value; give the token on standard input." };
  }
  if (given !== undefined && fromStdin !== undefined) {
    return { token: "", error: "kit:configure: give --token-stdin or --token, not both." };
  }
  if (given !== undefined) return { token: String(given) };
  if (streams.input.isTTY) return { token: await askHidden(streams) };
  return { token: fromStdin !== undefined ? await readAll(streams.input) : "" };
}
// [SCOPE 143 / T043] END
