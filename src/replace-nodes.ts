// "已有配置，只换节点": keep an existing sing-box config exactly as it is and swap only the
// selected outbound/endpoint nodes for new ones. The original is held in memory only; the
// result differs from it solely at the paths the user selected (plus nodes they explicitly
// add or remove). Anything that cannot be done losslessly — a reference that would dangle, a
// detour pointing nowhere — is reported as a blocker and the flow stays at the preview instead
// of falling back to rebuilding the whole config.

import { cloneJson, deepEqual, parseJsonc, secretStates, type JsonObject, type SecretState } from "./config-tools";
import { ENDPOINT_TYPES, NODE_TYPES } from "./templates";

export type Container = "outbounds" | "endpoints";

/** A node in the original config that may be replaced. */
export interface ReplaceableNode {
  container: Container;
  index: number;
  tag: string;
  type: string;
  /** server:port when the node has one, for telling same-tag candidates apart. */
  server: string;
}

/** A new node offered as a replacement (from a config, subscription or share links). */
export interface CandidateNode {
  /** Stable id within one candidate list. */
  id: string;
  tag: string;
  type: string;
  server: string;
  /** The outbound/endpoint body; `tag` is rewritten to the original tag on replacement. */
  body: JsonObject;
}

/** What to do with one original node: keep it, replace it with a candidate, or remove it. */
export type NodeAction =
  | { kind: "keep" }
  | { kind: "replace"; candidateId: string }
  | { kind: "remove" };

export interface ReplacePlan {
  /** Keyed by `${container}:${index}`. Missing entries mean keep. */
  actions: Record<string, NodeAction>;
  /** Candidate ids to append as brand-new nodes (their own tags are kept). */
  additions: string[];
}

export const planKey = (container: Container, index: number) => `${container}:${index}`;

const list = (v: unknown): JsonObject[] => (Array.isArray(v) ? (v as JsonObject[]) : []);

function serverOf(o: JsonObject): string {
  if (typeof o.server === "string") return o.server_port ? `${o.server}:${o.server_port}` : o.server;
  const peer = list(o.peers)[0];
  if (peer && typeof peer.address === "string") return peer.port ? `${peer.address}:${peer.port}` : peer.address;
  return "";
}

/** Parse an existing sing-box config for node replacement. Throws with a user-facing message. */
export function parseOriginalConfig(text: string): JsonObject {
  let parsed: unknown;
  try {
    parsed = parseJsonc(text.replace(/^\uFEFF/, ""));
  } catch (e) {
    throw new Error(`原配置不是有效的 JSON：${(e as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("原配置的顶层必须是 JSON 对象");
  const config = parsed as JsonObject;
  if (!Array.isArray(config.outbounds) && !Array.isArray(config.endpoints)) {
    throw new Error("原配置里没有 outbounds 或 endpoints，这不像是 sing-box 配置；只换节点需要一份完整的 sing-box 配置");
  }
  return config;
}

/**
 * Nodes that can be swapped: proxy outbounds and proxy endpoints. Groups (selector/urltest),
 * direct/block/dns and Tailscale endpoints are never offered — replacing those would change
 * routing or break certificate/remote-management references that point at them.
 */
export function replaceableNodes(config: JsonObject): ReplaceableNode[] {
  const out: ReplaceableNode[] = [];
  list(config.outbounds).forEach((o, index) => {
    if (o && NODE_TYPES.includes(o.type) && !ENDPOINT_TYPES.includes(o.type)) {
      out.push({ container: "outbounds", index, tag: String(o.tag ?? ""), type: String(o.type), server: serverOf(o) });
    }
  });
  list(config.endpoints).forEach((e, index) => {
    if (e && ENDPOINT_TYPES.includes(e.type)) {
      out.push({ container: "endpoints", index, tag: String(e.tag ?? ""), type: String(e.type), server: serverOf(e) });
    }
  });
  return out;
}

/** Candidates from importer nodes (sing-box / Clash / subscription / share links all land here). */
export function candidatesFromNodes(nodes: { tag: string; body: string }[]): CandidateNode[] {
  const out: CandidateNode[] = [];
  nodes.forEach((n, i) => {
    let body: JsonObject;
    try {
      body = parseJsonc(n.body) as JsonObject;
    } catch {
      return;
    }
    if (!body || typeof body !== "object" || typeof body.type !== "string") return;
    out.push({ id: `c${i}`, tag: n.tag, type: body.type, server: serverOf(body), body });
  });
  return out;
}

/** Same-type candidates for one original node (replacement is always within the same type). */
export function candidatesFor(node: ReplaceableNode, candidates: CandidateNode[]): CandidateNode[] {
  return candidates.filter((c) => c.type === node.type);
}

/**
 * The automatic mapping: an original node is paired with a candidate only when tag and type
 * match exactly one candidate. Anything ambiguous is left as "keep" for the user to choose
 * from the candidate list — never guessed.
 */
export function proposePlan(original: JsonObject, candidates: CandidateNode[]): ReplacePlan {
  const actions: Record<string, NodeAction> = {};
  for (const node of replaceableNodes(original)) {
    const matches = candidates.filter((c) => c.tag === node.tag && c.type === node.type);
    if (matches.length === 1) actions[planKey(node.container, node.index)] = { kind: "replace", candidateId: matches[0].id };
  }
  return { actions, additions: [] };
}

// ---------------------------------------------------------------------------
// Reference checking

interface Reference {
  /** Tag being pointed at. */
  target: string;
  /** Where the reference sits, for the message. */
  where: string;
  /** Which tag namespace the target lives in. */
  namespace: "outbound" | "dns" | "inbound" | "certificate_provider" | "endpoint" | "http_client" | "rule_set";
}

function collectReferences(config: JsonObject): Reference[] {
  const refs: Reference[] = [];
  const add = (target: unknown, where: string, namespace: Reference["namespace"]) => {
    if (typeof target === "string" && target) refs.push({ target, where, namespace });
  };
  const walkRules = (rules: unknown, where: string, outboundKey: boolean) => {
    for (const r of list(rules as JsonObject[])) {
      if (!r || typeof r !== "object") continue;
      if (outboundKey) add(r.outbound, `${where} 的 outbound`, "outbound");
      else add(r.server, `${where} 的 server`, "dns");
      for (const rs of list(r.rule_set)) add(rs, `${where} 的 rule_set`, "rule_set");
      if (Array.isArray(r.rules)) walkRules(r.rules, where, outboundKey);
    }
  };
  for (const o of list(config.outbounds)) {
    const where = `outbounds「${o.tag ?? o.type}」`;
    if (o.type === "selector" || o.type === "urltest") {
      for (const m of list(o.outbounds)) add(m, `${where} 的成员`, "outbound");
      add(o.default, `${where} 的 default`, "outbound");
    }
    add(o.detour, `${where} 的 detour`, "outbound");
    const resolver = typeof o.domain_resolver === "string" ? o.domain_resolver : o.domain_resolver?.server;
    add(resolver, `${where} 的 domain_resolver`, "dns");
  }
  for (const e of list(config.endpoints)) {
    add(e.detour, `endpoints「${e.tag ?? e.type}」的 detour`, "outbound");
  }
  for (const i of list(config.inbounds)) {
    add(i.detour, `inbounds「${i.tag ?? i.type}」的 detour`, "inbound");
    const provider = i.tls?.certificate_provider;
    add(typeof provider === "string" ? provider : provider?.tag, `inbounds「${i.tag ?? i.type}」的 certificate_provider`, "certificate_provider");
  }
  for (const p of list(config.certificate_providers)) {
    add(p.endpoint, `certificate_providers「${p.tag ?? p.type}」的 endpoint`, "endpoint");
  }
  for (const s of list(config.services)) {
    add(s.detour, `services「${s.tag ?? s.type}」的 detour`, "inbound");
    const provider = s.tls?.certificate_provider;
    add(typeof provider === "string" ? provider : provider?.tag, `services「${s.tag ?? s.type}」的 certificate_provider`, "certificate_provider");
  }
  for (const s of list(config.dns?.servers)) {
    const where = `dns.servers「${s.tag ?? s.type}」`;
    add(s.detour, `${where} 的 detour（DNS 出口）`, "outbound");
    add(s.endpoint, `${where} 的 endpoint`, "endpoint");
  }
  walkRules(config.dns?.rules, "dns.rules", false);
  add(config.dns?.final, "dns.final", "dns");
  walkRules(config.route?.rules, "route.rules", true);
  add(config.route?.final, "route.final", "outbound");
  const resolver = config.route?.default_domain_resolver;
  add(typeof resolver === "string" ? resolver : resolver?.server, "route.default_domain_resolver", "dns");
  for (const rs of list(config.route?.rule_set)) {
    add(rs.download_detour, `route.rule_set「${rs.tag ?? "?"}」的 download_detour`, "outbound");
    const client = rs.http_client;
    add(typeof client === "string" ? client : client?.tag, `route.rule_set「${rs.tag ?? "?"}」的 http_client`, "http_client");
  }
  for (const c of list(config.http_clients)) {
    add(c.detour, `http_clients「${c.tag ?? "?"}」的 detour`, "outbound");
  }
  return refs;
}

function tagNamespaces(config: JsonObject): Record<Reference["namespace"], Set<string>> {
  const tags = (items: JsonObject[]) => new Set(items.map((x) => String(x?.tag ?? "")).filter(Boolean));
  return {
    outbound: new Set([...tags(list(config.outbounds)), ...tags(list(config.endpoints))]),
    dns: tags(list(config.dns?.servers)),
    inbound: tags(list(config.inbounds)),
    certificate_provider: tags(list(config.certificate_providers)),
    endpoint: tags(list(config.endpoints)),
    http_client: tags(list(config.http_clients)),
    rule_set: tags(list(config.route?.rule_set)),
  };
}

/** References pointing at tags that do not exist, as user-facing messages. */
export function brokenReferences(config: JsonObject): string[] {
  const namespaces = tagNamespaces(config);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const ref of collectReferences(config)) {
    if (namespaces[ref.namespace].has(ref.target)) continue;
    const message = `${ref.where} 指向不存在的「${ref.target}」`;
    if (!seen.has(message)) {
      seen.add(message);
      out.push(message);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Applying a plan

export interface DiffEntry {
  kind: "added" | "changed" | "removed";
  container: Container;
  tag: string;
  type: string;
  /** Non-secret fields whose presence/value changed (names only). */
  changedFields: string[];
  /** Credential fields as 保留 / 变化 / 未设置 — values are never shown. */
  secrets: { field: string; state: SecretState }[];
  serverBefore: string;
  serverAfter: string;
}

export interface ReplaceResult {
  /** The new config; only meaningful when `blockers` is empty. */
  config: JsonObject;
  diff: DiffEntry[];
  /** Why this cannot be done losslessly; non-empty means stay at the preview, do not export. */
  blockers: string[];
  /** Pre-existing problems in the original that this change did not introduce. */
  warnings: string[];
}

function changedFieldNames(before: JsonObject, after: JsonObject): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((k) => k !== "tag" && !deepEqual(before[k], after[k])).sort();
}

/**
 * Apply `plan` to a copy of `original`. Replaced nodes keep the original tag (so every group,
 * detour and DNS reference keeps working) and stay at the same array position; unselected
 * entries and every other top-level section are deep-equal to the original, order included.
 */
export function applyReplacePlan(original: JsonObject, candidates: CandidateNode[], plan: ReplacePlan): ReplaceResult {
  const blockers: string[] = [];
  const diff: DiffEntry[] = [];
  const byId = new Map(candidates.map((c) => [c.id, c]));
  const result = cloneJson(original);
  const nodes = replaceableNodes(original);

  // Candidate tag -> original tag, for rewriting detours inside replaced/added bodies.
  const detourRewrite = new Map<string, string>();
  for (const node of nodes) {
    const action = plan.actions[planKey(node.container, node.index)];
    if (action?.kind === "replace") {
      const candidate = byId.get(action.candidateId);
      if (candidate && candidate.tag !== node.tag && !detourRewrite.has(candidate.tag)) {
        detourRewrite.set(candidate.tag, node.tag);
      }
    }
  }

  const prepareBody = (candidate: CandidateNode, keepTag: string): JsonObject => {
    const body = cloneJson(candidate.body);
    body.type = candidate.type;
    body.tag = keepTag;
    if (typeof body.detour === "string" && detourRewrite.has(body.detour)) body.detour = detourRewrite.get(body.detour);
    return body;
  };

  for (const container of ["outbounds", "endpoints"] as Container[]) {
    const entries = list(result[container]);
    const removed = new Set<number>();
    for (const node of nodes.filter((n) => n.container === container)) {
      const action = plan.actions[planKey(container, node.index)] ?? { kind: "keep" as const };
      const before = list(original[container])[node.index];
      if (action.kind === "keep") continue;
      if (action.kind === "remove") {
        removed.add(node.index);
        diff.push({
          kind: "removed",
          container,
          tag: node.tag,
          type: node.type,
          changedFields: [],
          secrets: secretStates(before, undefined),
          serverBefore: node.server,
          serverAfter: "",
        });
        continue;
      }
      const candidate = byId.get(action.candidateId);
      if (!candidate) {
        blockers.push(`「${node.tag}」选中的新节点不存在，请重新选择`);
        continue;
      }
      if (candidate.type !== node.type) {
        blockers.push(`「${node.tag}」是 ${node.type}，选中的新节点是 ${candidate.type}：只换节点只做同类替换，请选同为 ${node.type} 的节点`);
        continue;
      }
      const after = prepareBody(candidate, node.tag);
      entries[node.index] = after;
      diff.push({
        kind: "changed",
        container,
        tag: node.tag,
        type: node.type,
        changedFields: changedFieldNames(before, after),
        secrets: secretStates(before, after),
        serverBefore: node.server,
        serverAfter: serverOf(after),
      });
    }
    // Only write back a container the original actually had: inventing an empty
    // `endpoints: []` / `outbounds: []` would break deep equality for keep-all.
    if (Array.isArray(original[container])) {
      result[container] = entries.filter((_, i) => !removed.has(i));
    }
  }

  // Additions append at the end of their container, keeping their own tags.
  const existingTags = new Set([
    ...list(result.outbounds).map((o) => String(o.tag ?? "")),
    ...list(result.endpoints).map((e) => String(e.tag ?? "")),
  ]);
  const addedIds: string[] = [];
  for (const id of plan.additions) {
    const candidate = byId.get(id);
    if (!candidate) {
      blockers.push("要新增的节点不存在，请重新选择");
      continue;
    }
    if (existingTags.has(candidate.tag)) {
      blockers.push(`新增节点「${candidate.tag}」与原配置里的标签重复：改名会牵动引用，只换节点不做改名，请先在新节点来源里改名`);
      continue;
    }
    const container: Container = ENDPOINT_TYPES.includes(candidate.type) ? "endpoints" : "outbounds";
    if (container in result && !Array.isArray(result[container])) {
      blockers.push(`原配置的 ${container} 不是数组，新增节点「${candidate.tag}」无处安放：只换节点不会覆盖原有字段，请先在原配置里修正 ${container}`);
      continue;
    }
    // An explicitly added node may create its container key; nothing else may.
    if (!Array.isArray(result[container])) result[container] = [];
    const after = prepareBody(candidate, candidate.tag);
    result[container].push(after);
    addedIds.push(id);
    existingTags.add(candidate.tag);
    diff.push({
      kind: "added",
      container,
      tag: candidate.tag,
      type: candidate.type,
      changedFields: Object.keys(after).filter((k) => k !== "tag").sort(),
      secrets: secretStates(undefined, after),
      serverBefore: "",
      serverAfter: serverOf(after),
    });
  }

  // Reference check: anything this change broke blocks the export; problems the original
  // already had are warnings, since fixing them is outside "only replace nodes".
  const beforeBroken = new Set(brokenReferences(original));
  const afterBroken = brokenReferences(result);
  for (const message of afterBroken) {
    if (beforeBroken.has(message)) continue;
    blockers.push(`引用会断：${message}。只换节点不会改动引用方，请保留被引用的节点，或先在原配置里改好引用`);
  }
  const warnings = afterBroken.filter((m) => beforeBroken.has(m)).map((m) => `原配置本来就有的问题（本次未改动）：${m}`);

  // Losslessness self-check: outside the selected paths everything must be deep-equal.
  const untouched = untouchedOutsideSelection(original, result, { ...plan, additions: addedIds }, candidates);
  if (!untouched.ok) blockers.push(`内部校验失败：${untouched.detail}。为避免无损承诺被破坏，已停在预览`);

  return { config: result, diff, blockers, warnings };
}

/**
 * Verify that `result` differs from `original` only where `plan` selected: every top-level
 * section other than outbounds/endpoints is deep-equal, unselected entries are deep-equal and
 * in the same order, and replaced entries keep their tag and position.
 */
export function untouchedOutsideSelection(
  original: JsonObject,
  result: JsonObject,
  plan: ReplacePlan,
  candidates: CandidateNode[] = [],
): { ok: boolean; detail: string } {
  const keys = new Set([...Object.keys(original), ...Object.keys(result)]);
  for (const key of keys) {
    if (key === "outbounds" || key === "endpoints") continue;
    if (!deepEqual(original[key], result[key])) return { ok: false, detail: `顶层字段 ${key} 被改动` };
  }
  // Container keys themselves: one may appear only to hold explicitly added nodes of that
  // container, and one that existed must never disappear (or stop being an array).
  const byId = new Map(candidates.map((c) => [c.id, c]));
  for (const container of ["outbounds", "endpoints"] as Container[]) {
    const addedHere = plan.additions.filter((id) => {
      const c = byId.get(id);
      return c && (ENDPOINT_TYPES.includes(c.type) ? "endpoints" : "outbounds") === container;
    }).length;
    if (!(container in original) && container in result && !addedHere) {
      return { ok: false, detail: `顶层字段 ${container} 原本不存在，却被新增` };
    }
    if (container in original && !(container in result)) {
      return { ok: false, detail: `顶层字段 ${container} 被删除` };
    }
    if (Array.isArray(original[container]) && !Array.isArray(result[container])) {
      return { ok: false, detail: `顶层字段 ${container} 不再是数组` };
    }
    if (container in original && !Array.isArray(original[container]) && !deepEqual(original[container], result[container])) {
      return { ok: false, detail: `顶层字段 ${container} 被改动` };
    }
  }
  for (const container of ["outbounds", "endpoints"] as Container[]) {
    const before = list(original[container]);
    const after = list(result[container]);
    // Walk both arrays: kept/replaced entries consume one result entry in order, removals
    // consume none, and anything left over must be an explicitly added node.
    let j = 0;
    for (let i = 0; i < before.length; i++) {
      const action = plan.actions[planKey(container, i)] ?? { kind: "keep" as const };
      if (action.kind === "remove") continue;
      const entry = after[j++];
      if (!entry) return { ok: false, detail: `${container}[${i}] 在结果里消失了` };
      if (action.kind === "keep" && !deepEqual(before[i], entry)) {
        return { ok: false, detail: `${container}[${i}]（${before[i]?.tag ?? "?"}）未被选中却被改动` };
      }
      if (action.kind === "replace" && entry.tag !== before[i]?.tag) {
        return { ok: false, detail: `${container}[${i}] 替换后标签变了` };
      }
    }
    const addedCount = after.length - j;
    if (addedCount < 0) return { ok: false, detail: `${container} 的条目数量对不上` };
    // Extras must be exactly the explicitly added nodes for this container (when the
    // candidates are known); the in-order walk above already guarantees they are appends.
    if (candidates.length) {
      const expected = plan.additions.filter((id) => {
        const c = byId.get(id);
        return c && (ENDPOINT_TYPES.includes(c.type) ? "endpoints" : "outbounds") === container;
      }).length;
      if (addedCount !== expected) return { ok: false, detail: `${container} 多出 ${addedCount} 条，计划新增 ${expected} 条，对不上` };
    }
  }
  return { ok: true, detail: "" };
}
