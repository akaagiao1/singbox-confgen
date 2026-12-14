// Surge proxy protocol lines (named or nameless) and standalone WireGuard / Tailscale blocks.
// Full Surge .conf profiles and [Proxy Group] sections are intentionally not imported; policies
// normalize to the same intermediate proxy dict as share links so src/clash.ts handles conversion.
// https://manual.nssurge.com/policy/proxy.html

import { importProxyList, shortList } from "./clash";
import { newTailnet } from "./defaults";
import type { ImportResult } from "./importer";
import type { Tailnet } from "./types";

type Json = Record<string, any>;
type Options = Record<string, string | undefined>;
type Sections = Map<string, string[]>;
const SECTION = /^\[\s*([^\]]+?)\s*\](?:\s+(?:#|;|\/\/).*)?$/;
const COMMENT = /^(?:#|;|\/\/)/;
const BUILTIN = /^(?:direct|reject(?:-drop|-no-drop|-tinygif)?)$/i;
const CONFIG_SECTION = /^(?:general|replica|proxy\s+group|rule|host|url\s+rewrite|header\s+rewrite|map\s+local|body\s+rewrite|mitm|script|panel|ssid\s+setting)$/i;
const SERVER_PROTOCOLS = new Set([
  "http", "https", "h2-connect",
  "socks5", "socks5-tls",
  "ss", "custom",
  "snell", "vmess", "vless", "trojan",
  "tuic", "tuic-v5",
  "hysteria2", "hy2",
  "masque", "anytls", "trust-tunnel", "ssh",
]);
const SECTION_PROTOCOLS = new Set(["wireguard", "tailscale"]);
const ALL_PROTOCOLS = new Set([...SERVER_PROTOCOLS, ...SECTION_PROTOCOLS, "external"]);
const SS_METHODS = new Set([
  "none", "2022-blake3-aes-128-gcm", "2022-blake3-aes-256-gcm", "2022-blake3-chacha20-poly1305",
  "aes-128-gcm", "aes-192-gcm", "aes-256-gcm", "chacha20-ietf-poly1305", "xchacha20-ietf-poly1305",
  "aes-128-ctr", "aes-192-ctr", "aes-256-ctr", "aes-128-cfb", "aes-192-cfb", "aes-256-cfb",
  "rc4-md5", "chacha20-ietf", "xchacha20",
]);

/** Full Surge profile headers / non-proxy sections that belong to a .conf file, not node lines. */
export function isSurgeFullConfig(text: string): boolean {
  for (const raw of text.split(/\r\n?|\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#!MANAGED-CONFIG\b/i.test(line)) return true;
    const header = SECTION.exec(line);
    if (header && CONFIG_SECTION.test(header[1])) return true;
  }
  return false;
}

/** Whether a single line looks like a nameless Surge protocol declaration (`trojan, host, 443, ...`). */
function isNamelessSurgeLine(line: string): boolean {
  const match = /^([a-z][\w-]*)\s*,(.*)$/i.exec(line);
  if (!match) return false;
  const type = match[1].toLowerCase();
  if (!ALL_PROTOCOLS.has(type)) return false;
  const rest = match[2];
  const comma = rest.indexOf(",");
  const second = (comma < 0 ? rest : rest.slice(0, comma)).trim();
  if (!second) return false;
  if (SERVER_PROTOCOLS.has(type)) return !second.includes("=");
  return /^[\w-]+\s*=/.test(second);
}

/** Recognizes Surge proxy protocol lines (with or without `name =` or `[Proxy]`) and WG/TS blocks. */
export function isSurgeProxies(text: string): boolean {
  if (isSurgeFullConfig(text)) return false;
  for (const raw of text.split(/\r\n?|\n/)) {
    const line = raw.trim();
    if (!line || COMMENT.test(line)) continue;
    const header = SECTION.exec(line);
    if (header) {
      if (/^(?:wireguard|tailscale)\s+.+$/i.test(header[1])) return true;
      if (/^proxy$/i.test(header[1])) continue;
      return false;
    }
    if (/^(?:\{|---$|(?:proxies|proxy-groups|proxy-providers)\s*:)/i.test(line)) return false;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(line)) continue;
    if (isNamelessSurgeLine(line)) return true;
    if (/^[^=]+=\s*[a-z][\w-]*\s*,/i.test(line)) return true;
    if (/^[\w-]+\s*:/.test(line)) return false;
  }
  return false;
}

function unquote(value: string): string {
  const s = value.trim();
  if (s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1).replace(/\\(["\\])/g, "$1");
  return s;
}

/** Commas inside quotes or a WireGuard peer record belong to the value. Inline comments
 * require preceding whitespace, so URLs, passwords and port-hopping lists stay intact. */
function fields(line: string, peerList = false): string[] {
  const result: string[] = [];
  let start = 0;
  let quoted = false;
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted && ch === "\\") {
      i++;
      continue;
    }
    if (ch === '"') quoted = !quoted;
    if (quoted) continue;
    if (i && /\s/.test(line[i - 1]) && (ch === "#" || ch === ";" || line.startsWith("//", i))) {
      line = line.slice(0, i);
      break;
    }
    if (peerList && ch === "(") depth++;
    if (peerList && ch === ")") depth--;
    if (ch === "," && !depth) {
      result.push(line.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (quoted || depth) throw new Error("引号或括号未配对");
  result.push(line.slice(start).trim());
  return result;
}

function options(items: string[]): Options {
  const result: Options = Object.create(null);
  for (const item of items) {
    if (!item) continue;
    const eq = item.indexOf("=");
    if (eq < 1) throw new Error("参数应写成 key=value，含逗号的值请用双引号括起来");
    result[item.slice(0, eq).trim().toLowerCase()] = unquote(item.slice(eq + 1));
  }
  return result;
}

function required(value: string | undefined, key: string): string {
  if (!value) throw new Error(`缺少 ${key}`);
  return value;
}

const yes = (v?: string) => /^(true|yes|1|on)$/i.test(v ?? "");
const csv = (s?: string) => s?.split(",").map((v) => v.trim()).filter(Boolean) ?? [];
const stripBrackets = (host: string) => host.replace(/^\[([^\]]+)\]$/, "$1");

function portNumber(s: string): number {
  if (!/^\d+$/.test(s) || Number(s) < 1 || Number(s) > 65535) throw new Error("端口无效");
  return Number(s);
}

function headers(value: string | undefined, separator: string): Options | undefined {
  if (!value) return;
  const out: Options = Object.create(null);
  for (const field of value.split(separator)) {
    const colon = field.indexOf(":");
    if (colon < 1 || /<random-string\(/i.test(field)) throw new Error("无法转换请求头");
    out[field.slice(0, colon).trim()] = field.slice(colon + 1).trim();
  }
  return out;
}

function hexToBase64(hex: string): string {
  return btoa(hex.replace(/../g, (byte) => String.fromCharCode(parseInt(byte, 16))));
}

const families: Options = { "v4-only": "ipv4", "v6-only": "ipv6", "prefer-v4": "ipv4-prefer", "prefer-v6": "ipv6-prefer" };
function boundInterface(o: Options, notes: Set<string>): string | undefined {
  if (o.interface) {
    notes.add("已保留 interface 指定的出口网卡，换设备后请核对 bind_interface");
    if (yes(o["allow-other-interface"])) notes.add("不支持 allow-other-interface，指定的网卡不可用时不会自动切换");
    if (yes(o["dns-follow-interface"])) notes.add("未转换 dns-follow-interface，节点域名仍按生成器的 DNS 策略解析");
  }
  return o.interface;
}

function dialOptions(o: Options, notes: Set<string>): Json {
  const upstream = o["underlying-proxy"];
  if (upstream && !/^direct$/i.test(upstream)) {
    if (o.interface) notes.add("有 underlying-proxy 时由上游决定出口网卡，请在上游节点检查 interface");
    return { "dialer-proxy": upstream };
  }
  return { tfo: yes(o.tfo), "ip-version": families[o["ip-version"] ?? ""], "interface-name": boundInterface(o, notes) };
}

/** Keep certificate validation intact. sing-box has one name for SNI and verification,
 * except when SNI is explicitly disabled. Certificate pins cover the full DER certificate. */
export function tlsIdentity(server: string, sni: string | undefined, verify: string | undefined, pin: string | undefined, notes: Set<string>): Json {
  const off = sni?.toLowerCase() === "off";
  if (verify && !off && verify !== (sni || server)) throw new Error("无法单独指定证书校验名");
  const tls: Json = off ? { "disable-sni": true, sni: verify } : { sni };
  if (pin) {
    const hex = pin.replace(/:/g, "");
    let hash: string;
    if (/^[\da-f]{64}$/i.test(hex)) hash = hexToBase64(hex);
    else if (/^[a-z0-9+/_-]{43}=?$/i.test(pin)) hash = pin.replace(/-/g, "+").replace(/_/g, "/").padEnd(44, "=");
    else throw new Error("证书指纹格式无效");
    tls["certificate-sha256"] = [hash];
    tls["skip-cert-verify"] = false;
    notes.add("固定服务器证书指纹需要 sing-box 1.15+");
  }
  return tls;
}

function tlsOptions(server: string, o: Options, notes: Set<string>, quic = false): Json {
  if (o["client-cert"]) throw new Error("客户端证书依赖 Surge 钥匙串");
  const tls: Json = {
    "skip-cert-verify": yes(o["skip-cert-verify"]),
    ...tlsIdentity(server, o.sni, o["server-cert-verify-name"], o["server-cert-fingerprint-sha256"], notes),
  };
  if (o.alpn) tls.alpn = o.alpn;
  if (o["ech-config"]) tls["ech-opts"] = { enable: true, config: o["ech-config"] };
  const fp = o["client-fingerprint"];
  if (!quic && fp && fp !== "none") {
    tls["client-fingerprint"] = fp.startsWith("chromium-") ? "chrome" : fp.startsWith("apple-") || fp === "auto" ? "safari" : fp;
  }
  return tls;
}

function transport(o: Options): Json {
  if (yes(o.xhttp)) throw new Error("sing-box 不支持 XHTTP");
  if (yes(o.ws) && yes(o.grpc)) throw new Error("不能同时使用 WebSocket 和 gRPC");
  if (yes(o.grpc)) {
    if (o["grpc-mode"] === "multi" || o["grpc-authority"]) throw new Error("无法转换 gRPC multi 或自定义 authority");
    return { network: "grpc", "grpc-opts": { "grpc-service-name": o["grpc-service-name"] } };
  }
  if (!yes(o.ws)) return {};
  return {
    network: "ws",
    "ws-opts": {
      path: o["ws-path"] || "/",
      headers: headers(o["ws-headers"], "|"),
      "v2ray-http-upgrade": yes(o["ws-http-upgrade"]),
    },
  };
}

export function shadowTls(o: Options): Json | undefined {
  if (!o["shadow-tls-password"] && !o["shadow-tls-sni"] && !o["shadow-tls-version"]) return;
  const password = required(o["shadow-tls-password"], "shadow-tls-password");
  const version = Number(o["shadow-tls-version"] || 2);
  if (version !== 2 && version !== 3) throw new Error("Shadow TLS 仅支持 v2 和 v3");
  if (version === 3) required(o["shadow-tls-sni"], "shadow-tls-sni");
  return { version, password, host: o["shadow-tls-sni"] };
}

/** Snell v5 uses v4 on the wire, apart from its QUIC proxy mode. */
export function snellOptions(o: Options, notes: Set<string>): Json {
  const version = Number(o.version || 1);
  if (![4, 5, 6].includes(version)) throw new Error("Snell 仅支持 v4、v5 和 v6，请检查 version");
  if (version === 5) notes.add("Snell v5 按 v4 导入，QUIC 流量使用普通 UDP 转发");
  const psk = required(o.psk, "psk");
  const keyLength = new TextEncoder().encode(psk).length;
  if (version === 6 && (keyLength < 12 || keyLength > 255)) {
    throw new Error("Snell v6 的 psk 需要 12 至 255 字节");
  }
  if (o.mode && (version !== 6 || !["default", "unshaped", "unsafe-raw"].includes(o.mode))) throw new Error("无效的 Snell mode");
  if (o.obfs && o.obfs !== "none" && (version === 6 || o.obfs !== "http")) throw new Error("无法转换 Snell 混淆模式");
  return {
    version: version === 5 ? 4 : version,
    psk,
    userkey: o.userkey,
    reuse: yes(o.reuse),
    mode: o.mode,
    "obfs-opts": o.obfs === "http" ? { mode: "http", host: o["obfs-host"] } : undefined,
    "shadow-tls-opts": shadowTls(o),
  };
}

function hoppingPorts(value: string): string[] {
  return value.split(/[;,]/).map((range) => {
    const match = /^(\d+)(?:[-:](\d+))?$/.exec(range.trim());
    if (!match || portNumber(match[1]) > portNumber(match[2] || match[1])) throw new Error("port-hopping 范围无效");
    return range.trim();
  });
}

/** Server-based policies. Only HTTP and SOCKS accept positional credentials. */
function serverPolicy(type: string, args: string[], notes: Set<string>): Json {
  if (type === "external") throw new Error("sing-box 不支持 external（外部代理程序）");
  if (type === "trust-tunnel") throw new Error("sing-box 不支持 Trust Tunnel");
  const server = stripBrackets(required(unquote(args[0] ?? ""), "服务器地址"));
  const port = portNumber(args[1] ?? "");
  const parts = args.slice(2);
  if (type === "custom") {
    // Legacy Shadowsocks declaration includes a module URL after method and password.
    type = "ss";
    parts.splice(0, 3, `encrypt-method=${parts[0] ?? ""}`, `password=${parts[1] ?? ""}`);
  }
  if (["http", "https", "h2-connect", "socks5", "socks5-tls"].includes(type) && parts.length && !/^[\w-]+\s*=/.test(parts[0])) {
    parts.splice(0, 2, `username=${parts[0]}`, `password=${parts[1] ?? ""}`);
  }
  const o = options(parts);
  const base: Json = { type, server, port, ...dialOptions(o, notes) };
  if (type !== "snell") base["shadow-tls-opts"] = shadowTls(o);
  if (base["shadow-tls-opts"] && ["tuic", "tuic-v5", "hysteria2", "hy2", "masque"].includes(type)) {
    throw new Error("QUIC 协议不能使用 Shadow TLS");
  }
  if (o["udp-port"] && Number(o["udp-port"]) !== port) throw new Error("无法单独指定 UDP 端口");
  if (o["obfs-uri"] && o["obfs-uri"] !== "/") throw new Error("无法转换自定义 obfs-uri");
  if (o["port-hopping"]) {
    const ports = hoppingPorts(o["port-hopping"]);
    if (type === "hysteria2" || type === "hy2") {
      base.ports = ports;
      base["hop-interval"] = o["port-hopping-interval"] || "30";
    } else {
      base.port = parseInt(ports[0], 10);
      notes.add(`${type} 的端口跳跃已改用列表中的第一个端口`);
    }
  }
  switch (type) {
    case "ss": {
      const cipher = required(o["encrypt-method"] || o.method, "encrypt-method");
      if (!SS_METHODS.has(cipher)) throw new Error("sing-box 不支持该 Shadowsocks 加密方式");
      if (cipher !== "none") required(o.password, "password");
      const ss = { ...base, cipher, password: o.password, udp: yes(o["udp-relay"]) };
      if (!o.obfs || o.obfs === "none") return ss;
      if (!["http", "tls"].includes(o.obfs)) throw new Error("不支持的 Shadowsocks 混淆模式");
      return { ...ss, plugin: "obfs", "plugin-opts": { mode: o.obfs, host: o["obfs-host"] } };
    }
    case "snell":
      return { ...base, ...snellOptions(o, notes) };
    case "socks5":
      return { ...base, username: o.username, password: o.password, udp: yes(o["udp-relay"]) };
    case "socks5-tls":
      throw new Error("sing-box 不支持 SOCKS5 over TLS");
    case "http":
    case "https":
    case "h2-connect":
    case "masque": {
      const version = type === "h2-connect" ? 2 : type === "masque" ? 3 : undefined;
      const extraHeaders = headers(o.headers, ";");
      if (version && Object.keys(extraHeaders ?? {}).some((k) => k.toLowerCase() === "host")) {
        throw new Error("HTTP/2 和 HTTP/3 代理不支持自定义 Host");
      }
      if (version) notes.add(`${type} 使用 HTTP/${version} 出站，需要 sing-box 1.15+`);
      return {
        ...base,
        type: "http",
        username: o.username,
        password: o.password,
        headers: extraHeaders,
        "http-version": version,
        tls: type !== "http",
        ...tlsOptions(server, o, notes, version === 3),
      };
    }
    case "ssh":
      if (o["private-key"]) throw new Error("SSH 私钥依赖 Surge 钥匙串");
      return {
        ...base,
        username: required(o.username, "username"),
        password: required(o.password, "password"),
        "host-key": csv(o["server-fingerprint"]),
      };
    case "vmess":
    case "vless":
    case "trojan": {
      const common = { ...base, ...tlsOptions(server, o, notes), ...transport(o) };
      if (type === "trojan") return { ...common, password: required(o.password, "password") };
      const uuid = required(o.username || o.uuid, "username");
      const tls = yes(o.tls);
      if (type === "vmess") {
        const cipher = o["encrypt-method"] || "aes-128-gcm";
        return {
          ...common, uuid, tls,
          cipher: cipher === "chacha20-ietf-poly1305" ? "chacha20-poly1305" : cipher,
          alterId: yes(o["vmess-aead"]) ? 0 : 1,
        };
      }
      if (o["reality-mldsa65-verify"]) throw new Error("无法转换 REALITY ML-DSA-65 校验");
      if (o.encryption && o.encryption !== "none") throw new Error("sing-box 不支持 VLESS encryption");
      if (o.flow && !["xtls-rprx-vision", "xtls-rprx-vision-udp443"].includes(o.flow)) throw new Error("不支持的 VLESS flow");
      const key = o["reality-public-key"];
      if (key) required(o.sni, "REALITY 的 sni");
      return {
        ...common, uuid, tls,
        encryption: o.encryption,
        flow: o.flow === "xtls-rprx-vision-udp443" ? "xtls-rprx-vision" : o.flow,
        "reality-opts": key ? { "public-key": key.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""), "short-id": o["reality-short-id"] } : undefined,
      };
    }
    case "hysteria2":
    case "hy2": {
      if (o["salamander-password"] && o["gecko-password"]) throw new Error("混淆方式只能选一种");
      const obfs = o["salamander-password"] ? "salamander" : o["gecko-password"] ? "gecko" : o.obfs;
      if (obfs && !["salamander", "gecko"].includes(obfs)) throw new Error("无法转换 Hysteria 2 混淆模式");
      const obfsPassword = o["salamander-password"] || o["gecko-password"] || o["obfs-password"];
      if (obfs) required(obfsPassword, "混淆密码");
      return {
        ...base,
        type: "hysteria2",
        password: required(o.password, "password"),
        down: o["download-bandwidth"],
        up: o["upload-bandwidth"],
        obfs,
        "obfs-password": obfsPassword,
        ...tlsOptions(server, o, notes, true),
      };
    }
    case "tuic":
    case "tuic-v5":
      if (o.token) throw new Error("sing-box 不支持 TUIC v4");
      return {
        ...base,
        type: "tuic",
        uuid: required(o.uuid, "uuid"),
        password: required(o.password, "password"),
        "congestion-controller": o["congestion-controller"] || o["congestion-control"],
        "udp-relay-mode": o["udp-relay-mode"],
        ...tlsOptions(server, o, notes, true),
      };
    case "anytls":
      if (o.reuse && !yes(o.reuse)) notes.add("AnyTLS 的 reuse=false 无法转换，将使用默认连接复用设置");
      return { ...base, password: required(o.password, "password"), ...tlsOptions(server, o, notes) };
    default:
      throw new Error(`不支持的 Surge 协议 ${type}`);
  }
}

function wireguardKey(s: string): string {
  return /^[\da-f]{64}$/i.test(s) ? hexToBase64(s) : s;
}

function clientId(s: string | undefined): number[] | string | undefined {
  if (!s) return;
  if (/^[\da-f]{6}$/i.test(s)) return hexToBase64(s);
  if (/^[A-Za-z0-9+/]{4}$/.test(s)) return s;
  const bytes = s.split("/").map(Number);
  if (bytes.length !== 3 || bytes.some((v) => !Number.isInteger(v) || v < 0 || v > 255)) throw new Error("WireGuard client-id 无效");
  return bytes;
}

function wireguardPeer(record: string): Json {
  if (!record.startsWith("(") || !record.endsWith(")")) throw new Error("WireGuard peer 必须用括号包住");
  const o = options(fields(record.slice(1, -1)));
  const endpoint = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(o.endpoint ?? "");
  if (!endpoint) throw new Error("WireGuard peer 需要带端口的 endpoint");
  const allowed = csv(required(o["allowed-ips"], "allowed-ips"));
  if (!allowed.length) throw new Error("WireGuard allowed-ips 为空");
  return {
    server: stripBrackets(endpoint[1]),
    port: portNumber(endpoint[2]),
    "public-key": wireguardKey(required(o["public-key"], "public-key")),
    "pre-shared-key": o["preshared-key"] ? wireguardKey(o["preshared-key"]) : undefined,
    "allowed-ips": allowed,
    "persistent-keepalive": o.keepalive,
    reserved: clientId(o["client-id"]),
  };
}

function sectionParams(lines: string[]): Options {
  return options(lines.map((line) => fields(line).join(",")));
}

function wireguard(lines: string[], params: Options, notes: Set<string>): Json {
  const peers: Json[] = [];
  const rest: string[] = [];
  for (const line of lines) {
    const match = /^peer\s*=\s*(.*)$/i.exec(line);
    if (match) peers.push(...fields(match[1], true).map(wireguardPeer));
    else rest.push(line);
  }
  const o = sectionParams(rest);
  if (!peers.length) throw new Error("缺少 WireGuard peer");
  if (o["private-key-keystore-name"]) throw new Error("WireGuard 私钥依赖 Surge 钥匙串");
  if (!o["self-ip"] && !o["self-ip-v6"]) throw new Error("缺少 WireGuard 本机地址");
  if (o["dns-server"]) notes.add("WireGuard 的 dns-server 可在「DNS 分流」里按域名配置");
  return {
    type: "wireguard",
    "private-key": wireguardKey(required(o["private-key"], "private-key")),
    ip: o["self-ip"],
    ipv6: o["self-ip-v6"],
    mtu: o.mtu,
    peers,
    ...dialOptions(params, notes),
  };
}

function tailscale(name: string, lines: string[], params: Options, notes: Set<string>): Tailnet {
  const o = sectionParams(lines);
  if (params["underlying-proxy"] && !/^direct$/i.test(params["underlying-proxy"])) {
    throw new Error("无法转换 Tailscale 的 underlying-proxy");
  }
  if (o["exit-node"] === "auto") notes.add("Tailscale 的自动出口需要在「出口节点」里手动指定");
  if (yes(o["interactive-login"])) notes.add("请在 sing-box 客户端里重新登录 Tailscale");
  const exitNode = ["auto", "none"].includes(o["exit-node"] ?? "") ? "" : o["exit-node"] || "";
  const t = newTailnet({ tag: name, exitNode, asProxy: !!exitNode, magicDns: yes(o["auto-add-magic-dns-rule"] ?? "true") });
  // Keep state independent of the imported name, which can contain path separators.
  t.endpoint = JSON.stringify({
    state_directory: `tailscale-${t.id}`,
    bind_interface: boundInterface(params, notes),
    hostname: o.hostname,
    auth_key: o["auth-key"],
    control_url: o["control-url"],
    accept_routes: true,
    listen_port: o["listen-port"] ? portNumber(o["listen-port"]) : undefined,
    advertise_routes: o["advertise-routes"] ? csv(o["advertise-routes"]) : undefined,
    advertise_exit_node: yes(o["advertise-exit-node"]) || undefined,
  }, null, 2);
  return t;
}

interface ParsedInput {
  proxyLines: string[];
  sections: Sections;
  sectionNames: Map<string, string>;
}

/** Splits input into top-level / [Proxy] lines plus [WireGuard <name>] and [Tailscale <name>] blocks. */
function readProxyBlocks(text: string): ParsedInput {
  const proxyLines: string[] = [];
  const sections: Sections = new Map();
  const sectionNames = new Map<string, string>();
  let key = "proxy";
  for (const raw of text.split(/\r\n?|\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const header = SECTION.exec(line);
    if (header) {
      const named = /^(wireguard|tailscale)\s+(.+)$/i.exec(header[1]);
      if (named) {
        key = `${named[1].toLowerCase()} ${named[2].trim()}`;
        sectionNames.set(key, named[2].trim());
        if (!sections.has(key)) sections.set(key, []);
      } else if (/^proxy$/i.test(header[1])) {
        key = "proxy";
      } else {
        key = header[1].toLowerCase();
      }
      continue;
    }
    if (COMMENT.test(line)) continue;
    if (key === "proxy") proxyLines.push(line);
    else if (sections.has(key)) sections.get(key)!.push(line);
  }
  return { proxyLines, sections, sectionNames };
}

interface Declaration {
  name: string;
  autoNamed: boolean;
  type: string;
  args: string[];
}

function autoName(type: string, args: string[]): string {
  if (SERVER_PROTOCOLS.has(type)) {
    const host = stripBrackets(unquote(args[0] ?? ""));
    const port = args[1] ?? "";
    if (host && /^\d+$/.test(port)) return `${host}:${port}`;
    if (host) return host;
  }
  return type;
}

function parseSurgeLine(line: string): Declaration {
  if (isNamelessSurgeLine(line)) {
    const [rawType, ...args] = fields(line);
    const type = rawType.toLowerCase();
    return { name: autoName(type, args), autoNamed: true, type, args };
  }
  const eq = line.indexOf("=");
  if (eq <= 0) throw new Error("缺少协议名称或等号");
  const name = unquote(line.slice(0, eq)).trim();
  const [rawType, ...args] = fields(line.slice(eq + 1));
  if (!name || !/^[\w-]+$/.test(rawType)) throw new Error("名称或类型无效");
  return { name, autoNamed: false, type: rawType.toLowerCase(), args };
}

function uniqueName(base: string, used: Set<string>): string {
  let name = base;
  for (let n = 2; used.has(name); n++) name = `${base} ${n}`;
  return name;
}

/** A broken chain must not turn into a direct connection to its final server. */
function validChains(proxies: Json[], tailnets: Tailnet[], existingOutbounds: Set<string>, notes: Set<string>): Set<string> {
  const byName = new Map(proxies.map((p) => [p.name, p]));
  const valid = new Set([
    ...tailnets.map((t) => t.tag),
    ...[...existingOutbounds].filter((tag) => !byName.has(tag)),
  ]);
  const invalid = new Set<string>();
  for (const p of proxies) {
    const chain = new Set<string>();
    let tag = p.name;
    while (!valid.has(tag) && !invalid.has(tag) && byName.has(tag) && !chain.has(tag)) {
      chain.add(tag);
      const upstream = byName.get(tag)!["dialer-proxy"];
      if (!upstream) {
        valid.add(tag);
        break;
      }
      tag = upstream;
    }
    if (valid.has(tag)) {
      for (const name of chain) valid.add(name);
    } else if (chain.size) {
      for (const name of chain) invalid.add(name);
      const reason = chain.has(tag) ? "形成循环" : "未导入或不是节点";
      notes.add(`已跳过「${[...chain].join(" → ")}」，underlying-proxy「${tag}」${reason}`);
    }
  }
  return valid;
}

export interface SurgeParseOptions {
  /** Parse a share-link line when mixed with Surge proxy protocol lines. */
  parseLink?: (line: string, notes: Set<string>) => Json | null;
  /** Existing node / tailnet tags in the target profile, valid as `underlying-proxy` targets. */
  existingOutbounds?: Iterable<string>;
}

/**
 * Parses Surge proxy protocol lines (named or nameless, optional `[Proxy]`, plus `[WireGuard ...]`
 * and `[Tailscale ...]` blocks) and optionally interleaved share links into sing-box nodes.
 */
export function importSurgeProxies(text: string, opts: SurgeParseOptions = {}): ImportResult {
  if (isSurgeFullConfig(text)) {
    throw new Error("不支持导入完整 Surge 配置文件，请直接粘贴节点协议行或分享链接");
  }
  const notes = new Set<string>();
  const { proxyLines, sections, sectionNames } = readProxyBlocks(text);
  const proxies: Json[] = [];
  const tailnets: Tailnet[] = [];
  const names = new Set<string>();
  const usedSections = new Set<string>();
  const skipped = new Map<string, string[]>();
  const badLinks: string[] = [];

  const skip = (label: string, reason: string) => {
    if (!skipped.has(reason)) skipped.set(reason, []);
    skipped.get(reason)!.push(`「${label}」`);
  };

  for (const [index, line] of proxyLines.entries()) {
    if (opts.parseLink) {
      try {
        const linked = opts.parseLink(line, notes);
        if (linked) {
          linked.name = uniqueName(String(linked.name), names);
          names.add(linked.name);
          proxies.push(linked);
          continue;
        }
      } catch (e) {
        badLinks.push(`第 ${index + 1} 条 ${line.split(":", 1)[0]}（${(e as Error).message}）`);
        continue;
      }
    }

    let decl: Declaration;
    try {
      decl = parseSurgeLine(line);
    } catch (e) {
      const label = line.includes("=") && !isNamelessSurgeLine(line) ? unquote(line.slice(0, line.indexOf("="))).trim() : "";
      const reason = (e as Error).message;
      if (label) skip(label, reason);
      else notes.add(`已跳过格式无效的行：${reason}`);
      continue;
    }

    if (BUILTIN.test(decl.type)) continue;
    try {
      if (SECTION_PROTOCOLS.has(decl.type)) {
        const params = options(decl.args);
        if (params["shadow-tls-password"]) throw new Error(`${decl.type} 不能使用 Shadow TLS`);
        const section = required(params["section-name"], "section-name");
        const sectionKey = `${decl.type} ${section}`;
        const lines = sections.get(sectionKey);
        if (!lines) throw new Error(`缺少 [${decl.type} ${section}] 配置段`);
        usedSections.add(sectionKey);
        const name = decl.autoNamed ? uniqueName(section, names) : decl.name;
        if (!decl.autoNamed && names.has(name)) throw new Error("节点重名，已保留第一个");
        if (decl.type === "tailscale") tailnets.push(tailscale(name, lines, params, notes));
        else proxies.push({ name, ...wireguard(lines, params, notes) });
        names.add(name);
      } else {
        const name = decl.autoNamed ? uniqueName(decl.name, names) : decl.name;
        if (!decl.autoNamed && names.has(name)) throw new Error("节点重名，已保留第一个");
        proxies.push({ name, ...serverPolicy(decl.type, decl.args, notes) });
        names.add(name);
      }
    } catch (e) {
      skip(decl.name, (e as Error).message);
    }
  }

  // Standalone [WireGuard <name>] / [Tailscale <name>] blocks pasted without a [Proxy] reference line.
  for (const [sectionKey, lines] of sections) {
    if (usedSections.has(sectionKey)) continue;
    const type = sectionKey.split(" ", 1)[0];
    const baseName = sectionNames.get(sectionKey) ?? sectionKey.slice(type.length + 1);
    const name = uniqueName(baseName, names);
    try {
      if (type === "tailscale") tailnets.push(tailscale(name, lines, Object.create(null), notes));
      else proxies.push({ name, ...wireguard(lines, Object.create(null), notes) });
      names.add(name);
    } catch (e) {
      skip(baseName, (e as Error).message);
    }
  }

  if (badLinks.length) notes.add(`无法解析的链接，已跳过：${badLinks.join("、")}`);
  for (const [reason, tags] of skipped) notes.add(`已跳过${shortList(tags)}：${reason}`);
  const existing = new Set(opts.existingOutbounds ?? []);
  const valid = validChains(proxies, tailnets, existing, notes);
  const keptProxies = proxies.filter((p) => valid.has(p.name));
  if (!keptProxies.length && !tailnets.length) {
    throw new Error(["没有可导入的节点", ...notes].join("。"));
  }
  if (!keptProxies.length && tailnets.length && !existing.size) {
    notes.add("已导入 Tailscale 端点，还需要添加至少一个节点供默认代理组使用");
  }
  const result = importProxyList({ proxies: keptProxies }, tailnets, existing);
  return { ...result, notes: [...notes, ...result.notes] };
}
