// Windows remote-management wizard panel (Tailscale tab). Off by default and never persisted:
// the allowed source and MagicDNS name live only in this component's state. The page does not
// connect to the management interface (CSP connect-src 'none') and uploads nothing; it only
// renders a controlled config fragment plus strictly-validated PowerShell steps to run by hand.

import { useId, useMemo, useState } from "react";
import { AnimatePresence, m, useReducedMotion } from "motion/react";
import { Check, Copy, Download, TriangleAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldContent, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { copyText } from "./clipboard";
import type { JsonObject } from "./config-tools";
import {
  FAULT_LAYERS,
  REMOTE_ALTERNATIVES,
  deploySteps,
  mergeRemoteFragment,
  remoteWizardBlockers,
  remoteWizardFragment,
  revokeSteps,
  type PowerShellStep,
  type RemoteWizardInput,
} from "./remote-wizard";

function Steps(props: { title: string; steps: PowerShellStep[] }) {
  const [copied, setCopied] = useState(-1);
  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs font-medium">{props.title}</p>
      <ol className="flex flex-col gap-2">
        {props.steps.map((step, i) => (
          <li key={step.title} className="flex flex-col gap-1 rounded-md bg-muted/60 p-2.5 text-xs">
            <span className="font-medium">
              {i + 1}. {step.title}
            </span>
            <span className="flex items-start gap-2">
              <code className="min-w-0 flex-1 font-mono break-all whitespace-pre-wrap">{step.command}</code>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={`复制命令：${step.title}`}
                onClick={async () => setCopied((await copyText(step.command)) ? i : -1)}
              >
                {copied === i ? <Check /> : <Copy />}
              </Button>
            </span>
            <span className="text-muted-foreground">{step.note}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function RemoteWizardPanel(props: {
  /** Target platform from settings; the verified combination is Windows only. */
  platform: string;
  /** Kernel version from settings; 1.14 gates the wizard (verified: 1.15.0-beta.7 only). */
  kernelVersion: "1.14" | "1.15";
  /** Tags of the tailnets in the current profile. */
  tailnetTags: string[];
  clashController: string;
  clashSecretSet: boolean;
  /** The currently generated config, for merging the fragment into a downloadable file. */
  getConfig: () => JsonObject;
  /** Download merged config text after the app's export checks; resolves false when refused. */
  onDownloadMerged: (text: string) => Promise<boolean>;
}) {
  const id = useId();
  const reduceMotion = useReducedMotion();
  const [enabled, setEnabled] = useState(false);
  const [endpointTag, setEndpointTag] = useState("");
  const [magicDnsName, setMagicDnsName] = useState("");
  const [allowedSource, setAllowedSource] = useState("");
  const [listenAddress, setListenAddress] = useState("172.19.0.1");
  const [listenPort, setListenPort] = useState(443);
  const [mergeError, setMergeError] = useState("");

  const input: RemoteWizardInput = {
    endpointTag: endpointTag || props.tailnetTags[0] || "",
    magicDnsName,
    allowedSource,
    listenAddress,
    listenPort,
    clashController: props.clashController,
    clashSecretSet: props.clashSecretSet,
    kernelVersion: props.kernelVersion,
  };
  const blockers = useMemo(() => (enabled ? remoteWizardBlockers(input) : []), [enabled, endpointTag, magicDnsName, allowedSource, listenAddress, listenPort, props.clashController, props.clashSecretSet, props.kernelVersion, props.tailnetTags]);
  const fragment = useMemo(() => (enabled && !blockers.length ? remoteWizardFragment(input) : null), [enabled, blockers, endpointTag, magicDnsName, allowedSource, listenAddress, listenPort, props.clashController, props.tailnetTags]);
  const windows = props.platform === "windows";

  return (
    <section className="workspace-panel flex flex-col gap-4 bg-card p-4 text-card-foreground" aria-label="Windows 远程管理向导">
      <header className="flex flex-col gap-0.5">
        <h2 className="flex flex-wrap items-center gap-2 text-sm font-medium">
          允许其他设备管理本机
          <Badge variant="secondary">实验功能</Badge>
          <Badge variant="outline">限 Windows 已验证组合</Badge>
        </h2>
        <p className="text-xs/relaxed text-muted-foreground">
          让一台指定的 tailnet 设备通过 HTTPS 访问本机的 Clash API：Tailscale 证书提供者签发证书，TLS 入口（Trojan fallback）转发到回环的 Clash API，API 本身不监听外部地址，入口不设任何代理用户。已验证组合只有 Windows + sing-box 1.15.0-beta.7 + TUN + Tailscale 端点；其他平台与内核未验证，不要照搬。本页面不直连管理接口、不上传任何内容，填写的信息不保存。
        </p>
      </header>

      <Field orientation="horizontal">
        <FieldContent>
          <FieldLabel htmlFor={`${id}-toggle`}>开启远程管理向导</FieldLabel>
          <FieldDescription>默认关。打开只是显示向导，不会改动当前配置；合并下载是单独一步。</FieldDescription>
        </FieldContent>
        <Switch id={`${id}-toggle`} checked={enabled} onCheckedChange={setEnabled} />
      </Field>

      <AnimatePresence initial={false}>
      {enabled && (
        <m.div
          key="wizard"
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: "auto", opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={
            reduceMotion
              ? { duration: 0 }
              : { height: { duration: 0.32, ease: [0.22, 1, 0.36, 1] }, opacity: { duration: 0.2, ease: "easeOut" } }
          }
          style={{ overflow: "hidden" }}
        >
        <div className="flex flex-col gap-4">
          {props.kernelVersion === "1.14" && (
            <p className="flex gap-1.5 rounded-md border border-amber-600/40 bg-amber-500/10 p-2.5 text-xs" role="note">
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              当前内核版本选的是 1.14：已验证组合只有 sing-box 1.15.0-beta.7，向导已设门、不生成片段。请先在「设置」里切到 1.15，并确认那台 Windows 装的确实是 1.15.0-beta.7。
            </p>
          )}
          {!windows && (
            <p className="flex gap-1.5 rounded-md border border-amber-600/40 bg-amber-500/10 p-2.5 text-xs" role="note">
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              当前目标平台不是 Windows：可以先看向导，但合并下载已禁用。请先在「设置」里把目标平台切到 Windows（命令行），确认这份配置确实是给那台 Windows 用的。
            </p>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor={`${id}-endpoint`}>Tailscale 端点</FieldLabel>
              <select
                id={`${id}-endpoint`}
                className="h-9 rounded-md border bg-background px-2 text-sm"
                value={input.endpointTag}
                onChange={(e) => setEndpointTag(e.target.value)}
              >
                {props.tailnetTags.length === 0 && <option value="">（先在上面添加 tailnet）</option>}
                {props.tailnetTags.map((tag) => (
                  <option key={tag} value={tag}>
                    {tag}
                  </option>
                ))}
              </select>
              <FieldDescription>证书提供者指向这个端点，由它向 Tailscale 申请证书。</FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-magicdns`}>本机 MagicDNS 名称</FieldLabel>
              <Input
                id={`${id}-magicdns`}
                className="font-mono"
                value={magicDnsName}
                placeholder="win-example.tailnet-example.ts.net"
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => setMagicDnsName(e.target.value.trim())}
              />
              <FieldDescription>管理设备用这个名字访问，证书也按这个名字签发。</FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-source`}>允许来源（管理设备，必填）</FieldLabel>
              <Input
                id={`${id}-source`}
                className="font-mono"
                value={allowedSource}
                placeholder="100.64.0.10"
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => setAllowedSource(e.target.value.trim())}
              />
              <FieldDescription>只接受单个设备的 IPv4（/32），防火墙只放行它；不填不生成，绝不默认放开网段。</FieldDescription>
            </Field>
            <div className="grid grid-cols-[1fr_7rem] gap-2">
              <Field>
                <FieldLabel htmlFor={`${id}-listen`}>TLS 入口监听地址</FieldLabel>
                <Input
                  id={`${id}-listen`}
                  className="font-mono"
                  value={listenAddress}
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => setListenAddress(e.target.value.trim())}
                />
                <FieldDescription>已验证组合用 TUN 网关 172.19.0.1。</FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor={`${id}-port`}>端口</FieldLabel>
                <Input
                  id={`${id}-port`}
                  className="font-mono"
                  type="number"
                  min={1}
                  max={65535}
                  value={Number.isFinite(listenPort) ? listenPort : ""}
                  spellCheck={false}
                  onChange={(e) => setListenPort(e.target.valueAsNumber)}
                />
              </Field>
            </div>
          </div>

          {blockers.length > 0 && (
            <div className="rounded-md border border-amber-600/40 bg-amber-500/10 p-2.5 text-xs" role="note">
              <p className="font-medium">还不能生成，先处理：</p>
              <ul className="mt-1 list-disc pl-4">
                {blockers.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>
            </div>
          )}

          {fragment && (
            <>
              <div className="flex flex-col gap-1.5">
                <p className="text-xs font-medium">受控模板片段（合并进生成配置时只追加这两处，其余不动）</p>
                <pre className="max-h-64 overflow-auto rounded-md bg-muted/60 p-2.5 font-mono text-[11px] leading-relaxed">
                  {JSON.stringify(fragment, null, 2)}
                </pre>
                <p className="text-xs text-muted-foreground">
                  入口 users 为空：没有通用代理用户，Trojan 认证无人能通过；普通 HTTPS 经 fallback 到回环 Clash API，仍须带 Bearer secret。
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  disabled={!windows}
                  onClick={async () => {
                    const merged = mergeRemoteFragment(props.getConfig(), input);
                    if (!merged.ok) {
                      setMergeError(merged.error);
                      return;
                    }
                    setMergeError("");
                    await props.onDownloadMerged(JSON.stringify(merged.config, null, 2));
                  }}
                >
                  <Download />
                  下载带远程管理的 config.json
                </Button>
                {mergeError && <span className="text-xs text-destructive">{mergeError}</span>}
              </div>
              <Steps title="部署（在 Windows 上手动执行）" steps={deploySteps(input)} />
              <Steps title="撤销" steps={revokeSteps(input)} />
            </>
          )}

          <div className="flex flex-col gap-2">
            <p className="text-xs font-medium">故障分层（症状证明到哪一层）</p>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs/relaxed">
              {FAULT_LAYERS.map((layer) => (
                <div key={layer.symptom} className="contents">
                  <dt className="font-medium">{layer.symptom}</dt>
                  <dd className="text-muted-foreground">{layer.meaning}</dd>
                </div>
              ))}
            </dl>
          </div>
          <div className="flex flex-col gap-2">
            <p className="text-xs font-medium">与相近方案的区别</p>
            <dl className="flex flex-col gap-1.5 text-xs/relaxed">
              {REMOTE_ALTERNATIVES.map((alt) => (
                <div key={alt.name}>
                  <dt className="font-medium">{alt.name}</dt>
                  <dd className="text-muted-foreground">{alt.detail}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
        </m.div>
      )}
      </AnimatePresence>
    </section>
  );
}
