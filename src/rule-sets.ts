// Remote rule-sets a rule refers to: a MetaCubeX meta-rules-dat name (`geosite-openai`, `geoip-us`), which
// becomes its raw.githubusercontent.com URL, or the URL of any rule-set.

import { GEOIP_NAMES, GEOSITE_NAMES } from "./rule-set-names";
import type { RuleSetContent, RuleSetRef } from "./types";

export type RuleSetKind = "geosite" | "geoip";

export const RULE_SET_REPOS: Record<RuleSetKind, { repo: string; browse: string; content: RuleSetContent }> = {
  geosite: { repo: "MetaCubeX/meta-rules-dat", browse: "https://github.com/MetaCubeX/meta-rules-dat/tree/sing/geo/geosite", content: "domain" },
  geoip: { repo: "MetaCubeX/meta-rules-dat", browse: "https://github.com/MetaCubeX/meta-rules-dat/tree/sing/geo/geoip", content: "ip" },
};

const KNOWN: Record<RuleSetKind, Set<string>> = { geosite: new Set(GEOSITE_NAMES), geoip: new Set(GEOIP_NAMES) };

export const metaUrl = (kind: RuleSetKind, name: string) =>
  `https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/${kind}/${name}.srs`;

/** A reference as it goes into the config. */
export interface ResolvedRuleSet {
  url: string;
  /** `binary` for .srs (and anything not .json), `source` for .json. */
  format: "binary" | "source";
  content: RuleSetContent;
  /** The MetaCubeX set it names, if any. */
  meta?: { kind: RuleSetKind; name: string; known: boolean };
  /** Tag it would like: the file name without extension. */
  baseTag: string;
}

const NAME_RE = /^(geosite|geoip)-([a-z0-9][a-z0-9!@._-]*)$/;
const META_URL_RE = /^https:\/\/raw\.githubusercontent\.com\/MetaCubeX\/meta-rules-dat\/(?:refs\/heads\/)?sing\/geo\/(geosite|geoip)\/([^/?#]+)\.srs$/i;
/** The pre-MetaCubeX source, still accepted so old configs and pasted links keep working. */
const LEGACY_SAGERNET_URL_RE = /^https:\/\/raw\.githubusercontent\.com\/SagerNet\/sing-(geosite|geoip)\/(?:refs\/heads\/)?rule-set\/((?:geosite|geoip)-[^/?#]+)\.srs$/i;
/** The pre-MetaCubeX gfwlist source; MetaCubeX publishes the same list as geosite `gfw`. */
const LEGACY_GFWLIST_URL_RE = /^https:\/\/raw\.githubusercontent\.com\/Dreista\/sing-box-rule-set-cn\/(?:refs\/heads\/)?rule-set\/gfwlist\.txt\.srs$/i;
/** github.com page of a file, as copied from the browser: blob → raw (dropping query/hash). */
const GITHUB_BLOB_RE = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/(?:blob|raw)\/([^?#]+)(?:[?#].*)?$/i;

/** The text as typed, made canonical: `geosite:openai`, `geosite-openai.srs`, MetaCubeX and legacy SagerNet links → `geosite-openai`; github.com pages → raw links. */
export function canonicalSource(text: string): string {
  let s = text.trim();
  const blob = GITHUB_BLOB_RE.exec(s);
  if (blob) s = `https://raw.githubusercontent.com/${blob[1]}/${blob[2]}/${blob[3]}`;
  const meta = META_URL_RE.exec(s);
  if (meta) return `${meta[1].toLowerCase()}-${meta[2].toLowerCase()}`;
  const legacy = LEGACY_SAGERNET_URL_RE.exec(s);
  if (legacy && legacy[2].toLowerCase().startsWith(`${legacy[1].toLowerCase()}-`)) return legacy[2].toLowerCase();
  if (LEGACY_GFWLIST_URL_RE.test(s)) return "geosite-gfw";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s;
  return s
    .toLowerCase()
    .replace(/^(geosite|geoip):/, "$1-")
    .replace(/\.srs$/, "");
}

/** What a reference resolves to, or why it does not. */
export function resolveRuleSet(ref: RuleSetRef): ResolvedRuleSet | { problem: string } {
  const source = canonicalSource(ref.source);
  if (!source) return { problem: "为空" };
  const m = NAME_RE.exec(source);
  if (m) {
    const kind = m[1] as RuleSetKind;
    const name = m[2];
    return {
      url: metaUrl(kind, name),
      format: "binary",
      content: RULE_SET_REPOS[kind].content,
      meta: { kind, name, known: KNOWN[kind].has(name) },
      baseTag: `${kind}-${name}`,
    };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) {
    let url: URL;
    try {
      url = new URL(source);
    } catch {
      return { problem: "链接格式不正确" };
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return { problem: "只支持 http 和 https 链接" };
    const rawFile = url.pathname.split("/").pop() ?? "";
    let file = rawFile;
    try {
      file = decodeURIComponent(rawFile);
    } catch {
      return { problem: "链接编码格式不正确" };
    }
    if (!file) return { problem: "链接要指向规则集文件，例如 …/my-list.srs" };
    const stem = file.replace(/\.(srs|json)$/i, "");
    return {
      url: source,
      format: /\.json$/i.test(file) ? "source" : "binary",
      content: ref.content,
      baseTag: stem.replace(/[^\w!@.-]+/g, "-").replace(/^-+|-+$/g, "") || "rule-set",
    };
  }
  if (/\s/.test(source)) return { problem: "名称里不能有空格" };
  if (/^[a-z]{2}$/.test(source) && KNOWN.geoip.has(source)) return { problem: `国家或地区的 IP 写成 geoip-${source}` };
  if (KNOWN.geosite.has(source)) return { problem: `写成 geosite-${source}` };
  return { problem: "填 geosite-名称、geoip-国家代码，或规则集的链接" };
}

/** A rule-set entry to search: its full name, and for geoip the region name in Chinese. */
export interface RuleSetSuggestion {
  source: string;
  kind: RuleSetKind;
  label?: string;
}

let regionNames: Intl.DisplayNames | null | undefined;
function regionName(code: string): string | undefined {
  if (regionNames === undefined) {
    try {
      regionNames = new Intl.DisplayNames(["zh-CN"], { type: "region" });
    } catch {
      regionNames = null;
    }
  }
  if (!regionNames) return;
  try {
    const name = regionNames.of(code.toUpperCase());
    return name && name.toUpperCase() !== code.toUpperCase() ? name : undefined;
  } catch {
    return;
  }
}

let all: RuleSetSuggestion[] | undefined;
const suggestions = (): RuleSetSuggestion[] =>
  (all ??= [
    ...GEOSITE_NAMES.map((n) => ({ source: `geosite-${n}`, kind: "geosite" as const })),
    ...GEOIP_NAMES.map((n) => ({ source: `geoip-${n}`, kind: "geoip" as const, label: regionName(n) })),
  ]);

/**
 * Bundled names matching the query: exact name first, then names starting with it, then the rest
 * containing it; geoip also matches by region name (`美国` → geoip-us).
 */
export function searchRuleSets(query: string, limit = 8): RuleSetSuggestion[] {
  const q = canonicalSource(query);
  if (!q || q.includes("://")) return [];
  const bare = q.replace(/^(geosite|geoip)-/, "");
  const labelQuery = query.trim().replace(/^(?:geosite|geoip)[-:]?/i, "");
  const scored = suggestions().flatMap((x) => {
    const name = x.source.slice(x.kind.length + 1);
    const score =
      x.source === q || name === q
        ? 0
        : x.source.startsWith(q) || name.startsWith(bare)
          ? 1
          : x.source.includes(q) || name.includes(bare)
            ? 2
            : labelQuery && x.label?.includes(labelQuery)
              ? 1
              : -1;
    // A typed prefix keeps to its kind.
    if (score < 0 || (q.startsWith("geoip-") && x.kind !== "geoip") || (q.startsWith("geosite-") && x.kind !== "geosite")) return [];
    return [{ x, score }];
  });
  return scored
    .sort((a, b) => a.score - b.score || a.x.source.length - b.x.source.length || a.x.source.localeCompare(b.x.source))
    .slice(0, limit)
    .map((s) => s.x);
}

/** Starting points offered while the search box is empty. */
export const POPULAR_RULE_SETS = [
  "geosite-openai",
  "geosite-anthropic",
  "geosite-category-ai-!cn",
  "geosite-google",
  "geosite-youtube",
  "geosite-netflix",
  "geosite-telegram",
  "geosite-github",
  "geosite-apple",
  "geoip-us",
  "geoip-jp",
];

/** Where to read what a MetaCubeX set contains: geosite comes from v2fly/domain-list-community. */
export function ruleSetSourcePage(r: ResolvedRuleSet): string | undefined {
  if (!r.meta) return;
  if (r.meta.kind === "geoip") return RULE_SET_REPOS.geoip.browse;
  return `https://github.com/v2fly/domain-list-community/blob/master/data/${r.meta.name.split("@")[0]}`;
}
