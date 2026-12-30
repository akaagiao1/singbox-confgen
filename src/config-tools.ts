// Pure helpers shared by the generator, the import flow and the "replace nodes only" flow:
// JSONC parsing, listen address/port validation, safe-export blockers, redaction, import
// impact analysis and kernel-version diagnostics. Nothing here touches the network or storage,
// and secret values are never included in any message or summary these helpers produce.

import { parse as parseYaml } from "yaml";
import { ENDPOINT_TYPES, NODE_TYPES } from "./templates";

export type JsonObject = Record<string, any>;

/** JSON with line and block comments (outside strings). */
export function parseJsonc(text: string): unknown {
  return JSON.parse(stripComments(text));
}

/**
 * JSONC with comments blanked out. Comments become spaces (newlines kept), so offsets in a
 * JSON.parse error point at the same place in the original text.
 */
export function stripComments(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      out += text.slice(start, i + 1);
    } else if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      // A line comment ends before its newline, a block comment after its "*/"; unclosed ones run to the end.
      const line = text[i + 1] === "/";
      const found = line ? text.indexOf("\n", i) : text.indexOf("*/", i + 2);
      const stop = found < 0 ? text.length : line ? found : found + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop - 1;
    } else {
      out += c;
    }
  }
  return out;
}

/** Where a JSON.parse error happened, as an offset into the parsed text, when the engine says. */
export function jsonErrorOffset(message: string, text: string): number | null {
  const pos = /position (\d+)/.exec(message);
  if (pos) return Math.min(Number(pos[1]), text.length);
  const lc = /line (\d+) column (\d+)/.exec(message);
  if (!lc) return null;
  const lines = text.split("\n");
  const line = Math.min(Number(lc[1]), lines.length) - 1;
  let offset = 0;
  for (let i = 0; i < line; i++) offset += lines[i].length + 1;
  return Math.min(offset + Number(lc[2]) - 1, text.length);
}

// ---------------------------------------------------------------------------
// Listen address / port validation (address and port are checked separately,
// so an out-of-range port is reported as a port problem, not a vague format error)

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)*$/i;

/** Strict IPv6 address validation (compressed `::`, 1-4 hex digits per group, optional IPv4 tail). */
export function isValidIPv6(addr: string): boolean {
  if (!addr.includes(":")) return false;
  const halves = addr.split("::");
  if (halves.length > 2) return false;
  const countGroups = (side: string, allowV4: boolean): number | null => {
    if (!side) return 0;
    const parts = side.split(":");
    let count = 0;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (allowV4 && i === parts.length - 1 && p.includes(".")) {
        if (!IPV4_RE.test(p)) return null;
        count += 2;
      } else if (/^[0-9a-f]{1,4}$/i.test(p)) {
        count += 1;
      } else {
        return null;
      }
    }
    return count;
  };
  if (halves.length === 1) return countGroups(halves[0], true) === 8;
  const left = countGroups(halves[0], false);
  const right = countGroups(halves[1], true);
  return left !== null && right !== null && left + right < 8;
}

export const isValidIPv4 = (addr: string): boolean => IPV4_RE.test(addr);

/** A port as entered: an integer in 1–65535. Returns an error message, or null when valid. */
export function portError(value: unknown, label = "端口"): string | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return `${label}必须是 1–65535 的整数（当前 ${String(value)}）`;
  if (value < 1 || value > 65535) return `${label} ${value} 超出范围：端口只能是 1–65535`;
  return null;
}

/** A listen host as entered (IP or hostname; empty means all interfaces). Error message or null. */
export function hostError(host: string, label = "监听地址"): string | null {
  const h = host.trim();
  if (!h) return null; // all interfaces; callers decide whether that is acceptable
  if (IPV4_RE.test(h) || isValidIPv6(h)) return null;
  // An all-numeric dotted string is a mistyped IPv4 address, not a hostname.
  if (/^[0-9.]+$/.test(h)) return `${label}「${h}」不是有效的 IPv4 地址`;
  if (HOSTNAME_RE.test(h)) return null;
  return `${label}「${h}」不是有效的 IP 地址或主机名`;
}

export interface HostPort {
  host: string;
  port: number;
}

/**
 * Parse a `host:port` listen value (`127.0.0.1:9090`, `[::1]:9090`, `:9090`, `localhost:9090`).
 * Address and port problems are reported separately and explicitly.
 */
export function parseHostPort(value: string, label = "监听地址"): { ok: true; value: HostPort } | { ok: false; error: string } {
  const text = value.trim();
  if (!text) return { ok: false, error: `${label}不能为空` };
  let host: string;
  let portText: string;
  if (text.startsWith("[")) {
    const close = text.indexOf("]");
    if (close < 0 || text[close + 1] !== ":") return { ok: false, error: `${label}「${text}」格式不对：IPv6 地址要写成 [地址]:端口` };
    host = text.slice(1, close);
    portText = text.slice(close + 2);
    if (!isValidIPv6(host)) return { ok: false, error: `${label}的地址部分「${host}」不是有效的 IPv6 地址` };
  } else {
    const colon = text.lastIndexOf(":");
    if (colon < 0) return { ok: false, error: `${label}「${text}」缺少端口：要写成 地址:端口，例如 127.0.0.1:9090` };
    host = text.slice(0, colon);
    portText = text.slice(colon + 1);
    if (host.includes(":")) return { ok: false, error: `${label}的地址部分「${host}」格式不对：IPv6 地址要加方括号，如 [::1]:9090` };
    const bad = hostError(host, label);
    if (bad) return { ok: false, error: bad };
  }
  if (!/^\d+$/.test(portText)) return { ok: false, error: `${label}的端口部分「${portText}」不是数字：端口只能是 1–65535 的整数` };
  const port = Number(portText);
  const badPort = portError(port, `${label}的端口`);
  if (badPort) return { ok: false, error: badPort };
  return { ok: true, value: { host, port } };
}

/** Loopback only: 127.0.0.0/8, ::1, localhost. Empty host (all interfaces) is not loopback. */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  if (h === "localhost" || h === "::1") return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return !!m && m.slice(1).every((x) => Number(x) <= 255);
}

// ---------------------------------------------------------------------------
// Safe export

export interface ExportInput {
  /** Clash API listen value as entered; empty disables the API. */
  clashController: string;
  clashSecret: string;
  mixedEnabled?: boolean;
  mixedPort?: number;
}

/**
 * Reasons an export must be refused outright (not just warned about). A Clash API reachable
 * beyond loopback without a secret hands full control of the proxy to the network, so it is
 * never exported; invalid listen ports would make sing-box refuse the file.
 */
export function exportBlockers(input: ExportInput): string[] {
  const blockers: string[] = [];
  const controller = input.clashController.trim();
  if (controller) {
    const parsed = parseHostPort(controller, "Clash API 监听地址");
    if (!parsed.ok) blockers.push(parsed.error);
    else if (!isLoopbackHost(parsed.value.host) && !input.clashSecret) {
      blockers.push(
        `Clash API 监听在非回环地址 ${parsed.value.host || "（所有地址）"}:${parsed.value.port} 且没有设置 secret：` +
          "同一网络里的任何设备都能查看连接、切换节点和模式。已禁止导出——请设置 secret，或把监听地址改回 127.0.0.1",
      );
    }
  }
  if (input.mixedEnabled && input.mixedPort !== undefined) {
    const bad = portError(input.mixedPort, "mixed 入站端口");
    if (bad) blockers.push(bad);
  }
  return blockers;
}

/**
 * The same safe-export gate applied to a whole config's Clash API settings, for flows that
 * export a config they did not generate (e.g. "replace nodes only"): a non-loopback
 * controller with an empty secret is refused exactly as in the main export path.
 */
export function exportBlockersForConfig(config: JsonObject): string[] {
  const clash = config?.experimental?.clash_api;
  return exportBlockers({
    clashController: typeof clash?.external_controller === "string" ? clash.external_controller : "",
    clashSecret: typeof clash?.secret === "string" ? clash.secret : "",
  });
}

// ---------------------------------------------------------------------------
// Secrets: detection and redaction. Values are only ever compared, never printed.

/** Field names whose values are credentials, at any depth. */
export const SECRET_KEYS = new Set([
  "password",
  "uuid",
  "psk",
  "pre_shared_key",
  "private_key",
  "auth_key",
  "auth_str",
  "secret",
  "token",
  "api_token",
  "account_key",
  "origin_ca_key",
  "client_key",
  "public_key",
  "server_public_key",
  "server_disco_key",
  "key",
  "obfs_password",
  "shadow_tls_password",
]);

export const REDACTED = "***已脱敏***";

/** A deep copy with every credential value masked; structure and non-secret fields are kept. */
export function redactConfig<T>(value: T): T {
  if (Array.isArray(value)) return value.map((x) => redactConfig(x)) as T;
  if (!value || typeof value !== "object") return value;
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(value as JsonObject)) {
    if (SECRET_KEYS.has(k) && (typeof v === "string" || typeof v === "number")) {
      out[k] = v === "" ? v : REDACTED;
    } else if (k === "users" && Array.isArray(v)) {
      out[k] = v.map((u) =>
        u && typeof u === "object"
          ? Object.fromEntries(
              Object.entries(u as JsonObject).map(([uk, uv]) => [uk, uk === "password" && uv ? REDACTED : redactConfig(uv)]),
            )
          : u,
      );
    } else {
      out[k] = redactConfig(v);
    }
  }
  return out as T;
}

/** How a credential field stands between two versions of an object; the value itself is not shown. */
export type SecretState = "保留" | "变化" | "未设置";

export function secretStates(before: JsonObject | undefined, after: JsonObject | undefined): { field: string; state: SecretState }[] {
  const fields = new Set<string>();
  // Arrays are walked too: WireGuard peers[] carry public_key / pre_shared_key, and
  // inbound users[] carry passwords — both must be reported (never echoed).
  const collect = (o: unknown, prefix: string) => {
    if (!o || typeof o !== "object") return;
    if (Array.isArray(o)) {
      o.forEach((item, i) => collect(item, `${prefix}[${i}]`));
      return;
    }
    for (const [k, v] of Object.entries(o as JsonObject)) {
      const path = prefix ? `${prefix}.${k}` : k;
      if (SECRET_KEYS.has(k) && (typeof v === "string" || typeof v === "number")) fields.add(path);
      else if (v && typeof v === "object") collect(v, path);
    }
  };
  collect(before, "");
  collect(after, "");
  const at = (o: JsonObject | undefined, path: string): unknown =>
    path
      .split(/\.|\[(\d+)\]/)
      .filter((part) => part !== undefined && part !== "")
      .reduce<unknown>((cur, k) => (cur && typeof cur === "object" ? (cur as JsonObject)[k] : undefined), o);
  return [...fields].sort().map((field) => {
    const a = at(before, field);
    const b = at(after, field);
    const set = (v: unknown) => v !== undefined && v !== null && v !== "";
    return { field, state: !set(b) ? "未设置" : set(a) && a === b ? "保留" : "变化" } as { field: string; state: SecretState };
  });
}

// ---------------------------------------------------------------------------
// Deep equality (object key order matters only where the caller cares; arrays keep order)

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  const ka = Object.keys(a as JsonObject);
  const kb = Object.keys(b as JsonObject);
  return ka.length === kb.length && ka.every((k) => k in (b as JsonObject) && deepEqual((a as JsonObject)[k], (b as JsonObject)[k]));
}

export const cloneJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

// ---------------------------------------------------------------------------
// Import impact: what "extract nodes and regenerate" will keep, rebuild or drop,
// counted from the actual file the user supplied — never hard-coded numbers.

export interface ImpactLine {
  label: string;
  detail: string;
}

export interface ImportImpact {
  kind: "sing-box" | "clash" | "links" | "unknown";
  lines: ImpactLine[];
}

const list = (v: unknown): any[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
const count = (v: unknown): number => list(v).length;

/** Top-level sing-box keys this generator understands; anything else is reported as dropped. */
const KNOWN_TOP = new Set([
  "$schema",
  "log",
  "dns",
  "ntp",
  "certificate",
  "certificate_providers",
  "http_clients",
  "network_namespaces",
  "endpoints",
  "inbounds",
  "outbounds",
  "route",
  "services",
  "experimental",
]);

/** The importer's actual result, when the caller has already run it. */
export interface ImportActual {
  nodes: unknown[];
  groups: unknown[];
  tailnets: unknown[];
}

const GROUP_TYPES = ["selector", "urltest"];
/** Group tags the generator creates itself; the importer never imports them as user groups. */
const RESERVED_GROUPS = ["proxy", "auto"];

/**
 * What the sing-box importer (importer.ts) will actually extract from this config, and what
 * it drops. Mirrors the importer's classification exactly — direct/block/dns outbounds,
 * unknown/future types, the reserved proxy/auto groups, groups left empty and unsupported
 * endpoints (e.g. masque-server) are NOT extracted and must not be counted as kept. When
 * the caller passes the importer's real result, its counts win.
 */
function classifySingBox(config: JsonObject): { nodes: number; groups: number; tailnets: number; dropped: string[] } {
  const outbounds = list(config.outbounds);
  const endpoints = list(config.endpoints);
  const dropped: string[] = [];
  const label = (o: any) => `${o?.tag ?? "?"}（${o?.type ?? "?"}）`;

  const nodeOutbounds = outbounds.filter(
    (o) => NODE_TYPES.includes(o?.type) && (!ENDPOINT_TYPES.includes(o?.type) || o?.type === "wireguard"),
  );
  const nodeEndpoints = endpoints.filter((e) => ENDPOINT_TYPES.includes(e?.type));
  const tailnets = endpoints.filter((e) => e?.type === "tailscale");
  for (const o of outbounds) {
    if (nodeOutbounds.includes(o) || GROUP_TYPES.includes(o?.type)) continue;
    dropped.push(label(o));
  }
  for (const e of endpoints) {
    if (nodeEndpoints.includes(e) || e?.type === "tailscale") continue;
    dropped.push(label(e));
  }

  // Groups: reserved proxy/auto are regenerated, and a user group whose members are all
  // unimportable (or only in dropped groups) is dropped too, cascading like the importer.
  const allGroups = outbounds.filter((o) => GROUP_TYPES.includes(o?.type));
  for (const g of allGroups.filter((g) => RESERVED_GROUPS.includes(g?.tag))) dropped.push(label(g));
  const userGroups = allGroups.filter((g) => !RESERVED_GROUPS.includes(g?.tag));
  const memberTags = new Set<string>([
    ...nodeOutbounds.map((o) => o?.tag),
    ...nodeEndpoints.map((e) => e?.tag),
    ...tailnets.map((e) => e?.tag),
    ...userGroups.map((g) => g?.tag),
  ]);
  let keptGroups = userGroups.map((g) => ({
    tag: g?.tag as string,
    members: list(g?.outbounds).filter((t) => memberTags.has(t) && t !== g?.tag),
  }));
  for (;;) {
    const empty = new Set(keptGroups.filter((g) => !g.members.length).map((g) => g.tag));
    if (!empty.size) break;
    for (const g of keptGroups.filter((g) => empty.has(g.tag))) dropped.push(`${g.tag}（${allGroups.find((x) => x?.tag === g.tag)?.type ?? "selector"}，无可导入成员）`);
    keptGroups = keptGroups
      .filter((g) => !empty.has(g.tag))
      .map((g) => ({ ...g, members: g.members.filter((m) => !empty.has(m)) }));
  }
  return {
    nodes: nodeOutbounds.length + nodeEndpoints.length,
    groups: keptGroups.length,
    tailnets: tailnets.length,
    dropped,
  };
}

function singBoxImpact(config: JsonObject, actual?: ImportActual): ImportImpact {
  const lines: ImpactLine[] = [];
  const classified = classifySingBox(config);
  const nodes = actual ? actual.nodes.length : classified.nodes;
  const groups = actual ? actual.groups.length : classified.groups;
  const tailnets = actual ? actual.tailnets.length : classified.tailnets;
  lines.push({
    label: "保留",
    detail:
      `提取 ${nodes} 个节点、${groups} 个代理组${tailnets ? `、${tailnets} 个 Tailscale 端点` : ""}` +
      "，其余全部按本工具的策略重新生成",
  });
  if (classified.dropped.length) {
    lines.push({
      label: "节点不提取",
      detail: `以下 ${classified.dropped.length} 项不是可导入的节点/代理组，不会带进新配置：${classified.dropped.join("、")}`,
    });
  }

  const inbounds = list(config.inbounds);
  if (inbounds.length) {
    const tlsInbounds = inbounds.filter(
      (i) => i?.tls?.enabled || ["naive", "hysteria2", "tuic", "anytls", "trojan"].includes(i?.type),
    );
    lines.push({
      label: "入站不保留",
      detail:
        `原文件有 ${inbounds.length} 个入站（${inbounds.map((i) => i?.type ?? "?").join("、")}），新配置只生成 TUN` +
        `${tlsInbounds.length ? `；其中 ${tlsInbounds.length} 个带 TLS/HTTPS 的入口（${tlsInbounds.map((i) => i?.tag ?? i?.type).join("、")}）会消失，靠它们进来的连接将中断` : ""}`,
    });
  }
  const providers = list(config.certificate_providers);
  if (providers.length) {
    lines.push({
      label: "证书提供者不保留",
      detail: `原文件有 ${providers.length} 个证书提供者（${providers.map((p) => `${p?.type ?? "?"}${p?.tag ? `「${p.tag}」` : ""}`).join("、")}），新配置不带证书提供者；依赖它签发证书的 TLS 入口需要另行恢复`,
    });
  }
  const services = list(config.services);
  if (services.length) {
    lines.push({
      label: "服务不保留",
      detail: `原文件有 ${services.length} 个服务（${services.map((s) => s?.type ?? "?").join("、")}），新配置不生成服务`,
    });
  }
  const dnsServers = count(config.dns?.servers);
  const dnsRules = count(config.dns?.rules);
  if (dnsServers || dnsRules) {
    lines.push({
      label: "DNS 重建",
      detail: `原文件的 ${dnsServers} 个 DNS 服务器、${dnsRules} 条 DNS 规则不保留，改用本工具的本地/远程 DNS 策略（tailnet 的 split DNS 域名会转成 DNS 分流规则）`,
    });
  }
  const routeRules = count(config.route?.rules);
  const ruleSets = count(config.route?.rule_set);
  if (routeRules || ruleSets) {
    lines.push({
      label: "分流重建",
      detail: `原文件的 ${routeRules} 条路由规则、${ruleSets} 个规则集不保留，改用本工具的四种模式与分流策略`,
    });
  }
  const clash = config.experimental?.clash_api;
  if (clash && (clash.external_controller || clash.secret || clash.default_mode)) {
    // A default mode that already is GFWList stays GFWList; that is not a reset.
    const mode =
      clash.default_mode === "GFWList"
        ? "；默认模式保持 GFWList"
        : clash.default_mode
          ? `；默认模式由「${clash.default_mode}」重置为 GFWList`
          : "；默认模式重置为 GFWList";
    lines.push({
      label: "Clash API 重置",
      detail: `监听地址重置为 127.0.0.1:9090，secret 换成新生成的随机值（原 secret 不保留，面板/脚本要改新密码）${mode}`,
    });
  } else {
    lines.push({ label: "模式与 API", detail: "默认模式为 GFWList，Clash API 使用新生成的随机 secret" });
  }
  const unknown = Object.keys(config).filter((k) => !KNOWN_TOP.has(k));
  if (unknown.length) {
    lines.push({ label: "未知字段丢弃", detail: `顶层字段 ${unknown.join("、")} 本工具不认识，不会带进新配置` });
  }
  const httpClients = count(config.http_clients);
  if (httpClients) {
    lines.push({ label: "HTTP 客户端重建", detail: `原文件有 ${httpClients} 个 http_clients，新配置只生成规则集下载用的一个` });
  }
  return { kind: "sing-box", lines };
}

function clashImpact(config: JsonObject, actual?: ImportActual): ImportImpact {
  const lines: ImpactLine[] = [];
  const proxies = actual ? actual.nodes.length : count(config.proxies);
  const groups = actual ? actual.groups.length : count(config["proxy-groups"]);
  lines.push({
    label: "保留",
    detail: `提取 ${proxies} 个代理节点、${groups} 个代理组并转换成 sing-box 出站，其余全部按本工具的策略重新生成`,
  });
  const rules = count(config.rules);
  if (rules) lines.push({ label: "分流重建", detail: `原文件的 ${rules} 条规则不保留，改用本工具的四种模式与分流策略` });
  if (config.dns) lines.push({ label: "DNS 重建", detail: "原文件的 DNS 设置不保留，改用本工具的本地/远程 DNS 策略" });
  if (config.tun) lines.push({ label: "入站不保留", detail: "原文件的 TUN 设置不保留，新配置按目标平台生成 TUN 入站" });
  const listeners = count(config.listeners) + count(config.inbounds);
  if (listeners) lines.push({ label: "入站不保留", detail: `原文件有 ${listeners} 个监听/入站，新配置不保留` });
  if (config["external-controller"] || config.secret || config.mode) {
    lines.push({
      label: "API 与模式重置",
      detail:
        `Clash API 重置为 127.0.0.1:9090 并换新随机 secret` +
        `${config.mode === "GFWList" ? "；默认模式保持 GFWList" : config.mode ? `；模式由「${config.mode}」重置为 GFWList` : ""}`,
    });
  }
  const providers = count(config["proxy-providers"]) + count(config["rule-providers"]);
  if (providers) lines.push({ label: "订阅提供者不保留", detail: `原文件有 ${providers} 个 proxy/rule provider，节点只取文件里现有的，之后不会自动更新` });
  return { kind: "clash", lines };
}

/**
 * What importing `text` through "extract nodes and regenerate" would do, based on the actual
 * content. Returns null when the content is not recognizable enough to describe (the import
 * itself will then report the parse error).
 */
export function analyzeImportImpact(text: string, actual?: ImportActual): ImportImpact | null {
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = parseJsonc(trimmed) as JsonObject;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (Array.isArray(parsed.outbounds) || Array.isArray(parsed.endpoints)) return singBoxImpact(parsed, actual);
        if (Array.isArray(parsed.proxies) || Array.isArray(parsed["proxy-groups"])) return clashImpact(parsed, actual);
        if (Array.isArray(parsed.servers)) {
          return {
            kind: "links",
            lines: [{ label: "保留", detail: `提取 ${parsed.servers.length} 个 SIP008 节点，其余按本工具的策略重新生成` }],
          };
        }
      }
    } catch {
      return null;
    }
    return null;
  }
  // Clash YAML?
  if (/^(proxies|proxy-groups|proxy-providers)\s*:/m.test(trimmed)) {
    try {
      const parsed = parseYaml(trimmed) as JsonObject;
      if (parsed && typeof parsed === "object") return clashImpact(parsed, actual);
    } catch {
      return null;
    }
    return null;
  }
  // Share links / Surge lines / base64 subscription: only nodes exist to extract.
  const nonEmpty = trimmed.split(/\r?\n/).filter((l) => l.trim()).length;
  return {
    kind: "links",
    lines: [
      {
        label: "保留",
        detail: `只提取节点（约 ${nonEmpty} 行内容），DNS、分流、模式与 Clash API 全部按本工具的默认策略生成，secret 为新生成的随机值`,
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Kernel-version diagnostics. Platform and kernel version are independent choices;
// selecting 1.14 flags fields that only exist in 1.15 — they are reported, never silently
// removed, so the user decides whether to upgrade the kernel or edit the node.

export type KernelVersion = "1.14" | "1.15";

export interface VersionIssue {
  /** Where it sits, e.g. `outbounds「http3-1」`. */
  where: string;
  field: string;
  detail: string;
}

/** Outbound types that only exist in 1.15. */
const OUTBOUND_115 = new Set(["tailcat"]);
/** Endpoint types that only exist in 1.15. */
const ENDPOINT_115 = new Set(["masque-client", "masque-server", "ikev2-client", "ikev2-server", "sstp-client", "sstp-server"]);
/** Fields that only exist in 1.15, by the type of object carrying them ("*" = any outbound/endpoint). */
const FIELDS_115: Record<string, string[]> = {
  http: ["version", "disable_version_fallback", "idle_timeout", "keep_alive_period", "stream_receive_window", "connection_receive_window", "connection_rotation_interval", "max_concurrent_streams", "initial_packet_size", "disable_path_mtu_discovery"],
  naive: ["connection_receive_window", "connection_rotation_interval"],
  tailscale: ["on_demand", "derp_region", "derp_servers", "derp_dialer", "wireguard_dialer", "disable_control_derp_servers"],
  wireguard: ["on_demand"],
  openconnect: ["on_demand"],
  "openvpn-client": ["on_demand"],
};

function diagnoseEntry(entry: JsonObject, container: string, issues: VersionIssue[]): void {
  if (!entry || typeof entry !== "object") return;
  const type = String(entry.type ?? "");
  const where = `${container}「${entry.tag ?? type ?? "?"}」`;
  if (container === "outbounds" && OUTBOUND_115.has(type)) {
    issues.push({ where, field: "type", detail: `${type} 出站是 sing-box 1.15 新增的，1.14 内核无法加载` });
  }
  if (container === "endpoints" && ENDPOINT_115.has(type)) {
    issues.push({ where, field: "type", detail: `${type} 端点是 sing-box 1.15 新增的，1.14 内核无法加载` });
  }
  for (const field of FIELDS_115[type] ?? []) {
    if (field in entry) {
      issues.push({
        where,
        field,
        detail:
          type === "http" && field === "version"
            ? `HTTP 出站的 version=${String(entry.version)}（HTTP/2/HTTP/3）是 1.15 新增的，1.14 内核不认识这个字段`
            : `${type} 的 ${field} 是 sing-box 1.15 新增的字段，1.14 内核不认识`,
      });
    }
  }
  // tls.certificate_sha256 is 1.15-only on outbounds.
  if (entry.tls && typeof entry.tls === "object" && "certificate_sha256" in entry.tls) {
    issues.push({ where, field: "tls.certificate_sha256", detail: "tls.certificate_sha256 是 sing-box 1.15 新增的字段，1.14 内核不认识" });
  }
}

/**
 * Fields in `config` that the chosen kernel cannot load. Only 1.14 produces issues today
 * (1.15 is the newest this tool targets); the fields stay in the config either way.
 */
export function versionDiagnostics(config: JsonObject, kernel: KernelVersion): VersionIssue[] {
  if (kernel !== "1.14") return [];
  const issues: VersionIssue[] = [];
  for (const o of list(config?.outbounds)) diagnoseEntry(o, "outbounds", issues);
  for (const e of list(config?.endpoints)) diagnoseEntry(e, "endpoints", issues);
  for (const i of list(config?.inbounds)) {
    if (i?.type === "tun" && "multi_queue" in i) {
      issues.push({ where: `inbounds「${i.tag ?? "tun"}」`, field: "multi_queue", detail: "tun 入站的 multi_queue 是 sing-box 1.15 新增的字段，1.14 内核不认识" });
    }
    if (i?.type === "http" && "version" in i) {
      issues.push({ where: `inbounds「${i.tag ?? "http"}」`, field: "version", detail: "http 入站的 version 是 sing-box 1.15 新增的字段，1.14 内核不认识" });
    }
  }
  return issues;
}
