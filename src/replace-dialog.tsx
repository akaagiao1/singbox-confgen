// "已有配置，只换节点" dialog: load an existing sing-box config (kept in memory only, never
// saved to localStorage), bring in new nodes, map them onto the original nodes, preview the
// difference, and download a new file. The original profile in the editor is untouched, and
// anything that cannot be done losslessly stops at the preview with the reason shown.

import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Check, Copy, Download, FileUp, TriangleAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";
import { copyText } from "./clipboard";
import { exportBlockersForConfig, redactConfig, type JsonObject } from "./config-tools";
import { importConfig } from "./importer";
import {
  applyReplacePlan,
  candidatesFor,
  candidatesFromNodes,
  parseOriginalConfig,
  planKey,
  proposePlan,
  replaceableNodes,
  type CandidateNode,
  type NodeAction,
  type ReplacePlan,
} from "./replace-nodes";

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function SourceBox(props: {
  label: string;
  hint: string;
  value: string;
  placeholder: string;
  onChange: (text: string) => void;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  return (
    <Field>
      <div className="flex items-center justify-between gap-2">
        <FieldLabel>{props.label}</FieldLabel>
        <Button type="button" variant="ghost" size="sm" onClick={() => fileInput.current?.click()}>
          <FileUp />
          选择文件
        </Button>
      </div>
      <Textarea
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        rows={5}
        placeholder={props.placeholder}
        spellCheck={false}
        aria-label={props.label}
        className="field-sizing-fixed max-h-48 font-mono text-base break-all md:text-xs/relaxed"
      />
      <FieldDescription>{props.hint}</FieldDescription>
      <input
        ref={fileInput}
        type="file"
        accept="application/json,.json,application/yaml,.yaml,.yml,text/plain,.txt"
        hidden
        onChange={async (e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) props.onChange(await f.text());
        }}
      />
    </Field>
  );
}

export function ReplaceNodesDialog(props: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [originalText, setOriginalText] = useState("");
  const [newText, setNewText] = useState("");
  const [plan, setPlan] = useState<ReplacePlan>({ actions: {}, additions: [] });
  const [copied, setCopied] = useState("");
  // The plan is proposed once per (original, candidates) pair; user edits after that stick.
  const proposedFor = useRef("");

  const original = useMemo((): { config: JsonObject } | { error: string } | null => {
    if (!originalText.trim()) return null;
    try {
      return { config: parseOriginalConfig(originalText) };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }, [originalText]);

  const candidates = useMemo((): { list: CandidateNode[] } | { error: string } | null => {
    if (!newText.trim()) return null;
    try {
      const list = candidatesFromNodes(importConfig(newText).nodes);
      if (!list.length) return { error: "新节点来源里没有可用的节点" };
      return { list };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }, [newText]);

  const config = original && "config" in original ? original.config : null;
  const candidateList = candidates && "list" in candidates ? candidates.list : null;

  const pairKey = config && candidateList ? `${originalText.length}:${newText.length}:${candidateList.map((c) => c.id + c.tag).join("|")}` : "";
  useEffect(() => {
    if (config && candidateList && proposedFor.current !== pairKey) {
      proposedFor.current = pairKey;
      setPlan(proposePlan(config, candidateList));
    }
  }, [config, candidateList, pairKey]);

  const nodes = useMemo(() => (config ? replaceableNodes(config) : []), [config]);
  const result = useMemo(
    () => (config && candidateList ? applyReplacePlan(config, candidateList, plan) : null),
    [config, candidateList, plan],
  );
  const usedCandidateIds = new Set(
    Object.values(plan.actions).flatMap((a) => (a.kind === "replace" ? [a.candidateId] : [])),
  );
  const resultText = result && !result.blockers.length ? JSON.stringify(result.config, null, 2) : "";
  // Same safe-export gate as the main flow: a full config whose Clash API listens beyond
  // loopback with an empty secret must not be downloaded or copied, even though this flow
  // did not create that setting. The redacted copy stays available.
  const exportBlockers = result && !result.blockers.length ? exportBlockersForConfig(result.config) : [];
  const fullExportText = exportBlockers.length ? "" : resultText;

  const setAction = (key: string, action: NodeAction) =>
    setPlan((p) => ({ ...p, actions: { ...p.actions, [key]: action } }));
  const toggleAddition = (id: string, on: boolean) =>
    setPlan((p) => ({ ...p, additions: on ? [...p.additions, id] : p.additions.filter((x) => x !== id) }));

  const reset = () => {
    setOriginalText("");
    setNewText("");
    setPlan({ actions: {}, additions: [] });
    setCopied("");
    proposedFor.current = "";
  };

  const diffGroups = (["changed", "added", "removed"] as const).map((kind) => ({
    kind,
    label: kind === "changed" ? "变化" : kind === "added" ? "新增" : "移除",
    entries: result?.diff.filter((d) => d.kind === kind) ?? [],
  }));

  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        props.onOpenChange(open);
        if (!open) reset();
      }}
    >
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl">
        <div className="flex min-w-0 flex-col gap-4">
          <DialogHeader>
            <DialogTitle>已有配置，只换节点</DialogTitle>
            <DialogDescription>
              原配置只保存在内存里，不写入浏览器存储；除你选中的节点外，入站、证书提供者、服务、DNS、分流和未知字段原样保留，数组顺序不变。替换保留原标签，代理组与引用不用改。下载的是新文件，当前编辑中的方案不受影响。
            </DialogDescription>
          </DialogHeader>

          <SourceBox
            label="1. 原配置（完整的 sing-box JSON）"
            hint="需要完整配置：只换节点靠它保留其余全部内容。Clash 配置请先转成 sing-box，或用「提取节点并重新生成」。"
            value={originalText}
            placeholder={'{\n  "inbounds": [...],\n  "outbounds": [...],\n  ...\n}'}
            onChange={(text) => {
              setOriginalText(text);
              proposedFor.current = "";
            }}
          />
          {original && "error" in original && <p className="-mt-2 text-xs text-destructive">{original.error}</p>}
          {config && (
            <p className="-mt-2 text-xs text-muted-foreground">
              已载入：{nodes.length} 个可替换节点
              {Array.isArray(config.inbounds) ? `、${config.inbounds.length} 个入站` : ""}
              {Array.isArray(config.certificate_providers) ? `、${config.certificate_providers.length} 个证书提供者` : ""}
              {Array.isArray(config.services) ? `、${config.services.length} 个服务` : ""}（这些都会原样保留）
            </p>
          )}

          <SourceBox
            label="2. 新节点来源"
            hint="sing-box / Clash 配置、订阅内容或分享链接都可以；这里只取节点，不取它的 DNS 与分流。"
            value={newText}
            placeholder="粘贴新配置、订阅内容或分享链接…"
            onChange={(text) => {
              setNewText(text);
              proposedFor.current = "";
            }}
          />
          {candidates && "error" in candidates && <p className="-mt-2 text-xs text-destructive">{candidates.error}</p>}
          {candidateList && <p className="-mt-2 text-xs text-muted-foreground">新节点 {candidateList.length} 个。标签与类型都唯一匹配的已自动配对，其余请手动选择。</p>}

          {config && candidateList && (
            <>
              <div className="flex flex-col gap-2">
                <p className="text-xs font-medium">3. 对应关系（只做同类替换，保留原标签）</p>
                {nodes.length === 0 && <p className="text-xs text-muted-foreground">原配置里没有可替换的代理节点。</p>}
                {nodes.map((node) => {
                  const key = planKey(node.container, node.index);
                  const action = plan.actions[key] ?? { kind: "keep" as const };
                  const options = candidatesFor(node, candidateList);
                  const value = action.kind === "replace" ? action.candidateId : action.kind;
                  return (
                    <div key={key} className="flex flex-wrap items-center gap-2 rounded-md border p-2.5 text-xs">
                      <span className="min-w-0 flex-1">
                        <span className="font-mono font-medium">{node.tag || "（无标签）"}</span>{" "}
                        <Badge variant="secondary">{node.type}</Badge>
                        {node.server && <span className="ml-1 font-mono text-muted-foreground">{node.server}</span>}
                        <span className="ml-1 text-muted-foreground">{node.container === "endpoints" ? "端点" : "出站"}</span>
                      </span>
                      <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                      <select
                        aria-label={`${node.tag} 的处理方式`}
                        className="h-8 max-w-full rounded-md border bg-background px-2 text-xs"
                        value={value}
                        onChange={(e) => {
                          const v = e.target.value;
                          setAction(key, v === "keep" || v === "remove" ? { kind: v } : { kind: "replace", candidateId: v });
                        }}
                      >
                        <option value="keep">保留原节点</option>
                        {options.map((c) => (
                          <option key={c.id} value={c.id}>
                            换成 {c.tag}
                            {c.server ? `（${c.server}）` : ""}
                          </option>
                        ))}
                        <option value="remove">移除这个节点</option>
                      </select>
                      {options.length === 0 && <span className="w-full text-muted-foreground">新节点里没有同为 {node.type} 的候选，只能保留或移除。</span>}
                    </div>
                  );
                })}
              </div>

              <div className="flex flex-col gap-2">
                <p className="text-xs font-medium">新增节点（可选，追加到原配置末尾，保留自己的标签）</p>
                <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                  {candidateList.map((c) => {
                    const used = usedCandidateIds.has(c.id);
                    return (
                      <label key={c.id} className="flex items-center gap-1.5 text-xs">
                        <Checkbox
                          checked={plan.additions.includes(c.id)}
                          disabled={used}
                          onCheckedChange={(on) => toggleAddition(c.id, on === true)}
                          aria-label={`新增 ${c.tag}`}
                        />
                        <span className="font-mono">{c.tag}</span>
                        <span className="text-muted-foreground">
                          {c.type}
                          {used ? "（已用作替换）" : ""}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>

              {result && (
                <div className="flex flex-col gap-2 rounded-md border p-3 text-xs" aria-label="差异预览">
                  <p className="font-medium">4. 差异预览</p>
                  {result.diff.length === 0 && <p className="text-muted-foreground">还没有选择任何变化：结果与原配置完全相同。</p>}
                  {diffGroups
                    .filter((g) => g.entries.length)
                    .map((g) => (
                      <div key={g.kind} className="flex flex-col gap-1">
                        <p className="font-medium">
                          {g.label} {g.entries.length} 个
                        </p>
                        <ul className="flex flex-col gap-1">
                          {g.entries.map((d, i) => (
                            <li key={`${d.container}-${d.tag}-${i}`} className="rounded bg-muted/60 px-2 py-1.5">
                              <span className="font-mono font-medium">{d.tag}</span> <Badge variant="secondary">{d.type}</Badge>
                              {d.serverBefore || d.serverAfter ? (
                                <span className="ml-1 font-mono text-muted-foreground">
                                  {d.serverBefore || "—"} → {d.serverAfter || "—"}
                                </span>
                              ) : null}
                              {d.changedFields.length > 0 && (
                                <span className="block text-muted-foreground">变化字段：{d.changedFields.join("、")}</span>
                              )}
                              {d.secrets.length > 0 && (
                                <span className="block text-muted-foreground">
                                  密钥：{d.secrets.map((s) => `${s.field} ${s.state}`).join("；")}（不回显内容）
                                </span>
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  {result.warnings.map((w) => (
                    <p key={w} className="flex gap-1.5 text-muted-foreground">
                      <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                      {w}
                    </p>
                  ))}
                  {result.blockers.length > 0 && (
                    <div className="rounded-md border border-destructive/40 bg-destructive/10 p-2.5" role="alert">
                      <p className="font-medium text-destructive">不能无损完成，已停在预览（不会退回整份重建）：</p>
                      <ul className="mt-1 list-disc pl-4">
                        {result.blockers.map((b) => (
                          <li key={b}>{b}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {exportBlockers.length > 0 && (
                    <div className="rounded-md border border-destructive/40 bg-destructive/10 p-2.5" role="alert">
                      <p className="font-medium text-destructive">完整配置禁止导出（与主流程同一道安全门）：</p>
                      <ul className="mt-1 list-disc pl-4">
                        {exportBlockers.map((b) => (
                          <li key={b}>{b}</li>
                        ))}
                      </ul>
                      <p className="mt-1">脱敏复制仍可用；要下载完整配置，先在原配置里给 Clash API 设置 secret 或把监听改回 127.0.0.1。</p>
                    </div>
                  )}
                </div>
              )}
            </>
          )}

          <DialogFooter className="flex-wrap">
            <DialogClose render={<Button type="button" variant="ghost" />}>关闭</DialogClose>
            <Button
              type="button"
              variant="outline"
              disabled={!resultText}
              onClick={async () => setCopied((await copyText(JSON.stringify(redactConfig(result!.config), null, 2))) ? "redacted" : "")}
            >
              {copied === "redacted" ? <Check /> : <Copy />}
              脱敏复制（密钥已遮蔽）
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={!fullExportText}
              onClick={async () => setCopied((await copyText(fullExportText)) ? "full" : "")}
            >
              {copied === "full" ? <Check /> : <Copy />}
              复制完整配置（含密钥）
            </Button>
            <Button type="button" disabled={!fullExportText} onClick={() => download("config-replaced.json", fullExportText)}>
              <Download />
              下载 config-replaced.json
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}
