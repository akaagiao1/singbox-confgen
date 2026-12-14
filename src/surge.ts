// Surge profiles and detached [Proxy] lists. Normalize policies to the same intermediate
// form as subscription links so group membership, helper nodes and detours stay consistent.
// https://manual.nssurge.com/policies/overview.html

import { goRegexps, importProxyList, shortList } from "./clash";
import { newTailnet } from "./defaults";
import type { ImportResult } from "./importer";
import type { Tailnet } from "./types";

type Json = Record<string, any>;
type Options = Record<string, string | undefined>;
type Sections = Map<string, string[]>;
const SECTION = /^\[\s*([^\]]+?)\s*\](?:\s+(?:#|;|\/\/).*)?$/;
const COMMENT = /^(?:#|;|\/\/)/;
const builtin = /^(?:direct|reject(?:-drop|-no-drop|-tinygif)?)$/i;
const SS_METHODS = new Set([
  "none", "2022-blake3-aes-128-gcm", "2022-blake3-aes-256-gcm", "2022-blake3-chacha20-poly1305",
  "aes-128-gcm", "aes-192-gcm", "aes-256-gcm", "chacha20-ietf-poly1305", "xchacha20-ietf-poly1305",
  "aes-128-ctr", "aes-192-ctr", "aes-256-ctr", "aes-128-cfb", "aes-192-cfb", "aes-256-cfb",
  "rc4-md5", "chacha20-ietf", "xchacha20",
]);

/** Detached lists often start with a comment, a region prefix like [HK], or a malformed row. */
export function isSurgeConfig(text: string): boolean {
  for (const raw of text.split(/\r\n?|\n/)) {
    const line = raw.trim();
    if (!line || COMMENT.test(line)) continue;
    if (SECTION.test(line)) return /^\s*\[\s*proxy(?:\s+group)?\s*\]/im.test(text);
    if (/^(?:\{|---$|(?:proxies|proxy-groups|proxy-providers)\s*:)/i.test(line)) return false;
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
  if (type === "external" || type === "trust-tunnel") throw new Error(`sing-box 不支持 ${type}`);
  const server = stripBrackets(required(unquote(args[0] ?? ""), "服务器地址"));
  const port = portNumber(args[1]);
  const parts = args.slice(2);
  if (type === "custom") {
    // The old Shadowsocks declaration includes a module URL after method and password.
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

function readSections(text: string, notes: Set<string>): Sections {
  const sections: Sections = new Map();
  let key = "proxy";
  for (const raw of text.split(/\r\n?|\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const header = SECTION.exec(line);
    if (header) {
      const named = /^(wireguard|tailscale)\s+(.+)$/i.exec(header[1]);
      key = named ? `${named[1].toLowerCase()} ${named[2]}` : header[1].toLowerCase().replace(/\s+/g, " ");
      continue;
    }
    if (!/^(proxy|proxy group|wireguard .+|tailscale .+)$/.test(key)) continue;
    if (/^#!include\b/i.test(line)) notes.add("请将 #!include 引用的外部代理配置一并粘贴");
    if (COMMENT.test(line)) continue;
    if (!sections.has(key)) sections.set(key, []);
    sections.get(key)!.push(line);
  }
  return sections;
}

interface Declaration {
  name: string;
  type: string;
  args: string[];
}

function declarations(lines: string[], notes: Set<string>): Declaration[] {
  const result: Declaration[] = [];
  for (const line of lines) {
    const eq = line.indexOf("=");
    if (eq <= 0) {
      notes.add("已跳过缺少名称或等号的 Surge 配置行");
      continue;
    }
    const name = unquote(line.slice(0, eq)).trim();
    try {
      const [type, ...args] = fields(line.slice(eq + 1));
      if (!name || !/^[\w-]+$/.test(type)) throw new Error("名称或类型无效");
      result.push({ name, type: type.toLowerCase(), args });
    } catch (e) {
      notes.add(`已跳过「${name}」：${(e as Error).message}`);
    }
  }
  return result;
}

interface SurgeGroup {
  name: string;
  type: string;
  members: string[];
  options: Options;
}

function groups(lines: string[], names: string[], notes: Set<string>): Json[] {
  const groups = new Map<string, SurgeGroup>();
  for (const { name, type, args } of declarations(lines, notes)) {
    if (!["select", "url-test", "fallback", "load-balance", "smart"].includes(type)) {
      notes.add(`已跳过代理组「${name}」，无法转换 ${type}`);
      continue;
    }
    const isOption = (s: string) => !s.startsWith('"') && s.includes("=");
    let o: Options;
    try {
      o = options(args.filter(isOption));
    } catch (e) {
      notes.add(`已跳过代理组「${name}」：${(e as Error).message}`);
      continue;
    }
    const members = args.filter((s) => s && !isOption(s)).map(unquote);
    if (o["underlying-proxy"]) {
      notes.add(`代理组「${name}」设置了组级 underlying-proxy，无法保留整组代理链，已跳过该组`);
      continue;
    }
    if (o["policy-path"]) notes.add(`代理组「${name}」引用了 policy-path，请单独导入外部节点列表`);
    if (type === "smart") notes.add(`smart 组「${name}」已改为自动测速（urltest）`);
    groups.set(name, { name, type, members, options: o });
  }
  // Surge adds included groups before include-all-proxies. Filters only affect added names.
  const expanded = new Map<string, string[]>();
  const visiting = new Set<string>();
  function expand(group: SurgeGroup): string[] {
    const cached = expanded.get(group.name);
    if (cached) return cached;
    if (visiting.has(group.name)) {
      notes.add(`已跳过 include-other-group 对「${group.name}」的循环引用`);
      return [];
    }
    visiting.add(group.name);
    const o = group.options;
    const extra: string[] = [];
    for (const name of csv(o["include-other-group"])) {
      const source = groups.get(name);
      if (source) extra.push(...expand(source));
      else notes.add(`include-other-group 引用的「${name}」未导入`);
    }
    if (yes(o["include-all-proxies"])) extra.push(...names);
    const members = new Set(group.members);
    try {
      const filters = goRegexps(o["policy-regex-filter"]);
      for (const name of extra) if (!filters.length || filters.some((re) => re.test(name))) members.add(name);
    } catch {
      notes.add(`代理组「${group.name}」的 policy-regex-filter 无效，只保留明确列出的成员`);
    }
    visiting.delete(group.name);
    const result = [...members];
    expanded.set(group.name, result);
    return result;
  }
  return [...groups.values()].map((g) => ({
    name: g.name,
    type: g.type === "smart" ? "url-test" : g.type,
    proxies: expand(g),
    url: g.options["test-url"] || g.options.url,
    interval: g.options.interval ?? (g.type === "url-test" ? 600 : undefined),
    tolerance: g.options.tolerance ?? (g.type === "url-test" ? 100 : undefined),
  }));
}

/** A broken chain must not turn into a direct connection to its final server. */
function validChains(proxies: Json[], tailnets: Tailnet[], notes: Set<string>): Set<string> {
  const byName = new Map(proxies.map((p) => [p.name, p]));
  const valid = new Set(tailnets.map((t) => t.tag));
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

export function importSurgeConfig(text: string): ImportResult {
  const notes = new Set<string>();
  const sections = readSections(text, notes);
  const proxies: Json[] = [];
  const tailnets: Tailnet[] = [];
  const names = new Set<string>();
  const skipped = new Map<string, string[]>();
  for (const { name, type, args } of declarations(sections.get("proxy") ?? [], notes)) {
    if (builtin.test(type)) continue;
    try {
      if (names.has(name)) throw new Error("节点重名，已保留第一个");
      if (type === "wireguard" || type === "tailscale") {
        const params = options(args);
        if (params["shadow-tls-password"]) throw new Error(`${type} 不能使用 Shadow TLS`);
        const section = required(params["section-name"], "section-name");
        const lines = sections.get(`${type} ${section}`);
        if (!lines) throw new Error(`缺少 [${type} ${section}] 配置段`);
        if (type === "tailscale") tailnets.push(tailscale(name, lines, params, notes));
        else proxies.push({ name, ...wireguard(lines, params, notes) });
      } else {
        proxies.push({ name, ...serverPolicy(type, args, notes) });
      }
      names.add(name);
    } catch (e) {
      const reason = (e as Error).message;
      if (!skipped.has(reason)) skipped.set(reason, []);
      skipped.get(reason)!.push(`「${name}」`);
    }
  }
  for (const [reason, tags] of skipped) notes.add(`已跳过${shortList(tags)}：${reason}`);
  const valid = validChains(proxies, tailnets, notes);
  const proxyGroups = groups(sections.get("proxy group") ?? [], [...names].filter((n) => valid.has(n)), notes);
  if (!valid.size) throw new Error(["Surge 配置里没有可导入的节点", ...notes].join("。"));
  if (valid.size === tailnets.length) notes.add("已导入 Tailscale 端点，还需要添加至少一个节点供默认代理组使用");
  const result = importProxyList({ proxies: proxies.filter((p) => valid.has(p.name)), "proxy-groups": proxyGroups }, tailnets);
  return { ...result, notes: [...notes, ...result.notes] };
}
