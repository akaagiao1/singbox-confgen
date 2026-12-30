import { describe, expect, it } from "vitest";
import {
  analyzeImportImpact,
  exportBlockers,
  exportBlockersForConfig,
  isLoopbackHost,
  parseHostPort,
  portError,
  redactConfig,
  secretStates,
  versionDiagnostics,
} from "../src/config-tools";
import { blueprintProfile, newNode } from "../src/defaults";
import { importConfig } from "../src/importer";
import { validate } from "../src/generate";
import { saveStore, defaultStore } from "../src/storage";

describe("listen address / port validation", () => {
  it("reports an out-of-range port explicitly, separately from the address", () => {
    const parsed = parseHostPort("127.0.0.1:70000", "Clash API 监听地址");
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error).toContain("70000");
      expect(parsed.error).toContain("1–65535");
      expect(parsed.error).toContain("端口");
    }
    expect(portError(70000, "mixed 入站端口")).toContain("70000");
    expect(portError(0)).toContain("1–65535");
    expect(portError(9090)).toBeNull();
    expect(portError(3.5)).toContain("整数");
  });

  it("parses IPv4, hostname, empty host and bracketed IPv6", () => {
    expect(parseHostPort("127.0.0.1:9090")).toEqual({ ok: true, value: { host: "127.0.0.1", port: 9090 } });
    expect(parseHostPort("localhost:9090")).toEqual({ ok: true, value: { host: "localhost", port: 9090 } });
    expect(parseHostPort(":9090")).toEqual({ ok: true, value: { host: "", port: 9090 } });
    expect(parseHostPort("[::1]:9090")).toEqual({ ok: true, value: { host: "::1", port: 9090 } });
    expect(parseHostPort("::1:9090").ok).toBe(false);
    expect(parseHostPort("127.0.0.1").ok).toBe(false);
    expect(parseHostPort("999.1.1.1:9090").ok).toBe(false);
    expect(parseHostPort("127.0.0.1:abc").ok).toBe(false);
  });

  it("knows loopback from everything else", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.5.0.9")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("")).toBe(false);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("192.168.1.5")).toBe(false);
    expect(isLoopbackHost("::")).toBe(false);
  });
});

describe("safe export blockers", () => {
  it("refuses a non-loopback Clash API without a secret", () => {
    const blockers = exportBlockers({ clashController: "0.0.0.0:9090", clashSecret: "" });
    expect(blockers).toHaveLength(1);
    expect(blockers[0]).toContain("禁止导出");
    expect(exportBlockers({ clashController: "192.168.1.5:9090", clashSecret: "" })).toHaveLength(1);
    expect(exportBlockers({ clashController: ":9090", clashSecret: "" })).toHaveLength(1);
  });

  it("allows loopback without a secret and non-loopback with one", () => {
    expect(exportBlockers({ clashController: "127.0.0.1:9090", clashSecret: "" })).toEqual([]);
    expect(exportBlockers({ clashController: "0.0.0.0:9090", clashSecret: "s3cret" })).toEqual([]);
    expect(exportBlockers({ clashController: "", clashSecret: "" })).toEqual([]);
  });

  it("applies the same gate to a whole config's Clash API (D3)", () => {
    const exposed = { experimental: { clash_api: { external_controller: "0.0.0.0:9090", secret: "" } } };
    expect(exportBlockersForConfig(exposed).join()).toContain("禁止导出");
    expect(exportBlockersForConfig({ experimental: { clash_api: { external_controller: "192.168.1.5:9090" } } })).toHaveLength(1);
    expect(exportBlockersForConfig({ experimental: { clash_api: { external_controller: "127.0.0.1:9090", secret: "" } } })).toEqual([]);
    expect(exportBlockersForConfig({ experimental: { clash_api: { external_controller: "0.0.0.0:9090", secret: "s3cret" } } })).toEqual([]);
    expect(exportBlockersForConfig({})).toEqual([]);
  });

  it("refuses invalid ports", () => {
    expect(exportBlockers({ clashController: "127.0.0.1:70000", clashSecret: "x" })[0]).toContain("70000");
    expect(exportBlockers({ clashController: "", clashSecret: "", mixedEnabled: true, mixedPort: 70000 })[0]).toContain("70000");
    expect(exportBlockers({ clashController: "", clashSecret: "", mixedEnabled: false, mixedPort: 70000 })).toEqual([]);
  });
});

describe("redaction and secret states", () => {
  const config = {
    outbounds: [{ type: "trojan", tag: "a", server: "a.example.org", server_port: 443, password: "pw-a" }],
    inbounds: [{ type: "mixed", tag: "m", users: [{ username: "u", password: "pw-m" }] }],
    experimental: { clash_api: { external_controller: "127.0.0.1:9090", secret: "api-secret" } },
  };

  it("masks credentials and keeps the rest", () => {
    const redacted = redactConfig(config);
    const text = JSON.stringify(redacted);
    expect(text).not.toContain("pw-a");
    expect(text).not.toContain("pw-m");
    expect(text).not.toContain("api-secret");
    expect(redacted.outbounds[0].server).toBe("a.example.org");
    expect(redacted.experimental.clash_api.external_controller).toBe("127.0.0.1:9090");
    // The original is untouched.
    expect(config.outbounds[0].password).toBe("pw-a");
  });

  it("reports secret states without values", () => {
    const states = secretStates(
      { password: "old", tls: { reality: { public_key: "k1" } }, uuid: "u1" },
      { password: "new", tls: { reality: { public_key: "k1" } } },
    );
    expect(states).toContainEqual({ field: "password", state: "变化" });
    expect(states).toContainEqual({ field: "tls.reality.public_key", state: "保留" });
    expect(states).toContainEqual({ field: "uuid", state: "未设置" });
    expect(JSON.stringify(states)).not.toContain("old");
    expect(JSON.stringify(states)).not.toContain("new");
  });

  it("reports secrets inside arrays such as WireGuard peers (D4)", () => {
    const states = secretStates(
      { private_key: "k1", peers: [{ public_key: "pk1", pre_shared_key: "psk1" }, { public_key: "pk2" }] },
      { private_key: "k1", peers: [{ public_key: "pk1", pre_shared_key: "psk2" }] },
    );
    expect(states).toContainEqual({ field: "private_key", state: "保留" });
    expect(states).toContainEqual({ field: "peers[0].public_key", state: "保留" });
    expect(states).toContainEqual({ field: "peers[0].pre_shared_key", state: "变化" });
    expect(states).toContainEqual({ field: "peers[1].public_key", state: "未设置" });
    expect(JSON.stringify(states)).not.toContain("psk1");
    expect(JSON.stringify(states)).not.toContain("psk2");
  });
});

describe("import impact (counted from the actual file)", () => {
  const singBox = JSON.stringify({
    log: { level: "info" },
    dns: { servers: [{ type: "local", tag: "local" }, { type: "https", tag: "remote" }], rules: [{ server: "remote" }], final: "remote" },
    certificate_providers: [{ type: "tailscale", tag: "ts-cert", endpoint: "ts" }],
    endpoints: [{ type: "tailscale", tag: "ts" }],
    inbounds: [
      { type: "tun", tag: "tun-in" },
      { type: "trojan", tag: "remote-in", listen_port: 443, tls: { enabled: true, certificate_provider: "ts-cert" } },
      { type: "naive", tag: "naive-in", listen_port: 8443, tls: { enabled: true } },
    ],
    outbounds: [
      { type: "selector", tag: "proxy", outbounds: ["a"] },
      { type: "trojan", tag: "a", server: "a.example.org", server_port: 443, password: "pw" },
    ],
    route: { rules: [{ outbound: "proxy" }, { outbound: "direct" }], rule_set: [{ tag: "rs", type: "remote" }], final: "proxy" },
    services: [{ type: "api", tag: "api" }],
    experimental: { clash_api: { external_controller: "0.0.0.0:9090", secret: "old-secret", default_mode: "Global" } },
    my_custom_field: { keep: false },
  });

  it("lists TLS inbounds, certificate providers, secret/mode reset with real counts", () => {
    const impact = analyzeImportImpact(singBox)!;
    expect(impact.kind).toBe("sing-box");
    const text = impact.lines.map((l) => `${l.label} ${l.detail}`).join("\n");
    expect(text).toContain("3 个入站");
    expect(text).toContain("2 个带 TLS/HTTPS 的入口");
    expect(text).toContain("remote-in");
    expect(text).toContain("1 个证书提供者");
    expect(text).toContain("tailscale「ts-cert」");
    expect(text).toContain("1 个服务");
    expect(text).toContain("secret 换成新生成的随机值");
    expect(text).toContain("「Global」重置为 GFWList");
    expect(text).toContain("my_custom_field");
    expect(text).not.toContain("old-secret");
  });

  it("describes Clash YAML and share-link content", () => {
    const clash = analyzeImportImpact(
      ["proxies:", "  - {name: a, type: trojan, server: a.example.org, port: 443, password: pw}", "proxy-groups: []", "rules:", "  - MATCH,DIRECT", "mode: global", "secret: old"].join("\n"),
    )!;
    expect(clash.kind).toBe("clash");
    const text = clash.lines.map((l) => l.detail).join("\n");
    expect(text).toContain("1 个代理节点");
    expect(text).toContain("1 条规则");
    expect(text).toContain("global");
    expect(text).not.toContain("old\n");

    const links = analyzeImportImpact("trojan://pw@a.example.org:443#a\ntrojan://pw@b.example.org:443#b")!;
    expect(links.kind).toBe("links");
  });

  it("counts only what the importer actually extracts and lists the rest as dropped (D2)", () => {
    const text = JSON.stringify({
      endpoints: [
        { type: "tailscale", tag: "ts" },
        { type: "wireguard", tag: "wg-1", address: ["172.16.0.2/32"], private_key: "k", peers: [{ address: "wg.example.org", port: 51820, public_key: "pk", allowed_ips: ["0.0.0.0/0"] }] },
        { type: "masque-server", tag: "mq-srv", listen_port: 443 },
        { type: "future-endpoint", tag: "future-ep" },
      ],
      outbounds: [
        { type: "selector", tag: "proxy", outbounds: ["hk-1", "auto"] },
        { type: "urltest", tag: "auto", outbounds: ["hk-1"] },
        { type: "selector", tag: "my-group", outbounds: ["hk-1", "direct"] },
        { type: "selector", tag: "empty-group", outbounds: ["direct"] },
        { type: "trojan", tag: "hk-1", server: "hk.example.org", server_port: 443, password: "pw" },
        { type: "direct", tag: "direct" },
        { type: "block", tag: "block" },
        { type: "dns", tag: "dns-out" },
        { type: "future-proxy", tag: "future-1", server: "f.example.org", server_port: 443 },
      ],
      route: { final: "proxy" },
      experimental: { clash_api: { external_controller: "127.0.0.1:9090", secret: "old", default_mode: "GFWList" } },
    });
    const actual = importConfig(text);
    // Importer reality: hk-1 + wg-1 nodes, my-group only, one tailnet.
    expect(actual.nodes.map((n) => n.tag).sort()).toEqual(["hk-1", "wg-1"]);
    expect(actual.groups.map((g) => g.tag)).toEqual(["my-group"]);
    expect(actual.tailnets.map((t) => t.tag)).toEqual(["ts"]);

    for (const impact of [analyzeImportImpact(text)!, analyzeImportImpact(text, actual)!]) {
      const kept = impact.lines.find((l) => l.label === "保留")!.detail;
      expect(kept).toContain("提取 2 个节点");
      expect(kept).toContain("1 个代理组");
      expect(kept).toContain("1 个 Tailscale");
      const all = impact.lines.map((l) => `${l.label} ${l.detail}`).join("\n");
      const dropped = impact.lines.filter((l) => l.label.includes("不提取") || l.label.includes("丢弃")).map((l) => l.detail).join("\n");
      for (const tag of ["direct", "block", "dns-out", "future-1", "proxy", "auto", "mq-srv", "future-ep", "empty-group"]) {
        expect(dropped, tag).toContain(tag);
      }
      // Same value is not a reset.
      expect(all).not.toContain("重置为 GFWList");
      expect(all).toContain("保持 GFWList");
    }
  });
});

describe("kernel version diagnostics", () => {
  const config = {
    outbounds: [
      { type: "http", tag: "http3-1", server: "p.example.org", server_port: 443, version: 3, disable_version_fallback: true, tls: { enabled: true, certificate_sha256: ["AAAA"] } },
      { type: "tailcat", tag: "tc-1" },
      { type: "trojan", tag: "ok-1", server: "a.example.org", server_port: 443, password: "pw" },
    ],
    endpoints: [
      { type: "masque-client", tag: "mq-1", server: "m.example.org", server_port: 443 },
      { type: "wireguard", tag: "wg-1", on_demand: true },
      { type: "tailscale", tag: "ts", on_demand: true },
    ],
  };

  it("flags 1.15-only fields for 1.14 and keeps them in the config", () => {
    const issues = versionDiagnostics(config, "1.14");
    const fields = issues.map((i) => `${i.where}:${i.field}`);
    expect(fields).toContain("outbounds「http3-1」:version");
    expect(fields).toContain("outbounds「http3-1」:disable_version_fallback");
    expect(fields).toContain("outbounds「http3-1」:tls.certificate_sha256");
    expect(fields).toContain("outbounds「tc-1」:type");
    expect(fields).toContain("endpoints「mq-1」:type");
    expect(fields).toContain("endpoints「wg-1」:on_demand");
    expect(fields).toContain("endpoints「ts」:on_demand");
    expect(issues.some((i) => i.where.includes("ok-1"))).toBe(false);
    // Nothing was removed.
    expect(config.outbounds[0].version).toBe(3);
  });

  it("is silent for 1.15", () => {
    expect(versionDiagnostics(config, "1.15")).toEqual([]);
  });
});

describe("validate() integration", () => {
  it("errors on a non-loopback Clash API without secret and on port 70000", () => {
    const p = blueprintProfile();
    p.settings.clashController = "0.0.0.0:9090";
    p.settings.clashSecret = "";
    expect(validate(p).some((i) => i.level === "error" && i.message.includes("禁止导出"))).toBe(true);

    const q = blueprintProfile();
    q.settings.clashController = "127.0.0.1:70000";
    expect(validate(q).some((i) => i.level === "error" && i.message.includes("70000"))).toBe(true);
  });

  it("errors on a node server_port of 70000", () => {
    const p = blueprintProfile();
    p.nodes = [newNode({ tag: "bad", body: JSON.stringify({ type: "trojan", server: "a.example.org", server_port: 70000, password: "pw" }) })];
    expect(validate(p).some((i) => i.level === "error" && i.message.includes("server_port") && i.message.includes("70000"))).toBe(true);
  });

  it("warns about 1.15-only fields only when kernel 1.14 is selected", () => {
    const p = blueprintProfile();
    p.nodes = [
      newNode({
        tag: "http3-1",
        body: JSON.stringify({ type: "http", server: "p.example.org", server_port: 443, version: 3, disable_version_fallback: true, tls: { enabled: true } }),
      }),
    ];
    p.settings.kernelVersion = "1.15";
    expect(validate(p).some((i) => i.message.includes("1.14 不兼容"))).toBe(false);
    p.settings.kernelVersion = "1.14";
    const warnings = validate(p).filter((i) => i.message.includes("1.14 不兼容"));
    expect(warnings.length).toBeGreaterThanOrEqual(2);
    expect(warnings.every((i) => i.level === "warning")).toBe(true);
  });
});

describe("saveStore failure reporting", () => {
  it("reports quota exhaustion instead of swallowing it", () => {
    const original = globalThis.localStorage;
    const quotaError = Object.assign(new Error("full"), { name: "QuotaExceededError", code: 22 });
    globalThis.localStorage = {
      getItem: () => null,
      setItem: () => {
        throw quotaError;
      },
      removeItem: () => {},
    } as unknown as Storage;
    try {
      expect(saveStore(defaultStore())).toEqual({ ok: false, quota: true });
    } finally {
      globalThis.localStorage = original;
    }
  });
});
