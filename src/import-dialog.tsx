// Where an import starts: a config file, pasted content, or a subscription URL. The page makes no
// network requests, so for a subscription it only shows how to fetch it (a link to open, a curl
// command) and takes the content back pasted or as the downloaded file.

import { useId, useRef, useState } from "react";
import { Check, ClipboardPaste, Copy, ExternalLink, FileUp, Link2 } from "lucide-react";
import { cn } from "cn";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Textarea } from "@/components/ui/textarea";
import { copyText } from "./clipboard";
import { importConfig, type ImportResult } from "./importer";
import { curlCommand, subscriptionUrl, type SubscriptionClient } from "./subscription";

type Mode = "file" | "paste" | "url";

export function ImportDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A parsed import, a name for the profile it makes, and where it came from (`从「a.yaml」`). */
  onImport: (result: ImportResult, name: string, source: string) => void;
}) {
  const id = useId();
  const [mode, setMode] = useState<Mode>("file");
  const [url, setUrl] = useState("");
  const [client, setClient] = useState<SubscriptionClient>("clash");
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const sub = mode === "url" ? subscriptionUrl(url)?.url : null;
  const subName = sub ? sub.hostname : "";
  const command = sub ? curlCommand(sub.href, client) : "";

  const reset = () => {
    setMode("file");
    setUrl("");
    setClient("clash");
    setText("");
    setError("");
    setCopied(false);
  };
  const run = (content: string, name: string, source: string) => {
    if (subscriptionUrl(content)?.surge) {
      setUrl(content.trim());
      setClient("surge");
      setMode("url");
      setText("");
      setCopied(false);
      setError("");
      return;
    }
    let result: ImportResult;
    try {
      result = importConfig(content);
    } catch (e) {
      setError((e as Error).message);
      return;
    }
    props.onOpenChange(false);
    reset();
    props.onImport(result, name, source);
  };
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
        }}
        rows={6}
        placeholder={"[Proxy]\n香港 = trojan, hk.example.org, 443, password=…\n\n也可粘贴 JSON、YAML、分享链接或 base64"}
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
            if (mode !== "file" && text.trim()) run(text, subName || "导入的订阅", sub ? `从 ${sub.hostname} 的订阅` : "从粘贴的内容");
          }}
        >
          <DialogHeader>
            <DialogTitle>从配置或订阅新建</DialogTitle>
            <DialogDescription>导入节点和代理组，新建一套配置；当前配置不受影响。</DialogDescription>
          </DialogHeader>

          <Tabs
            value={mode}
            onValueChange={(v) => {
              setMode(v as Mode);
              setError("");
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
                sing-box JSON、Clash YAML、Surge .conf 或订阅文件
              </span>
            </button>
          )}

          {mode === "paste" && (
            <>
              {pasteBox("配置或订阅内容")}
              <p className="-mt-2 text-xs text-muted-foreground">
                支持 sing-box JSON、Clash YAML、Surge 配置或单行节点、分享链接和 SIP008。Surge 配置和分享链接也可粘贴整段 base64。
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
                    const value = e.target.value;
                    setUrl(value);
                    setClient(subscriptionUrl(value)?.surge ? "surge" : "clash");
                    setError("");
                    setCopied(false);
                  }}
                  placeholder="https://… 或 surge:///install-config?url=…"
                  spellCheck={false}
                  autoComplete="off"
                  className="font-mono"
                />
                <FieldDescription>页面只在本地解析地址。请用下载命令或浏览器取回订阅内容，再粘贴或选择文件。</FieldDescription>
                {url.trim() && !sub && <p className="text-xs text-destructive">请输入 HTTP(S) 订阅地址或有效的 Surge 配置安装链接。</p>}
              </Field>
              {sub && (
                <div className="flex min-w-0 flex-col gap-2 rounded-md bg-muted/60 p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">请求格式</span>
                    <ToggleGroup
                      aria-label="订阅请求格式"
                      variant="outline"
                      spacing={0}
                      value={[client]}
                      onValueChange={(v) => {
                        if (!v[0]) return;
                        setClient(v[0] as SubscriptionClient);
                        setCopied(false);
                      }}
                    >
                      {(["clash", "surge"] as const).map((value) => (
                        <ToggleGroupItem key={value} value={value} className="px-3 aria-pressed:bg-primary aria-pressed:text-primary-foreground">
                          {value === "surge" ? "Surge" : "Clash"}
                        </ToggleGroupItem>
                      ))}
                    </ToggleGroup>
                  </div>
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
                    在终端运行命令后，选择下载的 {client === "surge" ? "subscription.conf" : "subscription.yaml"}，或把内容粘贴到下方。
                  </p>
                  <p className="text-muted-foreground">
                    也可以
                    <a href={sub.href} target="_blank" rel="noreferrer noopener" className="mx-1 inline-flex items-center gap-0.5 text-foreground underline underline-offset-2">
                      在新标签页打开
                      <ExternalLink className="size-3" aria-hidden />
                    </a>
                    ，复制订阅内容。浏览器可能只返回节点分享链接。
                    {client === "clash" && <>V2Board、Xboard 的订阅地址可尝试追加 <code className="font-mono">&amp;flag=meta</code> 获取 Clash 配置。</>}
                  </p>
                </div>
              )}
              {pasteBox("取得的内容")}
            </>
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
              {mode !== "file" && (
                <Button type="submit" disabled={!text.trim()}>
                  导入
                </Button>
              )}
            </div>
          </DialogFooter>
        </form>
        <input
          ref={fileInput}
          type="file"
          accept="application/json,.json,application/yaml,.yaml,.yml,text/plain,.txt,.conf,.ini,.list,.surge"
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
