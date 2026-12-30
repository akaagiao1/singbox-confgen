import { describe, expect, it } from "vitest";
import { deepEqual, type JsonObject } from "../src/config-tools";
import {
  applyReplacePlan,
  candidatesFromNodes,
  parseOriginalConfig,
  planKey,
  proposePlan,
  replaceableNodes,
  untouchedOutsideSelection,
} from "../src/replace-nodes";

/** A config with something in every section that must survive untouched. */
function originalConfig(): JsonObject {
  return {
    $schema: "https://sing-box.sagernet.org/schema.json",
    log: { level: "info", timestamp: true },
    dns: {
      servers: [
        { type: "local", tag: "local" },
        { type: "https", tag: "remote", server: "8.8.8.8", detour: "proxy" },
        { type: "tailscale", tag: "ts-dns", endpoint: "ts" },
      ],
      rules: [{ preferred_by: ["ts-dns"], server: "ts-dns" }],
      final: "remote",
    },
    certificate_providers: [{ type: "tailscale", tag: "ts-cert", endpoint: "ts" }],
    http_clients: [{ tag: "rule-set-download", detour: "proxy" }],
    endpoints: [
      { type: "tailscale", tag: "ts", state_directory: "tailscale", hostname: "win-example" },
      { type: "wireguard", tag: "wg-1", address: ["172.16.0.2/32"], private_key: "wg-old-key", peers: [{ address: "wg.example.org", port: 51820, public_key: "peer-key", allowed_ips: ["0.0.0.0/0"] }] },
    ],
    inbounds: [
      { type: "tun", tag: "tun-in", address: ["172.19.0.1/30"], auto_route: true, strict_route: true },
      {
        type: "trojan",
        tag: "remote-manage-in",
        listen: "172.19.0.1",
        listen_port: 443,
        users: [],
        tls: { enabled: true, server_name: "win-example.tailnet-example.ts.net", certificate_provider: "ts-cert" },
        fallback: { server: "127.0.0.1", server_port: 9090 },
      },
    ],
    outbounds: [
      { type: "selector", tag: "proxy", outbounds: ["auto", "hk-1", "jp-1"], default: "hk-1" },
      { type: "urltest", tag: "auto", outbounds: ["hk-1", "jp-1"], url: "https://www.gstatic.com/generate_204", interval: "3m" },
      { type: "trojan", tag: "hk-1", server: "old-hk.example.org", server_port: 443, password: "old-password", tls: { enabled: true, server_name: "old-hk.example.org" } },
      { type: "hysteria2", tag: "jp-1", server: "jp.example.org", server_port: 443, password: "jp-password" },
      { type: "shadowsocks", tag: "chain-1", server: "ss.example.org", server_port: 8388, method: "aes-128-gcm", password: "ss-password", detour: "hk-1" },
      { type: "direct", tag: "direct" },
    ],
    route: {
      rules: [{ domain_suffix: ["example.com"], outbound: "hk-1" }],
      rule_set: [{ type: "remote", tag: "geosite-cn", format: "binary", url: "https://example.org/cn.srs", download_detour: "proxy" }],
      final: "proxy",
      default_domain_resolver: "local",
    },
    services: [{ type: "api", tag: "api", listen: "127.0.0.1", listen_port: 9091, secret: "svc-secret" }],
    experimental: {
      cache_file: { enabled: true },
      clash_api: { external_controller: "127.0.0.1:9090", secret: "api-secret", default_mode: "Global" },
    },
    my_unknown_field: { nested: [1, 2, { keep: "me" }] },
  };
}

const candidate = (tag: string, body: JsonObject) => ({ tag, body: JSON.stringify(body) });

describe("replaceable nodes", () => {
  it("offers proxy outbounds and endpoints, never groups, direct or Tailscale", () => {
    const nodes = replaceableNodes(originalConfig());
    expect(nodes.map((n) => `${n.container}:${n.tag}`)).toEqual([
      "outbounds:hk-1",
      "outbounds:jp-1",
      "outbounds:chain-1",
      "endpoints:wg-1",
    ]);
  });

  it("rejects non-sing-box originals", () => {
    expect(() => parseOriginalConfig('{"proxies": []}')).toThrow(/sing-box/);
    expect(() => parseOriginalConfig("not json")).toThrow(/JSON/);
  });
});

describe("proposePlan", () => {
  it("pairs only unique tag+type matches and leaves ambiguity to the user", () => {
    const candidates = candidatesFromNodes([
      candidate("hk-1", { type: "trojan", server: "new-hk.example.org", server_port: 443, password: "new-password" }),
      candidate("jp-1", { type: "hysteria2", server: "jp2.example.org", server_port: 443, password: "x" }),
      candidate("jp-1", { type: "hysteria2", server: "jp3.example.org", server_port: 443, password: "y" }),
      candidate("chain-1", { type: "trojan", server: "other.example.org", server_port: 443, password: "z" }),
    ]);
    const plan = proposePlan(originalConfig(), candidates);
    // hk-1: unique match. jp-1: two candidates share the tag -> ambiguous. chain-1: type differs.
    expect(Object.keys(plan.actions)).toEqual([planKey("outbounds", 2)]);
    expect(plan.actions[planKey("outbounds", 2)]).toEqual({ kind: "replace", candidateId: candidates[0].id });
  });
});

describe("applyReplacePlan losslessness", () => {
  it("changes only the selected path; everything else is deep-equal, order included", () => {
    const original = originalConfig();
    const candidates = candidatesFromNodes([
      candidate("hk-1", { type: "trojan", server: "new-hk.example.org", server_port: 8443, password: "new-password", tls: { enabled: true, server_name: "new-hk.example.org" } }),
    ]);
    const plan = proposePlan(original, candidates);
    const { config, diff, blockers } = applyReplacePlan(original, candidates, plan);
    expect(blockers).toEqual([]);

    // Whitelist check: every top-level section except outbounds/endpoints is deep-equal.
    for (const key of Object.keys(original)) {
      if (key === "outbounds" || key === "endpoints") continue;
      expect(deepEqual(config[key], original[key]), key).toBe(true);
    }
    expect(deepEqual(config.endpoints, original.endpoints)).toBe(true);
    // Unselected outbounds deep-equal at the same indices; selected one keeps tag and position.
    config.outbounds.forEach((o: JsonObject, i: number) => {
      if (i === 2) {
        expect(o.tag).toBe("hk-1");
        expect(o.server).toBe("new-hk.example.org");
        expect(o.server_port).toBe(8443);
      } else {
        expect(deepEqual(o, original.outbounds[i]), `outbounds[${i}]`).toBe(true);
      }
    });
    expect(config.outbounds.map((o: JsonObject) => o.tag)).toEqual(original.outbounds.map((o: JsonObject) => o.tag));
    expect(untouchedOutsideSelection(original, config, plan).ok).toBe(true);
    // The original object was not mutated.
    expect(original.outbounds[2].server).toBe("old-hk.example.org");

    expect(diff).toHaveLength(1);
    expect(diff[0]).toMatchObject({ kind: "changed", tag: "hk-1", serverBefore: "old-hk.example.org:443", serverAfter: "new-hk.example.org:8443" });
    expect(diff[0].secrets).toContainEqual({ field: "password", state: "变化" });
    const diffText = JSON.stringify(diff);
    expect(diffText).not.toContain("old-password");
    expect(diffText).not.toContain("new-password");
    expect(diffText).not.toContain("api-secret");
  });

  it("keeps the original tag even when the candidate has another name, and rewrites detours", () => {
    const original = originalConfig();
    const candidates = candidatesFromNodes([
      candidate("renamed-hk", { type: "trojan", server: "new-hk.example.org", server_port: 443, password: "new-password" }),
      candidate("ss-new", { type: "shadowsocks", server: "ss2.example.org", server_port: 8388, method: "aes-128-gcm", password: "ss2", detour: "renamed-hk" }),
    ]);
    const plan = {
      actions: {
        [planKey("outbounds", 2)]: { kind: "replace" as const, candidateId: candidates[0].id },
        [planKey("outbounds", 4)]: { kind: "replace" as const, candidateId: candidates[1].id },
      },
      additions: [],
    };
    const { config, blockers } = applyReplacePlan(original, candidates, plan);
    expect(blockers).toEqual([]);
    expect(config.outbounds[2].tag).toBe("hk-1");
    expect(config.outbounds[4].tag).toBe("chain-1");
    expect(config.outbounds[4].detour).toBe("hk-1");
  });

  it("blocks cross-type replacement instead of rebuilding", () => {
    const original = originalConfig();
    const candidates = candidatesFromNodes([
      candidate("hk-1", { type: "hysteria2", server: "x.example.org", server_port: 443, password: "x" }),
    ]);
    const plan = { actions: { [planKey("outbounds", 2)]: { kind: "replace" as const, candidateId: candidates[0].id } }, additions: [] };
    const { blockers } = applyReplacePlan(original, candidates, plan);
    expect(blockers.some((b) => b.includes("同类"))).toBe(true);
  });

  it("blocks removing a node that groups, rules or detours still reference", () => {
    const original = originalConfig();
    const plan = { actions: { [planKey("outbounds", 2)]: { kind: "remove" as const } }, additions: [] };
    const { blockers } = applyReplacePlan(original, [], plan);
    expect(blockers.length).toBeGreaterThan(0);
    expect(blockers.join("\n")).toContain("hk-1");
    expect(blockers.join("\n")).toContain("引用会断");
  });

  it("removes an unreferenced node and appends additions, classified in the diff", () => {
    const original = originalConfig();
    // chain-1 is referenced by nobody.
    const candidates = candidatesFromNodes([
      candidate("sg-1", { type: "trojan", server: "sg.example.org", server_port: 443, password: "sg-password" }),
    ]);
    const plan = {
      actions: { [planKey("outbounds", 4)]: { kind: "remove" as const } },
      additions: [candidates[0].id],
    };
    const { config, diff, blockers } = applyReplacePlan(original, candidates, plan);
    expect(blockers).toEqual([]);
    expect(config.outbounds.map((o: JsonObject) => o.tag)).toEqual(["proxy", "auto", "hk-1", "jp-1", "direct", "sg-1"]);
    expect(diff.map((d) => `${d.kind}:${d.tag}`).sort()).toEqual(["added:sg-1", "removed:chain-1"]);
    expect(untouchedOutsideSelection(original, config, plan).ok).toBe(true);
    expect(JSON.stringify(diff)).not.toContain("sg-password");
    expect(JSON.stringify(diff)).not.toContain("ss-password");
  });

  it("blocks an addition whose tag already exists", () => {
    const original = originalConfig();
    const candidates = candidatesFromNodes([
      candidate("hk-1", { type: "trojan", server: "dup.example.org", server_port: 443, password: "x" }),
    ]);
    const { blockers } = applyReplacePlan(original, candidates, { actions: {}, additions: [candidates[0].id] });
    expect(blockers.some((b) => b.includes("重复"))).toBe(true);
  });

  it("warns about pre-existing broken references without blocking", () => {
    const original = originalConfig();
    original.route.rules.push({ domain_suffix: ["broken.example"], outbound: "ghost" });
    const candidates = candidatesFromNodes([
      candidate("hk-1", { type: "trojan", server: "new-hk.example.org", server_port: 443, password: "new-password" }),
    ]);
    const { blockers, warnings } = applyReplacePlan(original, candidates, proposePlan(original, candidates));
    expect(blockers).toEqual([]);
    expect(warnings.some((w) => w.includes("ghost"))).toBe(true);
  });

  it("keep-all is exactly the original when a container key is absent (D1)", () => {
    const noEndpoints: JsonObject = {
      outbounds: [
        { type: "selector", tag: "proxy", outbounds: ["hk-1"] },
        { type: "trojan", tag: "hk-1", server: "hk.example.org", server_port: 443, password: "pw" },
      ],
      route: { final: "proxy" },
    };
    const kept = applyReplacePlan(noEndpoints, [], { actions: {}, additions: [] });
    expect(kept.blockers).toEqual([]);
    expect("endpoints" in kept.config).toBe(false);
    expect(deepEqual(kept.config, noEndpoints)).toBe(true);

    const noOutbounds: JsonObject = {
      endpoints: [
        { type: "wireguard", tag: "wg-1", address: ["172.16.0.2/32"], private_key: "k", peers: [{ address: "wg.example.org", port: 51820, public_key: "pk", allowed_ips: ["0.0.0.0/0"] }] },
      ],
      route: { final: "wg-1" },
    };
    const kept2 = applyReplacePlan(noOutbounds, [], { actions: {}, additions: [] });
    expect(kept2.blockers).toEqual([]);
    expect("outbounds" in kept2.config).toBe(false);
    expect(deepEqual(kept2.config, noOutbounds)).toBe(true);
  });

  it("an explicit addition may create the missing container key, nothing else may (D1)", () => {
    const original: JsonObject = {
      outbounds: [{ type: "trojan", tag: "hk-1", server: "hk.example.org", server_port: 443, password: "pw" }],
    };
    const candidates = candidatesFromNodes([
      candidate("wg-1", { type: "wireguard", address: ["172.16.0.2/32"], private_key: "k", peers: [{ address: "wg.example.org", port: 51820, public_key: "pk", allowed_ips: ["0.0.0.0/0"] }] }),
    ]);
    const plan = { actions: {}, additions: [candidates[0].id] };
    const { config, blockers } = applyReplacePlan(original, candidates, plan);
    expect(blockers).toEqual([]);
    expect(config.endpoints.map((e: JsonObject) => e.tag)).toEqual(["wg-1"]);
    expect(untouchedOutsideSelection(original, config, plan, candidates).ok).toBe(true);
    // The self-check itself catches a container key appearing or disappearing unselected.
    expect(untouchedOutsideSelection(original, { ...original, endpoints: [] }, { actions: {}, additions: [] }).ok).toBe(false);
    const withEndpoints = originalConfig();
    const { endpoints: _dropped, ...withoutEndpoints } = withEndpoints;
    expect(untouchedOutsideSelection(withEndpoints, withoutEndpoints, { actions: {}, additions: [] }).ok).toBe(false);
  });

  it("replaces a WireGuard endpoint in place, keeping endpoints order", () => {
    const original = originalConfig();
    const candidates = candidatesFromNodes([
      candidate("wg-1", {
        type: "wireguard",
        address: ["172.16.0.3/32"],
        private_key: "wg-new-key",
        peers: [{ address: "wg2.example.org", port: 51820, public_key: "peer-key-2", allowed_ips: ["0.0.0.0/0"] }],
      }),
    ]);
    const plan = proposePlan(original, candidates);
    const { config, diff, blockers } = applyReplacePlan(original, candidates, plan);
    expect(blockers).toEqual([]);
    expect(config.endpoints.map((e: JsonObject) => e.tag)).toEqual(["ts", "wg-1"]);
    expect(deepEqual(config.endpoints[0], original.endpoints[0])).toBe(true);
    expect(config.endpoints[1].private_key).toBe("wg-new-key");
    expect(diff[0].secrets).toContainEqual({ field: "private_key", state: "变化" });
    expect(JSON.stringify(diff)).not.toContain("wg-new-key");
  });

  it("reports WireGuard peer key states without values (D4)", () => {
    const original = originalConfig();
    original.endpoints[1].peers[0].pre_shared_key = "peer-psk-old";
    const candidates = candidatesFromNodes([
      candidate("wg-1", {
        type: "wireguard",
        address: ["172.16.0.3/32"],
        private_key: "wg-new-key",
        peers: [{ address: "wg2.example.org", port: 51820, public_key: "peer-key-2", pre_shared_key: "peer-psk-new", allowed_ips: ["0.0.0.0/0"] }],
      }),
    ]);
    const { diff, blockers } = applyReplacePlan(original, candidates, proposePlan(original, candidates));
    expect(blockers).toEqual([]);
    expect(diff[0].secrets).toContainEqual({ field: "peers[0].public_key", state: "变化" });
    expect(diff[0].secrets).toContainEqual({ field: "peers[0].pre_shared_key", state: "变化" });
    const text = JSON.stringify(diff);
    expect(text).not.toContain("peer-psk-old");
    expect(text).not.toContain("peer-psk-new");
    expect(text).not.toContain("peer-key-2");
  });
});
