import { Fragment, lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { selectEnclosingPre } from "../lib/selectEnclosingPre";
import { useCurrentPromptStick } from "../lib/useCurrentPromptStick";
import { useMessageWindow } from "../lib/useMessageWindow";
import { fuzzyRankBy } from "../lib/mentionPath";
import { homeDir } from "@tauri-apps/api/path";
import { useTranslation } from "react-i18next";
import type { ShellKind, SplitDirection } from "../domain/paneTree";
import type { WorkspaceSession } from "../domain/sessions";
import type { CodexTransport } from "../domain/codexTransport";
import type { ShellRunTransport } from "../domain/shellRunTransport";
import { SHELL_MAX_OUTPUT_LINES, type ShellMessage, type ShellRunState } from "../domain/shellRun";
import type { CodexBlock, CodexMessage, CodexSessionKind, CodexStreamState, CodexUsage } from "../domain/codexStream";
import { summarize } from "../domain/codexStream";
import { totalInputTokens } from "../domain/contextMeter";
import {
  getToolConfig,
  getToolCategory,
  categoryColor,
  deriveToolStatus,
  type ToolDisplayConfig,
  type ToolBadgeStatus,
} from "../domain/codexToolConfigs";
import { SANDBOX_MODES } from "../domain/codexSandbox";
import { CODEX_PERMISSION_PROFILES, codexPermissionProfile } from "../domain/codexPermission";
import {
  isCodexProviderActive,
  loadCodexProviders,
  readActiveCodexProviderModels,
  readCurrentCodexInfo,
  type CodexProvider,
} from "../domain/codexProviders";
import { fetchAiCliSessions, mostRecentSessionInCwd, type AiCliSessionListItem } from "../domain/aiCliSessions";
import { useSettings } from "../settings/SettingsProvider";
import { statusFontSize } from "../settings";
import { ShellMenu } from "./ShellMenu";
import { SplitPaneButtons } from "./SplitPaneButtons";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "./ui/Popover";
import { Toast } from "./ui/Toast";
import { FleetIcon } from "./ui/FleetIcon";
import { ContextMeter } from "./ui/ContextMeter";
import { InteractivePanel } from "./InteractivePanel";
import type { InteractiveRequest } from "../domain/interactive";
import { Button } from "./ui/Button";
import { CopyButton } from "./ui/CopyButton";
import { PaneExpandButton } from "./ui/PaneExpandButton";
import { PaneToolsMenu, TOOL_SIDEBAR_MIN_PANE_W, type PaneToolsMenuGroup } from "./ui/PaneToolsMenu";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/Tooltip";
import { SessionHeader } from "./chat/SessionHeader";
import { CurrentPromptBanner } from "./chat/CurrentPromptBanner";
import { ChatUserBubble } from "./chat/ChatUserBubble";
import { MESSAGE_GAP_MS, TimeGapDivider, messageTimeMs } from "./chat/TimeGapDivider";
import { StepFoldRow, WorkFoldRow } from "./StepFoldRow";
import { computeFolds, type RowFold, type StepFold } from "../domain/stepFolds";
import { codexClassifyTool, codexMsgsToFoldShape, codexQuickStepOf, codexWorkedMsOf } from "../domain/codexFolds";
import type { ClaudeMessage } from "../domain/claudeStream";
import { classifyCommand } from "../lib/commandClassifier";
import { Tabs, TabsList, TabsTrigger } from "./ui/Tabs";
import { TabCloseIcon } from "./icons";
import { filterSlashCommands, parseSlashInput, type SlashCommandDef } from "../domain/slashCommands";
import { getModelHealthEntry, healthTooltip } from "../domain/modelHealth";
import { splitStableTail, useThrottledValue } from "../domain/streamingMarkdown";
import { useConductorAutoGhosts, useConductorRepeatBadge, useConductorVerdicts, useIncubator } from "../domain/conductor";
import { attachmentThumbUrl, usePaneAttachments } from "../domain/paneAttachments";
import { useCliUpdateHint } from "../domain/cliUpdate";
import { SessionCwdContext } from "../domain/sessionCwd";
import { PathAwareText } from "./PathAwareText";

/** MdPreview 懒加载(避免 codexpane 首屏就拉 marked/dompurify,与探针共用 md-render 分包)。 */
const MdPreviewLazy = lazy(() =>
  import("./MdPreview").then((m) => ({ default: m.MdPreview })),
);

/** 相对时间格式化(↻ 弹窗「恢复上一次」用),与 ClaudePane.relativeTime 同实现。 */
function relativeTime(iso: string | null, locale: string): string {
  if (!iso) return "";
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const sec = Math.round((then - Date.now()) / 1000);
  const min = Math.round(sec / 60);
  const hr = Math.round(min / 60);
  const day = Math.round(hr / 24);
  const intlLocale = locale === "en" ? "en" : "zh";
  const rtf = typeof Intl !== "undefined" ? new Intl.RelativeTimeFormat(intlLocale, { numeric: "auto" }) : null;
  if (!rtf) return "";
  if (Math.abs(sec) < 60) return rtf.format(sec, "second");
  if (Math.abs(min) < 60) return rtf.format(min, "minute");
  if (Math.abs(hr) < 24) return rtf.format(hr, "hour");
  return rtf.format(day, "day");
}

/**
 * codex sandbox 策略(codex exec -s),状态栏可切换 + Shift+Tab 循环。
 * 档位表收敛到 domain/codexSandbox.ts(单一真源;全局默认档设置已移除,仅状态栏每 tab 切换)。
 */

/** 兜底 reasoning 档位(catalog 无当前 model 的 supported_reasoning_levels 时用)。 */
const FALLBACK_REASONING_LEVELS = ["low", "medium", "high", "xhigh"];

/** 模型菜单数据源:当前生效供应商的 models[](供应商管理里按 cc-switch modelCatalog 配的
 *  列表)优先;未配置/无生效供应商退全局 catalog(list_codex_models 读
 *  cc-switch-model-catalog.json)。 */
async function loadModelCatalog(): Promise<CodexModelInfo[]> {
  try {
    const entries = await readActiveCodexProviderModels();
    if (entries) {
      return entries.map((e) => ({
        slug: e.id,
        displayName: e.displayName || e.id,
        contextWindow: e.contextWindow,
        reasoningLevels: e.reasoningLevels ?? [],
      }));
    }
  } catch {
    /* 读供应商配置失败,退全局 catalog */
  }
  return invoke<CodexModelInfo[]>("list_codex_models");
}

/** 模型目录项(与后端 `CodexModelInfo` camelCase 对齐,来源 cc-switch-model-catalog.json)。 */
type CodexModelInfo = {
  slug: string;
  displayName: string;
  contextWindow?: number;
  reasoningLevels: string[];
};

/** 应用层权限提升请求:Codex exec 失败后,让用户确认是否切到 workspace-write 并续接重试。 */
type PermissionAsk = {
  toolId: string;
  command: string;
  output: string;
  prompt: string;
};

type CodexPaneProps = {
  paneId: string;
  /** 所属项目 id(孵化条目定位:targets = (projectId, activeTabId))。 */
  projectId: string;
  sessions: WorkspaceSession[];
  activeTabId: string;
  /** 取该 pane 内某 tab 的 CodexTransport(池化,tab 生命周期内稳定)。 */
  getCodexTransport: (tabId: string) => CodexTransport;
  /** 取该 pane 内某 tab 的 ShellRunTransport(`!` 命令内联执行,池化)。 */
  getShellRunTransport: (tabId: string) => ShellRunTransport;
  focused?: boolean;
  onFocusPane?: (paneId: string) => void;
  onSplitPane?: (paneId: string, kind: ShellKind, direction: SplitDirection) => void;
  onClosePane?: (paneId: string) => void;
  onAddTab?: (paneId: string, kind: ShellKind) => void;
  onResumeSession?: (sessionId: string) => void;
  onCloseTab?: (paneId: string, tabId: string) => void;
  onSetActiveTab?: (paneId: string, tabId: string) => void;
  /** ◱ 展开/还原所在分屏比例(主体 pane 占大头,方便操控)。无分屏(单 pane)时 AppShell no-op。 */
  onToggleExpand?: () => void;
  /** 当前是否处于 ◱ 展开态(AppShell 展开记忆派生;按钮图标/文案随它切换)。 */
  expanded?: boolean;
  className?: string;
};

/**
 * 订阅某 codex tab 的 transport,派生对外汇总语义态(供 tab chip 状态点)。含 shellRunning
 * (同 tab 的 `!` 命令在跑算 running)。复用 `summarize` 纯函数。
 */
function useTabSummary(
  transport: CodexTransport | undefined,
  shellRunning: boolean,
): CodexSessionKind | null {
  const [kind, setKind] = useState<CodexSessionKind | null>(null);
  useEffect(() => {
    if (!transport) {
      setKind(null);
      return;
    }
    const unsub = transport.onEvents((state) => {
      setKind(summarize(state, shellRunning).kind);
    });
    return unsub;
  }, [transport, shellRunning]);
  return kind;
}

/** tab chip 旁的状态点。颜色:running cyan(呼吸)/error 红/idle 灰。 */
function TabStatusDot({ kind }: { kind: CodexSessionKind | null }) {
  if (!kind) return null;
  const color =
    kind === "error"
      ? "#f87171"
      : kind === "running"
        ? "#22d3ee"
        : "#475569";
  return (
    <span
      className={`h-1.5 w-1.5 shrink-0 rounded-full ${kind === "running" ? "animate-pulse" : ""}`}
      style={{ background: color }}
    />
  );
}

/** codexpane tab chip(glyph + 名称 + 状态点 + 关闭×)。订阅该 tab 的 transport 派生状态点。 */
const CodexTabChip = memo(function CodexTabChip({
  session,
  isActive,
  showClose,
  paneId,
  getCodexTransport,
  shellRunning,
  onCloseTab,
}: {
  session: WorkspaceSession;
  isActive: boolean;
  showClose: boolean;
  paneId: string;
  getCodexTransport: (tabId: string) => CodexTransport;
  shellRunning: boolean;
  onCloseTab?: (paneId: string, tabId: string) => void;
}) {
  const { t } = useTranslation();
  const transport = session.kind === "codexpane" ? getCodexTransport(session.id) : undefined;
  const kind = useTabSummary(transport, shellRunning);
  // Fleet Worker 徽标:tab 名为 worktree 分支名(fleet/<taskId>),与 ClaudeTabChip 同口径。
  const isFleet = session.name.startsWith("fleet/");
  return (
        <TabsTrigger asChild value={session.id}>
          <div
            className={`mx-tab-item group/tab flex h-[length:var(--mx-tab-h)] min-w-0 shrink cursor-pointer items-center gap-1 px-2 transition-colors ${
              isActive
                ? "text-[var(--mx-text-bright)]"
                : "text-[var(--mx-text-dim)] hover:text-[var(--mx-text)]"
            }`}
          >
            {isFleet && (
              <FleetIcon className="h-3 w-3 text-[#f59e0b]" />
            )}
            <span className="min-w-0 max-w-[180px] truncate text-[length:var(--mx-ui-fs-sm)] font-[600]">{t(session.name)}</span>
            <TabStatusDot kind={kind} />
            {showClose && onCloseTab && (
              <Button
                variant="ghost"
                size="icon-sm"
                className="h-3.5 w-3.5 text-[10px] text-[var(--mx-text-dim)] opacity-0 transition-opacity hover:bg-transparent hover:text-[var(--mx-danger-bright)] group-hover/tab:opacity-100"
                onMouseDown={(e) => {
                  e.stopPropagation();
                  onCloseTab(paneId, session.id);
                }}
                onClick={(e) => e.stopPropagation()}
              >
                <TabCloseIcon className="h-2 w-2" />
              </Button>
            )}
          </div>
        </TabsTrigger>
  );
});

/** ↻ 弹窗顶部「恢复上一次」快捷行(最近一条 codex 历史会话,点击直接 resume)。 */
function QuickResumeLast({
  loading,
  item,
  locale,
  onPick,
}: {
  loading: boolean;
  item: AiCliSessionListItem | null;
  locale: string;
  onPick: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  if (loading) {
    return <div className="px-1 py-0.5 text-[11px] text-[var(--mx-faint)]">{t("common.loading")}</div>;
  }
  if (!item) {
    return <div className="px-1 py-0.5 text-[11px] text-[var(--mx-faint)]">{t("session.resumeLastEmpty")}</div>;
  }
  const title = item.title ?? t("session.noTitle", { id: item.sessionId.slice(0, 8) });
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          className="mx-chip flex items-center gap-1.5 rounded border border-[var(--mx-border)] bg-[var(--mx-surface-2)] px-2 py-1 text-left hover:bg-[var(--mx-hover-bg)] cursor-pointer"
          onClick={() => onPick(item.sessionId)}
        >
          <span className="shrink-0 text-[var(--mx-accent)]">↶</span>
          <span className="min-w-0 flex-1 truncate text-[length:var(--mx-ui-fs-sm)] text-[var(--mx-text)]">{title}</span>
          <span className="shrink-0 text-[10px] text-[var(--mx-faint)]">{relativeTime(item.lastAt, locale)}</span>
        </button>
      </TooltipTrigger>
      <TooltipContent>{t("session.resumeLast")}</TooltipContent>
    </Tooltip>
  );
}

/**
 * codex 自渲染对话面板(每轮短命 codex exec --json + resume 续接),Cursor 式行内流 UI。
 * 整体结构仿 ClaudePane(消息流 + 工具卡 + 底部输入区 + 状态栏),差异见各注释。
 */
export function CodexPane(props: CodexPaneProps) {
  const {
    paneId,
    projectId,
    sessions,
    activeTabId,
    getCodexTransport,
    getShellRunTransport,
    focused,
    onFocusPane,
    onSplitPane,
    onClosePane,
    onAddTab,
    onResumeSession,
    onCloseTab,
    onSetActiveTab,
    onToggleExpand,
    expanded,
    className,
  } = props;
  const { t, i18n } = useTranslation();
  const { fontSize, showPromptBanner } = useSettings();
  /** 输入框底部状态栏字号:随全局 fontSize 缩放(14→10,与原 text-[10px] 一致)。 */
  const statusFontPx = statusFontSize(fontSize);
  // 驿站循环 chip(按活动 tab 匹配)。
  const repeatBadge = useConductorRepeatBadge(activeTabId);
  // pane 孵化器(2026-11-26):输入框一键排队消息,等会话空闲自动补投(不打断正在跑的轮次);
  // 提示行显示排队条数,Popover 内逐条取消。
  const incubator = useIncubator(projectId, activeTabId);
  // 指挥台代批判定(按 requestId=key 匹配)+ 宽限落定幽灵(2026-11-18 补 codex:
  // 此前倒计时/留痕只挂 ClaudePane,codex 审批卡没有宽限代批可视化)。
  const conductorVerdicts = useConductorVerdicts(activeTabId);
  const conductorAutoGhosts = useConductorAutoGhosts(activeTabId);
  // CLI 新版本提示(6h 节流,check_cli_update 本机 --version 对比 npm 最新版)。
  const cliUpdate = useCliUpdateHint("codex");
  const [state, setState] = useState<CodexStreamState | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  /** `!` 命令内联执行的输出流(独立于 codex 流)。 */
  const [shellState, setShellState] = useState<ShellRunState | null>(null);
  const [input, setInput] = useState("");
  // ↑/↓ 输入历史(类 shell):localStorage 按项目 cwd 隔离,key 前缀 codex-history。
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const draftRef = useRef("");
  const historyKey = sessions.find((s) => s.id === activeTabId)?.cwd;
  const historyStorageKey = historyKey ? `codex-history:${historyKey}` : null;
  const historyStorageKeyRef = useRef(historyStorageKey);
  historyStorageKeyRef.current = historyStorageKey;
  useEffect(() => {
    if (!historyStorageKey) return;
    try {
      const raw = localStorage.getItem(historyStorageKey);
      const arr = raw ? (JSON.parse(raw) as unknown) : null;
      if (Array.isArray(arr)) {
        setHistory(arr.filter((x) => typeof x === "string").slice(-100));
      } else {
        setHistory([]);
      }
    } catch {
      /* localStorage 不可用,降级为仅内存 */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [historyStorageKey]);
  const [menuMode, setMenuMode] = useState<"tab" | "sandbox" | "permission" | "model" | "reasoning" | null>(null);
  const [resumeOpen, setResumeOpen] = useState(false);
  const [resumeInput, setResumeInput] = useState("");
  /** ↻ 弹窗「恢复上一次」:当前项目最近一条 codex 历史会话(弹窗打开时懒拉)。 */
  const [lastSession, setLastSession] = useState<AiCliSessionListItem | null>(null);
  const [lastLoading, setLastLoading] = useState(false);
  const resumeRootPath = sessions.find((s) => s.id === activeTabId)?.cwd ?? "";
  useEffect(() => {
    // 取最近一条按 cwd 过滤--只显示同工作空间的会话(跨项目不混,与 ClaudePane 同原则)。
    if (!resumeOpen || !resumeRootPath) return;
    let alive = true;
    setLastLoading(true);
    void fetchAiCliSessions(resumeRootPath, "codex").then((list) => {
      if (!alive) return;
      setLastSession(mostRecentSessionInCwd(list, resumeRootPath));
      setLastLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [resumeOpen, resumeRootPath]);
  const [codexMissing, setCodexMissing] = useState(false);
  const [probeDone, setProbeDone] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const lastScrollTopRef = useRef(0);
  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    if (atBottom) {
      stickRef.current = true;
      setShowScrollBottom(false);
    } else if (el.scrollTop < lastScrollTopRef.current - 2) {
      stickRef.current = false;
      setShowScrollBottom(true);
    }
    lastScrollTopRef.current = el.scrollTop;
  }, []);
  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    stickRef.current = true;
    setShowScrollBottom(false);
  }, []);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  // -- @ 文件引用面板(与 ClaudePane 同,通用能力) --
  const [atOpen, setAtOpen] = useState(false);
  const [atIndex, setAtIndex] = useState(0);
  const [atQuery, setAtQuery] = useState("");
  const [atFiles, setAtFiles] = useState<{ path: string; name: string }[]>([]);
  const atPositionRef = useRef(-1);
  const atLoadedCwdRef = useRef<string | null>(null);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdIndex, setCmdIndex] = useState(0);
  const [helpOpen, setHelpOpen] = useState(false);
  const [costOpen, setCostOpen] = useState(false);
  /** /mcp 弹窗:~/.codex/config.toml 的 [mcp_servers.*] 段解析(null=加载中/失败空)。 */
  const [mcpOpen, setMcpOpen] = useState(false);
  const [mcpServers, setMcpServers] = useState<{ name: string; brief: string }[] | null>(null);
  /** Plugins 弹窗:~/.codex/plugins/cache 下的子目录名(null=加载中)。 */
  const [pluginsOpen, setPluginsOpen] = useState(false);
  const [codexPlugins, setCodexPlugins] = useState<string[] | null>(null);
  // —— 宽度自适应工具侧栏(ClaudePane 同款):宽 pane 右侧常驻 MCP/Plugins,窄 pane 回落弹窗 ——
  /** 侧栏当前面板(null=未开)。宽 pane 首次自动开 mcp。 */
  const [toolPanel, setToolPanel] = useState<"mcp" | "plugins" | null>(null);
  /** 缩小态:侧栏收成悬浮在右侧边缘的小竖条(点击展开),非关闭——保留恢复入口。 */
  const [toolCollapsed, setToolCollapsed] = useState(false);
  /** pane 内容区宽度 ≥ 阈值(TOOL_SIDEBAR_MIN_PANE_W)。 */
  const [paneWide, setPaneWide] = useState(false);
  const paneBoxRef = useRef<HTMLElement | null>(null);
  // 输入框附件(2026-11-26):📎 选取 + 拖拽进 pane(≤3;图片缩略图,非图片文件名 chip)。
  // 拖拽命中判定按 pane 根矩形(paneBoxRef),多 pane 并排各自判定互不抢。
  const attach = usePaneAttachments(paneBoxRef);
  useEffect(() => {
    const el = paneBoxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const wide = el.clientWidth >= TOOL_SIDEBAR_MIN_PANE_W;
      setPaneWide((prev) => (prev === wide ? prev : wide));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const [unsupportedMsg, setUnsupportedMsg] = useState<string | null>(null);
  /** 模型目录(list_codex_models 实时拉取 cc-switch catalog;打开选择器时刷新)。 */
  const [availableModels, setAvailableModels] = useState<CodexModelInfo[]>([]);
  /** 本地供应商配置(设置中心管理;模型菜单分组数据源)。per-tab 切换只影响本 tab。 */
  const [providers, setProviders] = useState<CodexProvider[]>([]);
  /** 全局生效供应商 id(config.toml 实值比对;分组菜单里非 override tab 的组头高亮)。 */
  const [activeGlobalProviderId, setActiveGlobalProviderId] = useState<string | null>(null);
  /** 上下文窗口上限(当前选中 model 的 catalog contextWindow;codex 事件流不带该值)。 */
  const [contextWindow, setContextWindow] = useState<number | undefined>(undefined);
  const [permissionAsk, setPermissionAsk] = useState<PermissionAsk | null>(null);
  const askedPermissionToolRef = useRef<string | null>(null);

  const getCodexTransportRef = useRef(getCodexTransport);
  getCodexTransportRef.current = getCodexTransport;
  const getShellRunTransportRef = useRef(getShellRunTransport);
  getShellRunTransportRef.current = getShellRunTransport;
  const onCloseTabRef = useRef(onCloseTab);
  onCloseTabRef.current = onCloseTab;
  const getCodexTransportStable = useCallback(
    (tabId: string) => getCodexTransportRef.current(tabId),
    [],
  );
  const onCloseTabStable = useCallback(
    (paneId: string, tabId: string) => onCloseTabRef.current?.(paneId, tabId),
    [],
  );

  // 打开 pane 即拉模型目录并回填 contextWindow;此前只有打开模型选择器才会显示 ctx。
  useEffect(() => {
    let alive = true;
    void loadModelCatalog()
      .then((list) => {
        if (!alive) return;
        setAvailableModels(list);
        const transport = getCodexTransportRef.current(activeTabId);
        const alias = transport?.getSelectedModelAlias();
        const m = list.find((x) => x.slug === (alias ?? stateRef.current?.meta?.model));
        setContextWindow(m?.contextWindow);
        transport?.setContextWindow(m?.contextWindow);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [activeTabId, state?.meta?.model]);

  // 供应商列表 + 全局生效家(config.toml 实值比对):挂载与打开模型菜单时刷新(分组菜单
  // 数据源;设置中心增删供应商/切全局后,菜单重开即见)。
  const refreshProviders = useCallback(() => {
    const list = loadCodexProviders();
    setProviders(list);
    void readCurrentCodexInfo()
      .then((info) => {
        const hit = info ? list.find((p) => isCodexProviderActive(p, info)) : undefined;
        setActiveGlobalProviderId(hit?.id ?? null);
      })
      .catch(() => setActiveGlobalProviderId(null));
  }, []);
  useEffect(() => {
    refreshProviders();
  }, [refreshProviders]);

  // 切 tab 后同一工具 id 不应再次弹权限提升确认。
  useEffect(() => {
    askedPermissionToolRef.current = null;
    setPermissionAsk(null);
  }, [activeTabId]);

  // 挂载时探测 codex CLI 是否安装(非 Tauri 环境静默放行)。
  useEffect(() => {
    let alive = true;
    invoke<Record<string, boolean>>("check_commands_installed", { commands: ["codex"] })
      .then((result) => {
        if (!alive) return;
        setCodexMissing(!result["codex"]);
        setProbeDone(true);
      })
      .catch(() => {
        if (!alive) return;
        setProbeDone(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  // 订阅活动 tab 的 transport:切 tab 时换 transport + 重新订阅(onEvents 立即回放)。
  useEffect(() => {
    if (!activeTabId) return;
    const transport = getCodexTransportRef.current(activeTabId);
    const off = transport.onEvents((s) => setState(s));
    if (focused) {
      requestAnimationFrame(() => inputRef.current?.focus());
    }
    return () => {
      off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTabId, focused]);

  // 订阅活动 tab 的 `!` 命令 transport(独立于 codex 流)。
  useEffect(() => {
    if (!activeTabId) return;
    const transport = getShellRunTransportRef.current(activeTabId);
    const off = transport.onEvents((s) => setShellState(s));
    return () => {
      off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTabId]);

  // 自动贴底(同 ClaudePane):条数/末条/状态变化才 paint 前滚,流式同条文本增长交 ResizeObserver,
  // 避免每帧在大 DOM 上强制同步布局。
  const msgCount = state?.messages.length ?? 0;
  const lastMsgId = msgCount > 0 ? state!.messages[msgCount - 1].id : undefined;
  const shellCount = shellState?.messages.length ?? 0;
  useLayoutEffect(() => {
    if (!stickRef.current) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [msgCount, lastMsgId, shellCount, state?.status]);
  useLayoutEffect(() => {
    stickRef.current = true;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [activeTabId]);
  const hasMessages = !!(state && (state.messages.length > 0 || (shellState?.messages.length ?? 0) > 0));
  useEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const ro = new ResizeObserver(() => {
      if (!stickRef.current) return;
      el.scrollTop = el.scrollHeight;
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, [activeTabId, hasMessages]);

  // @ 文件引用:fuzzy 过滤(子序列打分,与 ClaudePane 同款;见 mentionPath.ts),限 50 条。
  const atMatches = useMemo(() => {
    if (!atOpen) return [];
    const q = atQuery.trim();
    const ranked = q ? fuzzyRankBy(atFiles, (f) => f.path, q) : atFiles;
    return ranked.slice(0, 50);
  }, [atOpen, atQuery, atFiles]);
  useEffect(() => {
    setAtIndex(0);
  }, [atMatches.length]);

  const handleInputChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      const v = e.target.value;
      const cursorPos = e.target.selectionStart ?? v.length;
      setInput(v);

      const backticksBefore = (v.slice(0, cursorPos).match(/```/g) || []).length;
      if (backticksBefore % 2 === 1) {
        setAtOpen(false);
        atPositionRef.current = -1;
        return;
      }

      const textBeforeCursor = v.slice(0, cursorPos);

      const slashMatch = textBeforeCursor.match(/^\/(\S*)$/);
      if (slashMatch && cursorPos === v.length) {
        setCmdOpen(true);
        setCmdIndex(0);
      } else {
        setCmdOpen(false);
      }

      const atMatch = textBeforeCursor.match(/(?:^|\s)@(\S*)$/);
      if (atMatch) {
        atPositionRef.current = (atMatch.index ?? 0) + (atMatch[0].length - atMatch[1].length - 1);
        setAtOpen(true);
        setAtIndex(0);
        setAtQuery(atMatch[1]);
        const cwd = sessions.find((s) => s.id === activeTabId)?.cwd;
        if (cwd && atLoadedCwdRef.current !== cwd) {
          atLoadedCwdRef.current = cwd;
          invoke<{ id: string; name: string }[]>("list_files", { path: cwd })
            .then((files) => setAtFiles(files.map((f) => ({ path: f.id.replace(/\\/g, "/"), name: f.name }))))
            .catch(() => {
              // 失败回滚已加载标记:否则 ref 已指向 cwd,本项目内再敲 @ 永不重拉,
              // 面板一直是空列表(「输入 @ 没效果」的一种根因)。下次敲 @ 自动重试。
              if (atLoadedCwdRef.current === cwd) atLoadedCwdRef.current = null;
              setAtFiles([]);
            });
        }
        return;
      }
      setAtOpen(false);
      atPositionRef.current = -1;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessions, activeTabId],
  );

  /** 资源管理器定位 ~/.codex 下指定文件(auth.json/config.toml/AGENTS.md),用户自行决定怎么打开。 */
  const openCodexHomeFile = useCallback(
    (file: string) => {
      void homeDir()
        .then((home) => void invoke("reveal_in_folder", { path: `${home}/.codex/${file}` }).catch(() => {}))
        .catch(() => setUnsupportedMsg(t("codexpane.unsupportedNoCwd")));
    },
    [t],
  );

  /** 拉 MCP 服务器列表(config.toml [mcp_servers.*] 段;弹窗与工具侧栏共用)。 */
  const loadMcp = useCallback(() => {
    void homeDir()
      .then((home) =>
        invoke<{ content: string | null; binary: boolean }>("read_file", { path: `${home}/.codex/config.toml` }),
      )
      .then((res) => setMcpServers(res.content && !res.binary ? parseMcpServers(res.content) : []))
      .catch(() => setMcpServers([]));
  }, []);

  /** 打开 MCP 弹窗(⋯ 工具菜单,窄 pane):每次打开重读(改完配置即刷新)。 */
  const openMcpDialog = useCallback(() => {
    setMcpOpen(true);
    loadMcp();
  }, [loadMcp]);

  /** 拉 Plugins 列表(~/.codex/plugins/cache 子目录;弹窗与侧栏共用,目录缺失按空处理)。 */
  const loadPlugins = useCallback(() => {
    setCodexPlugins(null);
    void homeDir()
      .then((home) =>
        invoke<{ name: string; kind: string }[]>("list_dir", { path: `${home}/.codex/plugins/cache` }),
      )
      .then((entries) => setCodexPlugins(entries.filter((e) => e.kind === "dir").map((e) => e.name)))
      .catch(() => setCodexPlugins([]));
  }, []);

  /** 打开 Plugins 弹窗(窄 pane):每次打开重读。 */
  const openPluginsDialog = useCallback(() => {
    setPluginsOpen(true);
    loadPlugins();
  }, [loadPlugins]);

  /** Codex 面板快捷指令。exec 模式不支持 CLI 原生 slash，因此由前端映射到会话动作。 */
  const slashCommands: SlashCommandDef[] = [
    { name: "/new", labelKey: "codexpane.cmdNew", group: "session", kind: "direct", glyph: "+", run: () => getCodexTransportRef.current(activeTabId).newSession() },
    { name: "/clear", labelKey: "codexpane.cmdClear", group: "session", kind: "direct", glyph: "×", run: () => void getCodexTransportRef.current(activeTabId).resetSession() },
    { name: "/stop", labelKey: "codexpane.cmdStop", group: "session", kind: "direct", glyph: "■", run: () => void getCodexTransportRef.current(activeTabId).interrupt() },
    { name: "/model", labelKey: "codexpane.toolsModel", group: "session", kind: "direct", glyph: "▣", run: () => setMenuMode("model") },
    { name: "/reasoning", labelKey: "codexpane.toolsReasoning", group: "session", kind: "direct", glyph: "◔", run: () => setMenuMode("reasoning") },
    { name: "/permission", labelKey: "codexpane.toolsPermission", group: "session", kind: "direct", glyph: "✓", run: () => setMenuMode("permission") },
    { name: "/sandbox", labelKey: "codexpane.toolsSandbox", group: "session", kind: "direct", glyph: "▤", run: () => setMenuMode("sandbox") },
    { name: "/cost", labelKey: "codexpane.toolsCost", group: "session", kind: "direct", glyph: "◷", run: () => setCostOpen(true) },
    { name: "/help", labelKey: "codexpane.toolsHelp", group: "session", kind: "direct", glyph: "?", run: () => setHelpOpen(true) },
    { name: "/resume", labelKey: "codexpane.toolsResume", group: "session", kind: "direct", glyph: "↻", run: () => setResumeOpen(true) },
    { name: "/mcp", labelKey: "codexpane.toolsMcp", group: "resources", kind: "direct", glyph: "⬡", run: () => (paneWide ? showToolPanel("mcp") : openMcpDialog()) },
    { name: "/plugins", labelKey: "codexpane.toolsPlugins", group: "resources", kind: "direct", glyph: "⊞", run: () => (paneWide ? showToolPanel("plugins") : openPluginsDialog()) },
    { name: "/agents", labelKey: "codexpane.toolsAgentFile", group: "resources", kind: "direct", glyph: "◈", run: () => openCodexHomeFile("AGENTS.md") },
    { name: "/auth", labelKey: "codexpane.toolsAuthFile", group: "resources", kind: "direct", glyph: "◎", run: () => openCodexHomeFile("auth.json") },
    { name: "/config", labelKey: "codexpane.toolsConfigFile", group: "resources", kind: "direct", glyph: "⚙", run: () => openCodexHomeFile("config.toml") },
    { name: "/folder", labelKey: "codexpane.toolsOpenFolder", group: "locate", kind: "direct", glyph: "▰", run: () => { const cwd = sessions.find((s) => s.id === activeTabId)?.cwd; if (cwd) void invoke("reveal_in_folder", { path: cwd }).catch(() => {}); } },
    { name: "/diff", labelKey: "codexpane.toolsDiff", group: "session", kind: "direct", glyph: "≋", run: () => { const cwd = sessions.find((s) => s.id === activeTabId)?.cwd; void getShellRunTransportRef.current(activeTabId).run("git diff", cwd); } },
    { name: "/exit", labelKey: "codexpane.cmdExit", group: "session", kind: "direct", glyph: "×", run: () => onCloseTab?.(paneId, activeTabId) },
  ];
  const cmdMatches = useMemo(() => cmdOpen ? filterSlashCommands(slashCommands, input.slice(1)) : [], [cmdOpen, input, slashCommands]);
  useEffect(() => setCmdIndex(0), [cmdMatches.length]);

  // 工具侧栏默认隐藏,需要时经 ⋯ 菜单/slash 显式展开(showToolPanel);不再按 pane 宽度
  // 自动打开(2026-11-12 用户定调)。缩小态(collapsed)仍是用户意图,不自动展开。
  // 侧栏面板切换/出现时拉数据(与弹窗打开同源,每次重读)。
  useEffect(() => {
    if (!toolPanel || !paneWide) return;
    if (toolPanel === "mcp") loadMcp();
    else loadPlugins();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toolPanel, paneWide]);

  /** ⋯ 菜单/侧栏共用的面板切换(宽 pane):展开侧栏并切 panel。 */
  const showToolPanel = useCallback((p: "mcp" | "plugins") => {
    setToolCollapsed(false);
    setToolPanel(p);
  }, []);

  /** ⋯ 工具菜单分组:资源(mcp/plugins/AGENTS.md/auth)+ 会话动作(模型/推理/用量/帮助/恢复/git diff)
   *  + 定位(打开项目文件夹)。承接原 / 面板能力入口(codex exec 非交互不支持 slash,动作均为前端映射)。 */
  const toolsMenuGroups = useMemo<PaneToolsMenuGroup[]>(
    () => [
      {
        label: t("codexpane.toolsGroupResources"),
        tone: "violet",
        items: [
          { label: t("codexpane.toolsMcp"), glyph: "⬡", onClick: paneWide ? () => showToolPanel("mcp") : openMcpDialog },
          { label: t("codexpane.toolsPlugins"), glyph: "⊞", onClick: paneWide ? () => showToolPanel("plugins") : openPluginsDialog },
          { label: t("codexpane.toolsAgentFile"), glyph: "◈", onClick: () => openCodexHomeFile("AGENTS.md") },
          { label: t("codexpane.toolsAuthFile"), glyph: "◎", onClick: () => openCodexHomeFile("auth.json") },
          { label: t("codexpane.toolsConfigFile"), glyph: "⚙", onClick: () => openCodexHomeFile("config.toml") },
        ],
      },
      {
        label: t("codexpane.toolsGroupSession"),
        tone: "accent",
        items: [
          { label: t("codexpane.toolsModel"), hint: "/model", glyph: "▣", onClick: () => setMenuMode("model") },
          { label: t("codexpane.toolsReasoning"), glyph: "◔", onClick: () => setMenuMode("reasoning") },
          { label: t("codexpane.toolsPermission"), hint: "/permission", glyph: "✓", onClick: () => setMenuMode("permission") },
          { label: t("codexpane.toolsSandbox"), hint: "/sandbox", glyph: "▤", onClick: () => setMenuMode("sandbox") },
          { label: t("codexpane.toolsCost"), glyph: "◷", onClick: () => setCostOpen(true) },
          { label: t("codexpane.toolsHelp"), glyph: "?", onClick: () => setHelpOpen(true) },
          { label: t("codexpane.toolsResume"), glyph: "↻", onClick: () => setResumeOpen(true) },
          { label: t("codexpane.toolsNew"), hint: "/new", glyph: "+", onClick: () => getCodexTransportRef.current(activeTabId).newSession() },
          { label: t("codexpane.toolsReset"), hint: "/clear", glyph: "×", onClick: () => void getCodexTransportRef.current(activeTabId).resetSession() },
          { label: t("codexpane.toolsInterrupt"), hint: "/stop", glyph: "■", onClick: () => void getCodexTransportRef.current(activeTabId).interrupt() },
          {
            label: t("codexpane.toolsDiff"),
            glyph: "±",
            // 查看工作区改动:走 `!` 命令内联跑 git diff。
            onClick: () => {
              const shellTransport = getShellRunTransportRef.current(activeTabId);
              const cwd = sessions.find((s) => s.id === activeTabId)?.cwd;
              void shellTransport.run("git diff", cwd);
            },
          },
        ],
      },
      {
        label: t("codexpane.toolsGroupLocate"),
        tone: "muted",
        items: [
          {
            label: t("codexpane.toolsOpenFolder"),
            glyph: "▤",
            // 项目根目录在资源管理器中打开(cwd 为目录 → explorer 直接打开)。
            onClick: () => {
              const cwd = sessions.find((s) => s.id === activeTabId)?.cwd;
              if (cwd) void invoke("reveal_in_folder", { path: cwd }).catch(() => {});
            },
          },
        ],
      },
    ],
    [t, openMcpDialog, openPluginsDialog, paneWide, showToolPanel, openCodexHomeFile, activeTabId, sessions],
  );

  /** @ 文件引用:选中文件 -> 替换 @token 为 `@<path> `。 */
  const applyAtFile = useCallback(
    (file: { path: string; name: string }) => {
      const ta = inputRef.current;
      const atPos = atPositionRef.current >= 0 ? atPositionRef.current : (ta?.selectionStart ?? input.length);
      const before = input.slice(0, atPos);
      const after = input.slice(ta?.selectionEnd ?? atPos);
      const sep = before && !/\s$/.test(before) ? " " : "";
      const next = `${before}${sep}@${file.path} ${after}`;
      setInput(next);
      setAtOpen(false);
      atPositionRef.current = -1;
      requestAnimationFrame(() => {
        ta?.focus();
        const pos = `${before}${sep}@${file.path} `.length;
        ta?.setSelectionRange(pos, pos);
      });
    },
    [input],
  );

  const busy = state?.status === "running";

  // 「思考中」判定:busy 且本轮尚无可见文本/工具内容(codex item 粒度)。空思考块已不
  // 建(2026-11-05),纯思考期改由 reasoningStartedAt 计时条目(进行中的 reasoning)判定。
  const thinkingNow = useMemo(() => {
    if (!busy || !state) return false;
    if (state.reasoningStartedAt && state.reasoningStartedAt.size > 0) return true;
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const m = state.messages[i];
      if (m.role === "assistant") {
        if (m.blocks.some((b) => (b.type === "text" && b.text.length > 0) || b.type === "tool_use")) {
          return false;
        }
        return true;
      }
    }
    return true;
  }, [busy, state]);

  // 「执行中」上下文:busy 且思考结束后,取最近 assistant 消息里最后一个仍
  // pending/running 的 tool_use,驱动输入框上方指示行「正在执行 X…」(与 ClaudePane 对等;
  // 此前该阶段无任何指示,长命令运行中用户无从察觉)。无则兜底通用「运行中」。
  const runningTool = useMemo(() => {
    if (!busy || thinkingNow || !state) return null;
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const m = state.messages[i];
      if (m.role !== "assistant") continue;
      for (let j = m.blocks.length - 1; j >= 0; j--) {
        const b = m.blocks[j];
        if (b.type === "tool_use" && (b.status === "pending" || b.status === "running")) {
          return `${b.name}${b.inputBrief ? ` ${b.inputBrief}` : ""}`.slice(0, 60);
        }
      }
      return null;
    }
    return null;
  }, [busy, thinkingNow, state]);

  // ↑/↓ 浏览输入历史。与 ClaudePane 同实现。
  const navigateHistory = useCallback(
    (dir: 1 | -1) => {
      if (history.length === 0) return;
      setHistoryIndex((idx) => {
        let next = idx;
        if (dir === -1) {
          if (next === -1) {
            draftRef.current = inputRef.current?.value ?? input;
            next = history.length - 1;
          } else {
            next = Math.max(0, next - 1);
          }
        } else {
          if (next === -1) return -1;
          next += 1;
          if (next >= history.length) next = -1;
        }
        setInput(next === -1 ? draftRef.current : history[next]);
        requestAnimationFrame(() => {
          const ta = inputRef.current;
          if (!ta) return;
          const len = ta.value.length;
          ta.setSelectionRange(len, len);
        });
        return next;
      });
    },
    [history, input],
  );

  // `!` 命令执行中(提前派生防 TDZ)。
  const shellRunning = shellState?.running ?? false;

  const handleSend = useCallback(async () => {
    const text = input.trim();
    // 空文本 + 无附件 = 无事可发;纯附件(零文字)允许发送(图片走 localImage)。
    const outgoing = attach.attachments.length ? attach.attachments : undefined;
    if (!text && !outgoing) return;
    setHistory((h) => {
      const filtered = h.filter((x) => x !== text);
      const next = [...filtered, text];
      const trimmed = next.length > 100 ? next.slice(next.length - 100) : next;
      const sk = historyStorageKeyRef.current;
      if (sk) {
        try { localStorage.setItem(sk, JSON.stringify(trimmed)); } catch { /* ignore */ }
      }
      return trimmed;
    });
    setHistoryIndex(-1);
    const transport = getCodexTransportRef.current(activeTabId);
    // `!` 命令:内联执行 PowerShell(不走 codex 进程)。同 ClaudePane。
    if (text.startsWith("!")) {
      if (shellRunning) return;
      const cmd = text.slice(1).trim();
      setInput("");
      if (cmd) {
        const shellTransport = getShellRunTransportRef.current(activeTabId);
        const cwd = sessions.find((s) => s.id === activeTabId)?.cwd;
        void shellTransport.run(cmd, cwd);
      }
      return;
    }
    if (text.startsWith("/")) {
      const parsed = parseSlashInput(text);
      const def = parsed ? slashCommands.find((c) => c.name === parsed.token) : undefined;
      if (def && parsed) {
        setInput("");
        setCmdOpen(false);
        await def.run(parsed.arg);
        return;
      }
    }
    // /new:开新会话(清 state + 下轮不带 resume)。
    if (text === "/new" || text === "/clear") {
      setInput("");
      transport.newSession();
      return;
    }
    // /exit:关闭 tab。
    if (text === "/exit") {
      setInput("");
      onCloseTab?.(paneId, activeTabId);
      return;
    }
    // busy 时先中断当前轮(后端 busy 会拒),下轮带 registry live id 续接(codex 记得上下文)。
    if (busy) {
      await transport.interrupt();
    }
    setInput("");
    // 附件随本轮发出即清(重试链不重放附件——CLI 收到即消费,重放会重复投图)。
    attach.clear();
    // 发送前立即贴底(与 ClaudePane 对齐):用户手动发消息后若已上滚看历史,强制滚到底
    // 看到自己的消息与回复,避免留在原视口(乐观插入 + transport.send 异步的时序抖动)。
    scrollToBottom();
    void transport.send(text, { attachments: outgoing });
  }, [activeTabId, input, busy, shellRunning, sessions, paneId, onCloseTab, scrollToBottom, slashCommands, attach]);

  // C6 重新发送:user 消息 ↻ 重跑同一轮。busy 时**先 await interrupt 再 send**(与 handleSend
  // 同语义:后端 busy 会拒新轮,不 await 会竞速丢消息);经 busyRef 读 busy(不进 deps——
  // resendText 作为 onResend 传 memo MessageRow,busy 每轮翻转两次身份会击穿全部消息行 memo)。
  // 不记输入历史(重发不是新输入),发送前贴底。
  const resendText = useCallback(
    async (text: string) => {
      if (!text.trim()) return;
      const transport = getCodexTransportRef.current(activeTabId);
      if (busyRef.current) await transport.interrupt();
      scrollToBottom();
      void transport.send(text);
    },
    [activeTabId, scrollToBottom],
  );

  const handleInterrupt = useCallback(() => {
    const transport = getCodexTransportRef.current(activeTabId);
    void transport.interrupt();
  }, [activeTabId]);

  const handleShellInterrupt = useCallback(() => {
    const transport = getShellRunTransportRef.current(activeTabId);
    void transport.interrupt();
  }, [activeTabId]);

  // 应用选中的 model:调 transport.setModel(--m 下轮 spawn 生效,无需重启/不打断当前轮)。
  // 同时更新组件层 contextWindow(catalog 项),ctx 显示跟随所选模型。
  const applyModel = useCallback(
    (slug: string) => {
      const transport = getCodexTransportRef.current(activeTabId);
      setMenuMode(null);
      transport.setModel(slug);
      if (slug === "default") {
        setContextWindow(undefined);
        transport.setContextWindow(undefined);
      } else {
        const m = availableModels.find((x) => x.slug === slug);
        setContextWindow(m?.contextWindow);
        transport.setContextWindow(m?.contextWindow);
      }
    },
    [activeTabId, availableModels],
  );

  // 点供应商分组下的模型:**只切本 tab**(2026-11-12,与 claude 侧同口径):transport
  // .setCodexProvider 置 per-tab override(供应商经 -c 覆盖,模型走既有 per-turn 参数),
  // 下轮 send 生效、不打断当前轮、其余 tab 与全局零影响——故无需 interrupt/确认弹窗。
  const applyProviderModel = useCallback(
    (p: CodexProvider, slug: string) => {
      const transport = getCodexTransportRef.current(activeTabId);
      setMenuMode(null);
      transport.setCodexProvider(p.id, slug);
      const entry = p.models?.find((m) => m.id === slug);
      setContextWindow(entry?.contextWindow);
      transport.setContextWindow(entry?.contextWindow);
    },
    [activeTabId],
  );

  // 清 per-tab 供应商 override,回「跟随全局」:清 override + 模型回 config.toml 默认,
  // 下轮 send 生效(后端检测 Some→None 杀进程重拉)。
  const clearProviderOverride = useCallback(() => {
    const transport = getCodexTransportRef.current(activeTabId);
    setMenuMode(null);
    transport.clearCodexProvider();
    setContextWindow(undefined);
    transport.setContextWindow(undefined);
  }, [activeTabId]);

  /** 本 tab 的 per-tab 供应商 id(render 期同步读;切换后 transport emit 触发重渲染)。 */
  const tabCodexProviderId = getCodexTransport(activeTabId)?.getCodexProviderId() ?? null;
  /** 分组菜单勾选单一真源:override tab 用点选值(selectedModelAlias),否则 meta.model——
   *  双来源会让两个模型同时打勾(切完供应商 meta.model 尚未回填时)。 */
  const activeModelName = tabCodexProviderId
    ? (getCodexTransport(activeTabId)?.getSelectedModelAlias() ?? "")
    : (state?.meta?.model ?? "");

  // 应用选中的 reasoning effort(下轮 spawn 生效)。
  const applyReasoning = useCallback(
    (level: string) => {
      const transport = getCodexTransportRef.current(activeTabId);
      transport.setReasoning(level === "auto" ? undefined : level);
      setMenuMode(null);
    },
    [activeTabId],
  );

  const canSend = (!!input.trim() || attach.attachments.length > 0) && !codexMissing && !shellRunning;

  // -- sandbox 策略:状态栏显示 + 切换 + Shift+Tab 循环(替代 claude 的 permission mode) --
  const [sandbox, setSandboxState] = useState<string>(() => getCodexTransport(activeTabId).getSandbox());
  const [permission, setPermissionState] = useState<string>(() => getCodexTransport(activeTabId).getPermission());
  useEffect(() => {
    setSandboxState(getCodexTransport(activeTabId).getSandbox());
    setPermissionState(getCodexTransport(activeTabId).getPermission());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTabId]);
  const setSandboxMode = useCallback(
    (mode: string) => {
      const transport = getCodexTransportRef.current(activeTabId);
      transport.setSandbox(mode);
      // Codex `/permissions` 是 sandbox + 审批策略组合档;手动改 sandbox 时同步归档,
      // 避免 Permission 显示 Ask/Read 而实际 sandbox 已经变成另一个档位。
      const nextPermission =
        mode === "danger-full-access"
          ? "full-access"
          : mode === "read-only"
            ? "read-only"
            : permission === "approve-for-me"
              ? "approve-for-me"
              : "ask-for-approval";
      transport.setPermission(nextPermission);
      setSandboxState(mode);
      setPermissionState(nextPermission);
      setMenuMode(null);
    },
    [activeTabId, permission],
  );
  const cycleSandbox = useCallback(() => {
    const transport = getCodexTransportRef.current(activeTabId);
    const cur = transport.getSandbox();
    const idx = SANDBOX_MODES.findIndex((m) => m.id === cur);
    const next = SANDBOX_MODES[(idx + 1) % SANDBOX_MODES.length];
    setSandboxMode(next.id);
  }, [activeTabId, setSandboxMode]);
  const setPermissionMode = useCallback((mode: string) => {
    const profile = codexPermissionProfile(mode);
    const transport = getCodexTransportRef.current(activeTabId);
    transport.setPermission(profile.id);
    transport.setSandbox(profile.sandbox);
    setPermissionState(mode);
    setSandboxState(profile.sandbox);
    setMenuMode(null);
  }, [activeTabId]);
  const currentSandboxMeta = SANDBOX_MODES.find((m) => m.id === sandbox) ?? SANDBOX_MODES[1];
  const currentPermissionProfile = codexPermissionProfile(permission);

  // Codex exec --json 无法在执行前把审批请求交回 UI(实测 on-request 被强制为 never)。
  // on-request 策略改为轮末识别典型沙箱拒绝,并给用户一个明确的“提升并重试”决策点。
  useEffect(() => {
    if ((permission !== "ask-for-approval" && permission !== "read-only") || busy || !state) return;
    let prompt = "";
    let failed: Extract<CodexBlock, { type: "tool_use" }> | null = null;
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const message = state.messages[i];
      if (message.role === "user") {
        prompt = message.blocks.map((b) => (b.type === "text" ? b.text : "")).join("\n").trim();
        break;
      }
      if (message.role === "assistant" && !failed) {
        for (const block of message.blocks) {
          if (block.type === "tool_use" && block.status === "error" && block.result?.content) {
            failed = block;
            break;
          }
        }
      }
    }
    if (!failed?.result || !prompt) return;
    const output = failed.result.content;
    const denied = /sandbox|read-only|readonly|permission denied|access is denied|unauthorizedaccessexception|operation not permitted|blocked by sandbox|拒绝访问|访问被拒绝|没有权限/i.test(output);
    if (!denied || askedPermissionToolRef.current === failed.id) return;
    askedPermissionToolRef.current = failed.id;
    const input = failed.input as { command?: unknown } | undefined;
    setPermissionAsk({
      toolId: failed.id,
      command: typeof input?.command === "string" ? input.command : failed.inputBrief,
      output,
      prompt,
    });
  }, [permission, busy, state]);

  const allowPermissionRetry = useCallback(async () => {
    const ask = permissionAsk;
    if (!ask) return;
    setPermissionAsk(null);
    const transport = getCodexTransportRef.current(activeTabId);
    transport.setPermission("ask-for-approval");
    setPermissionState("ask-for-approval");
    transport.setSandbox("workspace-write");
    setSandboxState("workspace-write");
    scrollToBottom();
    await transport.send(`${ask.prompt}\\n\\n请继续,并以 workspace-write 沙箱重试刚才因权限失败的操作。`);
  }, [permissionAsk, activeTabId, scrollToBottom]);

  // -- 双击 Esc 中断(对齐 claude code/codex 交互) --
  const lastEscRef = useRef(0);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const handleInterruptRef = useRef(handleInterrupt);
  handleInterruptRef.current = handleInterrupt;
  // —— Ctrl+A 智能选框(pane focused 时)——
  // 选区锚点(最后点击处)落在消息流某个 <pre> 输出框内 → 只全选该框,配合 Ctrl+C 整块复制;
  // 否则放行系统默认(全选整条消息流)。输入框聚焦时让浏览器原生全选 textarea 文本。
  useEffect(() => {
    if (!focused) return;
    const handler = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "a" || e.altKey || e.shiftKey) return;
      const active = document.activeElement;
      if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) return;
      if (selectEnclosingPre(scrollRef.current)) e.preventDefault();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [focused]);

  // 双击 Esc 中断(上文 ref 声明区)。
  useEffect(() => {
    if (!focused) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const now = Date.now();
      if (now - lastEscRef.current < 400) {
        lastEscRef.current = 0;
        if (busyRef.current) {
          e.preventDefault();
          handleInterruptRef.current();
        }
      } else {
        lastEscRef.current = now;
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [focused]);

  // —— 审批坞卡全局快捷键 Ctrl+F1/F2(2026-11-06 用户要求,与 ClaudePane 同款)——
  // pane focused 时 window 域监听,焦点在哪都生效。codex 行只有两个:允许一次/拒绝
  // (无「总是允许」——app-server 协议无会话级批准支撑,见卡注释),故 F2=拒绝。
  // 无待审批时放行不拦截。
  const pendingApprovalRef = useRef(state?.pendingApproval);
  pendingApprovalRef.current = state?.pendingApproval;
  useEffect(() => {
    if (!focused) return;
    const handler = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return;
      const m = e.code.match(/^F([12])$/);
      if (!m) return;
      const pa = pendingApprovalRef.current;
      if (!pa) return;
      e.preventDefault();
      getCodexTransportRef.current(activeTabId).respondApproval(pa.key, m[1] === "1");
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [focused, activeTabId]);

  // -- 会话时长:首次消息记起点;显示走 ElapsedText 本地 tick(不每秒重渲染整个 pane) --
  const [sessionStart, setSessionStart] = useState<number | null>(null);
  useEffect(() => {
    if (sessionStart === null && state && state.messages.length > 0) {
      setSessionStart(Date.now());
    }
  }, [state, sessionStart]);

  // 本轮耗时:busy false->true 记 turnStart。ElapsedText 内部每秒自更新。
  const [turnStart, setTurnStart] = useState<number | null>(null);
  const prevBusyRef = useRef(false);
  useEffect(() => {
    if (busy && !prevBusyRef.current) setTurnStart(Date.now());
    else if (!busy) setTurnStart(null);
    prevBusyRef.current = busy;
  }, [busy]);

  // 会话累计 token(遍历 assistant usage 求和;turn_completed 回填,整轮近似)。
  // totalInputTokens:input 已含 cached 的语义下直接相加会双倍。
  const sessionTokens = useMemo(() => {
    if (!state) return { input: 0, output: 0 };
    let input = 0;
    let output = 0;
    for (const m of state.messages) {
      if (m.role === "assistant" && m.usage) {
        input += totalInputTokens(m.usage.input_tokens ?? 0, m.usage.cached_input_tokens ?? 0, m.usage.cache_write_input_tokens ?? 0);
        output += m.usage.output_tokens ?? 0;
      }
    }
    return { input, output };
  }, [state]);

  // 状态栏 model:meta.model(spawn -m 乐观 + hydrate 回填的 config 默认)。
  const model = state?.meta?.model;

  // 当前上下文用量:lastUsage/contextWindow(catalog 回填,无则不显 %)。
  // totalInputTokens 兼容语义:openai/responses 的 input_tokens 本就含 cached(子集关系),
  // 直接三项相加会双倍;公式自动判别取真实总量。
  // catalog 窗口是用户可编辑的权威值,不做实测抬升(与 ClaudePane 的 meta.contextWindow 同策略)。
  // lastUsage 只在轮末 turn.completed 回填,流式中保持上一轮真实值不抖。
  const contextInfo = useMemo(() => {
    const u = state?.lastUsage;
    const ctx = u ? totalInputTokens(u.input_tokens ?? 0, u.cached_input_tokens ?? 0, u.cache_write_input_tokens ?? 0) : 0;
    const window = contextWindow ?? state?.meta?.contextWindow;
    const pct = ctx > 0 && window ? Math.min(100, (ctx / window) * 100) : 0;
    return { window, ctx, pct };
  }, [state, contextWindow]);

  // 合并消息流(codex + `!` shell)缓存:避免每帧 render 重跑 O(n log n) 归并 + Date.parse。
  const mergedMessages = useMemo(
    () => mergeCodexAndShellMessages(state?.messages ?? [], shellState?.messages ?? []),
    [state?.messages, shellState?.messages],
  );

  // 「已处理」两层折叠(codex 版,与 ClaudePane 同构):work fold 把已结束轮的中间步骤
  // 折成答案气泡内的「已处理 Ns · 读取了…」摘要行,steps fold 把连续 quick 步骤归并。
  // 只对 codex 消息算(shell 不参与);live(流式中 / 审批挂起)不折叠——审批卡不能被折掉。
  const codexMsgsForFolds = useMemo(
    () => mergedMessages.filter((x): x is { kind: "codex"; msg: CodexMessage } => x.kind === "codex").map((x) => x.msg),
    [mergedMessages],
  );
  const codexFoldMsgs = useMemo(() => codexMsgsToFoldShape(codexMsgsForFolds), [codexMsgsForFolds]);
  const codexFoldLive = codexMsgsForFolds.some((m) => m.streaming) || !!state?.pendingApproval;
  const codexFoldMap = useMemo(
    () =>
      computeFolds(codexFoldMsgs, {
        live: codexFoldLive,
        commandAction: classifyCommand,
        quickStepOf: codexQuickStepOf,
        workedMsOf: codexWorkedMsOf,
        // codex 文件编辑走 shell 命令,无结构化 diff item,折叠行不显编辑段。
        editsOf: () => undefined,
      }),
    [codexFoldMsgs, codexFoldLive],
  );
  // merged 索引 → codex 消息下标(shell 行 null):渲染循环查表拿 fold 坐标系下的 ci。
  const codexIndexByMerged = useMemo(() => {
    const out: (number | null)[] = new Array(mergedMessages.length).fill(null);
    let ci = 0;
    for (let i = 0; i < mergedMessages.length; i++) {
      if (mergedMessages[i].kind === "codex") {
        out[i] = ci;
        ci++;
      }
    }
    return out;
  }, [mergedMessages]);
  // work fold 答案反查表(end+1 → fold):答案行不在 fold 段内,渲染循环靠它识别
  // 「本行是某轮的答案」→ 气泡内部第一个块渲染「已处理」摘要行。
  const codexWorkFoldByAnswer = useMemo(() => {
    const m = new Map<number, StepFold>();
    for (const f of codexFoldMap.workFolds) m.set(f.end + 1, f);
    return m;
  }, [codexFoldMap]);
  // 折叠行 open 状态(受控,localStorage per tab;与 claude 的 mx.foldOpen.<tabId> 分命名空间)。
  // key `${kind}:${start}:${end}`(start/end 是 codex 消息下标,轮次推进旧 key 不变)。
  const [codexOpenFolds, setCodexOpenFolds] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem(`mx.foldOpen.codex.${activeTabId}`);
      return raw ? new Set(JSON.parse(raw) as string[]) : new Set<string>();
    } catch {
      return new Set<string>();
    }
  });
  // 切 tab 重读(openFolds 按 tab 隔离;pane 实例复用时不重读会串 tab)。
  useEffect(() => {
    try {
      const raw = localStorage.getItem(`mx.foldOpen.codex.${activeTabId}`);
      setCodexOpenFolds(raw ? new Set(JSON.parse(raw) as string[]) : new Set<string>());
    } catch {
      setCodexOpenFolds(new Set<string>());
    }
  }, [activeTabId]);
  const toggleCodexFold = useCallback(
    (key: string) => {
      setCodexOpenFolds((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        try {
          localStorage.setItem(`mx.foldOpen.codex.${activeTabId}`, JSON.stringify([...next]));
        } catch {
          /* localStorage 不可用 — 静默 */
        }
        return next;
      });
    },
    [activeTabId],
  );
  const toggleCodexWorkFold = useCallback(
    (f: StepFold) => toggleCodexFold(`work:${f.start}:${f.end}`),
    [toggleCodexFold],
  );

  // 消息流窗口化(内存优化):只挂最近一批消息的 DOM,顶部哨兵上滚自动展开更早一批。
  const { offset: msgOffset, sentinel: msgSentinel } = useMessageWindow(mergedMessages.length, scrollRef, activeTabId);
  const visibleMessages = msgOffset > 0 ? mergedMessages.slice(msgOffset) : mergedMessages;
  const currentPrompt = useMemo(() => {
    for (let i = mergedMessages.length - 1; i >= 0; i--) {
      const item = mergedMessages[i];
      if (item?.kind !== "codex" || item.msg.role !== "user") continue;
      const text = item.msg.blocks
        .map((block) => (block.type === "text" ? block.text.trim() : ""))
        .filter(Boolean)
        .join("\n");
      if (text) return { id: item.msg.id, text };
    }
    return null;
  }, [mergedMessages]);
  const currentPromptStick = useCurrentPromptStick({
    promptId: currentPrompt?.id,
    scrollRef,
    revision: `${mergedMessages.length}:${msgOffset}`,
  });

  // 当前可选 reasoning 档位:catalog 中当前 model 项的 supported_reasoning_levels,兜底预置。
  const reasoningLevels = useMemo(() => {
    const alias = getCodexTransportRef.current(activeTabId)?.getSelectedModelAlias();
    const m = availableModels.find((x) => x.slug === (alias ?? model));
    return m && m.reasoningLevels.length > 0 ? m.reasoningLevels : FALLBACK_REASONING_LEVELS;
  }, [availableModels, model, activeTabId]);

  // 完成通知:busy true->false 且窗口未聚焦时桌面通知。
  const prevNotifBusyRef = useRef(false);
  useEffect(() => {
    const justFinished = prevNotifBusyRef.current && !busy;
    prevNotifBusyRef.current = busy;
    if (!justFinished) return;
    if (typeof Notification === "undefined" || document.hasFocus()) return;
    try {
      if (Notification.permission === "granted") {
        new Notification(t("codexpane.notifTitle"), { body: t("codexpane.notifBody") });
      } else if (Notification.permission !== "denied") {
        void Notification.requestPermission();
      }
    } catch {
      /* 通知不可用,忽略 */
    }
  }, [busy, t]);

  // 不支持的 slash 命令提示,3s 自动消失。
  useEffect(() => {
    if (!unsupportedMsg) return;
    const id = window.setTimeout(() => setUnsupportedMsg(null), 3000);
    return () => window.clearTimeout(id);
  }, [unsupportedMsg]);

  return (
    <article
      ref={paneBoxRef}
      className={`grid h-full min-h-0 min-w-0 grid-rows-[length:var(--mx-paneheader-h)_1fr] overflow-hidden bg-[var(--mx-editor-bg)] ${attach.dragOver ? "outline-2 outline-[var(--mx-accent)] outline-offset-[-2px]" : ""} ${className ?? ""}`}
      onMouseDown={() => onFocusPane?.(paneId)}
    >
      {/* header:tab 条 + 右侧按钮组。 */}
      <header className="flex min-w-0 shrink-0 items-center justify-between gap-2 px-2 text-xs transition-colors bg-[var(--mx-tabbar-bg)]">
        <Tabs value={activeTabId} onValueChange={(id) => onSetActiveTab?.(paneId, id)}>
          <TabsList className="mx-tabs-list flex min-w-0 items-center gap-0 overflow-x-auto [&::-webkit-scrollbar]:hidden">
            {sessions.map((s) => {
              const isActive = s.id === activeTabId;
              return (
                <CodexTabChip
                  key={s.id}
                  session={s}
                  isActive={isActive}
                  showClose={sessions.length > 1 && !!onCloseTab}
                  paneId={paneId}
                  getCodexTransport={getCodexTransportStable}
                  shellRunning={isActive && shellRunning}
                  onCloseTab={onCloseTabStable}
                />
              );
            })}
          </TabsList>
        </Tabs>
        <div className="flex shrink-0 items-center gap-1 text-[var(--mx-muted)]">
          {/* ⋯ 工具菜单:mcp/plugins 等资源查看 + 会话动作(模型/推理/恢复等,承接原 / 面板入口)。 */}
          <PaneToolsMenu groups={toolsMenuGroups} tooltip={t("codexpane.toolsTooltip")} />
          {/* ◱ 展开/还原所在分屏比例(主体 pane 占大头;单 pane 项目 AppShell no-op)。
              展开态图标/文案切换(◱ 展开 / ◫ 还原),状态真身在 AppShell 展开记忆。 */}
          {onToggleExpand && <PaneExpandButton expanded={expanded} onToggle={onToggleExpand} t={t} />}
          {/* 重置当前会话:清屏 + resume 当前 thread id(下次 send 续接同 thread)。 */}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className="text-[14px] text-[var(--mx-muted)] hover:bg-[var(--mx-border)] hover:text-[var(--mx-text)]"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={() => {
                  getCodexTransportRef.current(activeTabId)?.resetSession();
                }}
              >
                ↺
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t("session.resetSession")}</TooltipContent>
          </Tooltip>
          {onResumeSession && (
            <Popover open={resumeOpen} onOpenChange={setResumeOpen}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <PopoverTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="text-[14px] text-[var(--mx-muted)] hover:bg-[var(--mx-border)] hover:text-[var(--mx-text)]"
                      onMouseDown={(e) => e.stopPropagation()}
                    >
                      ↻
                    </Button>
                  </PopoverTrigger>
                </TooltipTrigger>
                <TooltipContent>{t("session.resumeById")}</TooltipContent>
              </Tooltip>
              <PopoverContent className="w-72 p-2" align="end">
                <div className="flex flex-col gap-2">
                  <QuickResumeLast
                    loading={lastLoading}
                    item={lastSession}
                    locale={i18n.language}
                    onPick={(sid) => {
                      onResumeSession?.(sid);
                      setResumeOpen(false);
                    }}
                  />
                  <div className="border-t border-[var(--mx-border)]" />
                  <input
                    autoFocus
                    value={resumeInput}
                    onChange={(e) => setResumeInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && resumeInput.trim()) {
                        onResumeSession(resumeInput.trim());
                        setResumeOpen(false);
                        setResumeInput("");
                      }
                    }}
                    placeholder={t("session.resumeSessionIdPlaceholder")}
                    className="rounded border border-[var(--mx-border-strong)] bg-[var(--mx-editor-bg)] px-2 py-1 text-xs text-[var(--mx-text)] outline-none focus:border-[var(--mx-accent)]"
                  />
                  <Button
                    size="sm"
                    onClick={() => {
                      if (resumeInput.trim()) {
                        onResumeSession(resumeInput.trim());
                        setResumeOpen(false);
                        setResumeInput("");
                      }
                    }}
                  >
                    {t("session.resumeById")}
                  </Button>
                </div>
              </PopoverContent>
            </Popover>
          )}
          {onAddTab && (
            <Popover open={menuMode === "tab"} onOpenChange={(o) => setMenuMode(o ? "tab" : null)}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <PopoverTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="text-[14px] text-[var(--mx-muted)] hover:bg-[var(--mx-border)] hover:text-[var(--mx-text)]"
                      onMouseDown={(e) => e.stopPropagation()}
                    >
                      +
                    </Button>
                  </PopoverTrigger>
                </TooltipTrigger>
                <TooltipContent>{t("shell.tab.new")}</TooltipContent>
              </Tooltip>
              {menuMode === "tab" && (
                <ShellMenu
                  onSelect={(kind) => {
                    setMenuMode(null);
                    onAddTab(paneId, kind);
                  }}
                />
              )}
            </Popover>
          )}
          {onSplitPane && (
            <SplitPaneButtons onSplit={(kind, direction) => onSplitPane(paneId, kind, direction)} />
          )}
          {onClosePane && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-[13px] text-[var(--mx-muted)] hover:bg-[var(--mx-danger-bg)] hover:text-[var(--mx-danger-bright)]"
                  onMouseDown={(e) => {
                    e.stopPropagation();
                    onClosePane(paneId);
                  }}
                >
                  ×
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t("shell.pane.close")}</TooltipContent>
            </Tooltip>
          )}
        </div>
      </header>

      {/* 主体行:对话区(flex-1:消息流 + 输入区)+ 宽 pane 工具侧栏(MCP/Plugins 常驻)。
          relative 供缩小态悬浮小竖条定位。 */}
      <div className="relative flex min-h-0 min-w-0 flex-1">
      <div className="relative grid min-h-0 min-w-0 flex-1 grid-rows-[1fr_auto]">
        <div ref={scrollRef} onScroll={handleScroll} className="mx-scroll-pretty relative min-h-0 overflow-x-hidden overflow-y-auto px-4 py-4" style={{ fontSize }}>
          {state && (state.messages.length > 0 || (shellState?.messages.length ?? 0) > 0) ? (
            /* 会话 cwd 注入:消息流深处 MdPreview/thinking 的本机路径候选按 cwd 解析(文件链接)。 */
            <SessionCwdContext.Provider value={historyKey ?? ""}>
            <div ref={contentRef} className="mx-auto w-full max-w-[54.25rem] space-y-1">
              {/* C5 会话头:会话开端信息(品牌块 + 模型 + session 尾部 + 窗口),让会话有"开端感"。
                  本分支已在 hasMessages 守卫内(mergedMessages 必非空),只需 meta 有模型/会话 id 其一。
                  窗口截断(msgOffset>0)时隐藏——它之上还有更早消息,不是"开端"。 */}
              {msgOffset === 0 && state?.meta && (state.meta.model || state.meta.sessionId) && (
                <SessionHeader
                  brandLetter="X"
                  brandClass="bg-[var(--mx-accent)] text-[var(--mx-accent-contrast)]"
                  name="Codex"
                  model={state.meta.model}
                  sessionId={state.meta.sessionId}
                  contextWindow={state.meta.contextWindow}
                />
              )}
              {msgSentinel}
              {visibleMessages.map((item, i) => {
                // 相邻消息间隔超阈值(30 分钟)插时间分隔线:长会话的时间断层一眼可辨。
                // timestamp 可空且串/数字并存(claude/codex ISO 串,`!` shell 消息 epoch ms),空值不参与比较。
                const ts = item.msg.timestamp;
                const prevTs = i > 0 ? visibleMessages[i - 1].msg.timestamp : null;
                const gapTs =
                  ts != null && prevTs != null && messageTimeMs(ts) - messageTimeMs(prevTs) > MESSAGE_GAP_MS ? ts : null;
                // 「已处理」折叠渲染(与 ClaudePane 同构):
                //  ① work fold 段内行一律不在消息流渲染(折叠/展开都由答案气泡内部承载);
                //  ② steps fold 段首 → 折叠行,未展开时段内其余行隐藏;
                //  ③ 答案行(workFoldByAnswer 反查)→ 气泡内渲染「已处理」摘要行,就地展开。
                const gi = i + msgOffset;
                const ci = codexIndexByMerged[gi] ?? -1;
                const foldRow = ci >= 0 ? codexFoldMap.rows[ci] ?? null : null;
                const workFold = foldRow?.work ?? null;
                const stepsFold = foldRow?.steps ?? null;
                const isStepsStart = stepsFold != null && stepsFold.start === ci;
                const answerWorkFold = ci >= 0 ? codexWorkFoldByAnswer.get(ci) ?? null : null;
                if (workFold != null) return null;
                const stepsOpen = stepsFold != null && codexOpenFolds.has(`steps:${stepsFold.start}:${stepsFold.end}`);
                if (stepsFold != null && !isStepsStart && !stepsOpen) return null;
                if (item.kind === "codex" && isStepsStart && stepsFold) {
                  return (
                    <Fragment key={item.msg.id}>
                      {gapTs != null && <TimeGapDivider timestamp={gapTs} />}
                      <div className="mx-chat-row">
                        <StepFoldRow
                          fold={stepsFold}
                          messages={codexFoldMsgs}
                          classifyTool={codexClassifyTool}
                          t={t}
                          open={stepsOpen}
                          onToggle={() => toggleCodexFold(`steps:${stepsFold.start}:${stepsFold.end}`)}
                        />
                      </div>
                    </Fragment>
                  );
                }
                return (
                  <Fragment key={item.kind === "shell" ? `shell-${item.msg.id}` : item.msg.id}>
                    {gapTs != null && <TimeGapDivider timestamp={gapTs} />}
                    {item.kind === "shell" ? (
                      <div className="mx-chat-row">
                        <ShellRow message={item.msg} t={t} onInterrupt={handleShellInterrupt} />
                      </div>
                    ) : (
                      <div
                        className="mx-chat-row"
                        ref={item.msg.id === currentPrompt?.id ? currentPromptStick.promptRef : undefined}
                      >
                        <MessageRow
                          message={item.msg}
                          t={t}
                          onResend={resendText}
                          workFold={answerWorkFold ?? undefined}
                          workFoldOpen={answerWorkFold != null && codexOpenFolds.has(`work:${answerWorkFold.start}:${answerWorkFold.end}`)}
                          onToggleWorkFold={toggleCodexWorkFold}
                          foldMessages={codexMsgsForFolds}
                          foldMsgsShape={codexFoldMsgs}
                          foldRows={codexFoldMap.rows}
                          openFoldKeys={codexOpenFolds}
                          toggleFoldByKey={toggleCodexFold}
                        />
                      </div>
                    )}
                  </Fragment>
                );
              })}
            </div>
            </SessionCwdContext.Provider>
          ) : (
            // 品牌化空状态(会话未开始):大品牌块 + 名称 + (已知时)模型 + 引导文案,
            // 替代原先一行灰字——AI 主体叙事从空状态开始;probe/加载中保持轻量占位。
            <div className="grid h-full place-items-center">
              {state ? (
                <div className="flex flex-col items-center gap-2.5 py-10">
                  <span aria-hidden className="grid h-10 w-10 place-items-center rounded-full bg-[var(--mx-accent)] text-sm font-extrabold text-[var(--mx-accent-contrast)] shadow-lg">
                    X
                  </span>
                  <span className="text-xs text-[var(--mx-muted)]">
                    Codex{state.meta?.model ? <span className="font-mono"> · {state.meta.model}</span> : null}
                  </span>
                  <span className="text-xs text-[var(--mx-faint)]">{t("codexpane.empty")}</span>
                </div>
              ) : probeDone ? (
                <div className="text-xs text-[var(--mx-faint)]">{t("codexpane.loading")}</div>
              ) : (
                <div className="text-xs text-[var(--mx-faint)]">…</div>
              )}
            </div>
          )}
          {showScrollBottom && (
            <button
              type="button"
              aria-label={t("codexpane.scrollToBottom")}
              onClick={scrollToBottom}
              onMouseDown={(e) => e.stopPropagation()}
              className="sticky bottom-2 left-full z-10 -ml-9 grid h-8 w-8 -translate-x-2 place-items-center rounded-full border border-[var(--mx-border-strong)] bg-[var(--mx-card-bg)]/95 text-[var(--mx-muted)] shadow-lg transition-colors hover:bg-[var(--mx-accent-soft)] hover:text-[var(--mx-accent)]"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M12 5v14M19 12l-7 7-7-7" />
              </svg>
            </button>
          )}
        </div>

        {showPromptBanner && currentPrompt && currentPromptStick.detached && (
          <CurrentPromptBanner
            text={currentPrompt.text}
            expanded={currentPromptStick.expanded}
            onToggle={() => currentPromptStick.setExpanded((v) => !v)}
          />
        )}

        {/* 底部浮动输入区:状态行 + textarea + 发送/中断按钮。 */}
        <div className="shrink-0 px-4 pb-3 pt-1">
          <div className="mx-auto w-full max-w-[54.25rem]">
            {/* 会话状态指示行:思考中 > 执行中(带当前 running 工具名)。
                busy 全程可见 -- 与 ClaudePane 对等,长命令运行中用户也能察觉会话仍在进行。
                文字一律 muted(高饱和品牌色整行显示:深主题刺眼/亮主题对比不足看不清),
                色彩语义由 ThinkingDots 呼吸点承载。 */}
            {/* 驿站循环 chip:该 tab 被驿站定时投递(2026-11-13),pane 内一键关循环;
                TTL 熄灭见 domain/conductor.ts useConductorRepeatBadge。 */}
            {cliUpdate.info && (
              /* CLI 新版本提示:只提示不代跑(升级命令人在终端敲);按版本忽略,升级后新版本号自然重现。 */
              <div className="mb-1.5 flex items-center gap-2 px-1 text-[#3b82f6]" style={{ fontSize: statusFontPx }}>
                <span>
                  {t("codexpane.cliUpdate", {
                    latest: cliUpdate.info.latest,
                    current: cliUpdate.info.current,
                    cmd: "npm i -g @openai/codex",
                  })}
                </span>
                <button
                  type="button"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={cliUpdate.dismiss}
                  className="rounded bg-[var(--mx-border)] px-1.5 py-0.5 text-[10px] transition-colors hover:bg-[var(--mx-hover-bg)]"
                >
                  {t("codexpane.cliUpdateDismiss")}
                </button>
              </div>
            )}
            {repeatBadge.active && (
              <div className="mb-1.5 flex items-center gap-2 px-1 text-[#fbbf24]" style={{ fontSize: statusFontPx }}>
                <span aria-hidden className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#fbbf24]" />
                <span>{t("codexpane.repeatLoopActive")}</span>
                <button
                  type="button"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={repeatBadge.stop}
                  className="rounded bg-[var(--mx-border)] px-1.5 py-0.5 text-[10px] transition-colors hover:bg-[var(--mx-hover-bg)]"
                >
                  {t("codexpane.repeatLoopStop")}
                </button>
              </div>
            )}
            {/* 孵化排队徽标兜底落点(2026-11-26 位置优化):非 busy 且无状态行可挂时,右对齐
                小 pill(排队条目此态罕见——空闲即补投,仅投递失败回滚等窗口)。 */}
            {!busy && incubator.items.length > 0 && (
              <div className="mb-1.5 flex justify-end">
                <IncubatorBadge items={incubator.items} cancel={incubator.cancel} t={t} align="end" />
              </div>
            )}
            {busy && (
              <div
                className="mb-1.5 flex items-center gap-2 px-1 text-[var(--mx-muted)]"
                style={{ fontSize: statusFontPx }}
              >
                <ThinkingDots />
                <span>
                  {thinkingNow
                    ? t("codexpane.thinking")
                    : runningTool
                      ? t("codexpane.runningTool", { tool: runningTool })
                      : t("codexpane.toolRunning")}
                </span>
                <span className="tabular-nums text-[var(--mx-faint)]">
                  <ElapsedText start={turnStart} prefix="⏱ " />
                </span>
                {/* 孵化排队徽标(2026-11-26 位置优化):执行/思考状态行右侧小 pill,点开列表
                    逐条取消——取代原全宽独立提示行。 */}
                <IncubatorBadge items={incubator.items} cancel={incubator.cancel} t={t} align="end" />
              </div>
            )}
            {/* app-server 实时审批坞卡(2026-11-04 从弹窗改为输入框上方,对齐 claude
                InteractivePanel 形态:行即动作——允许一次/拒绝)。探针实测 0.166:
                acceptForSession 该路径不消费、acceptWithExecpolicyAmendment 只免问
                token 级完全相同的命令(换文件名即不匹配)——「本会话允许」没有协议
                支撑,不放假按钮;真机制是权限档切「自动批准」(卡下提示一键切换)。
                request.params 按已知方法(command/reason)择要渲染,未知形态 JSON 折叠。 */}
            {state?.pendingApproval && (() => {
              const pa = state.pendingApproval;
              const p = pa.params as { command?: string; reason?: string } | null | undefined;
              const cmd = typeof p?.command === "string" ? p.command : "";
              const reason = typeof p?.reason === "string" ? p.reason : "";
              const title = cmd
                ? cmd.split("\n")[0].slice(0, 120)
                : reason || pa.method || t("codexpane.approvalTitle");
              // 指挥台代批判定级(与 ClaudePane 同款;codex 侧 requestId = 审批 key):
              // deny 红边+高危条,confirm 琥珀条,auto 蓝条活秒倒计时(宽限代批)。
              // i18n 复用 claudepane.* key(文案本身不含 claude 字样,双端同口径)。
              const verdict = conductorVerdicts.get(pa.key);
              const danger = verdict?.level === "deny";
              const approvalRequest: InteractiveRequest = {
                kind: "approval",
                id: pa.key,
                title,
                steps: [{
                  prompt: "",
                  detail: (
                    <>
                      {cmd && (
                        <pre className="mx-scroll-pretty max-h-28 overflow-auto whitespace-pre-wrap break-all rounded border border-[var(--mx-border)] bg-[var(--mx-surface-2)] p-2 font-mono text-[10px] text-[var(--mx-text)]">{cmd}</pre>
                      )}
                      {reason && <div className="text-[10px] text-[var(--mx-faint)]">{reason}</div>}
                      {!cmd && pa.params != null && (
                        <pre className="mx-scroll-pretty max-h-28 overflow-auto whitespace-pre-wrap break-all rounded border border-[var(--mx-border)] bg-[var(--mx-surface-2)] p-2 font-mono text-[10px] text-[var(--mx-text)]">{JSON.stringify(pa.params, null, 2)}</pre>
                      )}
                    </>
                  ),
                  rows: [
                    { label: t("interactive.allowOnce") },
                    { label: "__deny__" },
                  ],
                }],
              };
              return (
                <div
                  className={`mx-dock-in mb-1.5 rounded-[var(--mx-radius)] ${
                    danger ? "border border-[#ef444466]" : ""
                  }`}
                >
                  {verdict && verdict.level !== "auto" && (
                    <div
                      className={`mx-chip mb-1 px-2 py-1 text-[11px] ${
                        danger
                          ? "bg-[#ef44441a] text-[#ef4444]"
                          : "bg-[#f59e0b1a] text-[#f59e0b]"
                      }`}
                    >
                      {danger ? t("claudepane.conductorDanger") : t("claudepane.conductorConfirm")}
                      {verdict.reason ? ` · ${verdict.reason}` : ""}
                    </div>
                  )}
                  {verdict?.level === "auto" && (
                    /* 宽限倒计时(活秒递减,与 ClaudePane 同款):receivedAt + delayMs 算
                        剩余,hook 500ms 心跳驱动重渲染实时走;到点后端已放行(app-server
                        回 accept),短暂显示「已自动批准」等卡被流冲走。 */
                    (() => {
                      const remainMs = verdict.receivedAt + (verdict.delayMs ?? 5_000) - Date.now();
                      return (
                        <div className="mx-chip mb-1 px-2 py-1 text-[11px] bg-[#3b82f61a] text-[#3b82f6] tabular-nums">
                          {remainMs > 0
                            ? t("claudepane.conductorAuto", { s: Math.ceil(remainMs / 1000) })
                            : t("claudepane.conductorAutoDone")}
                        </div>
                      );
                    })()
                  )}
                  <InteractivePanel
                    request={approvalRequest}
                    t={t}
                    noAutoFocus
                    onAnswer={(ans) => {
                      if (ans.kind !== "approval") return;
                      // 人手动接管:撤销指挥台 auto 宽限代批(fire-and-forget,
                      // confirm/deny 不在 auto_pending,调用无害返回 false)。
                      if (verdict) {
                        void invoke("conductor_auto_approve_cancel", { requestId: pa.key }).catch(() => {});
                      }
                      const transport = getCodexTransportRef.current(activeTabId);
                      void transport.respondApproval(pa.key, ans.decision !== "deny");
                    }}
                  />
                  <div className="mt-1 flex items-center gap-1 px-1 text-[10px] text-[var(--mx-faint)]">
                    <span>{t("codexpane.approvalAutoHint")}</span>
                    <button
                      type="button"
                      className="text-[var(--mx-accent-bright)] hover:underline"
                      onClick={() => setPermissionMode("approve-for-me")}
                    >
                      {t("codexpane.permissionAutoShort")}
                    </button>
                  </div>
                </div>
              );
            })()}
            {/* 宽限代批落定留痕(与 ClaudePane 同款):到点自动放行的审批挂淡绿幽灵行
                (后端 conductor-auto-approved 驱动,tabId 过滤与 provider 无关),卡消失
                后仍能看到批了什么,60s 淡出、上限 5 条。 */}
            {conductorAutoGhosts.length > 0 && (
              <div className="mb-1.5 flex flex-col gap-1">
                {conductorAutoGhosts.map((g) => (
                  <div
                    key={g.requestId}
                    className="mx-chip mx-dock-in flex items-center gap-1.5 border border-[#22c55e2e] bg-[#22c55e0d] px-2 py-1 text-[11px] text-[var(--mx-muted)]"
                    title={g.summary}
                  >
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="#22c55e" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden className="shrink-0">
                      <path d="M20 6 9 17l-5-5" />
                    </svg>
                    <span className="shrink-0">{t("claudepane.conductorAutoDone")}</span>
                    <span className="shrink-0 font-medium text-[var(--mx-text)]">{g.toolName}</span>
                    {g.summary && <span className="min-w-0 flex-1 truncate">{g.summary}</span>}
                  </div>
                ))}
              </div>
            )}
            {codexMissing ? (
              /* 未安装提示卡片。 */
              <div className="mx-chip flex flex-col gap-2 border border-[var(--mx-danger-border)] bg-[var(--mx-danger-bg)] px-3 py-3 text-[11px] text-[var(--mx-text)]">
                <div className="flex items-center gap-2 font-[600] text-[var(--mx-danger-bright)]">
                  <IconWarn />
                  {t("codexpane.notInstalled")}
                </div>
                <code className="mx-scroll-pretty rounded bg-[var(--mx-bg)] px-2 py-1 font-mono text-[10px] text-[var(--mx-muted)]">
                  {t("codexpane.installCmd")}
                </code>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="self-start text-[10px] text-[var(--mx-muted)] hover:text-[var(--mx-text)]"
                  onClick={() => {
                    setCodexMissing(false);
                    setProbeDone(false);
                    invoke<Record<string, boolean>>("check_commands_installed", { commands: ["codex"] })
                      .then((r) => {
                        setCodexMissing(!r["codex"]);
                        setProbeDone(true);
                      })
                      .catch(() => setProbeDone(true));
                  }}
                >
                  {t("codexpane.retry")}
                </Button>
              </div>
            ) : (
              <Popover open={(atOpen && atMatches.length > 0) || (cmdOpen && cmdMatches.length > 0)}>
                <PopoverAnchor asChild>
                  <div className="mx-chip flex flex-col rounded-[var(--mx-radius-lg)] border border-[var(--mx-border)] bg-[var(--mx-card-bg)] px-3 py-2 shadow-lg focus-within:border-[var(--mx-accent)]">
                    {/* 附件条(2026-11-26):图片缩略图(asset 协议)/非图片文件名 chip,× 移除;
                        随消息发送后整条消失。 */}
                    {attach.attachments.length > 0 && (
                      <div className="mb-1.5 flex flex-wrap gap-1.5 border-b border-[var(--mx-border)] pb-1.5">
                        {attach.attachments.map((a) => {
                          const thumb = attachmentThumbUrl(a);
                          return (
                            <div
                              key={a.path}
                              className="group/att relative flex items-center gap-1.5 rounded border border-[var(--mx-border)] bg-[var(--mx-surface)] px-1.5 py-1"
                              title={a.path}
                            >
                              {thumb ? (
                                <img
                                  src={thumb}
                                  alt={a.name}
                                  className="h-10 w-10 shrink-0 rounded object-cover"
                                  draggable={false}
                                />
                              ) : (
                                <span className="grid h-6 w-6 shrink-0 place-items-center text-[var(--mx-faint)]" aria-hidden>
                                  <IconFile />
                                </span>
                              )}
                              {thumb ? null : (
                                <span className="max-w-[120px] truncate text-[11px] text-[var(--mx-text)]">{a.name}</span>
                              )}
                              <button
                                type="button"
                                aria-label={t("codexpane.attachRemove")}
                                onMouseDown={(e) => e.stopPropagation()}
                                onClick={() => attach.remove(a.path)}
                                className="grid h-4 w-4 shrink-0 place-items-center rounded-full bg-[var(--mx-border)] text-[10px] leading-none text-[var(--mx-text)] transition-colors hover:bg-[var(--mx-danger-bg)] hover:text-[var(--mx-danger)]"
                              >
                                ✕
                              </button>
                            </div>
                          );
                        })}
                        <span className="self-center text-[10px] text-[var(--mx-faint)]">{attach.attachments.length}/3</span>
                      </div>
                    )}
                    <div className="flex items-end gap-1.5">
                    <div className="relative min-w-0 flex-1">
                      <textarea
                        ref={inputRef}
                        value={input}
                        onChange={handleInputChange}
                        onKeyDown={(e) => {
                          // Alt+Enter 恒为换行(优先于 @ 面板选中与发送;
                          // Windows Chromium textarea 对带 Alt 的 Enter 默认不插换行,故手动补)。
                          if (e.key === "Enter" && e.altKey && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            const ta = e.currentTarget;
                            const start = ta.selectionStart;
                            const end = ta.selectionEnd;
                            setInput(input.slice(0, start) + "\n" + input.slice(end));
                            // 受控 value 更新后光标会被重置,rAF(渲染后)恢复到换行符之后。
                            requestAnimationFrame(() => {
                              ta.selectionStart = ta.selectionEnd = start + 1;
                            });
                            return;
                          }
                          // ↑/↓ 浏览输入历史。
                          // / 命令面板:↑↓ 导航 + Tab 补全 + Enter 执行 + Esc 关闭;与 @ 面板互斥。
                          if (cmdOpen && cmdMatches.length > 0) {
                            if (e.key === "ArrowDown") {
                              e.preventDefault();
                              setCmdIndex((i) => (i < cmdMatches.length - 1 ? i + 1 : 0));
                              return;
                            }
                            if (e.key === "ArrowUp") {
                              e.preventDefault();
                              setCmdIndex((i) => (i > 0 ? i - 1 : cmdMatches.length - 1));
                              return;
                            }
                            if (e.key === "Tab" && !e.shiftKey && !e.nativeEvent.isComposing) {
                              e.preventDefault();
                              const d = cmdMatches[cmdIndex] ?? cmdMatches[0];
                              setInput(d?.name ?? input);
                              return;
                            }
                            if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !e.nativeEvent.isComposing) {
                              e.preventDefault();
                              const d = cmdMatches[cmdIndex] ?? cmdMatches[0];
                              setInput("");
                              setCmdOpen(false);
                              if (d) void d.run("");
                              return;
                            }
                            if (e.key === "Escape") {
                              e.preventDefault();
                              setCmdOpen(false);
                              return;
                            }
                          }
                          if (!atOpen && !cmdOpen && !e.nativeEvent.isComposing && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
                            const ta = inputRef.current;
                            const pos = ta?.selectionStart ?? input.length;
                            const before = input.slice(0, pos);
                            const after = input.slice(pos);
                            if (e.key === "ArrowUp" && history.length > 0 && !before.includes("\n")) {
                              e.preventDefault();
                              navigateHistory(-1);
                              return;
                            }
                            if (e.key === "ArrowDown" && historyIndex !== -1 && !after.includes("\n")) {
                              e.preventDefault();
                              navigateHistory(1);
                              return;
                            }
                          }
                          // @ 文件引用面板键位。
                          if (atOpen) {
                            if (e.key === "ArrowDown" && atMatches.length > 0) {
                              e.preventDefault();
                              setAtIndex((i) => (i < atMatches.length - 1 ? i + 1 : 0));
                              return;
                            }
                            if (e.key === "ArrowUp" && atMatches.length > 0) {
                              e.preventDefault();
                              setAtIndex((i) => (i > 0 ? i - 1 : atMatches.length - 1));
                              return;
                            }
                            if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !e.nativeEvent.isComposing && atMatches.length > 0) {
                              e.preventDefault();
                              applyAtFile(atMatches[atIndex >= 0 ? atIndex : 0] ?? atMatches[0]);
                              return;
                            }
                            if (e.key === "Escape") {
                              e.preventDefault();
                              setAtOpen(false);
                              return;
                            }
                          }
                          // Shift+Tab 循环切换 sandbox 策略。
                          if (e.key === "Tab" && e.shiftKey) {
                            e.preventDefault();
                            cycleSandbox();
                            return;
                          }
                          // 回车发送(IME 组合输入中不触发;Shift/Alt+Enter 换行已在前置分支)。shellRunning 时拦(! 命令与 codex 串行)。
                          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !codexMissing && !shellRunning) {
                            e.preventDefault();
                            handleSend();
                          }
                        }}
                        rows={2}
                        placeholder={t("codexpane.inputHint")}
                        /* field-sizing-content:随内容在 min-h~max-h 间自动长高,超高才内部滚动(滚轮仍可滚);
                           滚动条隐藏而非美化:占宽会让 textarea 换行窄于覆盖层,造成视觉错位。 */
                        className="relative max-h-[160px] min-h-[36px] w-full field-sizing-content resize-none bg-transparent p-0 font-mono caret-[var(--mx-text)] text-[var(--mx-text)] outline-none placeholder:text-[var(--mx-faint)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                        style={{ fontSize, lineHeight: "1.5" }}
                      />
                    </div>
                    {/* 附件按钮(2026-11-26):📎 选取文件(≤3,图片缩略图/文件名 chip);
                        拖拽文件进 pane 同收入。满 3 个置灰。mb-1(4px) 中心线补偿(2026-12-07):
                        items-end 底对齐下 28px 钮需 4px 底距中心才与 32px 主钮(mb-0.5,中心 18px)重合。 */}
                    <button
                      type="button"
                      aria-label={t("codexpane.attach")}
                      title={t("codexpane.attach")}
                      disabled={attach.full}
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={attach.pick}
                      className="mb-1 grid h-7 w-7 shrink-0 place-items-center rounded-full text-[var(--mx-muted)] transition-colors hover:bg-[var(--mx-accent-soft)] hover:text-[var(--mx-accent)] disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-[var(--mx-muted)]"
                    >
                      <IconPaperclip size={16} strokeWidth={2.25} />
                    </button>
                    {/* 孵化按钮(2026-11-26 收敛:仅 busy(执行中)时显示——空闲直接发送即可,
                        排队无意义;busy 中点它 = 排队等空闲自动投,不打断正在跑的轮次。 */}
                    {busy && input.trim() && (
                      <button
                        type="button"
                        aria-label={t("codexpane.incubate")}
                        title={t("codexpane.incubate")}
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={async () => {
                          const ok = await incubator.incubate(input);
                          if (ok) setInput("");
                        }}
                        className="mb-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-full text-[var(--mx-muted)] transition-colors hover:bg-[var(--mx-accent-soft)] hover:text-[var(--mx-accent)]"
                      >
                        <IconEgg />
                      </button>
                    )}
                    {busy && !input.trim() ? (
                      <button
                        type="button"
                        aria-label={t("codexpane.interrupt")}
                        onClick={handleInterrupt}
                        onMouseDown={(e) => e.stopPropagation()}
                        className="mb-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-full text-[var(--mx-danger-bright)] transition-colors hover:bg-[var(--mx-danger-bg)] hover:text-[var(--mx-danger)]"
                      >
                        <IconStop />
                      </button>
                    ) : (
                      <button
                        type="button"
                        aria-label={t("codexpane.send")}
                        onClick={handleSend}
                        disabled={!canSend}
                        onMouseDown={(e) => e.stopPropagation()}
                        className="mb-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-full text-[var(--mx-muted)] transition-colors hover:bg-[var(--mx-accent-soft)] hover:text-[var(--mx-accent)] disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-[var(--mx-muted)]"
                      >
                        <IconSend />
                      </button>
                    )}
                    </div>
                    {/* 卡片内底部状态栏:sandbox + model + reasoning + ctx + tokens + 时长。
                        字号随全局 fontSize 缩放(statusFontSize,14→10 与原 text-[10px] 一致)。 */}
                    <div
                      className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 border-t border-[var(--mx-border)] pt-1.5 tabular-nums text-[var(--mx-muted)]"
                      style={{ fontSize: statusFontPx }}
                    >
                      {state?.terminatedReason ? (
                        <span
                          className="max-w-[420px] shrink-0 truncate text-[var(--mx-danger)]"
                          title={state.terminatedReason}
                        >
                          {t("codexpane.terminated")}
                          {state.terminatedReason === "exit"
                            ? `: ${t("codexpane.terminatedExit")}`
                            : `: ${state.terminatedReason}`}
                        </span>
                      ) : null}
                      {/* sandbox 策略:点击切换,Shift+Tab 循环。 */}
                      <Popover open={menuMode === "sandbox"} onOpenChange={(o) => setMenuMode(o ? "sandbox" : null)}>
                        <PopoverTrigger asChild>
                          <button
                            type="button"
                            onMouseDown={(e) => e.stopPropagation()}
                            className="flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[var(--mx-text)] transition-colors hover:bg-[var(--mx-border)]"
                            title={t(currentSandboxMeta.desc)}
                          >
                            <span
                              className={
                                sandbox === "danger-full-access"
                                  ? "text-[var(--mx-danger-bright)]"
                                  : sandbox === "read-only"
                                    ? "text-[var(--mx-violet)]"
                                    : "text-[var(--mx-success)]"
                              }
                            >
                              {currentSandboxMeta.label}
                            </span>
                            <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" aria-hidden>
                              <path d="M6 9l6 6 6-6" />
                            </svg>
                          </button>
                        </PopoverTrigger>
                        {menuMode === "sandbox" && (
                          <PopoverContent
                            side="top"
                            align="start"
                            sideOffset={4}
                            onOpenAutoFocus={(e) => e.preventDefault()}
                            className="mx-menu w-[340px] max-w-[calc(100vw-2rem)] border border-[var(--mx-border)] bg-[var(--mx-surface)] p-1 shadow-xl"
                          >
                            {SANDBOX_MODES.map((m) => (
                              <button
                                key={m.id}
                                type="button"
                                onMouseDown={(e) => e.stopPropagation()}
                                onClick={() => setSandboxMode(m.id)}
                                className={`flex w-full items-start gap-2 rounded px-2 py-1.5 text-left transition-colors ${
                                  m.id === sandbox
                                    ? "bg-[var(--mx-selected-bg)] text-[var(--mx-text)]"
                                    : "text-[var(--mx-muted)] hover:bg-[var(--mx-hover-bg)] hover:text-[var(--mx-text)]"
                                }`}
                              >
                                <span className="w-36 shrink-0 whitespace-nowrap font-mono text-[11px] font-semibold">{m.label}</span>
                                <span className="text-[10px] leading-tight">{t(m.desc)}</span>
                              </button>
                            ))}
                          </PopoverContent>
                        )}
                      </Popover>
                      {/* Permission 与 sandbox 分离:前者控制失败后的应用层确认,后者仍是 exec -s 文件系统边界。 */}
                      <Popover open={menuMode === "permission"} onOpenChange={(o) => setMenuMode(o ? "permission" : null)}>
                        <PopoverTrigger asChild>
                          <button
                            type="button"
                            onMouseDown={(e) => e.stopPropagation()}
                            className="flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[var(--mx-text)] transition-colors hover:bg-[var(--mx-border)]"
                            title={t("codexpane.permissionTitle")}
                          >
                            <span className={permission === "full-access" ? "text-[var(--mx-danger-bright)]" : permission === "read-only" ? "text-[var(--mx-violet)]" : "text-[var(--mx-accent)]"}>
                              {t(currentPermissionProfile.shortLabelKey)}
                            </span>
                            <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" aria-hidden>
                              <path d="M6 9l6 6 6-6" />
                            </svg>
                          </button>
                        </PopoverTrigger>
                        {menuMode === "permission" && (
                          <PopoverContent
                            side="top"
                            align="start"
                            sideOffset={4}
                            onOpenAutoFocus={(e) => e.preventDefault()}
                            className="mx-menu w-[320px] max-w-[calc(100vw-2rem)] border border-[var(--mx-border)] bg-[var(--mx-surface)] p-1 shadow-xl"
                          >
                            <div className="px-2 pb-1 text-[10px] leading-tight text-[var(--mx-faint)]">{t("codexpane.permissionNote")}</div>
                            {CODEX_PERMISSION_PROFILES.map((profile) => (
                              <button
                                key={profile.id}
                                type="button"
                                onMouseDown={(e) => e.stopPropagation()}
                                onClick={() => setPermissionMode(profile.id)}
                                className={`flex w-full items-start gap-2 rounded px-2 py-1.5 text-left transition-colors ${
                                  permission === profile.id
                                    ? "bg-[var(--mx-selected-bg)] text-[var(--mx-text)]"
                                    : "text-[var(--mx-muted)] hover:bg-[var(--mx-hover-bg)] hover:text-[var(--mx-text)]"
                                }`}
                              >
                                <span className="w-[86px] shrink-0 text-[11px] font-semibold">{t(profile.labelKey)}</span>
                                <span className="text-[10px] leading-tight">
                                  <span className="block text-[var(--mx-text)]">{t(profile.descKey)}</span>
                                  <span className="font-mono text-[var(--mx-faint)]">sandbox={profile.sandbox} · approval={profile.approval}</span>
                                </span>
                              </button>
                            ))}
                          </PopoverContent>
                        )}
                      </Popover>
                      {/* model:点击上拉选择器(有本地供应商配置走分组形态,per-tab 切换;否则
                          生效供应商 models[] 优先,退全局 catalog;选中下轮生效)。 */}
                      <Popover open={menuMode === "model"} onOpenChange={(o) => {
                        setMenuMode(o ? "model" : null);
                        if (!o) return;
                        // 每次打开:刷新供应商列表/全局生效家 + 实时拉模型目录 + 检测配置变化。
                        refreshProviders();
                        void loadModelCatalog().then((list) => {
                          setAvailableModels(list);
                          // 顺带回填当前 model 的 contextWindow(ctx 显示)。
                          const alias = getCodexTransportRef.current(activeTabId)?.getSelectedModelAlias();
                          const m = list.find((x) => x.slug === (alias ?? stateRef.current?.meta?.model));
                          setContextWindow(m?.contextWindow);
                          getCodexTransportRef.current(activeTabId)?.setContextWindow(m?.contextWindow);
                        }).catch(() => {});
                        void getCodexTransportRef.current(activeTabId)?.refreshIfConfigChanged();
                      }}>
                        <PopoverTrigger asChild>
                          <button
                            type="button"
                            onMouseDown={(e) => e.stopPropagation()}
                            className="flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[var(--mx-muted)] transition-colors hover:bg-[var(--mx-border)] hover:text-[var(--mx-text)]"
                            title={model ?? ""}
                          >
                            {shortModel(model)}
                            <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" aria-hidden>
                              <path d="M6 9l6 6 6-6" />
                            </svg>
                          </button>
                        </PopoverTrigger>
                        {menuMode === "model" && (
                          <PopoverContent
                            side="top"
                            align="start"
                            sideOffset={4}
                            onOpenAutoFocus={(e) => e.preventDefault()}
                            className="mx-menu w-[260px] max-w-[calc(100vw-2rem)] border border-[var(--mx-border)] bg-[var(--mx-surface)] p-1 shadow-xl"
                          >
                            {/* 当前模型行(仿 claude /model)。 */}
                            <div className="flex items-center gap-2 rounded px-2 py-1.5 text-[var(--mx-text)]">
                              <span className="w-14 shrink-0 font-mono text-[10px] font-semibold text-[var(--mx-accent)]">{t("codexpane.modelCurrent")}</span>
                              <span className="flex-1 truncate font-mono text-[11px]" title={activeModelName || model || ""}>{activeModelName || model || "-"}</span>
                            </div>
                            <div className="mx-1 mb-1 border-t border-[var(--mx-border)]" />
                            {providers.length > 0 ? (
                              /* 供应商分组形态:一级目录=设置里配置的供应商(生效家组头 accent 标记),
                                 组内只列已配置的模型;点模型=本 tab override 到该供应商+模型(只切
                                 本 tab,下轮生效)。override 中顶部提供「跟随全局」出口(清 override
                                 + 模型回 config.toml 默认)。 */
                              <div className="mx-scroll-pretty max-h-[min(50vh,360px)] overflow-y-auto">
                                {tabCodexProviderId && (
                                  <button
                                    type="button"
                                    onMouseDown={(e) => e.stopPropagation()}
                                    onClick={clearProviderOverride}
                                    className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[var(--mx-muted)] transition-colors hover:bg-[var(--mx-hover-bg)] hover:text-[var(--mx-text)]"
                                  >
                                    <span className="flex-1 truncate text-[11px]">{t("codexpane.providerFollowGlobal")}</span>
                                    <svg className="h-3 w-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" aria-hidden>
                                      <path d="M3 12a9 9 0 1015.5-6.4L21 8" />
                                      <path d="M21 3v5h-5" />
                                    </svg>
                                  </button>
                                )}
                                {providers.map((p) => {
                                  const groupActive =
                                    tabCodexProviderId === p.id ||
                                    (!tabCodexProviderId && activeGlobalProviderId === p.id);
                                  const models = p.models ?? [];
                                  return (
                                    <div key={p.id}>
                                      <div
                                        className={`flex items-center gap-1.5 px-2 pb-0.5 pt-2 text-[10px] font-semibold uppercase tracking-wide ${
                                          groupActive ? "text-[var(--mx-accent)]" : "text-[var(--mx-faint)]"
                                        }`}
                                        title={p.baseUrl}
                                      >
                                        <span className="min-w-0 flex-1 truncate">{p.name}</span>
                                        {groupActive && <span aria-hidden>●</span>}
                                      </div>
                                      {models.length === 0 ? (
                                        <div className="px-2 py-1 text-[10px] text-[var(--mx-faint)]">
                                          {t("codexpane.providerNoModels")}
                                        </div>
                                      ) : (
                                        models.map((m) => {
                                          const active = groupActive && m.id === activeModelName;
                                          // 近期异常置灰+悬浮说明(claude 侧 503 检测共享表;
                                          // 可点=强选逃生门,跑通自动清除)。
                                          const bad = getModelHealthEntry(m.id);
                                          return (
                                            <button
                                              key={m.id}
                                              type="button"
                                              onMouseDown={(e) => e.stopPropagation()}
                                              onClick={() => applyProviderModel(p, m.id)}
                                              className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left transition-colors ${
                                                bad ? "opacity-40 " : ""
                                              }${
                                                active
                                                  ? "bg-[var(--mx-selected-bg)] text-[var(--mx-text)]"
                                                  : "text-[var(--mx-muted)] hover:bg-[var(--mx-hover-bg)] hover:text-[var(--mx-text)]"
                                              }`}
                                              title={bad ? healthTooltip(bad) : m.displayName || m.id}
                                            >
                                              <span className="flex-1 truncate font-mono text-[11px] font-semibold" title={m.displayName || m.id}>{m.displayName || m.id}</span>
                                              {bad && (
                                                <span className="shrink-0 text-[10px] text-[var(--mx-warning-bright)]" aria-hidden>⚠</span>
                                              )}
                                              {active && (
                                                <svg className="h-3 w-3 shrink-0 text-[var(--mx-accent)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" aria-hidden>
                                                  <path d="M5 13l4 4L19 7" />
                                                </svg>
                                              )}
                                            </button>
                                          );
                                        })
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            ) : (
                            <>
                            {/* 恢复默认(不传 -m,用 config.toml 默认)。 */}
                            <button
                              type="button"
                              onMouseDown={(e) => e.stopPropagation()}
                              onClick={() => applyModel("default")}
                              className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left transition-colors ${
                                getCodexTransportRef.current(activeTabId)?.getSelectedModelAlias() === "default"
                                  ? "bg-[var(--mx-selected-bg)] text-[var(--mx-text)]"
                                  : "text-[var(--mx-muted)] hover:bg-[var(--mx-hover-bg)] hover:text-[var(--mx-text)]"
                              }`}
                            >
                              <span className="flex-1 truncate font-mono text-[11px] font-semibold">default</span>
                            </button>
                            {availableModels.length === 0 ? (
                              <div className="px-2 py-1.5 text-[10px] text-[var(--mx-faint)]">
                                {t("codexpane.modelEmpty")}
                              </div>
                            ) : (
                              availableModels.map((m) => {
                                const alias = getCodexTransportRef.current(activeTabId)?.getSelectedModelAlias();
                                const active = alias === m.slug || (!alias && model === m.slug);
                                // 近期异常置灰+悬浮说明(同分组分支)。
                                const bad = getModelHealthEntry(m.slug);
                                return (
                                  <button
                                    key={m.slug}
                                    type="button"
                                    onMouseDown={(e) => e.stopPropagation()}
                                    onClick={() => applyModel(m.slug)}
                                    className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left transition-colors ${
                                      bad ? "opacity-40 " : ""
                                    }${
                                      active
                                        ? "bg-[var(--mx-selected-bg)] text-[var(--mx-text)]"
                                        : "text-[var(--mx-muted)] hover:bg-[var(--mx-hover-bg)] hover:text-[var(--mx-text)]"
                                    }`}
                                    title={bad ? healthTooltip(bad) : m.displayName}
                                  >
                                    <span className="flex-1 truncate font-mono text-[11px] font-semibold" title={m.displayName}>{m.displayName}</span>
                                    {bad && (
                                      <span className="shrink-0 text-[10px] text-[var(--mx-warning-bright)]" aria-hidden>⚠</span>
                                    )}
                                    {active && (
                                      <svg className="h-3 w-3 shrink-0 text-[var(--mx-accent)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" aria-hidden>
                                        <path d="M5 13l4 4L19 7" />
                                      </svg>
                                    )}
                                  </button>
                                );
                              })
                            )}
                            </>
                            )}
                          </PopoverContent>
                        )}
                      </Popover>
                      {/* reasoning(推理强度,codex /reasoning 的 UI 化)。 */}
                      <Popover open={menuMode === "reasoning"} onOpenChange={(o) => setMenuMode(o ? "reasoning" : null)}>
                        <PopoverTrigger asChild>
                          <button
                            type="button"
                            onMouseDown={(e) => e.stopPropagation()}
                            className="flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[var(--mx-muted)] transition-colors hover:bg-[var(--mx-border)] hover:text-[var(--mx-text)]"
                            title={t("codexpane.reasoningTitle")}
                          >
                            <span aria-hidden>⚡</span>
                            <span>{state?.meta?.reasoningEffort ?? "auto"}</span>
                            <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" aria-hidden>
                              <path d="M6 9l6 6 6-6" />
                            </svg>
                          </button>
                        </PopoverTrigger>
                        {menuMode === "reasoning" && (
                          <PopoverContent
                            side="top"
                            align="start"
                            sideOffset={4}
                            onOpenAutoFocus={(e) => e.preventDefault()}
                            className="mx-menu w-[150px] max-w-[calc(100vw-2rem)] border border-[var(--mx-border)] bg-[var(--mx-surface)] p-1 shadow-xl"
                          >
                            {[{ level: "auto" }, ...reasoningLevels.map((l) => ({ level: l }))].map(({ level }) => {
                              const cur = state?.meta?.reasoningEffort ?? "auto";
                              const active = level === cur;
                              return (
                                <button
                                  key={level}
                                  type="button"
                                  onMouseDown={(e) => e.stopPropagation()}
                                  onClick={() => applyReasoning(level)}
                                  className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[11px] transition-colors ${
                                    active
                                      ? "bg-[var(--mx-selected-bg)] text-[var(--mx-text)]"
                                      : "text-[var(--mx-muted)] hover:bg-[var(--mx-hover-bg)] hover:text-[var(--mx-text)]"
                                  }`}
                                >
                                  <span className="w-12 shrink-0 font-mono font-semibold">{level}</span>
                                  {active && (
                                    <svg className="ml-auto h-3 w-3 shrink-0 text-[var(--mx-accent)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" aria-hidden>
                                      <path d="M5 13l4 4L19 7" />
                                    </svg>
                                  )}
                                </button>
                              );
                            })}
                          </PopoverContent>
                        )}
                      </Popover>
                      {/* ctx 迷你仪表:进度条=占用、分数=已用/窗口,阈值着色提示该 /compact;
                          hover 看剩余/百分比明细。catalog 未给窗口则不渲染。 */}
                      {contextInfo.window && (
                        <ContextMeter
                          used={contextInfo.ctx}
                          window={contextInfo.window}
                          usage={state?.lastUsage ? {
                            input_tokens: contextInfo.ctx,
                            output_tokens: state.lastUsage.output_tokens,
                          } : null}
                          t={t}
                        />
                      )}
                      {/* 本轮 token/耗时收进悬浮按钮(2026-11-11 用户:常显不关注,
                          hover 展示即可;与 ClaudePane 同款,codex 无成本项)。 */}
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            className="shrink-0 rounded p-0.5 text-[var(--mx-faint)] transition-colors hover:text-[var(--mx-text)]"
                            aria-label={t("codexpane.composerStatsTitle")}
                          >
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden>
                              <path d="M5 20V10M12 20V4M19 20v-6" strokeLinecap="round" />
                            </svg>
                          </button>
                        </TooltipTrigger>
                        <TooltipContent>
                          <div className="flex flex-col gap-0.5 font-mono text-[10px] tabular-nums text-[var(--mx-text)]">
                            <span className="font-sans font-semibold">{t("codexpane.composerStatsTitle")}</span>
                            <span>↑{formatTokens(sessionTokens.input)} ↓{formatTokens(sessionTokens.output)}</span>
                            <span>⏱ <ElapsedText start={sessionStart} /></span>
                          </div>
                        </TooltipContent>
                      </Tooltip>
                    </div>
                  </div>
                </PopoverAnchor>
                <PopoverContent
                  side="top"
                  align="start"
                  sideOffset={6}
                  onOpenAutoFocus={(e) => e.preventDefault()}
                  onCloseAutoFocus={(e) => e.preventDefault()}
                  // 宽度自适应内容,上限=锚点(输入框)宽:Radix Popper 在 content 上暴露
                  // anchor 宽度变量——短列表不撑满,长路径最宽到输入框宽再换行(见 break-all)。
                  className="mx-menu max-w-[var(--radix-popper-anchor-width)] overflow-hidden border border-[var(--mx-border)] bg-[var(--mx-surface)] p-1.5 shadow-xl"
                >
                  <div className="mx-scroll-pretty max-h-[min(50vh,420px)] overflow-y-auto p-0.5">
                  {cmdOpen && cmdMatches.length > 0
                    ? cmdMatches.map((c, i) => (
                        <button
                          key={c.name}
                          type="button"
                          onMouseDown={(e) => e.stopPropagation()}
                          onClick={() => {
                            setInput("");
                            setCmdOpen(false);
                            void c.run("");
                          }}
                          onMouseEnter={() => setCmdIndex(i)}
                          className={`flex w-full items-center gap-2 rounded px-2 py-1 text-left transition-colors ${i === cmdIndex ? "bg-[var(--mx-selected-bg)]" : "hover:bg-[var(--mx-hover-bg)]"}`}
                        >
                          {c.glyph && <span aria-hidden className="mx-icon-tile grid h-4 w-4 shrink-0 place-items-center text-[10px] font-bold bg-[var(--mx-accent-soft)] text-[var(--mx-accent)]">{c.glyph}</span>}
                          <span className="shrink-0 font-mono text-[11px] font-medium text-[var(--mx-accent)]">{c.name}</span>
                          <span className="min-w-0 flex-1 truncate text-[11px] text-[var(--mx-muted)]">{t(c.labelKey)}</span>
                        </button>
                      ))
                    : atMatches.map((f, i) => (
                    <button
                      key={f.path}
                      type="button"
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={() => applyAtFile(f)}
                      onMouseEnter={() => setAtIndex(i)}
                      className={`flex w-full items-start gap-2 rounded px-2 py-1 text-left transition-colors ${i === atIndex ? "bg-[var(--mx-selected-bg)]" : "hover:bg-[var(--mx-hover-bg)]"}`}
                    >
                      <span className="shrink-0 text-[10px] text-[var(--mx-faint)]">@</span>
                      <span className="min-w-0 flex-1 whitespace-normal break-all font-mono text-[11px] leading-4 text-[var(--mx-text)]">{f.path}</span>
                    </button>
                  ))}
                  </div>
                </PopoverContent>
              </Popover>
            )}
          </div>
        </div>
      </div>
      {/* 宽 pane 工具侧栏(悬浮卡片式,同输入卡质感):MCP/Plugins 常驻列表;
          缩小态收成右侧边缘悬浮小竖条(点击展开),窄 pane 整体回落弹窗。 */}
      {toolPanel && paneWide && !toolCollapsed && (
        <aside className="my-2 mr-2 flex w-[248px] shrink-0 flex-col overflow-hidden rounded-[var(--mx-radius-lg)] border border-[var(--mx-border)] bg-[var(--mx-card-bg)] shadow-md">
          {/* 面板切换:纯文字 mini tab(10px,极细竖线分隔,active=亮色 medium,无图标,
              视觉重量最小)+ 缩小按钮(收成边缘悬浮图标块,非关闭)。 */}
          <div className="flex shrink-0 items-center gap-2.5 border-b border-[var(--mx-border)] px-3 py-1.5">
            {([["mcp", "MCP"], ["plugins", "Plugins"]] as const).map(([p, label], i) => {
              const active = toolPanel === p;
              return (
                <Fragment key={p}>
                  {i > 0 && <span aria-hidden className="h-[9px] w-px shrink-0 bg-[var(--mx-border)]" />}
                  <button
                    type="button"
                    onClick={() => setToolPanel(p)}
                    className={`cursor-pointer text-[10px] transition-colors ${
                      active
                        ? "font-medium text-[var(--mx-text)]"
                        : "text-[var(--mx-faint)] hover:text-[var(--mx-text)]"
                    }`}
                  >
                    {label}
                  </button>
                </Fragment>
              );
            })}
            <button
              type="button"
              aria-label="collapse"
              onClick={() => setToolCollapsed(true)}
              onMouseDown={(e) => e.stopPropagation()}
              className="ml-auto grid h-4 w-4 shrink-0 cursor-pointer place-items-center rounded text-[11px] text-[var(--mx-faint)] transition-colors hover:bg-[var(--mx-hover-bg)] hover:text-[var(--mx-text)]"
            >
              »
            </button>
          </div>
          {/* 列表(行样式与弹窗一致)。 */}
          <div className="mx-scroll-pretty min-h-0 flex-1 overflow-y-auto p-2">
            {toolPanel === "mcp" &&
              (mcpServers === null ? (
                <div className="grid place-items-center py-8 text-[11px] text-[var(--mx-faint)]">{t("common.loading")}</div>
              ) : mcpServers.length === 0 ? (
                <div className="grid place-items-center px-4 py-8 text-center text-[11px] text-[var(--mx-faint)]">{t("codexpane.mcpEmpty")}</div>
              ) : (
                mcpServers.map((s) => (
                  <div key={s.name} className="flex min-w-0 items-center gap-2 rounded-md px-2 py-[5px] hover:bg-[var(--mx-hover-bg)]">
                    <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--mx-success)]" />
                    <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--mx-text)]">{s.name}</span>
                    {s.brief && (
                      <span className="max-w-[90px] shrink-0 truncate text-right font-mono text-[10px] text-[var(--mx-faint)]" title={s.brief}>
                        {s.brief}
                      </span>
                    )}
                  </div>
                ))
              )
            )}
            {toolPanel === "mcp" && mcpServers !== null && mcpServers.length > 0 && (
              <div className="px-1.5 pt-2 text-[10px] text-[var(--mx-faint)]">{t("codexpane.mcpPluginNote")}</div>
            )}
            {toolPanel === "plugins" &&
              (codexPlugins === null ? (
                <div className="grid place-items-center py-8 text-[11px] text-[var(--mx-faint)]">{t("common.loading")}</div>
              ) : codexPlugins.length === 0 ? (
                <div className="grid place-items-center px-4 py-8 text-center text-[11px] text-[var(--mx-faint)]">{t("codexpane.pluginsEmpty")}</div>
              ) : (
                codexPlugins.map((name) => (
                  <div key={name} className="flex min-w-0 items-center gap-2 rounded-md px-2 py-[5px] hover:bg-[var(--mx-hover-bg)]">
                    <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--mx-violet)]" />
                    <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--mx-text)]">{name}</span>
                  </div>
                ))
              )
            )}
          </div>
          {/* footer:在资源管理器定位当前面板对应目录/文件(轻量文字链接式,非按钮)。 */}
          <div className="shrink-0 border-t border-[var(--mx-border)] px-3 py-1.5">
            <button
              type="button"
              onClick={() => {
                if (toolPanel === "mcp") {
                  openCodexHomeFile("config.toml");
                } else {
                  void homeDir()
                    .then((home) => void invoke("reveal_in_folder", { path: `${home}/.codex/plugins` }).catch(() => {}))
                    .catch(() => {});
                }
              }}
              className="cursor-pointer text-[10px] text-[var(--mx-faint)] transition-colors hover:text-[var(--mx-accent)]"
            >
              ↗ {toolPanel === "mcp" ? t("codexpane.mcpReveal") : t("codexpane.pluginsReveal")}
            </button>
          </div>
        </aside>
      )}
      {/* 缩小态:悬浮在右侧偏顶部的小图标块(当前面板 glyph;点击展开;窄 pane 隐藏)。 */}
      {toolPanel && paneWide && toolCollapsed && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label="expand tools"
              onClick={() => setToolCollapsed(false)}
              onMouseDown={(e) => e.stopPropagation()}
              className="mx-icon-tile absolute right-1 top-3 z-10 grid h-7 w-7 cursor-pointer place-items-center border border-[var(--mx-border)] bg-[var(--mx-card-bg)] text-[13px] font-bold text-[var(--mx-muted)] shadow-md transition-colors hover:border-[var(--mx-accent)] hover:text-[var(--mx-accent)]"
            >
              {toolPanel === "mcp" ? "⬡" : "⊞"}
            </button>
          </TooltipTrigger>
          <TooltipContent>{t("codexpane.toolsTooltip")}</TooltipContent>
        </Tooltip>
      )}
      </div>
            {/* ⋯ 工具菜单触发的弹窗 + 定位失败的底部 toast。 */}
            <DialogLike
              open={!!permissionAsk}
              onClose={() => setPermissionAsk(null)}
              title={t("codexpane.permissionAskTitle")}
            >
              <div className="mt-3 space-y-2 text-[11px] text-[var(--mx-muted)]">
                <div>{t("codexpane.permissionAskBody")}</div>
                <pre className="mx-scroll-pretty max-h-20 overflow-auto whitespace-pre-wrap break-all rounded border border-[var(--mx-border)] bg-[var(--mx-surface-2)] p-2 font-mono text-[10px] text-[var(--mx-text)]">{permissionAsk?.command}</pre>
                <pre className="mx-scroll-pretty max-h-28 overflow-auto whitespace-pre-wrap break-all rounded border border-[var(--mx-border)] bg-[var(--mx-surface-2)] p-2 font-mono text-[10px] text-[var(--mx-danger-bright)]">{permissionAsk?.output}</pre>
                <div className="flex justify-end gap-2 pt-1">
                  <Button size="sm" variant="ghost" onClick={() => setPermissionAsk(null)}>{t("codexpane.permissionDeny")}</Button>
                  <Button size="sm" onClick={() => void allowPermissionRetry()}>{t("codexpane.permissionAllow")}</Button>
                </div>
              </div>
            </DialogLike>
            {/* app-server 实时审批改为输入框上方坞卡(2026-11-04 用户定调对齐 claude 形态,
                弹窗已删;渲染见 composer 前的 InteractivePanel)。 */}
            <DialogLike open={helpOpen} onClose={() => setHelpOpen(false)} title={t("codexpane.helpTitle")}>
              <div className="mt-3 space-y-1.5 text-[11px] text-[var(--mx-muted)]">
                <div><kbd className="rounded bg-[var(--mx-hover-bg)] px-1 font-mono text-[10px]">Enter</kbd> 发送 · <kbd className="rounded bg-[var(--mx-hover-bg)] px-1 font-mono text-[10px]">Shift+Enter</kbd> 换行</div>
                <div><kbd className="rounded bg-[var(--mx-hover-bg)] px-1 font-mono text-[10px]">↑/↓</kbd> 输入历史</div>
                <div><kbd className="rounded bg-[var(--mx-hover-bg)] px-1 font-mono text-[10px]">/</kbd> 命令面板(<kbd className="rounded bg-[var(--mx-hover-bg)] px-1 font-mono text-[10px]">Tab</kbd> 补全 · <kbd className="rounded bg-[var(--mx-hover-bg)] px-1 font-mono text-[10px]">Enter</kbd> 执行) · <kbd className="rounded bg-[var(--mx-hover-bg)] px-1 font-mono text-[10px]">@</kbd> 文件引用 · <kbd className="rounded bg-[var(--mx-hover-bg)] px-1 font-mono text-[10px]">!</kbd> 内联命令</div>
                <div><kbd className="rounded bg-[var(--mx-hover-bg)] px-1 font-mono text-[10px]">Shift+Tab</kbd> 切 sandbox 策略</div>
                <div><kbd className="rounded bg-[var(--mx-hover-bg)] px-1 font-mono text-[10px]">Esc Esc</kbd> 中断当前轮</div>
              </div>
            </DialogLike>
            <DialogLike open={costOpen} onClose={() => setCostOpen(false)} title={t("codexpane.costTitle")}>
              <div className="mt-3 space-y-1.5 text-[11px] tabular-nums text-[var(--mx-muted)]">
                <div>↑ 输入<span className="ml-2 text-[var(--mx-text)]">{formatTokens(sessionTokens.input)}</span></div>
                <div>↓ 输出<span className="ml-2 text-[var(--mx-text)]">{formatTokens(sessionTokens.output)}</span></div>
                {contextInfo.window && (
                  <div>ctx 窗口<span className="ml-2 text-[var(--mx-text)]">{formatTokens(contextInfo.window)}</span></div>
                )}
                <div>耗时<span className="ml-2 text-[var(--mx-text)]"><ElapsedText start={sessionStart} /></span></div>
              </div>
            </DialogLike>
            {/* /mcp:MCP 服务器列表(config.toml [mcp_servers.*] 段,⋯ 工具菜单打开);插件型 MCP 由 codex 自动加载。 */}
            <DialogLike open={mcpOpen} onClose={() => setMcpOpen(false)} title={t("codexpane.mcpTitle")}>
              <div className="mx-scroll-pretty mt-2 max-h-[55vh] overflow-y-auto">
                {mcpServers === null ? (
                  <div className="grid place-items-center py-8 text-[11px] text-[var(--mx-faint)]">{t("common.loading")}</div>
                ) : mcpServers.length === 0 ? (
                  <div className="grid place-items-center px-6 py-8 text-center text-[11px] text-[var(--mx-faint)]">
                    {t("codexpane.mcpEmpty")}
                  </div>
                ) : (
                  mcpServers.map((s) => (
                    <div key={s.name} className="flex min-w-0 items-center gap-2 rounded-md px-2 py-[5px] hover:bg-[var(--mx-hover-bg)]">
                      <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--mx-success)]" />
                      <span className="shrink-0 font-mono text-[11px] text-[var(--mx-text)]">{s.name}</span>
                      {s.brief && (
                        <span className="min-w-0 flex-1 truncate text-right font-mono text-[10px] text-[var(--mx-faint)]" title={s.brief}>
                          {s.brief}
                        </span>
                      )}
                    </div>
                  ))
                )}
                <div className="px-1.5 pt-2 text-[10px] text-[var(--mx-faint)]">{t("codexpane.mcpPluginNote")}</div>
                <div className="mt-2 border-t border-[var(--mx-border)] pt-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-[10px] text-[var(--mx-muted)] hover:text-[var(--mx-text)]"
                    onClick={() => openCodexHomeFile("config.toml")}
                  >
                    {t("codexpane.mcpReveal")}
                  </Button>
                </div>
              </div>
            </DialogLike>
            {/* Plugins 列表(~/.codex/plugins/cache 下的子目录;⋯ 工具菜单打开)。 */}
            <DialogLike open={pluginsOpen} onClose={() => setPluginsOpen(false)} title={t("codexpane.pluginsTitle")}>
              <div className="mx-scroll-pretty mt-2 max-h-[55vh] overflow-y-auto">
                {codexPlugins === null ? (
                  <div className="grid place-items-center py-8 text-[11px] text-[var(--mx-faint)]">{t("common.loading")}</div>
                ) : codexPlugins.length === 0 ? (
                  <div className="grid place-items-center px-6 py-8 text-center text-[11px] text-[var(--mx-faint)]">
                    {t("codexpane.pluginsEmpty")}
                  </div>
                ) : (
                  codexPlugins.map((name) => (
                    <div key={name} className="flex min-w-0 items-center gap-2 rounded-md px-2 py-[5px] hover:bg-[var(--mx-hover-bg)]">
                      <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--mx-violet)]" />
                      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--mx-text)]">{name}</span>
                    </div>
                  ))
                )}
                <div className="px-1.5 pt-2 text-[10px] text-[var(--mx-faint)]">{t("codexpane.mcpPluginNote")}</div>
                <div className="mt-2 border-t border-[var(--mx-border)] pt-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-[10px] text-[var(--mx-muted)] hover:text-[var(--mx-text)]"
                    onClick={() => {
                      void homeDir()
                        .then((home) => invoke("reveal_in_folder", { path: `${home}/.codex/plugins` }).catch(() => {}))
                        .catch(() => {});
                    }}
                  >
                    {t("codexpane.pluginsReveal")}
                  </Button>
                </div>
              </div>
            </DialogLike>
            {unsupportedMsg && (
              <Toast tone="warning" onClose={() => setUnsupportedMsg(null)}>
                {unsupportedMsg}
              </Toast>
            )}
    </article>
  );
}

/**
 * 轻量对话框(标题 + 内容):复用 Dialog 样式但避免拉入 ClaudePane 的 Dialog 依赖差异,
 * help/cost 两个小弹窗用。与 ui/Dialog 同外观。
 */
function DialogLike({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: ReactNode }) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/50" onClick={onClose}>
      <div
        className="w-[420px] max-w-[90vw] rounded-lg border border-[var(--mx-border)] bg-[var(--mx-surface)] px-5 py-4 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <div className="text-sm font-semibold text-[var(--mx-text)]">{title}</div>
          <button
            type="button"
            className="text-[var(--mx-muted)] transition-colors hover:text-[var(--mx-text)]"
            onClick={onClose}
            aria-label="close"
          >
            ×
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

/**
 * 单条消息渲染--Cursor 式行内流(user › cyan / assistant violet 圆点)。
 * 与 ClaudePane 的 MessageRow 同风格,去掉 plan/approve 相关回调(codex 无)。
 */
const MessageRow = memo(function MessageRow({
  message,
  t,
  onResend,
  workFold,
  workFoldOpen,
  onToggleWorkFold,
  foldMessages,
  foldMsgsShape,
  foldRows,
  openFoldKeys,
  toggleFoldByKey,
}: {
  message: CodexMessage;
  t: (k: string, opts?: Record<string, unknown>) => string;
  /** user 消息 hover「重新发送」(C6):重跑同一轮。 */
  onResend?: (text: string) => void;
  /** 本消息是某已结束轮的答案时,气泡内第一个块渲染「已处理」摘要行(点击就地展开段内步骤)。 */
  workFold?: StepFold;
  workFoldOpen?: boolean;
  onToggleWorkFold?: (f: StepFold) => void;
  /** 段内原始 codex 消息(展开体逐消息渲染用)。 */
  foldMessages?: CodexMessage[];
  /** 段内折叠形状消息(tallySteps 语义计数用;与 foldMessages 同下标)。 */
  foldMsgsShape?: ClaudeMessage[];
  foldRows?: RowFold[];
  openFoldKeys?: Set<string>;
  toggleFoldByKey?: (key: string) => void;
}) {
  const time = formatTime(message.timestamp);

  if (message.role === "user") {
    const text = message.blocks
      .filter((b): b is Extract<CodexBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    if (text.trim().length === 0) return null;
    // 左右对话框:user 消息靠右(共享 ChatUserBubble:中性色气泡 + 人形徽标 + ↻/⧉ 常显淡 hover 实)。
    return <ChatUserBubble text={text} time={time ?? undefined} onResend={onResend} t={t} />;
  }

  // assistant:行首品牌徽标(青 X)+ 正文块流 + 末行时间/tokens。
  const fullText = message.blocks
    .filter((b): b is Extract<CodexBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("\n");
  return (
    // 左右对话框:assistant 消息靠左,深底气泡 + 左侧品牌徽标。不设 max-w 限宽(工具卡/代码块需要宽)。
    <div className="mx-msg-in group/message flex items-start gap-1.5">
      {/* A1 角色徽标:assistant 品牌块(青 X),置于气泡左侧。 */}
      <span aria-hidden className="flex h-[1.625em] shrink-0 items-center">
        <span className="grid h-[18px] w-[18px] place-items-center rounded-full bg-[var(--mx-accent)] text-[10px] font-extrabold text-[var(--mx-accent-contrast)]">X</span>
      </span>
      <div className="group min-w-0 flex-1">
        <div className="flex flex-col gap-2 rounded-2xl rounded-bl-[6px] bg-[var(--mx-card-bg)] px-3 py-1.5">
          {/* work fold 摘要行(「已处理 4m32s · 读取了 3 个文件…」,claude 同款):气泡内
              第一个块;点击 toggle 该轮 work fold,段内步骤在下方就地展开。 */}
          {workFold && (
            <WorkFoldRow
              fold={workFold}
              messages={foldMsgsShape}
              classifyTool={codexClassifyTool}
              open={!!workFoldOpen}
              onToggle={() => onToggleWorkFold?.(workFold)}
              t={t}
            />
          )}
          {/* work fold 就地展开体:段内步骤渲染在摘要行下方(向下生长,收起点始终在内容
              首行);两层渐进——段内 quick steps 仍按 steps fold 收拢,点开再见明细。 */}
          {workFold && workFoldOpen && foldMessages && foldMsgsShape && foldRows && openFoldKeys && toggleFoldByKey && (
            <div className="flex flex-col gap-2">
              {Array.from({ length: workFold.end - workFold.start + 1 }, (_, off) => {
                const k = workFold.start + off;
                const m = foldMessages[k];
                if (!m || m.role !== "assistant") return null;
                const stepsFold = foldRows[k]?.steps ?? null;
                const isStepsStart = stepsFold != null && stepsFold.start === k;
                const stepsOpen =
                  stepsFold != null && openFoldKeys.has(`steps:${stepsFold.start}:${stepsFold.end}`);
                // steps 折叠中:段首渲染折叠行,段内其余跳过(与消息流侧同构)。
                if (stepsFold != null && !isStepsStart && !stepsOpen) return null;
                if (isStepsStart && !stepsOpen) {
                  return (
                    <StepFoldRow
                      key={`sf-${k}`}
                      fold={stepsFold}
                      messages={foldMsgsShape}
                      classifyTool={codexClassifyTool}
                      open={false}
                      onToggle={() => toggleFoldByKey(`steps:${stepsFold.start}:${stepsFold.end}`)}
                      t={t}
                    />
                  );
                }
                return m.blocks.map((b, bi) => <BlockView key={`wb-${k}-${bi}`} block={b} t={t} streaming={m.streaming} />);
              })}
            </div>
          )}
          {message.blocks.map((b, i) => (
            <BlockView key={i} block={b} t={t} streaming={message.streaming} />
          ))}
          {message.blocks.length === 0 && message.streaming && (
            <div className="flex items-center gap-2 text-xs text-[var(--mx-muted)]">
              <ThinkingDots />
              {t("codexpane.thinking")}
            </div>
          )}
        </div>
        {(time || message.usage || fullText) && (
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] tabular-nums text-[var(--mx-faint)]">
            {time && <span>{time}</span>}
            {message.usage &&
              ((message.usage.input_tokens ?? 0) > 0 ||
                (message.usage.output_tokens ?? 0) > 0) && (
                <span>
                  ↑{formatTokens(totalInputTokens(message.usage.input_tokens ?? 0, message.usage.cached_input_tokens ?? 0))} ↓
                  {formatTokens(message.usage.output_tokens ?? 0)}
                </span>
              )}
            {/* 复制常显淡(assistant 气泡内层 div.group 命中裸 group-hover),hover 变实。 */}
            {fullText && <CopyButton text={fullText} t={t} className="ml-auto opacity-60 group-hover:opacity-100" />}
          </div>
        )}
      </div>
    </div>
  );
});

/** 单个 block 渲染:text / thinking / tool_use。 */
function BlockView({
  block,
  t,
  streaming = false,
}: {
  block: CodexBlock;
  t: (k: string) => string;
  /** 所在消息仍在流式输出:text block 走双轨(稳定前缀 markdown + 活跃尾巴原文)。 */
  streaming?: boolean;
}) {
  // 流式双轨:与 ClaudePane.BlockRow 同口径——稳定前缀实时渲染、活跃尾巴纯文本,
  // 边写边渲染。hooks 无条件常调(顺序稳定);非 text block 传空串。
  // 节流 120ms:delta 每 token 一发,不节流则每个 token 都跑一遍 marked 全量解析。
  const textStable = block.type === "text" ? splitStableTail(block.text).stable : "";
  const stableLive = useThrottledValue(textStable, 120);
  if (block.type === "text") {
    const trimmed = block.text.trim();
    if (!trimmed) return null;
    if (streaming) {
      const { tail } = splitStableTail(block.text);
      return (
        <div dir="auto" className="leading-relaxed text-[var(--mx-text)]">
          {stableLive && (
            <Suspense fallback={null}>
              <MdPreviewLazy content={stableLive} inline live />
            </Suspense>
          )}
          {tail && (
            <div className="whitespace-pre-wrap break-words leading-relaxed">{tail}</div>
          )}
        </div>
      );
    }
    // 纯 JSON 检测:整体是 {}/[] 时用 pre 代码块渲染。
    if (
      (trimmed.startsWith("{") || trimmed.startsWith("[")) &&
      (trimmed.endsWith("}") || trimmed.endsWith("]"))
    ) {
      try {
        const parsed = JSON.parse(trimmed);
        return (
          <div className="my-2">
            <div className="mb-2 flex items-center gap-2 text-sm text-[var(--mx-muted)]">
              <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" />
              </svg>
              <span className="font-medium">{t("codexpane.jsonResponse")}</span>
            </div>
            <div className="overflow-hidden rounded-lg border border-[var(--mx-border)] bg-[var(--mx-surface-2)]">
              <pre className="mx-scroll-pretty overflow-x-auto p-4">
                <code className="block whitespace-pre font-mono text-[var(--mx-text)]">
                  {JSON.stringify(parsed, null, 2)}
                </code>
              </pre>
            </div>
          </div>
        );
      } catch {
        // 非 JSON,落到 markdown 渲染。
      }
    }
    return (
      // D7 流式切换平滑:轮末由纯文本切 markdown 时新元素挂载带 0.18s 淡入。
      <div dir="auto" className="mx-fade-in leading-relaxed text-[var(--mx-text)]">
        <Suspense fallback={null}>
          <MdPreviewLazy content={block.text} inline />
        </Suspense>
      </div>
    );
  }
  if (block.type === "thinking") {
    // 拿不到可读内容就不展示(空 text + 无时长 = 上游中转不回 summary 的空思考,直接
    // return null;流式 ThinkingDots 的占位也一并取消——有 delta 内容才出现思考块)。
    if (!block.text.trim() && block.ms == null) return null;
    // reasoning 手风琴折叠(默认折叠,展开看完整推理)。
    const sec = block.ms != null ? `${(block.ms / 1000).toFixed(1)}s` : null;
    return (
      <details className="group">
        <summary className="flex cursor-pointer list-none items-center gap-1.5 py-0.5 text-xs text-[var(--mx-muted)] transition-colors hover:text-[var(--mx-text)]">
          <svg
            className="h-3 w-3 flex-shrink-0 transition-transform duration-150 group-open:rotate-90"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
            aria-hidden
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
          </svg>
          <span className="italic">{t("codexpane.thinking")}</span>
          <span className="text-[var(--mx-faint)]">· {block.text.length} chars</span>
          {sec && <span className="tabular-nums text-[var(--mx-faint)]">· {sec}</span>}
        </summary>
        <div className="mt-1.5 pl-[18px]">
          <div className="whitespace-pre-wrap break-words text-xs italic leading-relaxed text-[var(--mx-muted)]">
            <PathAwareText text={block.text} />
          </div>
        </div>
      </details>
    );
  }
  // tool_use
  return <ToolCard block={block} t={t} />;
}

/**
 * 合并 codex 消息流与 `!` 命令消息流,按发起顺序交错渲染。与 ClaudePane 同实现。
 */
function mergeCodexAndShellMessages(
  codexMsgs: CodexMessage[],
  shellMsgs: ShellMessage[],
): Array<{ kind: "codex"; msg: CodexMessage } | { kind: "shell"; msg: ShellMessage }> {
  if (shellMsgs.length === 0) {
    return codexMsgs.map((msg) => ({ kind: "codex" as const, msg }));
  }
  type Tagged = { ts: number; kind: "codex"; msg: CodexMessage } | { ts: number; kind: "shell"; msg: ShellMessage };
  const now = Date.now();
  const items: Tagged[] = codexMsgs.map((msg, i) => {
    let ts = now;
    if (msg.timestamp) {
      const parsed = Date.parse(msg.timestamp);
      if (!Number.isNaN(parsed)) ts = parsed;
    } else {
      ts = i;
    }
    return { ts, kind: "codex" as const, msg };
  });
  for (const msg of shellMsgs) {
    items.push({ ts: msg.timestamp, kind: "shell" as const, msg });
  }
  items.sort((a, b) => a.ts - b.ts);
  return items;
}

/** 连续同 stream 输出行合并成段(后端 lines() 已剥行尾,补 \n);与 ClaudePane 同实现。 */
function outputSegments(lines: ShellMessage["output"]): Array<{ stream: "stdout" | "stderr"; text: string }> {
  const segs: Array<{ stream: "stdout" | "stderr"; text: string }> = [];
  for (const line of lines) {
    const last = segs[segs.length - 1];
    if (last && last.stream === line.stream) last.text += line.text + "\n";
    else segs.push({ stream: line.stream, text: line.text + "\n" });
  }
  return segs;
}

/**
 * `!` 命令执行消息行。与 ClaudePane 的 ShellRow 同实现(文案 key 共用 claudepane 的
 * shell* 条目,通用文案)。
 */
const ShellRow = memo(function ShellRow({
  message,
  t,
  onInterrupt,
}: {
  message: ShellMessage;
  t: (k: string, opts?: Record<string, unknown>) => string;
  onInterrupt: () => void;
}) {
  const statusMeta = (() => {
    switch (message.status) {
      case "running":
        return { label: t("claudepane.shellRunning"), bg: "var(--mx-info-soft)", fg: "var(--mx-info)" };
      case "done":
        return { label: t("claudepane.shellDone"), bg: "var(--mx-success-soft)", fg: "var(--mx-success-bright)" };
      case "error":
        return {
          label:
            message.exitCode != null
              ? t("claudepane.shellError", { code: message.exitCode })
              : t("claudepane.shellError", { code: 1 }),
          bg: "var(--mx-danger-bg)",
          fg: "var(--mx-danger-bright)",
        };
      case "interrupted":
        return { label: t("claudepane.shellInterrupted"), bg: "var(--mx-border)", fg: "var(--mx-text)" };
    }
  })();
  return (
    <div className="flex gap-2">
      <span
        aria-hidden
        className="flex h-[1.625em] shrink-0 items-center justify-center font-mono text-[var(--mx-success)]"
      >
        $
      </span>
      <div className="group min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <code
            dir="auto"
            className="min-w-0 flex-1 truncate font-mono text-[var(--mx-text)]"
            title={message.command}
          >
            {message.command}
          </code>
          <span
            className="inline-flex shrink-0 items-center rounded px-1.5 py-px text-[10px] font-medium leading-[1.4] tabular-nums"
            style={{ background: statusMeta.bg, color: statusMeta.fg }}
          >
            {statusMeta.label}
          </span>
          {message.status === "running" && (
            <button
              type="button"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={onInterrupt}
              className="shrink-0 rounded px-1.5 py-px text-[10px] text-[var(--mx-muted)] transition-colors hover:bg-[var(--mx-danger-bg)] hover:text-[var(--mx-danger-bright)]"
              title={t("codexpane.interrupt")}
            >
              ✕
            </button>
          )}
        </div>
        {message.output.length > 0 ? (
          <pre className="mx-scroll mt-0.5 max-h-[40vh] overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--mx-surface-2)] px-2 py-1 font-mono leading-relaxed">
            {message.truncated && (
              <div className="mb-1 text-[10px] text-[var(--mx-warning)]">
                {t("claudepane.shellOutputTruncated", { n: SHELL_MAX_OUTPUT_LINES })}
              </div>
            )}
            {outputSegments(message.output).map((seg, i) => (
              <span key={i} className={seg.stream === "stderr" ? "text-[var(--mx-danger-bright)]" : "text-[var(--mx-muted)]"}>
                {seg.text}
              </span>
            ))}
          </pre>
        ) : message.status === "running" ? (
          <div className="mt-0.5 flex items-center gap-2 text-[11px] text-[var(--mx-faint)]">
            <ThinkingDots />
          </div>
        ) : null}
      </div>
    </div>
  );
});

/**
 * 工具调用卡片--配置驱动渲染(codexToolConfigs)。
 * variant: bash -> BashToolView(Codex 式命令行);default -> 通用可折叠卡片。
 * sandbox 拦截的操作显示 denied 药丸(无确认框,codex exec 非交互审批)。
 */
function ToolCard({
  block,
  t,
}: {
  block: Extract<CodexBlock, { type: "tool_use" }>;
  t: (k: string) => string;
}) {
  const config = getToolConfig(block.name);
  if (config.variant === "bash") {
    return <BashToolView block={block} config={config} t={t} />;
  }
  return <DefaultToolView block={block} config={config} t={t} />;
}

/** 状态药丸:小药丸 text-[10px] 四态。 */
function ToolStatusBadge({ status, t }: { status: ToolBadgeStatus; t: (k: string) => string }) {
  const map: Record<ToolBadgeStatus, { label: string; bg: string; fg: string }> = {
    running: { label: t("codexpane.toolRunning"), bg: "var(--mx-info-soft)", fg: "var(--mx-info)" },
    completed: { label: t("codexpane.toolDone"), bg: "var(--mx-success-soft)", fg: "var(--mx-success-bright)" },
    error: { label: t("codexpane.toolError"), bg: "var(--mx-danger-bg)", fg: "var(--mx-danger-bright)" },
    denied: { label: t("codexpane.sandboxDenied"), bg: "var(--mx-warning-soft)", fg: "#fdba74" },
  };
  const s = map[status];
  return (
    <span
      className="inline-flex shrink-0 items-center rounded px-1.5 py-px text-[10px] font-medium leading-[1.4]"
      style={{ background: s.bg, color: s.fg }}
    >
      {s.label}
    </span>
  );
}

/**
 * Bash 专用视图--Codex 式命令行(chevron + 绿 $ + 命令,展开看输出)。
 * 与 ClaudePane 的 BashToolView 同实现(codex 本就是这种风格)。
 */
function BashToolView({
  block,
  config,
  t,
}: {
  block: Extract<CodexBlock, { type: "tool_use" }>;
  config: ToolDisplayConfig;
  t: (k: string) => string;
}) {
  const command = config.getValue?.(block.input) ?? "";
  const output = block.result?.content ?? "";
  const hasOutput = output.trim().length > 0;
  const isError = block.result?.isError === true;
  const status = deriveToolStatus(block);
  const isRunning = status === "running";
  const lineCount = hasOutput ? output.replace(/\s+$/, "").split("\n").length : 0;
  const [open, setOpen] = useState(false);
  const autoApplied = useRef(false);
  useEffect(() => {
    if (!autoApplied.current && hasOutput && (config.defaultOpen ?? true)) {
      autoApplied.current = true;
      setOpen(true);
    }
  }, [hasOutput, config.defaultOpen]);
  const toggle = () => setOpen((p) => !p);
  return (
    <div
      className={`overflow-hidden rounded-lg border bg-[var(--mx-surface-soft)] backdrop-blur-sm transition-all ${
        isError ? "border-[var(--mx-danger-border)]" : "border-[var(--mx-border)]"
      } ${!open ? "hover:border-[var(--mx-border-strong)]" : ""}`}
    >
      <div
        role="button"
        tabIndex={0}
        onClick={toggle}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggle();
          }
        }}
        className="flex cursor-pointer items-center gap-2 px-2.5 py-1.5 outline-none focus-visible:ring-1 focus-visible:ring-[var(--mx-accent)]"
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          aria-hidden
          className={`shrink-0 text-[var(--mx-faint)] transition-transform duration-150 ${open ? "rotate-90" : ""}`}
        >
          <path d="M9 6l6 6-6 6" />
        </svg>
        <span className="shrink-0 font-mono font-semibold text-[var(--mx-success)]">$</span>
        <code
          className={`min-w-0 flex-1 font-mono text-[var(--mx-text)] ${open ? "whitespace-pre-wrap break-all" : "truncate"}`}
        >
          {command || t("codexpane.toolRunning")}
        </code>
        {isRunning && (
          <span className="h-2.5 w-2.5 shrink-0 animate-spin rounded-full border-[1.5px] border-[var(--mx-border-strong)] border-t-[var(--mx-success)]" />
        )}
        {!isRunning && <ToolStatusBadge status={status} t={t} />}
        {!open && hasOutput && !isRunning && (
          <span className="shrink-0 text-[10px] tabular-nums text-[var(--mx-faint)]">{lineCount} ln</span>
        )}
      </div>
      {open && hasOutput && (
        <div className="border-t border-[var(--mx-hover-bg)] bg-[var(--mx-surface-2)]">
          <pre
            className={`mx-scroll-pretty max-h-72 overflow-auto whitespace-pre-wrap break-all px-3 py-2 font-mono leading-relaxed ${
              isError ? "text-[var(--mx-danger-bright)]" : "text-[var(--mx-muted)]"
            }`}
          >
            {output.replace(/\s+$/, "")}
          </pre>
        </div>
      )}
    </div>
  );
}

/**
 * 通用工具视图(mcp_tool_call 等):chevron + 色条 + 工具名 + 参数摘要 + 状态药丸,
 * 展开看 input JSON + result。与 ClaudePane 的 DefaultToolView 同实现。
 */
function DefaultToolView({
  block,
  config,
  t,
}: {
  block: Extract<CodexBlock, { type: "tool_use" }>;
  config: ToolDisplayConfig;
  t: (k: string) => string;
}) {
  const cat = getToolCategory(block.name);
  const { border } = categoryColor(cat);
  const status = deriveToolStatus(block);
  const value = config.getValue?.(block.input) ?? block.inputBrief;
  const isError = block.result?.isError === true;
  const hasResult = !!block.result;
  const [open, setOpen] = useState(config.defaultOpen ?? false);
  const autoExpanded = useRef(false);
  useEffect(() => {
    if (!autoExpanded.current && hasResult && isError) {
      autoExpanded.current = true;
      setOpen(true);
    }
  }, [hasResult, isError]);

  return (
    <div className="my-1 py-0.5">
      <div
        role="button"
        tabIndex={0}
        onClick={() => setOpen((p) => !p)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setOpen((p) => !p);
          }
        }}
        className="flex w-full cursor-pointer select-none items-center gap-1.5 py-0.5 text-xs text-[var(--mx-muted)] transition-colors hover:text-[var(--mx-text)] outline-none focus-visible:ring-1 focus-visible:ring-[var(--mx-accent)]"
      >
        <svg
          className="h-3 w-3 flex-shrink-0 transition-transform duration-150"
          style={{ transform: open ? "rotate(90deg)" : undefined }}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
          aria-hidden
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
        </svg>
        <span aria-hidden className="h-3 w-[2px] flex-shrink-0 rounded-full" style={{ background: border }} />
        <span className="flex-shrink-0 font-medium">{config.label ?? block.name}</span>
        {value && <span className="flex-shrink-0 text-[10px] text-[var(--mx-faint)]">/</span>}
        {value && (
          <span className="min-w-0 flex-1 truncate text-left font-mono text-[var(--mx-text)]" title={value}>
            {value}
          </span>
        )}
        <span className="ml-auto flex flex-shrink-0 items-center gap-2">
          {status !== "completed" && <ToolStatusBadge status={status} t={t} />}
        </span>
      </div>
      {open && (
        <div className="mt-1.5 flex flex-col gap-1.5 pl-[18px]">
          {block.input !== undefined && block.input !== null && (
            <pre className="mx-scroll-pretty max-h-[180px] overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--mx-border)] bg-[var(--mx-surface-2)] p-2 font-mono text-[10px] text-[var(--mx-muted)]">
              {formatInput(block.input)}
            </pre>
          )}
          {block.result && (
            <div className="group/result relative">
              <CopyButton
                text={block.result.content}
                t={t}
                className="absolute right-1 top-1 z-10 rounded bg-[var(--mx-surface-2)] px-1 py-0.5 opacity-0 transition-opacity group-hover/result:opacity-100"
              />
              <pre
                className={`mx-scroll-pretty max-h-[260px] overflow-auto whitespace-pre-wrap break-words rounded p-2 font-mono text-[10px] ${
                  isError
                    ? "border border-[var(--mx-danger-border)] bg-[var(--mx-danger-bg)] text-[var(--mx-danger-bright)]"
                    : "border border-[var(--mx-border)] bg-[var(--mx-surface-2)] text-[var(--mx-muted)]"
                }`}
              >
                {block.result.content}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function formatInput(input: unknown): string {
  if (typeof input === "string") return input;
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

/**
 * 解析 ~/.codex/config.toml 的 [mcp_servers.<name>] 段(/mcp 弹窗):name + 段内首个
 * command/url/args 值作摘要。轻量行扫描(仅展示用,不做完整 TOML 解析);
 * stdio 型取 command 值,HTTP/SSE 型取 url 值。
 */
function parseMcpServers(toml: string): { name: string; brief: string }[] {
  const out: { name: string; brief: string }[] = [];
  let cur: { name: string; brief: string } | null = null;
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim();
    const header = line.match(/^\[mcp_servers\.([^\]\s]+)\]$/);
    if (header) {
      if (cur) out.push(cur);
      cur = { name: header[1], brief: "" };
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("[")) {
      // 离开 mcp_servers 段,收尾。
      out.push(cur);
      cur = null;
      continue;
    }
    if (!cur.brief) {
      const kv = line.match(/^(command|url|args)\s*=\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s#][^\r\n]*))/);
      if (kv) {
        const value = kv[2] ?? kv[3] ?? kv[4] ?? "";
        cur.brief = kv[1] === "url" ? `url: ${value}` : value;
      }
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** 时间戳格式化。 */
function formatTime(ts: string | null): string | null {
  if (!ts) return null;
  try {
    return new Date(ts).toLocaleTimeString();
  } catch {
    return null;
  }
}

/** 模型名缩短显示(取末段,超长截断),title 保留全名。 */
function shortModel(model?: string): string {
  if (!model) return "-";
  const last = model.split("/").pop() ?? model;
  return last.length > 22 ? last.slice(0, 22) + "…" : last;
}

/** 会话时长格式化(ms -> m:ss 或 h:mm:ss)。 */
function formatElapsed(ms: number): string {
  if (ms <= 0) return "0:00";
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** 自更新耗时文本(本地每秒 tick,不每秒惊动消息流父组件)。与 ClaudePane 同实现。 */
const ElapsedText = memo(function ElapsedText({ start, prefix }: { start: number | null; prefix?: string }) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (start === null) return;
    const id = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(id);
  }, [start]);
  return (
    <>
      {prefix}
      {formatElapsed(start === null ? 0 : Date.now() - start)}
    </>
  );
});

/** 思考状态动画(三个 violet 圆点错峰呼吸)。 */
function ThinkingDots() {
  return (
    <span className="inline-flex items-center gap-[3px]" aria-hidden>
      {[0, 1, 2].map((i) => (
        <span
          key={i}
          className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--mx-violet)]"
          style={{ animationDelay: `${i * 0.18}s`, animationDuration: "1s" }}
        />
      ))}
    </span>
  );
}

/** token 数格式化:<1k 显原数、1k–1M 显 k、≥1M 显 m。 */
function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${parseFloat((n / 1000).toFixed(1))}k`;
  return `${parseFloat((n / 1_000_000).toFixed(1))}m`;
}

// CopyButton/IconCopy 已抽共享(src/components/ui/CopyButton.tsx,ClaudePane/CodexPane 复用)。

function IconSend() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
      <path d="M12 19V5" />
      <path d="M5 12l7-7 7 7" />
    </svg>
  );
}

/** 孵化按钮图标(蛋形):输入框一键排队消息等会话空闲自动投。
 *  size 可调(2026-11-26 图标统一精修):按钮 18 与发送同档,孵化 pill 徽标 11 同图形
 *  缩小——emoji(🥚)在 Win 上走 Segoe Emoji 渲染,与 SVG 线性图标风格割裂,已全替换。 */
function IconEgg({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
      <path d="M12 21.5c4.1 0 7.5-3.2 7.5-7.2 0-3.3-2.3-7.2-4.3-9.8C14.4 3 13.4 2.5 12 2.5S9.6 3 8.8 4.5C6.8 7.1 4.5 11 4.5 14.3c0 4 3.4 7.2 7.5 7.2z" />
    </svg>
  );
}

/** 附件按钮图标(回形针,斜置款):文件选取/拖拽(≤3)。
 *  2026-11-27 用户反馈按钮偏大:📎 收小一档(28px 钮 + 16px 图标)与主按钮分层——
 *  辅助入口小、发送/孵化大;16px 下 strokeWidth 提 2.25 补偿(实际线宽 1.5px,
 *  与 18px+strokeWidth 2 的主按钮粗细一致,不显细淡)。 */
function IconPaperclip({ size = 18, strokeWidth = 2 }: { size?: number; strokeWidth?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
    </svg>
  );
}

/** 文件图标(折角文档,线性):附件条非图片 chip 用(替换 📄 emoji,风格统一)。 */
function IconFile({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
    </svg>
  );
}

/** 孵化排队徽标(2026-11-26 位置优化,用户:「放执行/思考这行,消息框上方右侧」):
 *  小 pill(🥚 N)挂状态行右侧,点开 Popover 列表逐条取消;取代原全宽独立提示行。
 *  空列表返回 null(busy 行/兜底右对齐行统一用它)。 */
function IncubatorBadge({
  items,
  cancel,
  t,
  align,
}: {
  items: { id: string; text: string; status: string }[];
  cancel: (id: string) => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
  align?: "start" | "center" | "end";
}) {
  if (items.length === 0) return null;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t("codexpane.incubating", { n: items.length })}
          title={t("codexpane.incubating", { n: items.length })}
          onMouseDown={(e) => e.stopPropagation()}
          className="flex shrink-0 items-center gap-1 rounded bg-[var(--mx-border)] px-1.5 py-0.5 text-[10px] text-[var(--mx-muted)] transition-colors hover:bg-[var(--mx-hover-bg)] hover:text-[var(--mx-text)]"
        >
          <IconEgg size={11} />
          {items.length}
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align={align ?? "end"}
        sideOffset={4}
        onOpenAutoFocus={(e) => e.preventDefault()}
        className="mx-menu mx-scroll-pretty max-h-[50vh] w-[380px] max-w-[calc(100vw-2rem)] overflow-y-auto border border-[var(--mx-border)] bg-[var(--mx-surface)] p-1.5 shadow-xl"
      >
        <div className="px-1.5 pb-1 pt-0.5 text-[11px] text-[var(--mx-faint)]">{t("codexpane.incubateListTitle")}</div>
        {items.map((it) => (
          <div key={it.id} className="group/inc flex items-start gap-2 rounded px-1.5 py-1 hover:bg-[var(--mx-hover-bg)]">
            <span className="mt-0.5 shrink-0 text-[10px] text-[var(--mx-faint)]">
              {it.status === "queued" ? t("codexpane.incubateQueued") : t("codexpane.incubatePending")}
            </span>
            <span className="min-w-0 flex-1 break-all text-[12px] leading-snug text-[var(--mx-text)]" title={it.text}>
              {it.text}
            </span>
            <button
              type="button"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => cancel(it.id)}
              className="shrink-0 rounded bg-[var(--mx-border)] px-1.5 py-0.5 text-[10px] text-[var(--mx-muted)] opacity-0 transition-opacity group-hover/inc:opacity-100 hover:bg-[var(--mx-danger-bg)] hover:text-[var(--mx-danger)]"
            >
              {t("codexpane.incubateCancel")}
            </button>
          </div>
        ))}
      </PopoverContent>
    </Popover>
  );
}

function IconStop() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <rect x="6" y="6" width="12" height="12" rx="2" />
    </svg>
  );
}

function IconWarn() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
      <path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
      <path d="M12 9v4M12 17h.01" />
    </svg>
  );
}
