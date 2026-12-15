// Sample profiles covering every node template and feature/platform combination.
// Template placeholders are filled with well-formed values so checks exercise field structure.
// Shared by the schema test and scripts/gen-check-configs.ts (`sing-box check`).
import { readFileSync } from "node:fs";
import { parseJsonc } from "../src/generate";
import { fitImport, importConfig, importNodeLines } from "../src/importer";
import { blueprintProfile, newDnsRule, newGroup, newNode, newRule, newTailnet } from "../src/defaults";
import { TEMPLATES } from "../src/templates";
import type { Profile } from "../src/types";
import { LINKS, SURGE_LINKS, UUID, b64 } from "./subscription-links";

const DUMMY: Record<string, string> = {
  password: "dummy-pass",
  uuid: "bf000d23-0752-40b4-affe-68f7707a9661",
  psk: "dummy-psk",
  auth_str: "dummy",
  username: "user",
  private_key: "YNXtAzepDqRv9H52osJVDQnznT5AM11eCK3ESpwSt04=",
  server_public_key: "nAnuVRj/PQ4Rq5u3wK04XKo3ctzNyToBixfAaixCpRU=",
  server_disco_key: "Hu5SUEdBVlqYlOZKE6LJOypxgtxMvxS1OT3VO/E0RWo=",
  short_id: "0123456789abcdef",
};

function fill(v: any, key = "", parent = ""): any {
  if (Array.isArray(v)) return v.map((x) => fill(x, key, parent));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, k, key)]));
  if (v !== "") return v;
  if (key === "public_key") {
    return parent === "reality" ? "jNXHt1yRo0vDuchQlIP6Z0ZvjT3KtzVI-T4E7RoLJS0" : "Z1XXLsKYkYxuiYjJIkRvtIKFepCYHTgON+GwPq7SOV4=";
  }
  return DUMMY[key] ?? v;
}

/** A template body with placeholders filled. Shadowsocks 2022 needs a base64 key of the cipher's size. */
export function filledBody(templateId: string, extra: object = {}): string {
  const o = fill(parseJsonc(TEMPLATES.find((t) => t.id === templateId)!.body));
  if (o.type === "shadowsocks" && String(o.method).startsWith("2022-")) {
    o.password = String(o.method).includes("128") ? "UPFTpZE0Gb2XVeTW9VNioQ==" : "fuQQqj0+RRUmmQ/to1EvkWkzyEU7m4ZS40+qiz2zmfQ=";
  }
  return JSON.stringify({ ...o, ...extra });
}

/** Everything switched on: all 1.14 templates (but Tor), two tailnets, both lists, ECS, optional rules. */
function fullProfile(): Profile {
  const p = blueprintProfile();
  p.nodes = TEMPLATES.filter((t) => t.id !== "tor" && !t.minVersion).map((t, i) => newNode({ tag: `${t.tagPrefix}-${i}`, body: filledBody(t.id) }));
  Object.assign(p.settings, {
    steam: true,
    blockIcloudQuic: true,
    mixedInbound: { enabled: true, port: 7890, username: "user", password: "pass" },
    clientSubnet: "203.0.113.0/24",
    clashSecret: "s",
    directDomains: ["example.cn", "domain:www.example.org", "domain_keyword:intranet", ".example.org", "198.51.100.0/24", "2001:db8:1::/48"],
    proxyRules: ["intercom.io", "203.0.113.0/24", "2001:db8::/32", "domain_regex:^cdn\\d+\\.example\\.net$", "ip_cidr:198.51.100.0/24"],
    tailnets: [
      newTailnet({ tag: "home", endpoint: '{"state_directory":"ts-home","hostname":"a","accept_routes":true}' }),
      newTailnet({
        tag: "work",
        endpoint: '{"state_directory":"ts-work","hostname":"b","accept_routes":true}',
        exitNode: "gw",
        acceptDefaultResolvers: true,
        routes: ["10.20.0.0/16", "nas.example.com", "domain:nas.lan"],
        asProxy: true,
      }),
    ],
  });
  // Groups: a hand-picked selector, and a url-test that nests it, used as proxy's default.
  const [a, b, c, d] = p.nodes;
  const pick = newGroup({ tag: "pick", type: "selector", members: [a.id, b.id, p.settings.tailnets[1].id], defaultMember: b.id });
  const fast = newGroup({ tag: "fast", type: "urltest", members: [c.id, d.id, pick.id], interval: "5m", tolerance: 100 });
  p.groups = [pick, fast];
  p.settings.proxyDefault = fast.id;
  p.settings.listNodesInProxy = false;
  p.settings.rules = [
    newRule({ outbound: fast.id, lines: ["openai.com", "domain_keyword:claude", "192.0.2.0/24"] }),
    newRule({ outbound: c.id, lines: ["domain:api.example.net"] }),
    newRule({
      outbound: d.id,
      ruleSets: [
        { source: "geosite-netflix", content: "domain" },
        { source: "geoip-jp", content: "ip" },
        { source: "https://rules.example/mixed.json", content: "ip" },
      ],
    }),
  ];
  p.settings.dnsRules = [
    newDnsRule({ server: "tailnet", tailnet: p.settings.tailnets[1].id, lines: ["corp.example.com", "domain_keyword:corp"] }),
    newDnsRule({ lines: ["corp.example.org", "domain_keyword:intra"] }),
    newDnsRule({ server: "remote", lines: ["domain:api.example.org"] }),
    newDnsRule({ custom: '{"type":"udp","server":"192.168.1.1"}', lines: [".", "lan", "home.arpa"] }),
    newDnsRule({
      custom: '{"type":"https","server":"1.1.1.1","path":"/dns-query","tls":{"enabled":true,"server_name":"cloudflare-dns.com"},"detour":"proxy"}',
      lines: ["domain_regex:^cdn\\d+\\.example\\.com$"],
    }),
  ];
  return p;
}

export interface SampleProfile {
  name: string;
  profile: Profile;
  minVersion?: "1.15";
}

export function sampleProfiles(): SampleProfile[] {
  const samples: SampleProfile[] = [{ name: "default", profile: blueprintProfile() }];
  for (const t of TEMPLATES) {
    const p = blueprintProfile();
    p.nodes = [newNode({ tag: t.tagPrefix, body: filledBody(t.id) })];
    samples.push({ name: `tpl-${t.id}`, profile: p, ...(t.minVersion ? { minVersion: t.minVersion } : {}) });
  }
  {
    // 1.15-specific features: MASQUE client (incl. beta.1 address/protocol options), IKEv2 client,
    // Tailcat, HTTP/3 proxy, on_demand endpoints, certificate_sha256.
    const p = fullProfile();
    const firstEndpoint = p.nodes.findIndex((n) => n.tag.startsWith("wg-"));
    p.nodes.splice(
      firstEndpoint,
      0,
      newNode({ tag: "tailcat-1", body: filledBody("tailcat") }),
      newNode({
        tag: "http3-1",
        body: JSON.stringify({
          type: "http",
          server: "proxy.example.org",
          server_port: 443,
          version: 3,
          tls: {
            enabled: true,
            server_name: "proxy.example.org",
            certificate_sha256: ["AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="],
          },
        }),
      }),
    );
    p.nodes.push(
      newNode({
        tag: "masque-1",
        body: filledBody("masque-client", {
          on_demand: true,
          address: ["172.16.0.2/32"],
          protocol: "connect-ip",
          http2_connect_mode: "plain",
          capsule_include_context_id: false,
        }),
      }),
      newNode({ tag: "ikev2-1", body: filledBody("ikev2-client", { on_demand: true }) }),
    );
    p.settings.tailnets[0].endpoint = '{"state_directory":"ts-home","hostname":"a","accept_routes":true,"on_demand":true}';
    samples.push({ name: "full-1.15", profile: p, minVersion: "1.15" });
  }
  {
    // ShadowTLS is meant to be chained: Shadowsocks with detour to it.
    const p = blueprintProfile();
    p.nodes = [
      newNode({ tag: "st", body: filledBody("shadowtls"), inGroups: false }),
      newNode({ tag: "ss", body: filledBody("shadowsocks", { detour: "st" }) }),
    ];
    samples.push({ name: "combo-ss-shadowtls", profile: p });
  }
  for (const platform of ["apple", "android", "windows", "linux"] as const) {
    const p = fullProfile();
    p.settings.platform = platform;
    samples.push({ name: `full-${platform}`, profile: p });
  }
  for (const provider of ["google", "cloudflare", "quad9"] as const) {
    for (const protocol of ["tls", "https"] as const) {
      const p = blueprintProfile();
      p.nodes = [newNode({ tag: "hy2", body: filledBody("hysteria2") })];
      p.settings.remoteDns = { ...p.settings.remoteDns, provider, protocol };
      samples.push({ name: `dns-${provider}-${protocol}`, profile: p });
    }
  }
  {
    // Rules to an endpoint node (WireGuard), a plain node and a group, with RE2-only regex syntax.
    const p = blueprintProfile();
    const wg = newNode({ tag: "wg", body: filledBody("wireguard") });
    const hy2 = newNode({ tag: "hy2", body: filledBody("hysteria2") });
    const g = newGroup({ tag: "pick", members: [hy2.id, wg.id] });
    p.nodes = [hy2, wg];
    p.groups = [g];
    p.settings.directDomains = [".direct.example", "domain_regex:(?i)^LAN\\d+\\."];
    p.settings.rules = [
      newRule({ outbound: wg.id, lines: ["corp.example", "10.30.0.0/16", "fd00:30::/32"] }),
      newRule({ outbound: hy2.id, lines: ["domain_regex:^(?P<host>[a-z]+)\\.cdn\\.example$", "domain_regex:^\\pL+\\.example$", "domain_keyword:tracker"] }),
      newRule({ outbound: g.id, lines: ["domain:api.example", ".sub.example"] }),
    ];
    samples.push({ name: "rules-edge", profile: p });
  }
  {
    // Built-in routing targets, including ordered direct/proxy overlaps and chosen DNS.
    const p = blueprintProfile();
    p.nodes = [newNode({ tag: "hy2", body: filledBody("hysteria2") })];
    p.settings.rules = [
      newRule({ outbound: "proxy", lines: ["proxy.example", "240e:1::/32"], ruleSets: [{ source: "geosite-openai", content: "domain" }] }),
      newRule({ outbound: "direct", lines: ["direct.example", "240e::/20"], ruleSets: [{ source: "geosite-geolocation-cn", content: "domain" }, { source: "geoip-cn", content: "ip" }] }),
      newRule({ outbound: "auto", lines: ["auto.example", "240e::/16"] }),
    ];
    p.settings.proxyRules = ["direct.example", "240e::/20"];
    p.settings.dnsRules = [newDnsRule({ server: "remote", lines: ["direct.example"] })];
    samples.push({ name: "rules-built-in", profile: p });
  }
  {
    const p = blueprintProfile();
    p.nodes = [newNode({ tag: "hy2", body: filledBody("hysteria2") })];
    p.settings.remoteDns = { ...p.settings.remoteDns, provider: "custom" }; // the default custom template
    samples.push({ name: "dns-custom", profile: p });
  }
  {
    // Everything the Clash importer maps, as it comes out of an import.
    const { nodes, groups } = fitImport(importConfig(readFileSync(new URL("./fixtures/clash-mihomo.yaml", import.meta.url), "utf8")));
    samples.push({ name: "clash-import", profile: { ...blueprintProfile(), nodes, groups } });
  }
  {
    const protocols = fitImport(
      importNodeLines(
        [
          '🇭🇰 香港 SS = ss, hk.example.org, 8388, encrypt-method=chacha20-ietf-poly1305, password="a,b=# // \\"hi\\"\\\\ok", udp-relay=true, obfs=http, obfs-host=cdn.example.org, tfo=true',
          "SS2022 = ss, ss.example.org, 443, encrypt-method=2022-blake3-aes-128-gcm, password=AAAAAAAAAAAAAAAAAAAAAA==, shadow-tls-password=secret, shadow-tls-version=3, shadow-tls-sni=www.example.org",
          "snell, jp.example.org, 443, psk=secret, version=4, reuse=true, obfs=http, obfs-host=cdn.example.org",
          "Snell5 = snell, jp2.example.org, 443, psk=secret, version=5, shadow-tls-password=outer, shadow-tls-version=3, shadow-tls-sni=cdn.example.org",
          "Snell6 = snell, jp3.example.org, 443, psk=secret-long-enough, version=6, mode=unshaped",
          `VM = vmess, vm.example.org, 443, username=${UUID}, vmess-aead=true, encrypt-method=chacha20-ietf-poly1305, tls=true, ws=true, ws-path=/chat?key=1, ws-headers="Host:cdn.example.org|X-Token:a,b:c", sni=vm.example.org`,
          `Legacy = vmess, vm2.example.org, 80, username=${UUID}, vmess-aead=false`,
          `Reality = vless, vl.example.org, 443, username=${UUID}, flow=xtls-rprx-vision, reality-public-key=jNXHt1yRo0vDuchQlIP6Z0ZvjT3KtzVI-T4E7RoLJS0, reality-short-id=08, sni=www.example.org`,
          `gRPC = vless, grpc.example.org, 443, username=${UUID}, tls=true, grpc=true, grpc-service-name=service`,
          "trojan, tj.example.org, 443, password=pw, ws=true, ws-http-upgrade=true, ws-path=/up, ws-headers=Host:cdn.example.org, skip-cert-verify=true",
          "Hy2 = hysteria2, hy.example.org, 443, password=pw, download-bandwidth=150, port-hopping=443;30000-35000, port-hopping-interval=30, salamander-password=secret",
          "Gecko = hysteria2, hy2.example.org, 443, password=pw, gecko-password=secret",
          `tuic-v5, tu.example.org, 443, uuid=${UUID}, password=pw, sni=tu.example.org`,
          'anytls, any.example.org, 443, password=pw, alpn="h2,http/1.1"',
          'Web = http, localhost, 8080, joe, "abc,123", headers="X-Test:abc;X-Foo:bar", underlying-proxy=跳板',
          "Off = https, other.example.org, 443, sni=off, server-cert-verify-name=cert.example.org",
          "跳板 = socks5, 192.0.2.1, 1080, user, secret, udp-relay=true, ip-version=prefer-v4",
          'ssh, shell.example.org, 22, username=user, password=pw, server-fingerprint="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIE/TmZBaitXAII0KSvBufEZFKnpLV6le1lwxA/1Wrl8l"',
          "Entry = snell, entry.example.org, 443, psk=pw, version=4, shadow-tls-password=secret, interface=en2",
          "Exit = trojan, exit.example.org, 443, password=pw, underlying-proxy=Entry",
          "[WireGuard office]",
          "private-key = YNXtAzepDqRv9H52osJVDQnznT5AM11eCK3ESpwSt04=",
          "self-ip = 10.20.0.2",
          "self-ip-v6 = fd00::2",
          "mtu = 1280",
          'peer = (public-key = Z1XXLsKYkYxuiYjJIkRvtIKFepCYHTgON+GwPq7SOV4=, allowed-ips = "10.20.0.0/24, fd00::/64", endpoint = [2001:db8::42]:51820, keepalive=25, client-id = 1/2/3)',
          "[Tailscale Home]",
          "auth-key = dummy-key",
          "hostname = surge-device",
          "control-url = https://control.example.org",
          "exit-node = home-gateway",
        ].join("\n"),
      ),
    );
    const p = blueprintProfile();
    p.settings.tailnets = protocols.tailnets;
    samples.push({ name: "surge-protocols", profile: { ...p, nodes: protocols.nodes } });
    const links = fitImport(importNodeLines(b64(SURGE_LINKS.join("\n"))));
    samples.push({ name: "surge-links", profile: { ...blueprintProfile(), nodes: links.nodes } });
    const next = fitImport(
      importNodeLines(
        [
          "h2-connect, h2.example.org, 443, username=user, password=pw",
          "masque, h3.example.org, 443, username=user, password=pw",
          `Pinned = https, web.example.org, 443, server-cert-fingerprint-sha256=${"ab".repeat(32)}`,
        ].join("\n"),
      ),
    );
    samples.push({ name: "surge-1.15", profile: { ...blueprintProfile(), nodes: next.nodes }, minVersion: "1.15" });
  }
  {
    // Every kind of share link, as a base64 subscription delivers them.
    const { nodes, groups } = fitImport(importConfig(b64(LINKS.join("\r\n"))));
    samples.push({ name: "subscription-import", profile: { ...blueprintProfile(), nodes, groups } });
  }
  return samples;
}
