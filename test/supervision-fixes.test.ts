import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// D6/D7 live in a script and in page copy, where there is no unit to call; these
// source checks keep the fixed behaviour from silently regressing.
describe("singbox-check extra samples (D6)", () => {
  const script = readFileSync(new URL("../scripts/singbox-check.ts", import.meta.url), "utf8");

  it("reports merge/replace failures instead of silently omitting the sample", () => {
    expect(script).not.toContain("...(merged.ok ?");
    expect(script).not.toContain("...(replaced.blockers.length ? []");
    expect(script).toContain("failures");
    expect(script).toMatch(/FAIL\s+\$\{name\}/);
  });
});

describe("homepage step 4 kernel wording (D7)", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

  it("matches the version selector's 1.14 / 1.15 choice", () => {
    expect(app).not.toMatch(/1\.14\s*\n?\s*及以上/);
    expect(app).toContain("选 1.14 或 1.15");
  });
});
