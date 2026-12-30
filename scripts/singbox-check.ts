// Generate the sample configs (test/samples.ts) and run `sing-box check` on each one.
// Usage: SING_BOX=/path/to/sing-box npm run check:singbox
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { generateConfig } from "../src/generate";
import { blueprintProfile, newNode, newTailnet } from "../src/defaults";
import { mergeRemoteFragment } from "../src/remote-wizard";
import { applyReplacePlan, candidatesFromNodes, proposePlan } from "../src/replace-nodes";
import { sampleProfiles } from "../test/samples";

const binary = process.env.SING_BOX;
if (!binary) {
  console.error("set SING_BOX to a sing-box 1.14+ binary");
  process.exit(2);
}

const versionOut = spawnSync(binary, ["version"], { encoding: "utf8" });
const minor = Number(/sing-box version 1\.(\d+)/.exec(`${versionOut.stdout}${versionOut.stderr}`)?.[1] ?? 14);

const skip: Record<string, string> = {
  // The default profile keeps template placeholders empty on purpose; the schema test covers it.
  default: "template placeholders",
  // auto_redirect is Linux-only; sing-box refuses it elsewhere.
  ...(process.platform === "linux" ? {} : { "full-linux": "needs Linux" }),
};

/**
 * Extra configs beyond the generated samples: the Windows remote-management merged config
 * (experimental, verified combination is 1.15.0-beta.7) and a "replace nodes only" result.
 * Both use example identities only.
 */
function extraConfigs(): {
  configs: { name: string; config: unknown; minVersion?: "1.15" }[];
  failures: { name: string; reason: string }[];
} {
  const p = blueprintProfile();
  p.settings.platform = "windows";
  p.settings.clashSecret = "example-secret";
  p.nodes = [
    newNode({
      tag: "hk-1",
      body: JSON.stringify({ type: "trojan", server: "hk.example.org", server_port: 443, password: "example", tls: { enabled: true, server_name: "hk.example.org" } }),
    }),
  ];
  p.settings.tailnets = [newTailnet({ tag: "ts", endpoint: '{"state_directory":"tailscale","hostname":"win-example","accept_routes":true}' })];
  const generated = generateConfig(p);
  const merged = mergeRemoteFragment(generated, {
    endpointTag: "ts",
    magicDnsName: "win-example.tailnet-example.ts.net",
    allowedSource: "100.64.0.10",
    listenAddress: "172.19.0.1",
    listenPort: 443,
    clashController: p.settings.clashController,
    clashSecretSet: true,
    kernelVersion: "1.15",
  });
  const candidates = candidatesFromNodes([
    { tag: "hk-1", body: JSON.stringify({ type: "trojan", server: "hk2.example.org", server_port: 8443, password: "example-2", tls: { enabled: true, server_name: "hk2.example.org" } }) },
  ]);
  const replaced = applyReplacePlan(generated, candidates, proposePlan(generated, candidates));
  // A merge/replace that fails is a failed sample, never a silently omitted one.
  const configs: { name: string; config: unknown; minVersion?: "1.15" }[] = [];
  const failures: { name: string; reason: string }[] = [];
  if (merged.ok) configs.push({ name: "windows-remote-manage", config: merged.config, minVersion: "1.15" });
  else failures.push({ name: "windows-remote-manage", reason: `mergeRemoteFragment failed: ${merged.error}` });
  if (!replaced.blockers.length) configs.push({ name: "replace-nodes-only", config: replaced.config });
  else failures.push({ name: "replace-nodes-only", reason: `applyReplacePlan blocked: ${replaced.blockers.join("; ")}` });
  return { configs, failures };
}

const dir = mkdtempSync(join(tmpdir(), "singbox-check-"));
let failed = 0;
try {
  for (const { name, profile, minVersion } of sampleProfiles()) {
    const reason = skip[name] ?? (minVersion === "1.15" && minor < 15 ? "needs sing-box 1.15+" : undefined);
    if (reason) {
      console.log(`SKIP  ${name} (${reason})`);
      continue;
    }
    const file = join(dir, `${name}.json`);
    writeFileSync(file, JSON.stringify(generateConfig(profile), null, 2));
    const r = spawnSync(binary, ["check", "-c", file, "-D", dir], { cwd: dir, encoding: "utf8" });
    if (r.status === 0) {
      console.log(`OK    ${name}`);
    } else {
      failed++;
      const last = `${r.stderr}${r.stdout}`.trim().split("\n").pop() ?? String(r.error ?? r.status);
      console.log(`FAIL  ${name}: ${last.replace(/\x1b\[[0-9;]*m/g, "")}`);
    }
  }
  const extras = extraConfigs();
  for (const { name, reason } of extras.failures) {
    failed++;
    console.log(`FAIL  ${name}: ${reason}`);
  }
  for (const { name, config, minVersion } of extras.configs) {
    if (minVersion === "1.15" && minor < 15) {
      console.log(`SKIP  ${name} (needs sing-box 1.15+)`);
      continue;
    }
    const file = join(dir, `${name}.json`);
    writeFileSync(file, JSON.stringify(config, null, 2));
    const r = spawnSync(binary, ["check", "-c", file, "-D", dir], { cwd: dir, encoding: "utf8" });
    if (r.status === 0) {
      console.log(`OK    ${name}`);
    } else {
      failed++;
      const last = `${r.stderr}${r.stdout}`.trim().split("\n").pop() ?? String(r.error ?? r.status);
      console.log(`FAIL  ${name}: ${last.replace(/\x1b\[[0-9;]*m/g, "")}`);
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
