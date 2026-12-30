// Feedback 9b803557 / 6a25b085 / 160007c1 / 2f6cee21 (triage 2026-12-25 G44): the kit's documents
// showed a 43-character value in the exact shape of a minted token, and every consumer received it.
// The examples now carry a placeholder that says what it is. This test fails if a value in the
// shape of a real token comes back into a document the kit ships.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const KIT = resolve(__dirname, "..", "..");
const PLACEHOLDER = "EXAMPLE_TOKEN_NOT_A_REAL_SECRET_xxxxxxxxxxx";

// A minted token is crypto.randomBytes(32).toString('base64url'): 43 URL-safe characters.
const AFTER_LABEL = /(?:apiToken"\s*:\s*"|API_TOKEN"?\s*[=:]\s*"?|Bearer\s+)([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/g;
const ALONE_ON_LINE = /^([A-Za-z0-9_-]{43})$/gm;

function shippedDocs(): string[] {
  const docs = join(KIT, "docs");
  return [join(KIT, "README.md"), ...readdirSync(docs).filter((f) => f.endsWith(".md")).map((f) => join(docs, f))];
}

function tokenShaped(text: string): string[] {
  const found: string[] = [];
  for (const re of [AFTER_LABEL, ALONE_ON_LINE]) {
    for (const m of text.matchAll(re)) {
      const value = m[1] ?? "";
      // Mixed case with a digit is what random bytes look like; a word or a rule line is not.
      if (/[a-z]/.test(value) && /[A-Z]/.test(value) && /[0-9]/.test(value)) found.push(value);
    }
  }
  return found;
}

describe("triage 2026-12-25 G44: no token-shaped value in a shipped kit document", () => {
  it("finds a random-looking 43-character value when one is there", () => {
    const sample = ["a1B2", "c3D4", "e5F6", "g7H8", "i9J0", "k1L2", "m3N4", "o5P6", "q7R8", "s9T0", "u1V"].join("");
    expect(sample).toHaveLength(43);
    expect(tokenShaped(`Authorization: Bearer ${sample}\n`)).toEqual([sample]);
    expect(tokenShaped(`intro\n${sample}\nmore\n`)).toEqual([sample]);
  });

  it("does not flag the placeholder", () => {
    expect(tokenShaped(`"apiToken": "${PLACEHOLDER}",\nAuthorization: Bearer ${PLACEHOLDER}\n${PLACEHOLDER}\n`)).toEqual([]);
  });

  it("every shipped document is free of one", () => {
    const hits = shippedDocs().flatMap((file) => tokenShaped(readFileSync(file, "utf8")).map(() => file));
    expect(hits).toEqual([]);
  });

  it("the hosted MCP guide shows the placeholder as its example", () => {
    expect(readFileSync(join(KIT, "docs", "hosted-mcp.md"), "utf8")).toContain(PLACEHOLDER);
  });
});
