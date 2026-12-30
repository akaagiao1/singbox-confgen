// Dialogs for bringing nodes in:
// - ImportDialog: extract nodes from a sing-box/Clash config, subscription content, or URL and
//   regenerate a new profile around them. The impact on the actual file (dropped inbounds,
//   certificate providers, reset secrets/mode) is listed before anything is imported.
// - PasteNodesDialog: paste Surge proxy protocol lines or share links right in the Nodes tab to
//   append converted nodes (and any Tailscale endpoints) into the active profile.
// The page makes no network requests, so subscription URLs only generate a local curl command.

import { useDeferredValue, useId, useMemo, useRef, useState } from "react";
import { Check, ClipboardPaste, Copy, ExternalLink, FileUp, Info, Link2 } from "lucide-react";
import { cn } from "cn";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { copyText } from "./clipboard";
import { fitImport, importConfig, importNodeLines, type FittedImport, type ImportResult } from "./importer";
import { curlCommand } from "./subscription";
import { analyzeImportImpact } from "./config-tools";

type Mode = "file" | "paste" | "url";

function httpUrl(s: string): URL | null {
  try {
    const u = new URL(s.trim());
    return u.protocol === "http:" || u.protocol === "https:" ? u : null;
  } catch {
    return null;
  }
}

export function ImportDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A parsed import, a name for the profile it makes, and where it came from (`从「a.yaml」`). */
  onImport: (result: ImportResult, name: string, source: string) => void;
}) {
  const id = useId();
  const [mode, setMode] = useState<Mode>("file");
  const [url, setUrl] = useState("");
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [dragging, setDragging] = useState(false);
  /** Parsed and waiting for the user to confirm the impact list; nothing is imported yet. */
  const [pending, setPending] = useState<{ result: ImportResult; name: string; source: string; content: string } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const sub = mode === "url" ? httpUrl(url) : null;
  const subName = sub ? sub.hostname : "";
  const command = sub ? curlCommand(sub.href) : "";

  const reset = () => {
    setMode("file");
    setUrl("");
    setText("");
    setError("");
    setCopied(false);
    setPending(null);
  };
  // First step only parses and shows what regeneration would do to this actual file;
  // the import happens when the user confirms the impact list.
  const run = (content: string, name: string, source: string) => {
    let result: ImportResult;
    try {
      result = importConfig(content);
    } catch (e) {
      setError((e as Error).message);
      setPending(null);
      return;
    }
    setError("");
    setPending({ result, name, source, content });
  };
  const confirmPending = () => {
    if (!pending) return;
    const { result, name, source } = pending;
    props.onOpenChange(false);
    reset();
    props.onImport(result, name, source);
  };
  const impact = useMemo(() => {
    if (pending) return analyzeImportImpact(pending.content, pending.result);
    if (mode === "file" || !text.trim()) return null;
    // Count from the importer's actual result when it parses; the impact list then
    // cannot promise nodes the importer would drop.
    let actual: ImportResult | undefined;
    try {
      actual = importConfig(text);
    } catch {
      actual = undefined;
    }
    return analyzeImportImpact(text, actual);
  }, [pending, mode, text]);
  const runFile = async (f: File) => {
    try {
      run(await f.text(), f.name.replace(/\.[^.]*$/, "") || subName || "导入的配置", `从「${f.name}」`);
    } catch {
      setError(`无法读取文件「${f.name}」`);
    }
  };

  const pasteBox = (label: string) => (
    <Field>
      <FieldLabel htmlFor={`${id}-text`}>{label}</FieldLabel>
      <Textarea
        id={`${id}-text`}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setError("");
          setPending(null);
        }}
        rows={6}
        placeholder={"粘贴 sing-box JSON、Clash YAML、Surge 协议行、分享链接或 base64…"}
        spellCheck={false}
        aria-invalid={!!error}
        className="field-sizing-fixed max-h-60 font-mono text-base break-all md:text-xs/relaxed"
      />
    </Field>
  );

  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        props.onOpenChange(open);
        if (!open) reset();
      }}
    >
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <form
          className="flex min-w-0 flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (pending && (mode === "file" || pending.content === text)) confirmPending();
            else if (mode !== "file" && text.trim()) run(text, subName || "导入的订阅", sub ? `从 ${sub.hostname} 的订阅` : "从粘贴的内容");
          }}
        >
          <DialogHeader>
            <DialogTitle>提取节点并重新生成</DialogTitle>
            <DialogDescription>只提取节点和代理组，DNS、分流、入站与模式按本工具策略重新生成一套新配置；当前配置不受影响。想原样保留已有配置、只换节点，请用「已有配置，只换节点」。</DialogDescription>
          </DialogHeader>

          <Tabs
            value={mode}
            onValueChange={(v) => {
              setMode(v as Mode);
              setError("");
              setPending(null);
            }}
          >
            <TabsList className="w-full">
              <TabsTrigger value="file">
                <FileUp />
                文件
              </TabsTrigger>
              <TabsTrigger value="paste">
                <ClipboardPaste />
                粘贴内容
              </TabsTrigger>
              <TabsTrigger value="url">
                <Link2 />
                订阅地址
              </TabsTrigger>
            </TabsList>
          </Tabs>

          {mode === "file" && (
            <button
              type="button"
              onClick={() => fileInput.current?.click()}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
              }}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                const f = e.dataTransfer.files[0];
                if (f) runFile(f);
              }}
              className={cn(
                "flex flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-8 text-center transition-colors outline-none hover:bg-muted/50 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30",
                dragging && "border-ring bg-muted/50",
              )}
            >
              <FileUp className="size-6 text-muted-foreground" aria-hidden />
              <span className="text-sm font-medium">选择文件，或拖到这里</span>
              <span className="text-xs text-muted-foreground">
                sing-box JSON、Clash YAML 或订阅文件
              </span>
            </button>
          )}

          {mode === "paste" && (
            <>
              {pasteBox("配置或订阅内容")}
              <p className="-mt-2 text-xs text-muted-foreground">
                支持 sing-box JSON、Clash YAML、Surge 代理协议行、分享链接和 SIP008（支持 base64）。
              </p>
            </>
          )}

          {mode === "url" && (
            <>
              <Field>
                <FieldLabel htmlFor={`${id}-url`}>订阅地址</FieldLabel>
                <Input
                  id={`${id}-url`}
                  value={url}
                  onChange={(e) => {
                    setUrl(e.target.value);
                    setError("");
                    setCopied(false);
                  }}
                  placeholder="https://…"
                  spellCheck={false}
                  autoComplete="off"
                  className="font-mono"
                />
                <FieldDescription>页面不联网，不会访问或保存这个地址。请用命令或浏览器取回内容，再粘贴或选择下载的文件。</FieldDescription>
                {url.trim() && !sub && <p className="text-xs text-destructive">请输入 http:// 或 https:// 开头的完整地址。</p>}
              </Field>
              {sub && (
                <div className="flex min-w-0 flex-col gap-2 rounded-md bg-muted/60 p-3 text-xs">
                  <div className="flex items-start gap-2">
                    <code className="min-w-0 flex-1 font-mono break-all">{command}</code>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label="复制命令"
                      onClick={async () => setCopied(await copyText(command))}
                    >
                      {copied ? <Check /> : <Copy />}
                    </Button>
                  </div>
                  <p className="text-muted-foreground">
                    在终端运行命令后，选择下载的 subscription.yaml，或把内容粘贴到下方。
                  </p>
                  <p className="text-muted-foreground">
                    也可以
                    <a href={sub.href} target="_blank" rel="noreferrer noopener" className="mx-1 inline-flex items-center gap-0.5 text-foreground underline underline-offset-2">
                      在新标签页打开
                      <ExternalLink className="size-3" aria-hidden />
                    </a>
                    ，复制订阅内容。浏览器可能只返回节点分享链接；V2Board、Xboard 的订阅地址可尝试追加 <code className="font-mono">&amp;flag=meta</code> 获取 Clash 配置。
                  </p>
                </div>
              )}
              {pasteBox("取得的内容")}
            </>
          )}


          {impact && (
            <div className="flex flex-col gap-2 rounded-md border border-amber-600/40 bg-amber-500/10 p-3 text-xs" role="note" aria-label="导入影响">
              <p className="font-medium">导入前确认：重新生成对这份内容的影响</p>
              <ul className="flex flex-col gap-1.5">
                {impact.lines.map((line) => (
                  <li key={line.label} className="flex gap-2">
                    <span className="w-24 shrink-0 font-medium">{line.label}</span>
                    <span className="text-muted-foreground">{line.detail}</span>
                  </li>
                ))}
              </ul>
              {!pending && <p className="text-muted-foreground">点「查看影响」后确认无误，再点「确认提取并重新生成」。</p>}
            </div>
          )}

          {error && <p className="-mt-2 text-xs text-destructive">{error}</p>}

          <DialogFooter className={mode === "url" ? "sm:justify-between" : undefined}>
            {mode === "url" && (
              <Button type="button" variant="outline" onClick={() => fileInput.current?.click()}>
                <FileUp />
                选择下载的文件…
              </Button>
            )}
            <div className="flex flex-col-reverse gap-2 sm:flex-row">
              <DialogClose render={<Button type="button" variant="ghost" />}>取消</DialogClose>
              {pending ? (
                <Button type="submit">确认提取并重新生成</Button>
              ) : mode !== "file" ? (
                <Button type="submit" disabled={!text.trim()}>
                  查看影响
                </Button>
              ) : null}
            </div>
          </DialogFooter>
        </form>
        <input
          ref={fileInput}
          type="file"
          accept="application/json,.json,application/yaml,.yaml,.yml,text/plain,.txt"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) runFile(f);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

/** Paste one or more Surge proxy protocol lines or share links to append directly to the current profile. */
export function PasteNodesDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** All tags already used in the active profile (nodes, groups, tailnets and tailnet DNS tags). */
  usedTags: string[];
  /** Existing node and tailnet tags valid as `underlying-proxy` / `detour` targets. */
  existingOutbounds: string[];
  onAppend: (fitted: FittedImport, notes: string[]) => void;
}) {
  const id = useId();
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const deferred = useDeferredValue(text);

  const parseAndFit = (raw: string) => {
    const parsed = importNodeLines(raw, props.existingOutbounds);
    const fitted = fitImport(parsed, props.usedTags);
    const notes = [
      ...(fitted.renamed.length ? [`标签与当前配置或内置标签冲突，已改名：${fitted.renamed.join("、")}`] : []),
      ...parsed.notes,
    ];
    return { fitted, notes };
  };

  const preview = useMemo(() => {
    if (!deferred.trim()) return null;
    try {
      return { ok: true as const, ...parseAndFit(deferred) };
    } catch {
      return null;
    }
  }, [deferred, props.existingOutbounds, props.usedTags]);

  const reset = () => {
    setText("");
    setError("");
  };

  const submitLabel = (() => {
    if (!preview?.ok) return "追加到当前配置";
    const parts = [
      ...(preview.fitted.nodes.length ? [`${preview.fitted.nodes.length} 个节点`] : []),
      ...(preview.fitted.tailnets.length ? [`${preview.fitted.tailnets.length} 个 tailnet`] : []),
    ];
    return parts.length ? `追加 ${parts.join("和 ")}` : "追加到当前配置";
  })();

  const SHOWN = 12;

  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        props.onOpenChange(open);
        if (!open) reset();
      }}
    >
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <form
          className="flex min-w-0 flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!text.trim()) return;
            try {
              const { fitted, notes } = parseAndFit(text);
              props.onOpenChange(false);
              reset();
              props.onAppend(fitted, notes);
            } catch (err) {
              setError((err as Error).message);
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>粘贴节点</DialogTitle>
            <DialogDescription>直接粘贴 Surge 代理协议行或分享链接，转换为 sing-box 节点并追加到当前配置。</DialogDescription>
          </DialogHeader>

          <Field>
            <FieldLabel htmlFor={`${id}-nodes`}>节点协议或分享链接</FieldLabel>
            <Textarea
              id={`${id}-nodes`}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setError("");
              }}
              rows={7}
              placeholder={
                "香港 = trojan, hk.example.org, 443, password=…\n" +
                "snell, jp.example.org, 443, psk=…, version=4\n" +
                "vless://uuid@us.example.org:443?security=reality&…#美国"
              }
              spellCheck={false}
              aria-invalid={!!error}
              className="field-sizing-fixed max-h-60 font-mono text-base break-all md:text-xs/relaxed"
            />
            <FieldDescription>
              支持 Surge 代理协议（HTTP/H2、SOCKS5、SS、Snell、VMess、Trojan、TUIC v5、Hysteria 2、MASQUE、AnyTLS、VLESS、SSH、WireGuard、Tailscale，可省略名称和 [Proxy]）及各协议分享链接，支持多行混贴或 base64。
            </FieldDescription>
          </Field>

          {preview?.ok && (
            <div className="flex flex-col gap-2.5 rounded-md border bg-muted/30 p-3 text-xs">
              <dl className="flex flex-col gap-1.5">
                {[
                  ...(preview.fitted.nodes.length ? [{ label: "节点", tags: preview.fitted.nodes.map((n) => n.tag) }] : []),
                  ...(preview.fitted.tailnets.length ? [{ label: "tailnet", tags: preview.fitted.tailnets.map((t) => t.tag) }] : []),
                ].map((r) => (
                  <div key={r.label} className="flex gap-3">
                    <dt className="w-16 shrink-0 text-muted-foreground">
                      {r.label} <span className="font-medium text-foreground tabular-nums">{r.tags.length}</span>
                    </dt>
                    <dd className="flex min-w-0 flex-wrap gap-1">
                      {r.tags.slice(0, SHOWN).map((t, i) => (
                        <Badge key={`${i}-${t}`} variant="secondary" className="font-mono">
                          {t}
                        </Badge>
                      ))}
                      {r.tags.length > SHOWN && <span className="text-muted-foreground">等 {r.tags.length} 个</span>}
                    </dd>
                  </div>
                ))}
              </dl>
              {preview.notes.length > 0 && (
                <ul className="flex flex-col gap-1 rounded-md bg-muted/60 px-2.5 py-2 text-muted-foreground">
                  {preview.notes.map((n, i) => (
                    <li key={`${i}-${n}`} className="flex gap-2">
                      <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                      <span>{n}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {error && <p className="-mt-2 text-xs text-destructive">{error}</p>}

          <DialogFooter>
            <DialogClose render={<Button type="button" variant="ghost" />}>取消</DialogClose>
            <Button type="submit" disabled={!text.trim()}>
              <ClipboardPaste />
              {submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
