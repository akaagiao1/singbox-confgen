// Windows remote-management wizard (experimental): let one other tailnet device reach this
// machine's Clash API over HTTPS, without exposing the API beyond loopback. The controlled
// template is a Tailscale certificate provider plus a TLS (Trojan) inbound whose fallback
// forwards to the loopback Clash API. There are no proxy users on the inbound — it exists
// only as a TLS terminator in front of the API — and the Windows firewall is expected to
// allow exactly one source /32. This page never connects to the management interface itself
// (connect-src 'none'), never uploads anything, and the examples contain no real identity
// or secret. Verified combination only: Windows + sing-box 1.15.0-beta.7 + TUN + Tailscale
// endpoint; other platforms/kernels are not claimed to work.

import { isLoopbackHost, isValidIPv4, parseHostPort, portError, type JsonObject } from "./config-tools";

export interface RemoteWizardInput {
  /** Tag of the existing Tailscale endpoint in the config. */
  endpointTag: string;
  /** MagicDNS name of this Windows machine, e.g. win-example.tailnet-example.ts.net. */
  magicDnsName: string;
  /** The single allowed source device, IPv4 with optional /32. Required, never defaulted open. */
  allowedSource: string;
  /** Address the TLS inbound listens on (the TUN gateway in the verified setup). */
  listenAddress: string;
  listenPort: number;
  /** Clash API listen value from settings; must be loopback. */
  clashController: string;
  /** Whether a Clash API secret is set (the value itself is never passed around here). */
  clashSecretSet: boolean;
  /** Kernel version selected in settings; the verified combination is 1.15.0-beta.7 only. */
  kernelVersion: "1.14" | "1.15";
}

export const REMOTE_INBOUND_TAG = "remote-manage-in";
export const REMOTE_CERT_TAG = "remote-manage-cert";
export const FIREWALL_RULE_NAME = "sing-box remote manage (Tailscale)";

const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const TAG_RE = /^[^\s\p{Cc}]+$/u;

/** Normalize an allowed-source entry to `a.b.c.d/32`; anything broader is refused. */
export function parseAllowedSource(value: string): { ok: true; cidr: string; ip: string } | { ok: false; error: string } {
  const text = value.trim();
  if (!text) return { ok: false, error: "允许来源必填：填管理设备在 tailnet 里的 IPv4 地址（只放行这一台，/32）" };
  const [ip, prefix, ...rest] = text.split("/");
  if (rest.length || (prefix !== undefined && prefix !== "32")) {
    return { ok: false, error: `允许来源「${text}」范围太宽：只接受单个设备的 /32 地址，不默认放开网段` };
  }
  if (!isValidIPv4(ip)) return { ok: false, error: `允许来源「${text}」不是有效的 IPv4 地址` };
  if (ip === "0.0.0.0") return { ok: false, error: "允许来源不能是 0.0.0.0：那等于对所有来源放开" };
  return { ok: true, cidr: `${ip}/32`, ip };
}

/** Every reason the wizard cannot produce a fragment yet. Empty means ready. */
export function remoteWizardBlockers(input: RemoteWizardInput): string[] {
  const blockers: string[] = [];
  if (!TAG_RE.test(input.endpointTag.trim())) blockers.push("先在上面添加一个 tailnet：证书提供者要指向已有的 Tailscale 端点");
  if (!HOSTNAME_RE.test(input.magicDnsName.trim())) {
    blockers.push("MagicDNS 名称要填这台 Windows 在 tailnet 里的完整域名，例如 win-example.tailnet-example.ts.net（证书按这个名字签发）");
  }
  const source = parseAllowedSource(input.allowedSource);
  if (!source.ok) blockers.push(source.error);
  if (!isValidIPv4(input.listenAddress.trim())) {
    blockers.push(`TLS 入口监听地址「${input.listenAddress}」要是 IPv4 地址（已验证组合用 TUN 网关 172.19.0.1）`);
  } else if (input.listenAddress.trim() === "0.0.0.0") {
    blockers.push("TLS 入口监听地址不能是 0.0.0.0：那是监听所有地址，局域网与公网都能摸到这个入口。已验证组合只监听 TUN 网关 172.19.0.1，请改回它");
  }
  if (input.kernelVersion === "1.14") {
    blockers.push("当前内核版本选的是 1.14：远程管理已验证组合只有 Windows + sing-box 1.15.0-beta.7 + TUN + Tailscale 端点，1.14 未验证、向导不生成。请先在「设置」里把内核版本切到 1.15 并确认那台 Windows 装的确实是 1.15.0-beta.7");
  }
  const badPort = portError(input.listenPort, "TLS 入口端口");
  if (badPort) blockers.push(badPort);
  const clash = parseHostPort(input.clashController, "Clash API 监听地址");
  if (!input.clashController.trim()) blockers.push("Clash API 还没开启：先在「设置」里填监听地址 127.0.0.1:9090");
  else if (!clash.ok) blockers.push(clash.error);
  else if (!isLoopbackHost(clash.value.host)) {
    blockers.push(`Clash API 监听在非回环地址 ${clash.value.host}:${clash.value.port}：远程管理只转发到回环 API，请先把监听地址改回 127.0.0.1:${clash.value.port}`);
  }
  if (!input.clashSecretSet) blockers.push("Clash API 还没有 secret：没有 secret 时任何能连上入口的人都能控制代理，请先在「设置」里生成一个");
  return blockers;
}

/**
 * The controlled fragment to merge into the generated config. No proxy users are created:
 * Trojan authentication has nobody to succeed as, and non-Trojan HTTPS falls through to the
 * loopback Clash API, which still demands its Bearer secret.
 */
export function remoteWizardFragment(input: RemoteWizardInput): JsonObject {
  const clash = parseHostPort(input.clashController, "Clash API 监听地址");
  const clashPort = clash.ok ? clash.value.port : 9090;
  return {
    certificate_providers: [{ type: "tailscale", tag: REMOTE_CERT_TAG, endpoint: input.endpointTag.trim() }],
    inbounds: [
      {
        type: "trojan",
        tag: REMOTE_INBOUND_TAG,
        listen: input.listenAddress.trim(),
        listen_port: input.listenPort,
        users: [],
        tls: {
          enabled: true,
          server_name: input.magicDnsName.trim(),
          certificate_provider: REMOTE_CERT_TAG,
        },
        fallback: { server: "127.0.0.1", server_port: clashPort },
      },
    ],
  };
}

/**
 * Merge the fragment into a generated config (append-only; existing sections are untouched).
 * Refuses when the tags are already taken, so a second run cannot silently stack entries.
 */
export function mergeRemoteFragment(
  config: JsonObject,
  input: RemoteWizardInput,
): { ok: true; config: JsonObject } | { ok: false; error: string } {
  const fragment = remoteWizardFragment(input);
  const inboundTags = new Set((config.inbounds ?? []).map((i: JsonObject) => i?.tag));
  const providerTags = new Set((config.certificate_providers ?? []).map((p: JsonObject) => p?.tag));
  if (inboundTags.has(REMOTE_INBOUND_TAG) || providerTags.has(REMOTE_CERT_TAG)) {
    return { ok: false, error: `配置里已经有 ${REMOTE_INBOUND_TAG} / ${REMOTE_CERT_TAG}：先撤销旧的远程管理，再重新生成，避免叠加` };
  }
  return {
    ok: true,
    config: {
      ...config,
      certificate_providers: [...(config.certificate_providers ?? []), ...fragment.certificate_providers],
      inbounds: [...(config.inbounds ?? []), ...fragment.inbounds],
    },
  };
}

// ---------------------------------------------------------------------------
// PowerShell snippets. Every interpolated value has passed strict validation above
// (IPv4, port integer, hostname, fixed rule name); raw user input is never spliced in,
// and the Clash secret appears only as a placeholder the user fills in on the machine.

export interface PowerShellStep {
  title: string;
  command: string;
  note: string;
}

export function deploySteps(input: RemoteWizardInput): PowerShellStep[] {
  const source = parseAllowedSource(input.allowedSource);
  const cidr = source.ok ? source.cidr : "<管理设备IP>/32";
  const host = HOSTNAME_RE.test(input.magicDnsName.trim()) ? input.magicDnsName.trim() : "<MagicDNS名称>";
  const port = Number.isInteger(input.listenPort) && input.listenPort >= 1 && input.listenPort <= 65535 ? input.listenPort : 443;
  return [
    {
      title: "确认内核版本（已验证组合）",
      command: "sing-box version",
      note: "已验证的是 Windows + sing-box 1.15.0-beta.7 + TUN + Tailscale 端点；版本不同先停下，不要照搬",
    },
    {
      title: "校验合并后的配置",
      command: "sing-box check -c .\\config.json",
      note: "先备份旧 config.json 再替换；check 不过就不要启动，先看报错",
    },
    {
      title: "防火墙只放行管理设备",
      command:
        `New-NetFirewallRule -DisplayName "${FIREWALL_RULE_NAME}" -Direction Inbound -Action Allow ` +
        `-Protocol TCP -LocalPort ${port} -RemoteAddress ${cidr}`,
      note: "只放行这一台设备（/32）到这个端口；不要改成 Any 或整个网段",
    },
    {
      title: "重启 sing-box 后，从管理设备验证（无密钥应得 401）",
      command: `curl.exe -i https://${host}:${port}/version`,
      note: "401 说明已经到达 Clash API 的认证层；连不上或 TLS 报错看下面的故障分层",
    },
    {
      title: "带密钥验证查询权限",
      command:
        `curl.exe -H "Authorization: Bearer <Clash API secret>" https://${host}:${port}/version\n` +
        `curl.exe -H "Authorization: Bearer <Clash API secret>" https://${host}:${port}/proxies`,
      note: "两个都返回 200 才确认查询权限；secret 在本机填，不要发到聊天或工单里",
    },
  ];
}

export function revokeSteps(input: RemoteWizardInput): PowerShellStep[] {
  const port = Number.isInteger(input.listenPort) && input.listenPort >= 1 && input.listenPort <= 65535 ? input.listenPort : 443;
  return [
    {
      title: "删除防火墙放行",
      command: `Remove-NetFirewallRule -DisplayName "${FIREWALL_RULE_NAME}"`,
      note: "先关门，再改配置",
    },
    {
      title: "从配置里删掉远程管理片段并重启",
      command: "sing-box check -c .\\config.json",
      note: `删掉 inbounds 里的 ${REMOTE_INBOUND_TAG} 和 certificate_providers 里的 ${REMOTE_CERT_TAG}，check 过了再重启 sing-box`,
    },
    {
      title: "确认端口已关",
      command: `Test-NetConnection -ComputerName 127.0.0.1 -Port ${port}`,
      note: "TcpTestSucceeded 应为 False；如果 secret 曾经外泄，顺手在「设置」里换一个新的",
    },
  ];
}

/** Fault layers, from the wire up: each symptom names the layer it actually proves. */
export const FAULT_LAYERS: { symptom: string; meaning: string }[] = [
  { symptom: "TCP 连不上 / 超时", meaning: "还没到 sing-box：查防火墙放行（来源 /32、端口）、TLS 入口是否在监听、tailnet 路由是否能到达监听地址" },
  { symptom: "TLS 握手失败 / 证书名字不对", meaning: "到了 TLS 层：查 Tailscale 证书提供者、MagicDNS 名称是否与证书一致、Tailscale 端点是否已登录" },
  { symptom: "CONNECT 返回 200", meaning: "这不等于管理成功：CONNECT 是代理语义，说明请求被当代理处理了，不是 Clash API 的响应；管理验证只看 /version 与 /proxies" },
  { symptom: "HTTP 401", meaning: "已经到达 Clash API 认证层：入口和转发都通了，只差正确的 Authorization: Bearer secret" },
  { symptom: "/version 带密钥返回 200", meaning: "认证通过且 API 在响应，但只证明能查版本" },
  { symptom: "/proxies 带密钥返回 200", meaning: "确认查询权限（能读代理组状态）" },
  { symptom: "写操作（切换节点/模式）", meaning: "查询通不等于写通：PUT /proxies/<组名>、PATCH /configs 要另行验证，动手前先记下当前选择，验完切回" },
  { symptom: "404 / 405", meaning: "到了 API 但路径或方法不对：核对路径拼写与请求方法，不要怀疑证书和防火墙" },
];

/** How this differs from the two look-alikes users reach for first. */
export const REMOTE_ALTERNATIVES: { name: string; detail: string }[] = [
  {
    name: "本向导（TLS 入口 + Trojan fallback）",
    detail: "sing-box 配置内的受控模板：Tailscale 证书提供者签发证书，TLS 在入口终止，非 Trojan 的 HTTPS 转发到回环 Clash API；API 本身不监听外部地址",
  },
  {
    name: "Tailscale Serve",
    detail: "Tailscale 客户端把本机服务暴露到 tailnet，走的是独立的 Tailscale 程序而不是 sing-box 配置；本向导不使用它，也不需要它",
  },
  {
    name: "sing-box 原生 gRPC API（services）",
    detail: "sing-box 1.15 的 services 里有原生 API 服务，与 Clash API 是两套接口；本向导转发的是 Clash API，不生成 gRPC 服务",
  },
];
