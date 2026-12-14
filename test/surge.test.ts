import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { defaultSettings } from "../src/defaults";
import { generateConfig, validate } from "../src/generate";
import { fitImport, importConfig, type ImportResult } from "../src/importer";
import { curlCommand, subscriptionUrl } from "../src/subscription";
import { b64, b64url, SURGE_LINKS, UUID } from "./subscription-links";

const profile = readFileSync(new URL("./fixtures/surge.conf", import.meta.url), "utf8");
const result = importConfig(profile);
const body = (tag: string, r: ImportResult = result) => JSON.parse(r.nodes.find((n) => n.tag === tag)!.body);
const members = (tag: string, r: ImportResult = result) =>
  r.groups.find((g) => g.tag === tag)?.members.map((id) => [...r.nodes, ...r.groups, ...r.tailnets].find((x) => x.id === id)?.tag);

describe("Surge profiles and standalone policies", () => {
  it("recognizes managed profiles, BOM, CRLF and base64 with comments", () => {
    const tags = result.nodes.map((n) => n.tag);
    expect(tags).toHaveLength(19);
    expect(tags.slice(0, 4)).toEqual(["🇭🇰 香港 SS", "SS2022", "SS2022-shadowtls", "🇯🇵 日本"]);
    for (const input of ["\uFEFF" + profile.replace(/\r?\n/g, "\r\n"), b64(profile), b64url(profile)]) {
      expect(importConfig(input).nodes.map((n) => n.tag)).toEqual(tags);
    }
    expect(result.tailnets.map((t) => t.tag)).toEqual(["家庭"]);
    expect(result.groups.map((g) => g.tag)).toEqual(["选择", "自动", "备选", "合并"]);
    expect(result.notes.join()).toContain("TUIC v4");
    expect(result.notes.join()).toContain("external");
    expect(result.notes.join()).toContain("policy-path");
    expect(result.notes.join()).not.toContain("do-not-print");
  });

  it("reads a policy list, names with spaces, quoted delimiters and positional credentials", () => {
    const list = [
      "; subscription",
      " // comment",
      '香港 01 = HTTPS, [2001:db8::42], 443, bob, "a,=; #b", sni=cdn.example.org # note',
      "备用 = socks5, a.example.org, 1080, alice, abc== // note",
      "手动 = custom, host.example.org, 8388, aes-128-gcm, pwd, https://example.org/file, udp-relay=true",
    ].join("\n");
    for (const r of [importConfig(list), importConfig(b64url(list))]) {
      expect(body("香港 01", r)).toMatchObject({ type: "http", server: "2001:db8::42", username: "bob", password: "a,=; #b", tls: { server_name: "cdn.example.org" } });
      expect(body("备用", r)).toMatchObject({ type: "socks", username: "alice", password: "abc==", network: "tcp" });
      expect(body("手动", r)).toMatchObject({ type: "shadowsocks", method: "aes-128-gcm", password: "pwd" });
    }
    expect(importConfig("A = trojan, host, 443, password=123#456").nodes).toHaveLength(1);
  });

  it("detects region prefixes and tolerates a bad policy or group without consuming YAML", () => {
    for (const name of ["[HK] 01", "HK: 01", "HK, A"]) {
      const line = `"${name}" = http, proxy.example.org, 8080`;
      const input = name.includes(",") ? line : line.replaceAll('"', "");
      expect(importConfig(input).nodes[0].tag).toBe(name);
    }
    const r = importConfig('broken line\n[HK] 01 = http, h, 80\n[Proxy Group]\ninvalid = select, =x\nok = select, [HK] 01');
    expect(members("ok", r)).toEqual(["[HK] 01"]);
    expect(r.notes.join()).toContain("invalid");
    const yaml = 'proxies: [{name: "a = http, h, 80", type: http, server: yaml, port: 8080}]';
    expect(JSON.parse(importConfig(yaml).nodes[0].body).server).toBe("yaml");
  });

  it("keeps valid chains and skips missing or cyclic underlying proxies instead of dialing directly", () => {
    const r = importConfig(`[Proxy]
Good = http, h, 80
Invalid = http, x, 80, underlying-proxy=missing
AlsoInvalid = socks5, y, 1080, underlying-proxy=Invalid
Loop1 = http, z, 80, underlying-proxy=Loop2
Loop2 = http, z, 80, underlying-proxy=Loop1
Valid = trojan, t, 443, password=pw, underlying-proxy=Good
[Proxy Group]
All = select, include-all-proxies=true`);
    expect(r.nodes.map((n) => n.tag)).toEqual(["Good", "Valid"]);
    expect(body("Valid", r).detour).toBe("Good");
    expect(members("All", r)).toEqual(["Good", "Valid"]);
    expect(r.notes.join()).toContain("underlying-proxy");
    expect(r.notes.join()).toContain("循环");
  });

  it("maps SS, Snell versions and nested Shadow TLS without offering helpers as proxies", () => {
    expect(body("🇭🇰 香港 SS")).toMatchObject({
      type: "shadowsocks", password: 'a,b=# // "hi"\\ok', tcp_fast_open: true,
      plugin: "obfs-local", plugin_opts: "obfs=http;obfs-host=cdn.example.org",
    });
    expect(body("SS2022")).toMatchObject({ password: "AAAAAAAAAAAAAAAAAAAAAA==", detour: "SS2022-shadowtls" });
    expect(body("SS2022-shadowtls")).toMatchObject({ type: "shadowtls", version: 3, password: "secret", tls: { server_name: "www.example.org" } });
    expect(body("🇯🇵 日本")).toMatchObject({ type: "snell", version: 4, reuse: true, obfs_mode: "http" });
    expect(body("Snell5")).toMatchObject({ version: 4, detour: "Snell5-shadowtls" });
    expect(body("Snell5-shadowtls")).toMatchObject({ type: "shadowtls", version: 3, password: "outer" });
    expect(result.nodes.find((n) => n.tag === "Snell5-shadowtls")?.inGroups).toBe(false);
    expect(result.notes.join()).toContain("Snell v5");
    expect(body("Snell6")).toMatchObject({ version: 6, mode: "unshaped" });
  });

  it("keeps inner TLS independent of Shadow TLS and avoids helper tag collisions", () => {
    const r = importConfig(`[Proxy]
T-shadowtls = http, other, 8080
T = trojan, t.example.org, 443, password=inner, sni=target.example.org, skip-cert-verify=true, shadow-tls-password=outer, shadow-tls-version=3, shadow-tls-sni=cover.example.org, underlying-proxy=T-shadowtls
no = tuic-v5, t, 443, shadow-tls-password=wrong
[Proxy Group]
All = select, include-all-proxies=true`);
    const t = body("T", r);
    expect(t.tls).toMatchObject({ server_name: "target.example.org", insecure: true });
    expect(t.detour).not.toBe("T-shadowtls");
    const helper = body(t.detour, r);
    expect(helper).toMatchObject({ type: "shadowtls", password: "outer", detour: "T-shadowtls" });
    expect(helper.tls).toEqual({ enabled: true, server_name: "cover.example.org" });
    expect(members("All", r)).toEqual(["T-shadowtls", "T"]);
    expect(r.notes.join()).toContain("Shadow TLS");
  });

  it("binds the outer connection to the requested interface and keeps unsupported options visible", () => {
    const r = importConfig(`[Proxy]
Entry = snell, gateway.example.org, 443, psk=secret, version=4, shadow-tls-password=outer, interface=en2, tfo=1
Exit = http, h, 80, underlying-proxy=Entry
Ignored = wireguard, section-name=wg, shadow-tls-password=secret
#!include https://example.org/private?token=PRIVATE
[Proxy Group]
Smart = smart, Entry, include-all-proxies=true, policy-regex-filter="("
Via = select, Exit, underlying-proxy=Entry`);
    expect(body("Entry", r).bind_interface).toBeUndefined();
    expect(body("Entry-shadowtls", r)).toMatchObject({ bind_interface: "en2", tcp_fast_open: true });
    expect(body("Exit", r)).toMatchObject({ detour: "Entry" });
    expect(r.groups.map((g) => g.tag)).toEqual(["Smart"]);
    expect(members("Smart", r)).toEqual(["Entry"]);
    const notes = r.notes.join();
    for (const hint of ["网卡", "Shadow TLS", "#!include", "policy-regex-filter", "smart", "underlying-proxy"]) expect(notes).toContain(hint);
    expect(notes).not.toContain("PRIVATE");
  });

  it("rejects unsupported ciphers and TLS settings, and converts sni=off without changing verification", () => {
    const r = importConfig(`[Proxy]
Off = https, h.example.org, 443, sni=off, server-cert-verify-name=cert.example.org
Same = https, h.example.org, 443, server-cert-verify-name=h.example.org
Bad = https, h.example.org, 443, sni=s.example.org, server-cert-verify-name=different.example.org
Invalid = ss, h, 8388, encrypt-method=unknown, password=PRIVATE
Unsupported = vless, x, 443, username=user, encryption=PRIVATE
InvalidChain = socks5, y, 1080, underlying-proxy=Unsupported`);
    expect(r.nodes.map((n) => n.tag)).toEqual(["Off", "Same"]);
    expect(body("Off", r).tls).toEqual({ enabled: true, disable_sni: true, server_name: "cert.example.org" });
    expect(r.notes.join()).not.toContain("PRIVATE");
  });

  it("preserves TLS, WebSocket, HTTPUpgrade, gRPC and REALITY fields", () => {
    expect(body("VM")).toMatchObject({
      type: "vmess", security: "chacha20-poly1305", uuid: UUID, tls: { enabled: true, server_name: "vm.example.org" },
      transport: { type: "ws", path: "/chat?key=1", headers: { Host: "cdn.example.org", "X-Token": "a,b:c" } },
    });
    expect(body("VM").alter_id).toBeUndefined();
    expect(body("Reality")).toMatchObject({ type: "vless", uuid: UUID, flow: "xtls-rprx-vision", tls: { reality: { enabled: true, short_id: "08" } } });
    expect(body("gRPC").transport).toEqual({ type: "grpc", service_name: "service" });
    expect(body("Trojan")).toMatchObject({ type: "trojan", tls: { insecure: true }, transport: { type: "httpupgrade", host: "cdn.example.org", path: "/up" } });
    const legacy = importConfig(`old = vmess, host, 80, username=${UUID}, vmess-aead=false`);
    expect(body("old", legacy)).toMatchObject({ security: "aes-128-gcm", alter_id: 1 });
  });

  it("maps port hopping, obfuscation, TUIC v5 aliases and AnyTLS", () => {
    expect(body("Hy2")).toMatchObject({
      type: "hysteria2", password: "pw", server_ports: ["443:443", "30000:35000"], hop_interval: "30s",
      down_mbps: 150, obfs: { type: "salamander", password: "secret" },
    });
    expect(body("TUIC")).toMatchObject({ type: "tuic", uuid: UUID, password: "pw", tls: { alpn: ["h3"] } });
    expect(body("Any")).toMatchObject({ type: "anytls", tls: { alpn: ["h2", "http/1.1"] } });
    const r = importConfig(`gt = hy2, h, 443, password=p, gecko-password=g\nt5 = tuic, t, 443, uuid=${UUID}, password=pass`);
    expect(body("gt", r).obfs).toEqual({ type: "gecko", password: "g" });
    expect(body("t5", r)).toMatchObject({ type: "tuic", uuid: UUID });
  });

  it("keeps HTTP headers, named and positional credentials, detours and host keys", () => {
    expect(body("Web")).toMatchObject({ username: "joe", password: "abc,123", headers: { "X-Test": "abc", "X-Foo": "bar" }, detour: "跳板" });
    expect(body("TLS")).toMatchObject({ username: "user", password: "1234==", tls: { server_name: "web.example.org" } });
    expect(body("跳板")).toMatchObject({ type: "socks", domain_resolver: { server: "local", strategy: "prefer_ipv4" } });
    expect(body("SSH")).toMatchObject({ type: "ssh", user: "user", host_key: [expect.stringMatching(/^ssh-ed25519 /)] });
    const r = importConfig("last = http, h, 80, underlying-proxy=proxy\nproxy = socks5, s, 1080");
    const fitted = fitImport(r);
    expect(JSON.parse(fitted.nodes[0].body).detour).toBe("proxy-2");
  });

  it("uses 1.15 HTTP CONNECT versions for H2 and MASQUE, and preserves pinned certificates", () => {
    const r = importConfig(`two = h2-connect, h2.example.org, 443\nthree = masque, h3.example.org, 443, server-cert-fingerprint-sha256=${"00".repeat(32)}`);
    expect(body("two", r)).toMatchObject({ type: "http", version: 2, disable_version_fallback: true, tls: { enabled: true } });
    expect(body("three", r)).toMatchObject({ type: "http", version: 3, tls: { certificate_sha256: [Buffer.alloc(32).toString("base64")] } });
    expect(r.notes.join()).toContain("1.15");
  });

  it("resolves WireGuard sections, Tailscale, nested groups and filtering in order", () => {
    expect(body("内网")).toMatchObject({
      type: "wireguard", address: ["10.20.0.2/32", "fd00::2/128"], mtu: 1280,
      peers: [{ address: "2001:db8::42", port: 51820, allowed_ips: ["10.20.0.0/24", "fd00::/64"], persistent_keepalive_interval: 25, reserved: [1, 2, 3] }],
    });
    expect(result.tailnets[0]).toMatchObject({ magicDns: true, exitNode: "home-gateway", asProxy: true });
    expect(JSON.parse(result.tailnets[0].endpoint)).toMatchObject({ hostname: "surge-device", auth_key: "dummy-key", control_url: "https://control.example.org" });
    expect(members("选择")).toEqual(["自动", "🇭🇰 香港 SS", "内网", "家庭"]);
    expect(members("自动")).toEqual(["🇭🇰 香港 SS", "🇯🇵 日本", "Hy2"]);
    expect(members("合并")).toEqual(["VM", "🇯🇵 日本", "Web"]);
    expect(result.groups[1]).toMatchObject({ type: "urltest", interval: "5m", tolerance: 80, testUrl: "https://check.example.org/a?x=y" });
    expect(result.groups[2].type).toBe("urltest");
    const { nodes, groups, tailnets } = fitImport(result);
    const p = { version: 2 as const, nodes, groups, settings: { ...defaultSettings(), tailnets } };
    expect(validate(p).filter((issue) => issue.level === "error")).toEqual([]);
    expect(generateConfig(p)).toMatchObject({ endpoints: [{ type: "tailscale" }, { type: "wireguard" }] });
  });

  it("handles multiple WireGuard peers, hex keys and independent tailnet state", () => {
    const key = "11".repeat(32);
    const peer = (n: number) => `(public-key=${key}, endpoint=test.example.org:${n}, allowed-ips=10.0.${n}.0/24, preshared-key=${key}, client-id=010203)`;
    const r = importConfig(`[Proxy]
WG = wireguard, section-name=wg
A = tailscale, section-name=first
B = tailscale, section-name=second
[WireGuard wg]
private-key=${key}
self-ip=10.0.0.1
peer=${peer(1)}, ${peer(2)}
peer=${peer(3)}
[Tailscale first]
interactive-login = true
auto-add-magic-dns-rule = false
[Tailscale second]
auth-key = dummy`);
    const wg = body("WG", r);
    expect(wg.peers).toHaveLength(3);
    expect(wg.private_key).toBe(Buffer.from(key, "hex").toString("base64"));
    expect(wg.peers[2]).toMatchObject({ port: 3, pre_shared_key: wg.private_key, reserved: [1, 2, 3] });
    expect(r.tailnets[0].magicDns).toBe(false);
    expect(new Set(r.tailnets.map((t) => JSON.parse(t.endpoint).state_directory)).size).toBe(2);
  });

  it("skips broken policies independently and avoids leaking credentials in diagnostics", () => {
    const r = importConfig(`[Proxy]
good = http, example.org, 80
wrong = socks5-tls, a, 443, username=x, password=PRIVATE
port = trojan, t, 99999, password=PRIVATE
ws = vmess, v, 443, username=PRIVATE, ws-headers="broken
bad = vless, v, 443, username=PRIVATE, xhttp=true
missing = wireguard, section-name=nope
pin = https, test, 443, server-cert-fingerprint-sha256=PRIVATE
[Proxy Group]
a = select, good, include-other-group=b
b = select, include-other-group=a
[Rule]
ignored = trojan, h, 443, password=PRIVATE`);
    expect(r.nodes.map((n) => n.tag)).toEqual(["good"]);
    for (const msg of ["SOCKS5 over TLS", "端口无效", "引号", "XHTTP", "wireguard nope", "指纹", "循环"]) expect(r.notes.join()).toContain(msg);
    expect(r.notes.join()).not.toContain("PRIVATE");
    expect(() => importConfig("[Proxy]\nold=snell, host, 80, version=3, psk=secret")).toThrow(/Snell/);
    expect(() => importConfig("[Proxy Group]\nexternal=select,policy-path=https://example.org")).toThrow(/policy-path/);
  });

  it("groups repeated warnings and deduplicates members in large base64 subscriptions", () => {
    const policies = Array.from({ length: 500 }, (_, i) => `[JP] ${i} = http, jp${i}.example.org, 8080`);
    const legacy = Array.from({ length: 100 }, (_, i) => `old${i} = tuic, old, 443, token=PRIVATE`);
    const list = [...policies, ...legacy, "[Proxy Group]", "All = select, [JP] 1, [JP] 1, include-all-proxies=true"];
    const r = importConfig(b64(list.join("\n")).match(/.{1,76}/g)!.join("\r\n"));
    expect(r.nodes).toHaveLength(500);
    expect(r.groups[0].members).toHaveLength(500);
    expect(r.groups[0].members.slice(0, 2)).toEqual([r.nodes[1].id, r.nodes[0].id]);
    expect(r.notes).toHaveLength(1);
    expect(r.notes[0]).toMatch(/100 个/);
    expect(r.notes[0]).not.toMatch(/PRIVATE|old99/);
  });
});

describe("Surge links and subscription URL helpers", () => {
  it("accepts Shadowrocket VMess and SS links as well as the Shadow TLS plugin", () => {
    const r = importConfig([
      ...SURGE_LINKS,
      "ss://aes-128-gcm:inner@ss.example.org:443?shadow-tls=INVALID#Fail",
    ].join("\n"));
    expect(body("VM", r)).toMatchObject({
      type: "vmess", uuid: UUID, security: "aes-128-gcm", tls: { server_name: "vm.example.org" },
      transport: { type: "ws", path: "/chat", headers: { Host: "www.example.org" } },
    });
    for (const name of ["SS", "Plugin"]) {
      expect(body(`${name}-shadowtls`, r)).toMatchObject({ type: "shadowtls", version: 3, password: "outer", tls: { server_name: "cover.example.org" } });
    }
    expect(r.nodes.map((n) => n.tag)).not.toContain("Fail");
    expect(r.notes.join()).not.toContain("INVALID");
  });

  it("preserves certificate hashes in TLS share links and does not import an HTTP URL as a node", () => {
    const fingerprint = "ab".repeat(32);
    const r = importConfig([
      `hy2://pw@h:443?pinSHA256=${fingerprint}&insecure=1#Hy`,
      `https://user:pw@web:443?sni=alt.example.org&pcs=${fingerprint}#Web`,
      "https://panel.example.org/download?token=PRIVATE",
      "socks5+tls://user:PRIVATE@web:443#TLS",
    ].join("\n"));
    expect(r.nodes.map((n) => n.tag)).toEqual(["Hy", "Web"]);
    for (const tag of ["Hy", "Web"]) {
      expect(body(tag, r).tls.certificate_sha256).toEqual([Buffer.from(fingerprint, "hex").toString("base64")]);
      expect(body(tag, r).tls.insecure).toBeUndefined();
    }
    expect(body("Web", r).tls.server_name).toBe("alt.example.org");
    const proxy = importConfig("https://user:pw@web:443?sni=alt.example.org#Web");
    expect(body("Web", proxy).tls.server_name).toBe("alt.example.org");
    expect(r.notes.join()).toContain("1.15");
    expect(r.notes.join()).not.toContain("PRIVATE");
  });

  it("converts Snell, SSH and Trojan-Go links and reports unsupported links without passwords", () => {
    const r = importConfig([
      ...SURGE_LINKS,
      "tuic://PRIVATE@host:443#old",
    ].join("\n"));
    expect(body("Snell", r)).toMatchObject({ type: "snell", psk: "a+b", version: 4, obfs_mode: "http" });
    expect(body("SSH", r)).toMatchObject({ type: "ssh", user: "user", password: "p@ss" });
    expect(body("TJ", r).transport).toMatchObject({ type: "ws", path: "/ws" });
    expect(r.notes.join()).toContain("TUIC v4");
    expect(r.notes.join()).not.toContain("PRIVATE");
  });

  it("unwraps encoded Surge links and managed headers and only accepts HTTP(S) targets", () => {
    const target = "https://example.org/path?token=a%2Bb&x=1";
    for (const scheme of ["surge:///", "surgeconfig:///", "surge://"]) {
      const link = `${scheme}install-config?url=${encodeURIComponent(target)}`;
      expect(subscriptionUrl(link)?.url.href).toBe(target);
      expect(subscriptionUrl(link)?.surge).toBe(true);
      expect(() => importConfig(link)).toThrow(/订阅地址/);
    }
    expect(subscriptionUrl(`#!MANAGED-CONFIG ${target} interval=60`)?.url.href).toBe(target);
    const literal = "https://example.org/sub?token=a+b%2Fc&flag=surge";
    expect(subscriptionUrl(`surge:///install-config?url=${literal}`)?.url.href).toBe(literal);
    expect(subscriptionUrl(`surge:///install-config?url=${encodeURIComponent(literal)}`)?.url.href).toBe(literal);
    expect(subscriptionUrl("surge:///install-config?url=https%3A%2F%2Fexample.org%0Asecret")).toBeNull();
    expect(subscriptionUrl(profile)).toBeNull();
    expect(subscriptionUrl("surge:///install-config?url=javascript%3Ahi")).toBeNull();
    expect(subscriptionUrl("surge:///install-module?url=https://example.org")).toBeNull();
    expect(subscriptionUrl("https://example.org/abc.conf")?.surge).toBe(true);
    expect(subscriptionUrl(target)?.surge).toBe(false);
    expect(curlCommand(target, "surge")).toBe(`curl -fsSL -A 'Surge/6.0' '${target}' -o subscription.conf`);
  });
});
