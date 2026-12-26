// Android app home screen: the anime cat girl is the power switch.
// Sleeping = stopped, half-awake = starting/stopping, awake = started.
// Only rendered inside the Android shell (window.ConfgenAndroid present);
// the website never sees this. All numbers shown are real: connection
// duration comes from the native core's startedAt, node count and mode
// from the current profile. Latency/speed are not measured yet, so the
// sheet says so instead of inventing figures.
import { useEffect, useState } from "react";
import { androidBridge, type AndroidCoreStatus } from "./android-bridge";
import type { Settings } from "./types";
import { catgirlAwake as awakeImg, catgirlSleep as sleepImg, catgirlWaking as wakingImg } from "./android-home-images";
import "./android-home.css";

export type AndroidHomeTab = "home" | "nodes" | "routing" | "settings";

const MODES: { value: Settings["defaultMode"]; label: string }[] = [
  { value: "GFWList", label: "GFWList" },
  { value: "Non-CN", label: "Non-CN" },
  { value: "Global", label: "全局" },
  { value: "Direct", label: "直连" },
];

const pad = (n: number) => String(n).padStart(2, "0");
const fmtBytes = (n: number) => {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
};
const delayClass = (d: number) => (d <= 0 ? "dim" : d < 200 ? "good" : d < 500 ? "mid" : "bad");
const fmtDuration = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
};

export function AndroidHome(props: {
  status: AndroidCoreStatus;
  profileName: string;
  nodeCount: number;
  proxyLabel: string;
  mode: Settings["defaultMode"];
  onToggle: () => void;
  onMode: (mode: Settings["defaultMode"]) => void;
  onNavigate: (tab: AndroidHomeTab) => void;
}) {
  const { status } = props;
  const running = status.state === "started";
  const busy = status.state === "starting" || status.state === "stopping";
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [running]);
  const duration = running && status.startedAt > 0 ? fmtDuration(now - status.startedAt) : "--:--:--";
  const headline = running
    ? "已连接"
    : status.state === "starting"
      ? "连接中…"
      : status.state === "stopping"
        ? "断开中…"
        : status.state === "error"
          ? "出错了"
          : "未连接";
  const hint = running ? "点猫娘断开" : busy ? "稍等一下" : "点猫娘唤醒连接";
  const [sheetOpen, setSheetOpen] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [logs, setLogs] = useState<string[]>([]);
  useEffect(() => {
    if (!logsOpen) return;
    const read = () => {
      try {
        setLogs(JSON.parse(androidBridge()?.getLogs() ?? "[]") as string[]);
      } catch {
        setLogs([]);
      }
    };
    read();
    const t = window.setInterval(read, 1500);
    return () => window.clearInterval(t);
  }, [logsOpen]);
  const proxyGroup = status.groups.find((g) => g.tag === "proxy") ?? status.groups[0];
  const selectedItem = proxyGroup?.items.find((i) => i.tag === proxyGroup.selected);
  const delay = selectedItem?.delay ?? 0;

  return (
    <div className="ahome">
      <button
        type="button"
        className={`ahome-hero ${running ? "is-running" : busy ? "is-busy" : "is-sleeping"}`}
        onClick={props.onToggle}
        disabled={busy}
        aria-label={running ? "断开连接" : "开始连接"}
      >
        <img className={`ahome-img ${running ? "on" : ""}`} src={awakeImg} alt="" draggable={false} />
        <img className={`ahome-img ${busy ? "on" : ""}`} src={wakingImg} alt="" draggable={false} />
        <img className={`ahome-img ${!running && !busy ? "on" : ""}`} src={sleepImg} alt="" draggable={false} />
        <span className="ahome-glow" aria-hidden />
        <span className="ahome-shade" aria-hidden />
      </button>
      <header className="ahome-top">
        <span className="ahome-brand">Confgen</span>
        <span className="ahome-ver">sing-box {status.coreVersion || ""}</span>
        <span className={`ahome-pill ${running ? "on" : ""}`}>
          {running ? `● ${duration}` : busy ? "◐ 连接中" : "○ 未连接"}
        </span>
      </header>
      <section className={`ahome-sheet ${status.state === "error" ? "error" : ""}`}>
        <div className="ahome-row1">
          <h1>{headline}</h1>
          <div className="ahome-dur">
            <b>{duration}</b>
            <span>连接时长</span>
          </div>
        </div>
        <button
          type="button"
          className="ahome-sub"
          onClick={() => (running && status.groups.length > 0 ? setSheetOpen(true) : props.onNavigate("nodes"))}
        >
          <b>{running && proxyGroup?.selected ? proxyGroup.selected : props.proxyLabel}</b>
          <span>
            {" "}
            · 配置「{props.profileName}」· 点按切换 ›
          </span>
        </button>
        {status.state === "error" && status.message && (
          <p className="ahome-err">{status.message.length > 220 ? `${status.message.slice(0, 220)}…` : status.message}</p>
        )}
        <div className="ahome-stats">
          <div>
            <b className={delayClass(delay)}>{running && delay > 0 ? `${delay} ms` : "未测"}</b>
            <span>延迟</span>
          </div>
          <div>
            <b>{running ? `↓ ${fmtBytes(status.downlinkRate)}/s` : `${props.nodeCount} 个`}</b>
            <span>{running ? `↑ ${fmtBytes(status.uplinkRate)}/s` : "节点"}</span>
          </div>
          <div>
            <b>{running ? fmtBytes(status.downlinkTotal + status.uplinkTotal) : "本地+远程"}</b>
            <span>{running ? `${status.connectionsIn} 条连接` : "DNS"}</span>
          </div>
        </div>
        <div className="ahome-seg" role="radiogroup" aria-label="分流模式">
          {MODES.map((m) => (
            <button
              key={m.value}
              type="button"
              role="radio"
              aria-checked={props.mode === m.value}
              className={props.mode === m.value ? "on" : ""}
              onClick={() => props.onMode(m.value)}
            >
              {m.label}
            </button>
          ))}
        </div>
        <p className="ahome-hint">
          {hint}
          {running && (
            <button type="button" className="ahome-logbtn" onClick={() => setLogsOpen(true)}>
              日志
            </button>
          )}
        </p>
      </section>
      <AndroidBottomNav active="home" onNavigate={props.onNavigate} />
      {logsOpen && (
        <div className="ahome-overlay" onClick={() => setLogsOpen(false)}>
          <div className="ahome-picker ahome-logs" onClick={(e) => e.stopPropagation()}>
            <div className="ahome-picker-head">
              <b>内核日志</b>
              <button type="button" onClick={() => setLogsOpen(false)}>
                关闭
              </button>
            </div>
            <pre>{logs.length > 0 ? logs.join("\n") : "暂无日志"}</pre>
          </div>
        </div>
      )}
      {sheetOpen && (
        <div className="ahome-overlay" onClick={() => setSheetOpen(false)}>
          <div className="ahome-picker" onClick={(e) => e.stopPropagation()}>
            <div className="ahome-picker-head">
              <b>切换节点</b>
              <button
                type="button"
                onClick={() => status.groups.forEach((g) => androidBridge()?.urlTest(g.tag))}
              >
                全部测速
              </button>
            </div>
            <div className="ahome-picker-list">
              {status.groups.map((g) => (
                <div key={g.tag} className="ahome-group">
                  <p>
                    {g.tag}
                    <span>{g.type}</span>
                  </p>
                  {g.items.map((i) => (
                    <button
                      key={i.tag}
                      type="button"
                      className={g.selected === i.tag ? "on" : ""}
                      disabled={!g.selectable}
                      onClick={() => {
                        androidBridge()?.selectOutbound(g.tag, i.tag);
                        setSheetOpen(false);
                      }}
                    >
                      <span className="tag">{i.tag}</span>
                      <span className={`delay ${delayClass(i.delay)}`}>
                        {i.delay > 0 ? `${i.delay} ms` : "未测"}
                      </span>
                    </button>
                  ))}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function AndroidBottomNav(props: {
  active: AndroidHomeTab;
  onNavigate: (tab: AndroidHomeTab) => void;
  standalone?: boolean;
}) {
  const items: { id: AndroidHomeTab; label: string; icon: React.ReactNode }[] = [
    {
      id: "home",
      label: "首页",
      icon: <path d="M4 11 L12 4 L20 11 M6 9.5 V20 H18 V9.5" />,
    },
    {
      id: "nodes",
      label: "节点",
      icon: (
        <>
          <rect x="4" y="4" width="16" height="7" rx="2" />
          <rect x="4" y="13" width="16" height="7" rx="2" />
          <path d="M7.5 7.5h.01M7.5 16.5h.01" />
        </>
      ),
    },
    {
      id: "routing",
      label: "分流",
      icon: <path d="M6 4v6a4 4 0 0 0 4 4h8M14 10l4 4-4 4M6 20v-4" />,
    },
    {
      id: "settings",
      label: "设置",
      icon: (
        <>
          <circle cx="12" cy="12" r="3.2" />
          <path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1" />
        </>
      ),
    },
  ];
  return (
    <nav className={`ahome-nav ${props.standalone ? "standalone" : ""}`} aria-label="主导航">
      {items.map((it) => (
        <button
          key={it.id}
          type="button"
          className={props.active === it.id ? "on" : ""}
          aria-current={props.active === it.id ? "page" : undefined}
          onClick={() => props.onNavigate(it.id)}
        >
          <svg viewBox="0 0 24 24" aria-hidden>
            {it.icon}
          </svg>
          {it.label}
        </button>
      ))}
    </nav>
  );
}
