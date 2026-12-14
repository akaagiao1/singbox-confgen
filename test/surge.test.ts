import { describe, expect, it } from "vitest";
import { defaultSettings } from "../src/defaults";
import { generateConfig, validate } from "../src/generate";
import { fitImport, importConfig, importNodeLines, type ImportResult } from "../src/importer";
import { b64, b64url, SURGE_LINKS, UUID } from "./subscription-links";

const body = (tag: string, r: ImportResult) => JSON.parse(r.nodes.find((n) => n.tag === tag)!.body);

describe("Surge proxy protocols (named, nameless and standalone blocks)", () => {
  it("parses nameless single-line Surge protocols across every supported server type", () => {
    const lines = [
      'http, 1.2.3.4, 8080, bob, "a,=; #b" # inline note',
      "https, [2001:db8::42], 443, username=alice, password=abc==, sni=cdn.example.org",
      "h2-connect, h2.example.org, 443, username=u, password=p",
      "socks5, 192.0.2.1, 1080, user, pass, udp-relay=true",
      "ss, ss.example.org, 8388, encrypt-method=chacha20-ietf-poly1305, password=pw, obfs=http, obfs-host=cdn.example.org",
      "snell, jp.example.org, 8000, psk=secret, version=4, reuse=true",
      `vmess, vm.example.org, 443, username=${UUID}, vmess-aead=true, tls=true, ws=true, ws-path=/ws`,
      "trojan, tj.example.org, 443, password=pw, sni=tj.example.org",
      `tuic-v5, tu.example.org, 443, uuid=${UUID}, password=pw`,
      "hysteria2, hy.example.org, 443, password=pw, port-hopping=443;30000-35000, salamander-password=ob",
      "masque, mq.example.org, 443, username=u, password=p",
      'anytls, any.example.org, 443, password=pw, alpn="h2,http/1.1"',
      `vless, vl.example.org, 443, username=${UUID}, flow=xtls-rprx-vision, reality-public-key=jNXHt1yRo0vDuchQlIP6Z0ZvjT3KtzVI-T4E7RoLJS0, reality-short-id=08, sni=www.microsoft.com`,
      'ssh, sh.example.org, 22, username=root, password=pw, server-fingerprint="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIE/TmZBaitXAII0KSvBufEZFKnpLV6le1lwxA/1Wrl8l"',
    ];
    const r = importNodeLines(lines.join("\n"));
    expect(r.nodes.map((n) => n.tag)).toEqual([
      "1.2.3.4:8080",
      "2001:db8::42:443",
      "h2.example.org:443",
      "192.0.2.1:1080",
      "ss.example.org:8388",
      "jp.example.org:8000",
      "vm.example.org:443",
      "tj.example.org:443",
      "tu.example.org:443",
      "hy.example.org:443",
      "mq.example.org:443",
      "any.example.org:443",
      "vl.example.org:443",
      "sh.example.org:22",
    ]);
    expect(body("1.2.3.4:8080", r)).toMatchObject({ type: "http", username: "bob", password: "a,=; #b" });
    expect(body("2001:db8::42:443", r)).toMatchObject({ type: "http", server: "2001:db8::42", tls: { server_name: "cdn.example.org" } });
    expect(body("h2.example.org:443", r)).toMatchObject({ type: "http", version: 2, disable_version_fallback: true, tls: { enabled: true } });
    expect(body("192.0.2.1:1080", r)).toMatchObject({ type: "socks", version: "5", username: "user", password: "pass" });
    expect(body("ss.example.org:8388", r)).toMatchObject({ type: "shadowsocks", plugin: "obfs-local", plugin_opts: "obfs=http;obfs-host=cdn.example.org" });
    expect(body("jp.example.org:8000", r)).toMatchObject({ type: "snell", version: 4, reuse: true });
    expect(body("vm.example.org:443", r)).toMatchObject({ type: "vmess", uuid: UUID, transport: { type: "ws", path: "/ws" } });
    expect(body("tj.example.org:443", r)).toMatchObject({ type: "trojan", password: "pw", tls: { server_name: "tj.example.org" } });
    expect(body("tu.example.org:443", r)).toMatchObject({ type: "tuic", uuid: UUID, password: "pw", tls: { alpn: ["h3"] } });
    expect(body("hy.example.org:443", r)).toMatchObject({ type: "hysteria2", server_ports: ["443:443", "30000:35000"], obfs: { type: "salamander", password: "ob" } });
    expect(body("mq.example.org:443", r)).toMatchObject({ type: "http", version: 3, disable_version_fallback: true, tls: { enabled: true } });
    expect(body("any.example.org:443", r)).toMatchObject({ type: "anytls", tls: { alpn: ["h2", "http/1.1"] } });
    expect(body("vl.example.org:443", r)).toMatchObject({ type: "vless", flow: "xtls-rprx-vision", tls: { reality: { enabled: true, short_id: "08" } } });
    expect(body("sh.example.org:22", r)).toMatchObject({ type: "ssh", user: "root", password: "pw", host_key: [expect.stringMatching(/^ssh-ed25519 /)] });
    expect(r.notes.join()).toContain("1.15");
    // Works via importConfig too, including BOM, CRLF and base64.
    for (const input of ["\uFEFF" + lines.join("\r\n"), b64(lines.join("\n")), b64url(lines.join("\n"))]) {
      expect(importConfig(input).nodes.map((n) => n.tag)).toEqual(r.nodes.map((n) => n.tag));
    }
  });

  it("handles named policies, optional [Proxy] header, duplicate nameless lines and edge names", () => {
    const list = [
      "; comment",
      "[Proxy]",
      '香港 01 = HTTPS, [2001:db8::42], 443, bob, "a,=; #b", sni=cdn.example.org # note',
      "备用 = socks5, a.example.org, 1080, alice, abc== // note",
      "手动 = custom, host.example.org, 8388, aes-128-gcm, pwd, https://example.org/file, udp-relay=true",
      "ss, 01 = trojan, h.example.org, 443, password=123#456",
      "trojan, dup.example.org, 443, password=p1",
      "trojan, dup.example.org, 443, password=p2",
    ].join("\n");
    const r = importNodeLines(list);
    expect(r.nodes.map((n) => n.tag)).toEqual(["香港 01", "备用", "手动", "ss, 01", "dup.example.org:443", "dup.example.org:443 2"]);
    expect(body("香港 01", r)).toMatchObject({ type: "http", username: "bob", password: "a,=; #b" });
    expect(body("备用", r)).toMatchObject({ type: "socks", network: "tcp" });
    expect(body("手动", r)).toMatchObject({ type: "shadowsocks", method: "aes-128-gcm", password: "pwd" });
    expect(body("ss, 01", r)).toMatchObject({ type: "trojan", password: "123#456" });

    for (const name of ["[HK] 01", "HK: 01", "HK, A"]) {
      const line = name.includes(",") ? `"${name}" = http, proxy.example.org, 8080` : `${name} = http, proxy.example.org, 8080`;
      expect(importNodeLines(line).nodes[0].tag).toBe(name);
    }
    // YAML is still parsed as Clash by importConfig, and rejected cleanly by importNodeLines.
    const yaml = 'proxies: [{name: "a = http, h, 80", type: http, server: yaml, port: 8080}]';
    expect(JSON.parse(importConfig(yaml).nodes[0].body).server).toBe("yaml");
    expect(() => importNodeLines(yaml)).toThrow(/完整配置文件/);
  });

  it("rejects full Surge .conf profiles and [Proxy Group] sections", () => {
    const conf = `[General]\ndns-server = system\n[Proxy]\nA = http, h.example.org, 80\n[Proxy Group]\nG = select, A`;
    expect(() => importNodeLines(conf)).toThrow(/完整 Surge 配置文件/);
    expect(() => importConfig(conf)).toThrow(/完整 Surge 配置文件/);
    expect(() => importConfig("#!MANAGED-CONFIG https://panel.example.org/sub\nA = http, h.example.org, 80")).toThrow(/完整 Surge 配置文件/);
    expect(() => importNodeLines("[Proxy Group]\nAll = select, DIRECT")).toThrow(/完整 Surge 配置文件/);
  });

  it("mixes Surge proxy lines and share links in either order", () => {
    const surgeFirst = [
      "香港 = trojan, hk.example.org, 443, password=pw",
      "snell, jp.example.org, 443, psk=secret, version=4",
      "hy2://pw@us.example.org:443?sni=us.example.org#美国",
    ].join("\n");
    const linkFirst = [
      "hy2://pw@us.example.org:443?sni=us.example.org#美国",
      "snell, jp.example.org, 443, psk=secret, version=4",
      "香港 = trojan, hk.example.org, 443, password=pw",
    ].join("\n");
    expect(importNodeLines(surgeFirst).nodes.map((n) => n.tag)).toEqual(["香港", "jp.example.org:443", "美国"]);
    expect(importNodeLines(linkFirst).nodes.map((n) => n.tag)).toEqual(["美国", "jp.example.org:443", "香港"]);
    expect(importConfig(linkFirst).nodes.map((n) => n.tag)).toEqual(["美国", "jp.example.org:443", "香港"]);
  });

  it("supports WireGuard and Tailscale via reference lines or standalone protocol blocks", () => {
    const key = "11".repeat(32);
    const peer = (n: number) => `(public-key=${key}, endpoint=test.example.org:${n}, allowed-ips=10.0.${n}.0/24, preshared-key=${key}, client-id=010203)`;
    // Both referenced (named & nameless) and standalone blocks work without [Proxy] or .conf boilerplate.
    const text = `
WG = wireguard, section-name=wg
[WireGuard wg]
private-key = ${key}
self-ip = 10.0.0.1
peer = ${peer(1)}, ${peer(2)}
peer = ${peer(3)}

[WireGuard standalone-wg]
private-key = YNXtAzepDqRv9H52osJVDQnznT5AM11eCK3ESpwSt04=
self-ip = 10.20.0.2
self-ip-v6 = fd00::2
mtu = 1280
peer = (public-key = Z1XXLsKYkYxuiYjJIkRvtIKFepCYHTgON+GwPq7SOV4=, allowed-ips = "10.20.0.0/24, fd00::/64", endpoint = [2001:db8::42]:51820, keepalive=25, client-id = 1/2/3)

tailscale, section-name=first
[Tailscale first]
interactive-login = true
auto-add-magic-dns-rule = false

[Tailscale home]
auth-key = dummy
hostname = surge-device
exit-node = home-gateway
`;
    const r = importNodeLines(text);
    expect(r.nodes.map((n) => n.tag)).toEqual(["WG", "standalone-wg"]);
    expect(body("WG", r).peers).toHaveLength(3);
    expect(body("WG", r).private_key).toBe(Buffer.from(key, "hex").toString("base64"));
    expect(body("standalone-wg", r)).toMatchObject({
      type: "wireguard",
      address: ["10.20.0.2/32", "fd00::2/128"],
      mtu: 1280,
      peers: [{ address: "2001:db8::42", port: 51820, reserved: [1, 2, 3] }],
    });
    expect(r.tailnets.map((t) => t.tag)).toEqual(["first", "home"]);
    expect(r.tailnets[0].magicDns).toBe(false);
    expect(r.tailnets[1]).toMatchObject({ magicDns: true, exitNode: "home-gateway", asProxy: true });
    expect(new Set(r.tailnets.map((t) => JSON.parse(t.endpoint).state_directory)).size).toBe(2);

    const { nodes, tailnets } = fitImport(r);
    const p = { version: 2 as const, nodes, groups: [], settings: { ...defaultSettings(), tailnets } };
    expect(validate(p).filter((issue) => issue.level === "error")).toEqual([]);
    expect(generateConfig(p)).toMatchObject({ endpoints: [{ type: "tailscale" }, { type: "tailscale" }, { type: "wireguard" }, { type: "wireguard" }] });
  });

  it("appends cleanly to an existing profile: renames clashes and preserves detours to existing or renamed nodes", () => {
    // 1) underlying-proxy pointing to an existing node in the active profile is kept intact.
    const chainToExisting = importNodeLines("Exit = trojan, exit.example.org, 443, password=pw, underlying-proxy=ExistingEntry", ["ExistingEntry"]);
    const fittedExisting = fitImport(chainToExisting, ["ExistingEntry"]);
    expect(fittedExisting.nodes.map((n) => n.tag)).toEqual(["Exit"]);
    expect(JSON.parse(fittedExisting.nodes[0].body).detour).toBe("ExistingEntry");

    // 2) Clashing tags are renamed and internal detours follow the renamed tag.
    const clashingBatch = importNodeLines(
      [
        "Entry = snell, entry.example.org, 443, psk=pw, version=4",
        "Exit = trojan, exit.example.org, 443, password=pw, underlying-proxy=Entry",
      ].join("\n"),
      ["Entry"],
    );
    const fittedClash = fitImport(clashingBatch, ["Entry"]);
    expect(fittedClash.nodes.map((n) => n.tag)).toEqual(["Entry-2", "Exit"]);
    expect(fittedClash.renamed).toEqual(["Entry → Entry-2"]);
    expect(JSON.parse(fittedClash.nodes[1].body).detour).toBe("Entry-2");

    // 3) Missing or cyclic chains are still skipped rather than dialing directly.
    const broken = importNodeLines(
      [
        "Good = http, h, 80",
        "Invalid = http, x, 80, underlying-proxy=missing",
        "AlsoInvalid = socks5, y, 1080, underlying-proxy=Invalid",
        "Loop1 = http, z, 80, underlying-proxy=Loop2",
        "Loop2 = http, z, 80, underlying-proxy=Loop1",
      ].join("\n"),
      ["ExistingEntry"],
    );
    expect(broken.nodes.map((n) => n.tag)).toEqual(["Good"]);
    expect(broken.notes.join()).toContain("underlying-proxy");
    expect(broken.notes.join()).toContain("循环");
  });

  it("maps Snell versions, Shadow TLS isolation, interface binding and TLS verification options", () => {
    const r = importNodeLines(
      [
        "Snell5 = snell, jp.example.org, 443, psk=secret, version=5, shadow-tls-password=outer, shadow-tls-version=3, shadow-tls-sni=cdn.example.org, interface=en2, tfo=1",
        "Snell6 = snell, jp2.example.org, 443, psk=secret-long-enough, version=6, mode=unshaped",
        "T-shadowtls = http, other, 8080",
        "T = trojan, t.example.org, 443, password=inner, sni=target.example.org, skip-cert-verify=true, shadow-tls-password=outer, shadow-tls-version=3, shadow-tls-sni=cover.example.org, underlying-proxy=T-shadowtls",
        "Off = https, h.example.org, 443, sni=off, server-cert-verify-name=cert.example.org",
        `Pinned = https, web.example.org, 443, server-cert-fingerprint-sha256=${"00".repeat(32)}`,
        `LegacyVM = vmess, host, 80, username=${UUID}, vmess-aead=false`,
        "Gecko = hy2, h, 443, password=p, gecko-password=g",
        `TUIC5 = tuic, t, 443, uuid=${UUID}, password=pass`,
      ].join("\n"),
    );
    expect(body("Snell5", r)).toMatchObject({ version: 4, detour: "Snell5-shadowtls" });
    expect(body("Snell5", r).bind_interface).toBeUndefined();
    expect(body("Snell5-shadowtls", r)).toMatchObject({ type: "shadowtls", version: 3, password: "outer", bind_interface: "en2", tcp_fast_open: true });
    expect(r.nodes.find((n) => n.tag === "Snell5-shadowtls")?.inGroups).toBe(false);
    expect(body("Snell6", r)).toMatchObject({ version: 6, mode: "unshaped" });
    expect(body("T", r).tls).toMatchObject({ server_name: "target.example.org", insecure: true });
    expect(body("T", r).detour).not.toBe("T-shadowtls");
    expect(body(body("T", r).detour, r)).toMatchObject({ type: "shadowtls", detour: "T-shadowtls", tls: { server_name: "cover.example.org" } });
    expect(body("Off", r).tls).toEqual({ enabled: true, disable_sni: true, server_name: "cert.example.org" });
    expect(body("Pinned", r).tls.certificate_sha256).toEqual([Buffer.alloc(32).toString("base64")]);
    expect(body("LegacyVM", r)).toMatchObject({ security: "aes-128-gcm", alter_id: 1 });
    expect(body("Gecko", r).obfs).toEqual({ type: "gecko", password: "g" });
    expect(body("TUIC5", r)).toMatchObject({ type: "tuic", uuid: UUID });
    expect(r.notes.join()).toContain("Snell v5");
    expect(r.notes.join()).toContain("网卡");
    expect(r.notes.join()).toContain("1.15");
  });

  it("reports unsupported Surge protocols cleanly without leaking credentials and groups repeated skips", () => {
    const r = importNodeLines(
      [
        "good = http, example.org, 80",
        "trust-tunnel, 192.168.20.62, 443, username=u, password=PRIVATE",
        "external, exec=/usr/bin/example",
        "wrong = socks5-tls, a, 443, username=x, password=PRIVATE",
        "oldtuic = tuic, old.example.org, 443, token=PRIVATE",
        "bad = vless, v, 443, username=PRIVATE, xhttp=true",
        "enc = vless, x, 443, username=user, encryption=PRIVATE",
        "port = trojan, t, 99999, password=PRIVATE",
        'ws = vmess, v, 443, username=PRIVATE, ws-headers="broken',
        "missing = wireguard, section-name=nope",
        "pin = https, test, 443, server-cert-fingerprint-sha256=PRIVATE",
      ].join("\n"),
    );
    expect(r.nodes.map((n) => n.tag)).toEqual(["good"]);
    for (const msg of ["Trust Tunnel", "external", "SOCKS5 over TLS", "TUIC v4", "XHTTP", "encryption", "端口无效", "引号", "wireguard nope", "指纹"]) {
      expect(r.notes.join()).toContain(msg);
    }
    expect(r.notes.join()).not.toContain("PRIVATE");
    expect(() => importNodeLines("snell, host, 80, version=3, psk=secret")).toThrow(/Snell/);

    // Repeated skips in a large list are grouped by reason.
    const large = [
      ...Array.from({ length: 200 }, (_, i) => `[JP] ${i} = http, jp${i}.example.org, 8080`),
      ...Array.from({ length: 50 }, (_, i) => `old${i} = tuic, old, 443, token=PRIVATE`),
    ].join("\n");
    const big = importNodeLines(b64(large).match(/.{1,76}/g)!.join("\r\n"));
    expect(big.nodes).toHaveLength(200);
    expect(big.notes).toHaveLength(1);
    expect(big.notes[0]).toMatch(/50 个/);
    expect(big.notes[0]).not.toMatch(/PRIVATE|old49/);
  });
});

describe("Share links for Surge-adjacent protocols", () => {
  it("converts Shadowrocket VMess, SS + Shadow TLS, Snell, SSH, Trojan-Go and pinned certs", () => {
    const fingerprint = "ab".repeat(32);
    const r = importNodeLines(
      [
        ...SURGE_LINKS,
        `hy2://pw@h:443?pinSHA256=${fingerprint}&insecure=1#Hy`,
        `https://user:pw@web:443?sni=alt.example.org&pcs=${fingerprint}#Web`,
        "https://panel.example.org/download?token=PRIVATE",
        "socks5+tls://user:PRIVATE@web:443#TLS",
        "tt://user:PRIVATE@tt.example.org:443#TT",
        "tuic://PRIVATE@host:443#old",
        "ss://aes-128-gcm:inner@ss.example.org:443?shadow-tls=INVALID#Fail",
      ].join("\n"),
    );
    expect(body("VM", r)).toMatchObject({
      type: "vmess",
      uuid: UUID,
      security: "aes-128-gcm",
      tls: { server_name: "vm.example.org" },
      transport: { type: "ws", path: "/chat", headers: { Host: "www.example.org" } },
    });
    for (const name of ["SS", "Plugin"]) {
      expect(body(`${name}-shadowtls`, r)).toMatchObject({ type: "shadowtls", version: 3, password: "outer", tls: { server_name: "cover.example.org" } });
    }
    expect(body("Snell", r)).toMatchObject({ type: "snell", psk: "a+b", version: 4, obfs_mode: "http" });
    expect(body("SSH", r)).toMatchObject({ type: "ssh", user: "user", password: "p@ss" });
    expect(body("TJ", r).transport).toMatchObject({ type: "ws", path: "/ws" });
    for (const tag of ["Hy", "Web"]) {
      expect(body(tag, r).tls.certificate_sha256).toEqual([Buffer.from(fingerprint, "hex").toString("base64")]);
      expect(body(tag, r).tls.insecure).toBeUndefined();
    }
    expect(r.nodes.map((n) => n.tag)).not.toContain("Fail");
    expect(r.notes.join()).toContain("TUIC v4");
    expect(r.notes.join()).toContain("Trust Tunnel");
    expect(r.notes.join()).not.toContain("PRIVATE");
    expect(r.notes.join()).not.toContain("INVALID");
    expect(() => importNodeLines("https://panel.example.org/sub?token=abc")).toThrow(/网址/);
  });
});
