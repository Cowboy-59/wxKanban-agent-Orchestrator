// Feedback 1650f354 / 205fd79a (triage 2026-12-25 G45): `npm run project-agent` and `npm run remote`
// used to start the agent through ts-node, which type-checks first and so stopped on a consumer
// install that holds no `@types/ws`. Both scripts now run the launcher the Dev Cockpit uses: it
// starts the compiled bundle, or the source through tsx, and neither type-checks.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const KIT = resolve(__dirname, "..", "..");
const pkg = JSON.parse(readFileSync(resolve(KIT, "package.json"), "utf8")) as { scripts: Record<string, string> };

describe("triage 2026-12-25 G45: the agent scripts need no type packages", () => {
  for (const name of ["remote", "project-agent"]) {
    it(`npm run ${name} starts the launcher, not ts-node`, () => {
      const script = pkg.scripts[name] ?? "";
      expect(script).toBe("node apps/remote-bridge/bin/project-agent.mjs");
      expect(script).not.toMatch(/ts-node/);
    });
  }

  it("the launcher the scripts name exists and passes --project-agent itself", () => {
    const launcher = resolve(KIT, "apps", "remote-bridge", "bin", "project-agent.mjs");
    expect(existsSync(launcher)).toBe(true);
    expect(readFileSync(launcher, "utf8")).toContain("'--project-agent'");
  });
});
