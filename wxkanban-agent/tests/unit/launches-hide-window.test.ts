// Feedback 8a2b439a and 20 more (triage 2026-12-25 G04): a background launch that does not pass
// `windowsHide: true` opens a console window on top of the editor on Windows. The launchers were
// fixed one report at a time and new sites kept arriving without the flag. This reads every
// process launch in the code the kit ships and fails on one that has no flag.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO = resolve(__dirname, "..", "..", "..");
const ROOTS = ["wxkanban-agent/core", "wxkanban-agent/apps", "_wxAI"];
const SKIP_DIRS = new Set(["node_modules", "dist", "tests", "fixtures", "__tests__"]);
const SOURCE = /\.(ts|mjs|cjs|js)$/;
const LAUNCH = /\b(spawn|spawnSync|execFile|execFileSync|execSync)\(/;
// How far below the call its options object may reach.
const OPTIONS_REACH = 10;

/** Launches that open no window on Windows. */
const KNOWN = new Map<string, string>([
  ["_wxAI/skills/wxPreTest/scripts/nightly/schedule.mjs", "crontab: runs on Linux and macOS only"],
]);

function sources(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) sources(full, acc);
    else if (SOURCE.test(entry) && !/\.(test|spec)\./.test(entry)) acc.push(full);
  }
  return acc;
}

export function launchesWithoutFlag(text: string): number[] {
  const lines = text.split(/\r?\n/);
  const missing: number[] = [];
  lines.forEach((line, i) => {
    if (!LAUNCH.test(line) || /^\s*(\/\/|\*|\/\*)/.test(line)) return;
    // A declaration or an import of the function is not a call of it.
    if (/\bfunction\s+(spawn|spawnSync|execFile|execFileSync|execSync)\(/.test(line)) return;
    if (!lines.slice(i, i + OPTIONS_REACH).join("\n").includes("windowsHide")) missing.push(i + 1);
  });
  return missing;
}

describe("triage 2026-12-25 G04: every kit launch hides its console window", () => {
  it("flags a launch with no windowsHide and passes one that has it", () => {
    expect(launchesWithoutFlag("const p = spawn(cmd, args, { shell: true });\n")).toEqual([1]);
    expect(launchesWithoutFlag("const p = spawn(cmd, args, {\n  shell: true,\n  windowsHide: true,\n});\n")).toEqual([]);
    expect(launchesWithoutFlag("// spawn(cmd) in a comment\n")).toEqual([]);
  });

  it("no launch in shipped kit code is missing the flag", () => {
    const missing: string[] = [];
    for (const root of ROOTS) {
      for (const file of sources(join(REPO, root))) {
        const rel = relative(REPO, file).replace(/\\/g, "/");
        if (KNOWN.has(rel)) continue;
        for (const line of launchesWithoutFlag(readFileSync(file, "utf8"))) missing.push(`${rel}:${line}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("every known exception still exists, so the list cannot go stale", () => {
    for (const rel of KNOWN.keys()) {
      expect(launchesWithoutFlag(readFileSync(join(REPO, rel), "utf8")).length, rel).toBeGreaterThan(0);
    }
  });
});
