import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useTranslation } from "react-i18next";
import { useSettings } from "../settings/SettingsProvider";
import { DEFAULT_FONT_SIZE } from "../settings";
import { colorWithAlpha } from "../domain/bg";
import { useTheme } from "../theme/ThemeProvider";
import { isLightTheme } from "../domain/themes";
import type { ProjectId, ProjectSnapshot } from "../domain/projects";
import type { ShellKind, PaneNode, PaneLeaf, PaneRef, SplitDirection, PaneTab } from "../domain/paneTree";
import type { ProjectRecord } from "../domain/appState";
import {
  addTab,
  closePane,
  closeTab,
  createTab,
  defaultPaneTree,
  findPane,
  findPaneByTabId,
  findSplitContaining,
  focusPane,
  getActiveTab,
  listPanes,
  paneShareToRatio,
  ratioToPaneShare,
  renameTab,
  setActiveTab,
  setSplitRatio,
  splitPaneWithPane,
  surfaceKey,
  transportKey,
  EXPAND_PANE_SHARE,
  MAIN_PANE_DEFAULT_SHARE,
} from "../domain/paneTree";
import { SHELL_KIND_META } from "../domain/shellKinds";
import type { PinnedLayout } from "../domain/pinnedLayout";
import {
  MAX_PINNED_PROJECTS,
  chunkByGroups,
  loadPinnedLayout,
  loadPinnedProjectIds,
  resolveGroups,
  savePinnedLayout,
  savePinnedProjectIds,
} from "../domain/pinnedLayout";
import { isTuiTool, TUI_TOOLS, toolPromptSpec, YAZI_DEPS, type PromptSpec } from "../domain/toolInstall";
import type { TerminalTransport } from "../domain/terminalTransport";
import { TauriPtyTransport } from "../domain/tauriPtyTransport";
import { ClaudeTransport } from "../domain/claudeTransport";
import { useClaudeStatuses } from "../domain/claudeStatusRegistry";
import { PROVIDER_CHANGED_EVENT } from "../domain/claudeProviders";
import { CODEX_PROVIDER_CHANGED_EVENT } from "../domain/codexProviders";
import { CodexTransport } from "../domain/codexTransport";
import { useCodexStatuses } from "../domain/codexStatusRegistry";
import { ShellRunTransport } from "../domain/shellRunTransport";
import {
  createFleetWorker,
  fleetPaneCwd,
  listFleetWorkers,
  setFleetWorkerTab,
  type FleetWorkerView,
} from "../domain/fleet";
import type { FleetDispatchPayload } from "../domain/conductor";
import { ShellMenuExtrasContext, type ShellMenuExtraItem } from "../domain/shellMenuExtras";
import { ProjectColumn } from "./ProjectColumn";
import { ShellSidebar } from "./ShellSidebar";
import { StatusBar } from "./StatusBar";
import { TopProjectBar } from "./TopProjectBar";
import { SettingsPage, type SettingsTab } from "./SettingsModal";
import { InstallPromptModal } from "./InstallPromptModal";
import { Toast } from "./ui/Toast";
import { FleetIcon } from "./ui/FleetIcon";
import { FleetCreateDialog } from "./FleetCreateDialog";

type AppShellProps = {
  projects: ProjectSnapshot[];
  activeProjectId: ProjectId | null;
  onSelectProject: (projectId: ProjectId) => void;
  onAddProject?: () => void;
  /** 删除项目:后端 kill 该项目 PTY + 移除记录 + 落盘,返回最新 snap(由 App 同步)。 */
  onCloseProject?: (projectId: ProjectId) => Promise<void> | void;
  /** 把项目弹出为独立窗口(主窗口模式专用)。 */
  onDetachProject?: (projectId: ProjectId) => void;
  /** 已弹出为独立窗口的项目集合(主窗口模式下隐藏这些项目的终端列)。 */
  detachedProjectIds?: Set<ProjectId>;
  /** 独立项目窗口模式:顶栏降级为精简态(只显项目名 + dock back),不渲染项目切换。 */
  singleProjectMode?: boolean;
  /** 本窗口 label(main / workspace-N):钉住集合 localStorage 分桶键。缺省 "main"。 */
  windowLabel?: string;
  /** 独立窗口「回到主窗口」回调(关掉自己,后端 emit 事件让主窗口恢复显示)。 */
  onDockBack?: () => void;
  /** 最近项目历史(+ 菜单「历史项目」数据源;已打开的项前端过滤不显示)。 */
  recentProjects?: ProjectRecord[];
  /** + 菜单历史项点击:恢复该项目并钉住(AppShell 负责钉住态)。 */
  onOpenRecent?: (rootPath: string) => Promise<ProjectId | null>;
  /** + 菜单历史项 ✕:从历史删除记录。 */
  onRemoveRecent?: (rootPath: string) => void;
  /** 历史项右键「在新窗口打开」:恢复该项目并弹独立项目窗口。 */
  onOpenRecentToWindow?: (rootPath: string) => void | Promise<void>;
  /** + 菜单「新窗口」:新建空白工作台窗口。 */
  onNewWindow?: () => void;
};

/** 简单自增 id 生成(运行期唯一即可,持久化用的是后端已有 id)。 */
let idCounter = 1;
function nextId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${idCounter++}`;
}

/**
 * 主窗口两段式布局:顶部项目栏 + (左栏 shell 列表 | 中央 pane tree 分屏)。
 *
 * 两个正交维度:分屏(空间,pane tree)+ tab(栈层,每 pane 内叠多个终端)。
 * 身份用复合键贯穿 transport 池 / React key / 焦点:
 * - pane 级:`(projectId, paneId)` —— 左栏图标 / 分屏树 / 焦点。
 * - tab 级:`(projectId, paneId, tabId)` —— transport 池(一个 tab = 一个 PTY)。
 * transport 按 triple key 池化,tab 生命周期内稳定;切 tab 不换 transport(PTY 常驻)。
 */
export function AppShell({
  projects,
  activeProjectId,
  onSelectProject,
  onAddProject,
  onCloseProject,
  onDetachProject,
  detachedProjectIds,
  singleProjectMode,
  windowLabel,
  onDockBack,
  recentProjects,
  onOpenRecent,
  onRemoveRecent,
  onOpenRecentToWindow,
  onNewWindow,
}: AppShellProps) {
  const { t } = useTranslation();
  // 全局设置:全局 fontSize(驱动 chrome 等比缩放,见下方 effect)+ 背景图。
  const { fontSize, bgSetting } = useSettings();

  // chrome 等比缩放:全局 fontSize(默认 14 为 1.0)驱动顶栏/状态栏/侧栏/pane 头/tab/chip 的
  // 高宽与 chrome 字号。在 documentElement 上覆写 CSS 变量:inline style 优先级高于 app.css
  // 的 :root 默认值,且 Radix portal 弹层(portal 到 body 下)也能继承。text-xs/text-sm 是
  // Tailwind v4 主题变量(utility 编译为 var() 引用),一并覆写 -> 所有 text-xs/text-sm 用法
  // 零组件改动全局缩放;line-height 用无单位值随 font-size 自动等比。
  useEffect(() => {
    const scale = fontSize / DEFAULT_FONT_SIZE;
    const r = document.documentElement.style;
    const px = (v: number) => `${Math.round(v * scale)}px`;
    r.setProperty("--mx-titlebar-h", px(36));
    r.setProperty("--mx-statusbar-h", px(26));
    r.setProperty("--mx-sidebar-w", px(44));
    r.setProperty("--mx-sidebar-icon", px(32));
    r.setProperty("--mx-paneheader-h", px(28));
    r.setProperty("--mx-tab-h", px(24));
    r.setProperty("--mx-chip-h", px(26));
    r.setProperty("--mx-ui-fs", px(12));
    r.setProperty("--mx-ui-fs-lg", px(16));
    r.setProperty("--mx-ui-fs-sm", px(11));
    r.setProperty("--mx-ui-fs-xs", px(10));
    r.setProperty("--text-xs", px(12));
    r.setProperty("--text-sm", px(14));
    r.setProperty("--text-xs--line-height", "1.3333");
    r.setProperty("--text-sm--line-height", "1.4286");
  }, [fontSize]);

  // 背景图玻璃化覆写(详见 docs/theme-guide.md「背景图兼容」)。背景开启时按层级覆写表面 token:
  // - --mx-bg / --mx-editor-bg → transparent:主窗口底与内容区/终端底完全透,背景图直接透出;
  // - --mx-card-bg @0.82:输入框/卡片半透明玻璃(可读但有层次);
  // - --mx-tabbar-bg @0.72:顶栏/底栏/pane 头 tabs 半透明。0.72/0.82 是不透明度**上限**
  //   (colorWithAlpha 预乘原 alpha):实色主题(one-dark #21252b)被压到半透玻璃;
  //   midnight 的 tabbar 本就是 0.055 淡罩,预乘后保持淡罩透出背景——若硬替换 alpha
  //   会把淡罩抬成实色块,背景反而被 pane tabs 挡住(v0.1.5 的 bug)。
  // 未覆写的 token(--mx-surface/--mx-border/文字色)保持主题原色,保证弹层/边框/文字可读。
  // 先 removeProperty 再读 computedStyle 取主题原值(非上次覆写值);主题切换后 effect 重跑。
  //
  // **顺序坑**:React effect 自底向上执行,ThemeProvider(父级)写 `html[data-theme]` 的
  // effect 在本组件(子级)**之后**才跑。若不先自己把 data-theme 同步到目标主题,下面
  // getComputedStyle 读到的是**上一个主题**的变量值,玻璃色就全算成旧主题的 —— 背景图
  // 开着切主题,卡片/顶栏颜色错乱(2026-10-19 实证)。等价于「清覆写 → 设主题 → 重建」
  // 三步,但只动 token 层,背景图层不卸载,无闪烁。
  const { themeId: bgThemeId } = useTheme();
  useEffect(() => {
    const r = document.documentElement.style;
    r.removeProperty("--mx-bg");
    r.removeProperty("--mx-editor-bg");
    r.removeProperty("--mx-card-bg");
    r.removeProperty("--mx-tabbar-bg");
    if (!bgSetting.path) return;
    document.documentElement.dataset.theme = bgThemeId;
    r.setProperty("--mx-bg", "transparent");
    r.setProperty("--mx-editor-bg", "transparent");
    const cs = getComputedStyle(document.documentElement);
    const cardOrig = cs.getPropertyValue("--mx-card-bg").trim();
    const cardGlass = cardOrig ? colorWithAlpha(cardOrig, 0.82) : null;
    if (cardGlass) r.setProperty("--mx-card-bg", cardGlass);
    const tabbarOrig = cs.getPropertyValue("--mx-tabbar-bg").trim();
    const tabbarGlass = tabbarOrig ? colorWithAlpha(tabbarOrig, 0.72) : null;
    if (tabbarGlass) r.setProperty("--mx-tabbar-bg", tabbarGlass);
  }, [bgSetting.path, bgThemeId]);
  // 每项目一棵 pane tree(从 workspace.paneTree 初始化;deriver 已迁移旧形态到 tabs)。
  const [treesByProject, setTreesByProject] = useState<Record<string, PaneNode>>(() => {
    const init: Record<string, PaneNode> = {};
    for (const p of projects) init[p.id] = p.workspace.paneTree;
    return init;
  });
  // 钉住到并排视图的项目:localStorage 按窗口轻持久化(重启恢复钉住并排;独立项目窗口
  // singleProjectMode 无钉住 UI,不参与——否则同 origin localStorage 会把主窗口钉住集合
  // 串进独立窗口,hydrate 单项目过滤后写回空集反向清掉主窗口的钉住)。写回时过滤已
  // close 的项目 ID(顺带清洗残留),读取截断上限。与 pinnedLayout 同域,见 pinnedLayout.ts。
  const pinnedStorageKey = singleProjectMode ? null : `mx.pinnedProjects.${windowLabel ?? "main"}`;
  const [pinnedProjectIds, setPinnedProjectIds] = useState<string[]>(() =>
    pinnedStorageKey ? loadPinnedProjectIds(pinnedStorageKey) : [],
  );
  useEffect(() => {
    if (!pinnedStorageKey) return;
    savePinnedProjectIds(
      pinnedStorageKey,
      pinnedProjectIds.filter((id) => projects.some((p) => p.id === id)).slice(0, MAX_PINNED_PROJECTS),
    );
  }, [pinnedStorageKey, pinnedProjectIds, projects]);
  // 并排布局偏好(流向+分组):localStorage 轻持久化(与 bgSetting 同模式,纯视觉不走后端)。
  // 不进 SettingsProvider:唯一消费者是 AppShell。groups 存用户上次点选形态,渲染期归一。
  const [pinnedLayout, setPinnedLayout] = useState<PinnedLayout>(loadPinnedLayout);
  const changePinnedLayout = useCallback((patch: Partial<PinnedLayout>) => {
    setPinnedLayout((prev) => {
      const next = { ...prev, ...patch };
      savePinnedLayout(next);
      return next;
    });
  }, []);
  // 焦点:复合身份(哪个项目的哪个 pane)。tab 级 active 存在树里(activeTabId)。
  const [focused, setFocused] = useState<PaneRef | null>(null);
  // ◱ 展开态记忆:splitKey(projectId::splitId)→ { 触发展开的 paneId, 展开前该 pane 的占比 }。
  // 有记忆项 = 该 split 的主体 pane 展开中;还原时回填记忆值——用户拖拽的手感比例不再被吞
  // (旧实现还原一律吸附 0.6)。手动拖拽分隔线落盘会清掉对应记忆(用户接管比例);跨重启不持久化
  // (会话内记忆足够,持久化需扩后端 PaneNode 结构,暂不做)。
  const [expandPrevMap, setExpandPrevMap] = useState<Map<string, { paneId: string; prevShare: number }>>(
    () => new Map(),
  );

  // 安装提示模态内容(TUI 工具未安装 / yazi 缺依赖)。null=不显示。
  const [installPrompt, setInstallPrompt] = useState<PromptSpec | null>(null);

  // AI tab 限额提示(每工作目录每 provider 限 1 个 claudepane/codexpane tab;超限建 tab
  // 被拒时弹)。null=不显示;4s 自动消失 + ✕ 手动关。
  const [aiLimitToast, setAiLimitToast] = useState<string | null>(null);

  // git 分支缓存:rootPath → branch(null=已查且非 git;undefined=未查)。按项目根去重。
  const [gitBranchByRoot, setGitBranchByRoot] = useState<Record<string, string | null | undefined>>({});

  // transport 池:transportKey(projectId,paneId,tabId) → transport。一个 tab 一个 PTY,存活期复用。
  const transportsRef = useRef<Map<string, TerminalTransport>>(new Map());
  // claude transport 池:同 triple key → ClaudeTransport。claudepane tab 专用,与 PTY 池并列。
  // messages 存 transport 实例(跨 ClaudePane unmount 存活),切 tab 不丢(onEvents 回放)。
  const claudeTransportsRef = useRef<Map<string, ClaudeTransport>>(new Map());
  // codex transport 池:同 triple key -> CodexTransport。codexpane tab 专用,与 claude 池并列。
  // messages 存 transport 实例(跨 CodexPane unmount 存活),切 tab 不丢(onEvents 回放)。
  const codexTransportsRef = useRef<Map<string, CodexTransport>>(new Map());
  // `!` 命令 transport 池:同 triple key → ShellRunTransport。与 claude 池并列,生命周期同管。
  const shellRunTransportsRef = useRef<Map<string, ShellRunTransport>>(new Map());
  const pendingResumeRef = useRef<
    Map<string, { provider: "claude" | "codex"; sessionId: string; cwd: string | null }>
  >(new Map());
  // 用户本会话内**手动新建**的 claude tab id(handleAddTab 标记):这些 tab 首启保持全新会话;
  // 不在集合里的 claude tab = hydrate 恢复的上次会话 tab → getClaudeTransport 建池时启用
  // 「默认恢复最近会话」(enableAutoResumeLatest,见 ClaudeTransport.startSession)。
  const manualAddedTabIdsRef = useRef<Set<string>>(new Set());
  // tabId → tab.cwd 映射(仅记有自定义 cwd 的 tab):transport 池化函数建实例时优先读
  // tab 自身 cwd(Fleet Worker 的 worktree、SessionBrowser 恢复的异 cwd 会话),无则回退
  // 项目根。tab.cwd 存在 pane tree 里,但池化函数签名只拿 (projectId, paneId, tabId),
  // 不方便每次遍历树——此映射在树变化处(commitTree)全量重建,读侧 O(1)。
  // 没有 pendingResume 注入时(SessionBrowser 恢复走了 pending,不会走到这里)兜底用。
  const tabCwdsRef = useRef<Map<string, string>>(new Map());

  // pane 实际尺寸(由 TerminalPane 的 ResizeObserver 上报,按 pane 复合键存):供分屏方向自适应。
  const paneRectsRef = useRef<Map<string, { width: number; height: number }>>(new Map());

  // 新项目进来时补建空树(open_project 后);同时把 hydrate 树里的 tab cwd 灌进
  // tabCwdsRef(commitTree 只覆盖运行期树变更,hydrate 初始树不走 commitTree)。
  useEffect(() => {
    setTreesByProject((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const p of projects) {
        if (!next[p.id]) {
          next[p.id] = p.workspace.paneTree;
          changed = true;
        }
        for (const tab of listPanes(p.workspace.paneTree).flatMap((pane) => pane.tabs)) {
          if (tab.cwd) tabCwdsRef.current.set(tab.id, tab.cwd);
        }
      }
      return changed ? next : prev;
    });
  }, [projects]);

  // 内置供应商切换完成(设置 → 模型 → 启用,见 domain/claudeProviders):对池内所有
  // ClaudeTransport 调 refreshIfSettingsChanged —— settings.json env 已变,该命令 kill +
  // --resume 重启长进程拾取新 BASE_URL/TOKEN/MODEL;busy(运行中)或未启动的静默跳过
  // (运行中不打断轮次,用户下次点模型选择器时再触发)。
  useEffect(() => {
    const onProviderChanged = () => {
      for (const t of claudeTransportsRef.current.values()) void t.refreshIfSettingsChanged();
    };
    window.addEventListener(PROVIDER_CHANGED_EVENT, onProviderChanged);
    return () => window.removeEventListener(PROVIDER_CHANGED_EVENT, onProviderChanged);
  }, []);

  // codex 侧同构事件(见 domain/codexProviders):每轮新进程自动读最新 config.toml,无需
  // 重启——仅刷新池内 CodexTransport 的 meta.model 显示(refreshIfConfigChanged)。
  useEffect(() => {
    const onCodexProviderChanged = () => {
      for (const t of codexTransportsRef.current.values()) void t.refreshIfConfigChanged();
    };
    window.addEventListener(CODEX_PROVIDER_CHANGED_EVENT, onCodexProviderChanged);
    return () => window.removeEventListener(CODEX_PROVIDER_CHANGED_EVENT, onCodexProviderChanged);
  }, []);

  // 可见项目:钉住集合(去重、保序)并入 active,保证选中项目始终在中央;为空回退 [active]。
  // 主窗口模式:过滤掉已弹出为独立窗口的项目(它们由独立窗口独占,主窗口不再渲染终端列)。
  // 单项目模式:detachedProjectIds 为空集,不参与过滤,projects(单一项)原样可见。
  const visibleProjectIds = useMemo(() => {
    const detached = detachedProjectIds ?? new Set<ProjectId>();
    const ids: string[] = [];
    const pushIfVisible = (id: string) => {
      if (ids.includes(id)) return;
      if (detached.has(id)) return; // 已弹出 → 主窗口隐藏
      if (!projects.some((p) => p.id === id)) return;
      ids.push(id);
    };
    for (const id of pinnedProjectIds) pushIfVisible(id);
    if (activeProjectId) pushIfVisible(activeProjectId);
    return ids;
  }, [pinnedProjectIds, activeProjectId, projects, detachedProjectIds]);

  const visibleProjects = useMemo(
    () => visibleProjectIds.map((id) => projects.find((p) => p.id === id)).filter((p): p is ProjectSnapshot => !!p),
    [visibleProjectIds, projects],
  );

  // 注:单项目可见性由 visibleProjectIds 回退 [active] 保证,无需自动钉住。
  // 历史上这里曾「唯一可见项目自动钉住」,会把默认/单项目钉进 pinnedProjectIds(
  // 且后续不自动取消),导致下拉切换时误触发「旧 active 已钉住 -> 新选也钉住」的副作用。
  // 已移除:pin 完全由用户显式动作(●/○、右键、+ 菜单历史项)驱动。

  // 拉取可见项目的 git 分支:新项目立即查一次 + 15s 低频轮询刷新(切分支后状态栏
  // 跟随更新;.git/HEAD 读取是亚毫秒级本地 IO,轮询开销可忽略)。值未变化时保持
  // 原引用(state 浅比较 no-op),避免轮询引发的连锁重渲染。
  useEffect(() => {
    let alive = true;
    const refresh = (rootPaths: string[]) => {
      if (rootPaths.length === 0) return;
      Promise.all(
        rootPaths.map(async (rp) => {
          try {
            const branch = await invoke<string | null>("get_git_branch", { rootPath: rp });
            return [rp, branch] as const;
          } catch {
            return [rp, null] as const;
          }
        }),
      ).then((entries) => {
        if (!alive) return;
        setGitBranchByRoot((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const [rp, branch] of entries) {
            if (next[rp] !== branch) {
              next[rp] = branch;
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      });
    };
    // 缓存中未查过的立即查;已查过的等轮询兜底。
    const missing = Array.from(
      new Set(visibleProjects.map((p) => p.rootPath).filter((rp) => gitBranchByRoot[rp] === undefined)),
    );
    refresh(missing);
    const timer = window.setInterval(() => {
      refresh(Array.from(new Set(visibleProjects.map((p) => p.rootPath))));
    }, 15000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [visibleProjects, gitBranchByRoot]);


  // transport 池取/建:triple key 不变则复用同一实例。一个 tab = 一个 transport = 一个 PTY。
  const getTransport = useCallback(
    (projectId: string, paneId: string, tabId: string): TerminalTransport => {
      const pool = transportsRef.current;
      const key = transportKey(projectId, paneId, tabId);
      let t = pool.get(key);
      if (!t) {
        const transport = new TauriPtyTransport(projectId);
        // codex 已迁移到自渲染 CodexPane(codexpane),pendingResume 的 codex 分支在
        // getCodexTransport 消费(注入 transport.setResumeSessionId),PTY 不再处理。
        pool.set(key, transport);
        return transport;
      }
      return t;
    },
    [],
  );

  // claude transport 池取/建:同 triple key 复用同一实例。一个 claudepane tab = 一个 ClaudeTransport。
  // tab 存活期复用,移除时 stop(unlisten)+ invoke kill_claude(后端 kill 子进程)。
  const getClaudeTransport = useCallback(
    (projectId: string, paneId: string, tabId: string): ClaudeTransport => {
      const pool = claudeTransportsRef.current;
      const key = transportKey(projectId, paneId, tabId);
      let t = pool.get(key);
      if (!t) {
        // 传项目根作 claude 进程 cwd:否则 claude 跑在应用启动目录(muxy_rust),
        // meta.cwd 回填错误 → `!命令` 也跑错目录。
        const rootPath = projects.find((p) => p.id === projectId)?.rootPath;
        // registryKey 传给 transport,使 emit 出口据此上报 summary 到 claudeStatusRegistry(供
        // StatusBar 跨 tab 汇总);paneId 由 transport 创建后补全(setRegistryPaneId)。
        const pending = pendingResumeRef.current.get(key);
        // cwd 优先级:显式恢复注入 > tab 自身 cwd(Fleet Worker worktree 等) > 项目根。
        const cwd = pending?.provider === "claude" ? pending.cwd : (tabCwdsRef.current.get(tabId) ?? rootPath);
        t = new ClaudeTransport(projectId, tabId, cwd, key);
        t.setRegistryPaneId(paneId);
        if (pending?.provider === "claude") {
          t.setResumeSessionId(pending.sessionId);
          pendingResumeRef.current.delete(key);
        }
        // 2026-12-07 用户需求改向:hydrate 恢复的 claude tab 不再静默 autoResumeLatest,
        // 改由 ClaudePane 出「继续之前的任务?」询问卡(快捷点击继续/新会话)——知情
        // 选择权替代全自动(enableAutoResumeLatest API 保留,transport 语义不变)。
        pool.set(key, t);
      } else {
        // 复用实例时确保 paneId 已补全(detach/重连等场景 key 不变但 paneId 可能缺失)。
        t.setRegistryPaneId(paneId);
      }
      return t;
    },
    [projects],
  );

  // `!` 命令 transport 池取/建:同 triple key 复用同一实例。与 getClaudeTransport 同构。
  const getShellRunTransport = useCallback(
    (projectId: string, paneId: string, tabId: string): ShellRunTransport => {
      const pool = shellRunTransportsRef.current;
      const key = transportKey(projectId, paneId, tabId);
      let t = pool.get(key);
      if (!t) {
        t = new ShellRunTransport(projectId, tabId);
        pool.set(key, t);
      }
      return t;
    },
    [],
  );

  // codex transport 池取/建:同 triple key 复用同一实例。一个 codexpane tab = 一个 CodexTransport。
  // 与 getClaudeTransport 同构:传项目根作 cwd(-C 参数)、registryKey 上报 codexStatusRegistry、
  // 消费 pendingResume(codex 分支,SessionBrowser 恢复历史会话 -> setResumeSessionId)。
  const getCodexTransport = useCallback(
    (projectId: string, paneId: string, tabId: string): CodexTransport => {
      const pool = codexTransportsRef.current;
      const key = transportKey(projectId, paneId, tabId);
      let t = pool.get(key);
      if (!t) {
        const rootPath = projects.find((p) => p.id === projectId)?.rootPath;
        const pending = pendingResumeRef.current.get(key);
        // cwd 优先级同 getClaudeTransport:显式恢复注入 > tab 自身 cwd > 项目根。
        const cwd = pending?.provider === "codex" ? pending.cwd : (tabCwdsRef.current.get(tabId) ?? rootPath);
        t = new CodexTransport(projectId, tabId, cwd, key);
        t.setRegistryPaneId(paneId);
        if (pending?.provider === "codex") {
          t.setResumeSessionId(pending.sessionId);
          pendingResumeRef.current.delete(key);
        } else if (!manualAddedTabIdsRef.current.has(tabId)) {
          // hydrate 恢复的 codex tab:首启默认接续本 cwd 最近一条历史会话(与 claude 同构,
          // 见 ClaudeTransport.startSession;拉取/认领/降级逻辑在 transport.send 首轮)。
          t.enableAutoResumeLatest();
        }
        pool.set(key, t);
      } else {
        t.setRegistryPaneId(paneId);
      }
      return t;
    },
    [projects],
  );

  /** 把某项目的新 tree 写入本地 + 落盘后端。 */
  const commitTree = useCallback((projectId: ProjectId, next: PaneNode) => {
    setTreesByProject((prev) => ({ ...prev, [projectId]: next }));
    // 重建该项目 tabId→cwd 映射(tabCwdsRef 只记非空 cwd;跨项目 tabId 天然唯一:
    // nextId("tab") 全局递增 + hydrate 的 tab id 来自各自 state 树,互不冲突)。
    // 先清该项目旧项再写入新项,防关闭 tab 后映射残留。
    for (const tab of listPanes(next).flatMap((p) => p.tabs)) {
      if (tab.cwd) tabCwdsRef.current.set(tab.id, tab.cwd);
      else tabCwdsRef.current.delete(tab.id);
    }
    invoke("save_pane_tree", { projectId, paneTree: next }).catch((err) => {
      console.warn("[AppShell] save_pane_tree failed:", err);
    });
  }, []);

  /**
   * AI tab 限额:同一工作目录每 provider(claude/codex)只允许 1 个自渲染 AI tab。
   *
   * 口径:tab 的 cwd 即会话工作目录——项目根(主仓会话)或 fleet worktree(worker 会话,
   * 其 tab cwd=worktree 路径,自身占该 worktree 的额度,天然覆盖「fleet pane 也不能再开
   * 同目录第二个 AI」)。要并行 → Fleet Worker 建新 worktree(每个 worker 一个目录一个
   * 会话,互不挤占)。spawnFleetTab 不经过此判定(fleet 本身就是并行逃生阀)。
   * 归一:大小写与尾部斜杠(Windows 路径不区分大小写)。无 cwd 的 AI tab 按项目根归类。
   */
  const aiTabLimitExceeded = useCallback(
    (projectId: ProjectId, kind: ShellKind, cwd: string | undefined | null): boolean => {
      if (kind !== "claudepane" && kind !== "codexpane") return false;
      const tree = treesByProject[projectId];
      if (!tree) return false;
      const rootPath = projects.find((p) => p.id === projectId)?.rootPath ?? "";
      const norm = (d: string | undefined | null) =>
        (d ?? rootPath).replace(/[\\/]+$/, "").toLowerCase();
      const want = norm(cwd);
      for (const tab of listPanes(tree).flatMap((p) => p.tabs)) {
        if (tab.shellKind !== kind) continue;
        if (norm(tab.cwd) === want) return true;
      }
      return false;
    },
    [treesByProject, projects],
  );

  /** AI 限额 toast:置消息 + 4s 自动消失(先清旧计时器,重复触发时重新计时)。 */
  const showAiLimitToast = useCallback((msg: string) => {
    setAiLimitToast(msg);
  }, []);
  useEffect(() => {
    if (!aiLimitToast) return;
    const timer = window.setTimeout(() => setAiLimitToast(null), 4000);
    return () => window.clearTimeout(timer);
  }, [aiLimitToast]);

  /**
   * 拖拽分屏分隔线调比例。commit=false(拖拽中):只更新内存态 treesByProject,不刷后端
   * (高频 pointermove 落盘会刷屏);commit=true(松手):走 commitTree 落盘 save_pane_tree。
   * splitId 带 keyPrefix(projectId::split-...),而树里 split.id 不带前缀,定位前剥掉。
   * source="expand" 表示来自 ◱ 展开/还原(自带记忆管理);默认(拖拽松手)清掉该 split 的
   * 展开记忆——用户手动接管比例后,◱ 回到「展开」语义,不再原地「还原」。
   */
  const handleSetSplitRatio = useCallback(
    (projectId: ProjectId, splitId: string, ratio: number, commit: boolean, source?: "expand") => {
      // 用函数式更新读最新树:拖拽中 onMove 闭包可能持有旧 handleSetSplitRatio,
      // 经 setState updater 总是拿到 prev 最新值,避免基于过期树计算。
      const prefix = `${projectId}::`;
      const bareId = splitId.startsWith(prefix) ? splitId.slice(prefix.length) : splitId;
      if (commit && source !== "expand") {
        setExpandPrevMap((m) => {
          const key = surfaceKey(projectId, bareId);
          if (!m.has(key)) return m;
          const next = new Map(m);
          next.delete(key);
          return next;
        });
      }
      setTreesByProject((prev) => {
        const cur = prev[projectId];
        if (!cur) return prev;
        const next = setSplitRatio(cur, bareId, ratio);
        if (next === cur) return prev;
        if (commit) {
          // commit:落盘(异步 invoke,不阻塞);内存态也更新。
          invoke("save_pane_tree", { projectId, paneTree: next }).catch((err) => {
            console.warn("[AppShell] save_pane_tree failed:", err);
          });
        }
        return { ...prev, [projectId]: next };
      });
    },
    [],
  );

  /**
   * AI pane ◱ 展开/还原:定位包含该 pane 的最近 split,调它**自身**的占比。展开 = 记住当前
   * 占比后提到 EXPAND_PANE_SHARE;已展开(该 split 的记忆项就是本 pane)再点 = 还原到记忆值。
   * 占比↔ratio 换算(split.ratio 是第一子占比,pane 在第二侧要取反)收在 paneTree 的
   * ratioToPaneShare/paneShareToRatio。单 pane 项目(不在任何 split 中)no-op。
   */
  const handleToggleExpandPane = useCallback(
    (projectId: ProjectId, paneId: string) => {
      const cur = treesByProject[projectId];
      if (!cur) return;
      const split = findSplitContaining(cur, paneId);
      if (!split) return;
      const key = surfaceKey(projectId, split.splitId);
      const entry = expandPrevMap.get(key);
      if (entry && entry.paneId === paneId) {
        // 还原:回展开前的手感比例,清记忆。
        handleSetSplitRatio(projectId, key, paneShareToRatio(entry.prevShare, split.paneIsFirst), true, "expand");
        setExpandPrevMap((m) => {
          if (!m.has(key)) return m;
          const next = new Map(m);
          next.delete(key);
          return next;
        });
        return;
      }
      // 展开:记忆当前占比(同 split 其他 pane 已展开时,还原目标取主体默认占比,不吞语义)。
      const prevShare = entry ? MAIN_PANE_DEFAULT_SHARE : ratioToPaneShare(split.ratio, split.paneIsFirst);
      handleSetSplitRatio(projectId, key, paneShareToRatio(EXPAND_PANE_SHARE, split.paneIsFirst), true, "expand");
      setExpandPrevMap((m) => new Map(m).set(key, { paneId, prevShare }));
    },
    [treesByProject, handleSetSplitRatio, expandPrevMap],
  );

  /**
   * 各项目处于「◱ 展开」态的 pane 集合(由 expandPrevMap 反查:记忆项的 paneId 即展开中的
   * 主体 pane)。供 pane 头部 ◱ 按钮切换图标/文案(◱ 展开 / ◫ 还原)。
   */
  const expandedPaneIdsByProject = useMemo(() => {
    const out = new Map<string, Set<string>>();
    if (expandPrevMap.size === 0) return out;
    for (const [pid, tree] of Object.entries(treesByProject)) {
      for (const pane of listPanes(tree)) {
        const split = findSplitContaining(tree, pane.id);
        if (!split) continue;
        if (expandPrevMap.get(surfaceKey(pid, split.splitId))?.paneId === pane.id) {
          const set = out.get(pid) ?? new Set<string>();
          set.add(pane.id);
          out.set(pid, set);
        }
      }
    }
    return out;
  }, [treesByProject, expandPrevMap]);

  /**
   * 重命名某项目某 pane 的某 tab 标题(笔记 pane 随 md 一级标题更新用)。
   * 短锁改 tree + commitTree 落盘;标题未变时 renameTab 原样返回不触发写入。
   */
  const handleRenameTab = useCallback(
    (projectId: ProjectId, paneId: string, tabId: string, title: string) => {
      const cur = treesByProject[projectId];
      if (!cur) return;
      const next = renameTab(cur, paneId, tabId, title);
      if (next !== cur) commitTree(projectId, next);
    },
    [treesByProject, commitTree],
  );

  // 聚焦某项目的某 pane,并把该项目设为 active(状态行上下文跟随)。
  const focusPaneRef = useCallback(
    (projectId: string, paneId: string) => {
      setFocused({ projectId, paneId });
      if (projectId !== activeProjectId) onSelectProject(projectId);
    },
    [activeProjectId, onSelectProject],
  );

  /**
   * TUI 工具安装守卫(合并本体 + 依赖检测:一次 invoke、一次模态)。
   *
   * 新建 TUI 窗口(lazygit/yazi/fresh)前探测本体是否在 PATH;yazi 额外探测其依赖(当前仅 `file`)。
   * 据缺失组合弹【单个】模态,避免「先弹工具、装完再弹依赖」的二次提示:
   * - 本体缺 → 弹模态(本体命令组,缺失依赖作为附加组 extras 一并展示)、返回 false(调用方据此中断建 tab);
   * - 本体在、仅依赖缺 → 弹模态(仅依赖命令组)、返回 true(不阻止,yazi 仍能启动,仅功能降级);
   * - 都在(或非 TUI 工具)→ 放行 true。非 Tauri 环境 invoke reject → catch 兜底放行,不阻断 mock 演示。
   */
  const ensureToolAndDeps = useCallback(async (kind: ShellKind): Promise<boolean> => {
    if (!isTuiTool(kind)) return true;
    const detect = TUI_TOOLS[kind].detect;
    const deps = kind === "yazi" ? YAZI_DEPS : [];
    try {
      const result = await invoke<Record<string, boolean>>("check_commands_installed", {
        commands: [detect, ...deps.map((d) => d.detect)],
      });
      const toolMissing = !result[detect];
      const missingDeps = deps.filter((d) => !result[d.detect]);
      if (toolMissing) {
        // 本体缺 → 阻止建 tab。把缺失依赖挂到 extras,一次弹完。
        const base = toolPromptSpec(kind);
        setInstallPrompt(
          missingDeps.length > 0 ? { ...base, extras: missingDeps.map((d) => d.spec) } : base,
        );
        return false;
      }
      // 本体在、仅依赖缺 → 不阻止,仅警告(YAZI_DEPS 当前仅 file 一项,取首个)。
      if (missingDeps.length > 0) setInstallPrompt(missingDeps[0].spec);
      return true;
    } catch {
      return true;
    }
  }, []);

  // 分屏并指定新 pane 的 shell 类型:自适应方向 + 新 pane 复制当前 pane 的 tab 栈(但首 tab 用指定 kind)。
  // 分屏并指定新 pane 的 shell 类型:自适应方向 + 新 pane 只含单个菜单选 kind 的 tab。
  // 不复制原 pane 的 tab 栈(与 splitFocused 同语义,区别在 kind 可选 + 方向自适应)。
  const handleSplitWithKind = useCallback(
    async (projectId: string, paneId: string, kind: ShellKind, direction: SplitDirection) => {
      if (!(await ensureToolAndDeps(kind))) return; // TUI 未装(含 yazi+依赖合并提示)→ 弹模态,不分屏。
      const cur = treesByProject[projectId];
      if (!cur) return;
      // 新 pane 默认起在项目根目录:不继承当前活动 tab 的 cwd(避免「复制整个 shell」)。
      // 例外:fleet pane 内分屏继承 worktree cwd(与 handleAddTab 同口径)。
      const rootPath = projects.find((p) => p.id === projectId)?.rootPath ?? "";
      const cwd = fleetPaneCwd(cur, paneId) ?? rootPath;
      // AI 限额:同 handleAddTab(分屏建的 AI pane 与新建 tab 同口径占用额度)。
      if (aiTabLimitExceeded(projectId, kind, cwd)) {
        showAiLimitToast(t(kind === "claudepane" ? "fleet.limit.claude" : "fleet.limit.codex"));
        return;
      }
      const newPaneId = nextId("pane");
      const newTabId = nextId("tab");
      const newPane: PaneLeaf = {
        type: "pane",
        id: newPaneId,
        tabs: [createTab(newTabId, kind, SHELL_KIND_META[kind].defaultTitle, cwd)],
        activeTabId: newTabId,
      };
      const next = splitPaneWithPane(cur, paneId, direction, newPane);
      commitTree(projectId, next);
      setFocused({ projectId, paneId: newPaneId });
    },
    [treesByProject, projects, commitTree, ensureToolAndDeps, aiTabLimitExceeded, showAiLimitToast, t],
  );

  // 新建 tab:在焦点 pane 追加一个指定 kind 的 tab 并设为 active。
  // cwdOverride:笔记 pane 传笔记文件绝对路径(存 tab.cwd);titleOverride:笔记传文件名(tab 标题)。
  const handleAddTab = useCallback(
    async (projectId: string, paneId: string, kind: ShellKind, cwdOverride?: string, titleOverride?: string): Promise<string | undefined> => {
      if (!(await ensureToolAndDeps(kind))) return; // TUI 未装(含 yazi+依赖合并提示)→ 弹模态,不建 tab。
      const cur = treesByProject[projectId];
      if (!cur) return;
      // 新 tab 默认起在项目根目录:不继承当前活动 tab 的 cwd(避免「复制整个 shell」)。
      // 例外:fleet pane(活动 tab 是 fleet/ worker)内新建的终端/AI tab 继承 worktree
      // cwd——worker 旁边开的 shell/claude 天然落在同一 worktree。
      const rootPath = projects.find((p) => p.id === projectId)?.rootPath;
      const cwd = cwdOverride ?? fleetPaneCwd(cur, paneId) ?? rootPath;
      // AI 限额:同工作目录每 provider 仅 1 个 AI tab(超限弹 toast 引导 Fleet Worker)。
      // SessionBrowser 恢复历史会话也走这里——同 cwd 恢复视为「回到该目录的唯一会话」,
      // 提示复用现有 tab 即可,不另开。
      if (aiTabLimitExceeded(projectId, kind, cwd)) {
        showAiLimitToast(t(kind === "claudepane" ? "fleet.limit.claude" : "fleet.limit.codex"));
        return;
      }
      const newTab: PaneTab = {
        id: nextId("tab"),
        shellKind: kind,
        title: titleOverride ?? SHELL_KIND_META[kind].defaultTitle,
        ...(cwd ? { cwd } : {}),
      };
      // 手动新建的 claude/codex tab 记入集合:首启不自动恢复最近会话(用户点「新建」期望全新
      // 话题;hydrate 恢复的 tab 不经过这里,才享受默认恢复)。
      if (kind === "claudepane" || kind === "codexpane") manualAddedTabIdsRef.current.add(newTab.id);
      // 用领域纯函数 addTab 追加并设 active。
      const next = addTab(cur, paneId, newTab);
      commitTree(projectId, next);
      // 焦点落到该 pane(新 tab 自动 active)。
      setFocused({ projectId, paneId });
      return newTab.id;
    },
    [treesByProject, projects, commitTree, ensureToolAndDeps, aiTabLimitExceeded, showAiLimitToast, t],
  );

  const handleResumeSession = useCallback(
    async (
      projectId: string,
      provider: "claude" | "codex",
      sessionId: string,
      sessionCwd?: string | null,
    ) => {
      const kind: ShellKind = provider === "claude" ? "claudepane" : "codexpane";
      const cur = treesByProject[projectId];
      if (!cur) return;
      const paneId = focused?.projectId === projectId ? focused.paneId : listPanes(cur)[0]?.id;
      if (!paneId) return;
      const rootPath = projects.find((p) => p.id === projectId)?.rootPath ?? null;
      const cwd = sessionCwd ?? rootPath;
      const tabId = await handleAddTab(projectId, paneId, kind, cwd ?? undefined);
      if (!tabId) return;
      pendingResumeRef.current.set(transportKey(projectId, paneId, tabId), {
        provider,
        sessionId,
        cwd: cwd ?? null,
      });
    },
    [treesByProject, focused, projects, handleAddTab],
  );

  // 切换某 pane 的活动 tab(只改树,不换 transport —— PTY 常驻)。
  const handleSetActiveTab = useCallback(
    (projectId: string, paneId: string, tabId: string) => {
      const cur = treesByProject[projectId];
      if (!cur) return;
      const next = setActiveTab(cur, paneId, tabId);
      // setActiveTab 是纯函数返回新树;只有真切换了才 commit(避免无谓落盘)。
      if (next !== cur) {
        commitTree(projectId, next);
        setFocused({ projectId, paneId });
      }
    },
    [treesByProject, commitTree],
  );

  // 关闭某 tab:stop 该 tab 的 transport + 改树(若 pane tabs 空 → 树回填 + 焦点落邻居)。
  const handleCloseTab = useCallback(
    (projectId: string, paneId: string, tabId: string) => {
      const cur = treesByProject[projectId];
      if (!cur) return;
      // stop + 清理该 tab 的 transport。
      const key = transportKey(projectId, paneId, tabId);
      const t = transportsRef.current.get(key);
      if (t) {
        void t.stop(tabId).catch(() => {});
        transportsRef.current.delete(key);
      }
      // 同步清理 claude transport:stop(unlisten)+ invoke kill_claude(后端 kill 子进程)。
      const ct = claudeTransportsRef.current.get(key);
      if (ct) {
        ct.stop();
        void invoke("kill_claude", { projectId, tabId }).catch(() => {});
        claudeTransportsRef.current.delete(key);
      }
      // 同步清理 codex transport:stop(unlisten)+ invoke kill_codex(kill 当前轮 exec 进程树)。
      const xt = codexTransportsRef.current.get(key);
      if (xt) {
        xt.stop();
        void invoke("kill_codex", { projectId, tabId }).catch(() => {});
        codexTransportsRef.current.delete(key);
      }
      // 同步清理 `!` 命令 transport(若有在跑命令,后端 kill_shell_command 终止进程)。
      const srt = shellRunTransportsRef.current.get(key);
      if (srt) {
        srt.stop();
        void invoke("kill_shell_command", { projectId, tabId }).catch(() => {});
        shellRunTransportsRef.current.delete(key);
      }
      // Fleet Worker tab:解绑 worker 记录的 tabId(记录保留,FleetPanel 仍可合并/重挂)。
      const fleetBinding = fleetTabBindingsRef.current.get(tabId);
      if (fleetBinding && fleetBinding.projectId === projectId) {
        fleetTabBindingsRef.current.delete(tabId);
        void setFleetWorkerTab(projectId, fleetBinding.workerId, null).catch(() => {});
      }
      const result = closeTab(cur, paneId, tabId);
      if (!result) return;
      const { tree, paneClosed } = result;
      commitTree(projectId, tree);
      if (paneClosed) {
        // pane 被关:焦点落邻居(同项目)。
        if (focused?.projectId === projectId && focused.paneId === paneId) {
          const fallback = listPanes(tree)[0]?.id ?? null;
          setFocused(fallback ? { projectId, paneId: fallback } : null);
        }
      } else {
        // pane 还在,焦点保持在它(其 activeTabId 已由 closeTab 调整)。
        setFocused({ projectId, paneId });
      }
    },
    [treesByProject, focused, commitTree, setFleetWorkerTab],
  );

  // 关闭 pane:stop 其所有 tab 的 transport,树回填,焦点落邻居。
  const handleClosePane = useCallback(
    (projectId: string, paneId: string) => {
      const cur = treesByProject[projectId];
      if (!cur) return;
      if (listPanes(cur).length <= 1) return; // 至少留一个 pane
      // stop 该 pane 所有 tab 的 transport(前缀 `${projectId}::${paneId}::`)。
      const prefix = transportKey(projectId, paneId, "");
      for (const key of Array.from(transportsRef.current.keys())) {
        if (!key.startsWith(prefix)) continue;
        const tabId = key.slice(prefix.length);
        const t = transportsRef.current.get(key);
        if (t) void t.stop(tabId).catch(() => {});
        transportsRef.current.delete(key);
      }
      // 同步 stop + kill 该 pane 所有 tab 的 claude transport。
      for (const key of Array.from(claudeTransportsRef.current.keys())) {
        if (!key.startsWith(prefix)) continue;
        const tabId = key.slice(prefix.length);
        const ct = claudeTransportsRef.current.get(key);
        if (ct) {
          ct.stop();
          void invoke("kill_claude", { projectId, tabId }).catch(() => {});
        }
        claudeTransportsRef.current.delete(key);
      }
      // 同步 stop + kill 该 pane 所有 tab 的 codex transport。
      for (const key of Array.from(codexTransportsRef.current.keys())) {
        if (!key.startsWith(prefix)) continue;
        const tabId = key.slice(prefix.length);
        const xt = codexTransportsRef.current.get(key);
        if (xt) {
          xt.stop();
          void invoke("kill_codex", { projectId, tabId }).catch(() => {});
        }
        codexTransportsRef.current.delete(key);
      }
      // 同步 stop + kill 该 pane 所有 tab 的 `!` 命令 transport。
      for (const key of Array.from(shellRunTransportsRef.current.keys())) {
        if (!key.startsWith(prefix)) continue;
        const tabId = key.slice(prefix.length);
        const srt = shellRunTransportsRef.current.get(key);
        if (srt) {
          srt.stop();
          void invoke("kill_shell_command", { projectId, tabId }).catch(() => {});
        }
        shellRunTransportsRef.current.delete(key);
      }
      // Fleet Worker tab 整 pane 关闭:解绑该 pane 全部 tab 的 worker 记录(记录保留)。
      for (const [tabId, binding] of Array.from(fleetTabBindingsRef.current.entries())) {
        if (binding.projectId !== projectId) continue;
        const pane = treesByProject[projectId]
          ? findPaneByTabId(treesByProject[projectId], tabId)
          : null;
        if (pane?.id === paneId) {
          fleetTabBindingsRef.current.delete(tabId);
          void setFleetWorkerTab(projectId, binding.workerId, null).catch(() => {});
        }
      }
      paneRectsRef.current.delete(surfaceKey(projectId, paneId));
      const next = closePane(cur, paneId);
      if (!next) return;
      commitTree(projectId, next);
      if (focused?.projectId === projectId && focused.paneId === paneId) {
        const fallback = listPanes(next)[0]?.id ?? null;
        setFocused(fallback ? { projectId, paneId: fallback } : null);
      }
    },
    [treesByProject, focused, commitTree, setFleetWorkerTab],
  );

  // 左栏新建 shell:在焦点 pane 上新建 tab(不再分屏)。焦点不在该项目则取其第一个 pane。
  const handleCreateShell = useCallback(
    (projectId: string, kind: ShellKind) => {
      const cur = treesByProject[projectId];
      if (!cur) return;
      const anchor =
        focused?.projectId === projectId ? focused.paneId : listPanes(cur)[0]?.id;
      if (!anchor) return;
      handleAddTab(projectId, anchor, kind);
    },
    [treesByProject, focused, handleAddTab],
  );

  // 快捷键:方向切焦点。focusPane 纯函数按方向找相邻叶子,重组 PaneRef(此前 AppShell 未接)。
  const moveFocus = useCallback(
    (dir: "up" | "down" | "left" | "right") => {
      if (!focused) return;
      const tree = treesByProject[focused.projectId];
      if (!tree) return;
      const nextPaneId = focusPane(tree, focused.paneId, dir);
      if (nextPaneId !== focused.paneId) setFocused({ projectId: focused.projectId, paneId: nextPaneId });
    },
    [focused, treesByProject],
  );

  // 快捷键:固定方向分屏(新 pane 只含单个默认 PowerShell tab,不复制原 tab 栈)。
  // 区别于菜单入口 handleSplitWithKind(后者 kind 可选 + 方向自适应,但同样不复制 tab 栈)。
  const splitFocused = useCallback(
    (dir: SplitDirection) => {
      if (!focused) return;
      const cur = treesByProject[focused.projectId];
      if (!cur) return;
      // 新 pane 默认起在项目根目录:不继承当前活动 tab 的 cwd(避免「复制整个 shell」)。
      // 例外:fleet pane 内快捷键分屏同样继承 worktree cwd(与 handleAddTab 同口径)。
      const rootPath = projects.find((p) => p.id === focused.projectId)?.rootPath ?? "";
      const cwd = fleetPaneCwd(cur, focused.paneId) ?? rootPath;
      const newPaneId = nextId("pane");
      const newTabId = nextId("tab");
      const newPane: PaneLeaf = {
        type: "pane",
        id: newPaneId,
        tabs: [createTab(newTabId, "shell", SHELL_KIND_META.shell.defaultTitle, cwd)],
        activeTabId: newTabId,
      };
      const next = splitPaneWithPane(cur, focused.paneId, dir, newPane);
      commitTree(focused.projectId, next);
      setFocused({ projectId: focused.projectId, paneId: newPaneId });
    },
    [focused, treesByProject, projects, commitTree],
  );

  // 快捷键:相对切 tab(idx±1 取模循环)。tabs<2 时不动。
  const cycleTab = useCallback(
    (delta: 1 | -1) => {
      if (!focused) return;
      const cur = treesByProject[focused.projectId];
      if (!cur) return;
      const pane = findPane(cur, focused.paneId);
      if (!pane || pane.tabs.length < 2) return;
      const idx = pane.tabs.findIndex((t) => t.id === pane.activeTabId);
      const nextIdx = (idx + delta + pane.tabs.length) % pane.tabs.length;
      handleSetActiveTab(focused.projectId, focused.paneId, pane.tabs[nextIdx].id);
    },
    [focused, treesByProject, handleSetActiveTab],
  );

  // 顶栏下拉切换:设为 active;若旧 active 已被钉住(已有并排视图),则把被点击的
  // 项目也钉住,使其加入并排视图,契合「点历史/点项目 = 回到眼前」的预期。
  // 旧 active 未钉住(无并排视图)时纯切换 active,不钉,避免默认项目被钉住误触发。
  // 钉满上限时跳过联动钉住(切换 active 不受影响;超限提示见 ProjectTabs 下拉顶部)。
  const handleSelectFromDropdown = useCallback(
    (projectId: ProjectId) => {
      setPinnedProjectIds((prev) => {
        if (projectId === activeProjectId) return prev;
        // 旧 active 未被钉住:无需联动钉住,只切换 active。
        if (!activeProjectId || !prev.includes(activeProjectId)) return prev;
        // 旧 active 已钉住 -> 把新选也钉住(若尚未钉且未满)。
        if (prev.includes(projectId) || prev.length >= MAX_PINNED_PROJECTS) return prev;
        return [...prev, projectId];
      });
      onSelectProject(projectId);
    },
    [activeProjectId, onSelectProject],
  );

  // 顶栏切换钉住。钉新项目时受上限约束(取消钉住不受限)。

  // + 菜单历史项点击:恢复项目(App.tsx 调后端移回打开列表并设 active),
  // 成功后立即钉住到并排视图(用户预期:点历史 = 回到眼前,而不是只出现在下拉里)。
  // 钉满上限时跳过自动钉住(恢复本身不受影响)。
  const handleOpenRecent = useCallback(
    async (rootPath: string) => {
      if (!onOpenRecent) return;
      const projectId = await onOpenRecent(rootPath);
      if (projectId) {
        setPinnedProjectIds((prev) =>
          prev.includes(projectId) || prev.length >= MAX_PINNED_PROJECTS
            ? prev
            : [...prev, projectId],
        );
      }
    },
    [onOpenRecent],
  );

  // 释放某项目在主窗口的所有 transport(stop + 清池 + 清 pane 尺寸),但**不删项目记录、
  // 不删 tree**。用于 detach 弹出独立窗口前:主窗口停止持有该项目旧 PTY,避免与独立窗口
  // 新 spawn 的 PTY 重叠。与 handleCloseProject 的区别:后者还删 tree/钉住/焦点 + 调后端移除。
  // 注意 tree 保留:独立窗口 dock back 后主窗口恢复该 tree 配置重新 spawn。
  const releaseProjectTransports = useCallback((projectId: string) => {
    const pool = transportsRef.current;
    const prefix = `${projectId}::`;
    for (const key of Array.from(pool.keys())) {
      if (!key.startsWith(prefix)) continue;
      const parts = key.split("::");
      const tabId = parts[2] ?? "";
      const paneId = parts[1] ?? "";
      const t = pool.get(key);
      if (t) void t.stop(tabId).catch(() => {});
      pool.delete(key);
      paneRectsRef.current.delete(surfaceKey(projectId, paneId));
    }
    // 同步释放该项目的所有 claude transport(stop + kill,后端 close_project 也会兜底 kill)。
    const cpool = claudeTransportsRef.current;
    for (const key of Array.from(cpool.keys())) {
      if (!key.startsWith(prefix)) continue;
      const parts = key.split("::");
      const tabId = parts[2] ?? "";
      const ct = cpool.get(key);
      if (ct) {
        ct.stop();
        void invoke("kill_claude", { projectId, tabId }).catch(() => {});
      }
      cpool.delete(key);
    }
    // 同步释放该项目的所有 codex transport(后端 close_project 的 codex.kill_project 兜底)。
    const xpool = codexTransportsRef.current;
    for (const key of Array.from(xpool.keys())) {
      if (!key.startsWith(prefix)) continue;
      const parts = key.split("::");
      const tabId = parts[2] ?? "";
      const xt = xpool.get(key);
      if (xt) {
        xt.stop();
        void invoke("kill_codex", { projectId, tabId }).catch(() => {});
      }
      xpool.delete(key);
    }
    // 同步释放该项目的所有 `!` 命令 transport(后端 close_project 的 shell.kill_project 兜底)。
    const spool = shellRunTransportsRef.current;
    for (const key of Array.from(spool.keys())) {
      if (!key.startsWith(prefix)) continue;
      const parts = key.split("::");
      const tabId = parts[2] ?? "";
      const srt = spool.get(key);
      if (srt) {
        srt.stop();
        void invoke("kill_shell_command", { projectId, tabId }).catch(() => {});
      }
      spool.delete(key);
    }
  }, []);

  // 顶栏切换钉住。钉新项目时受上限约束(取消钉住不受限)。
  // 取消钉住(2026-11-26 用户:「取消钉住后,也要自动杀死所有的运行进程」):unpin 是用户
  // 显式「收起该项目」——B 计划只回收 PTY 留 claude/codex 长进程(切走场景 --resume 续接
  // 是特性),unpin 则连长进程一起杀(releaseProjectTransports:PTY/claude/codex/`!` 命令
  // 全量 stop+kill+清池;tree 保留,再 pin 回 AI tab 重新 spawn --resume 续接,历史不丢,
  // 丢的只是运行中轮次——正是用户要的「收起即停」)。边界:unpin 的是当前 active 项目不杀
  // ——它仍因 active 兜底保持可见渲染,杀了眼前会话即断;之后切走 active 走 B 计划现状。
  const handleTogglePin = useCallback(
    (projectId: string) => {
      const wasPinned = pinnedProjectIds.includes(projectId);
      setPinnedProjectIds((prev) => {
        if (prev.includes(projectId)) return prev.filter((id) => id !== projectId);
        return prev.length >= MAX_PINNED_PROJECTS ? prev : [...prev, projectId];
      });
      if (wasPinned && projectId !== activeProjectId) {
        releaseProjectTransports(projectId);
      }
    },
    [pinnedProjectIds, activeProjectId, releaseProjectTransports],
  );

  // 删除项目:前端乐观清理(transport 池按 `${projectId}::` 前缀批量 stop+delete、删 tree、
  // 取消钉住、清焦点),再 await 后端 close_project(kill PTY + 移除记录 + 落盘)。
  const handleCloseProject = useCallback(
    async (projectId: string) => {
      releaseProjectTransports(projectId);
      setTreesByProject((prev) => {
        if (!(projectId in prev)) return prev;
        const next = { ...prev };
        delete next[projectId];
        return next;
      });
      setPinnedProjectIds((prev) => prev.filter((id) => id !== projectId));
      setFocused((prev) => (prev?.projectId === projectId ? null : prev));
      if (onCloseProject) {
        try {
          await onCloseProject(projectId);
        } catch (err) {
          console.warn("[AppShell] close_project failed:", err);
        }
      }
    },
    [onCloseProject, releaseProjectTransports],
  );

  // 弹出为独立窗口:先释放主窗口该项目的 transport(避免与独立窗口新 PTY 重叠),
  // 再调后端建窗。tree 配置保留,以便 dock back 后恢复。
  const handleDetachProject = useCallback(
    (projectId: string) => {
      releaseProjectTransports(projectId);
      // 焦点若在被弹出项目上,清掉让焦点回退到下一个可见项目。
      setFocused((prev) => (prev?.projectId === projectId ? null : prev));
      setPinnedProjectIds((prev) => prev.filter((id) => id !== projectId));
      onDetachProject?.(projectId);
    },
    [onDetachProject, releaseProjectTransports],
  );

  // 焦点缺失/失效时,落到第一个可见项目的第一个 pane。
  useEffect(() => {
    const valid =
      focused &&
      visibleProjectIds.includes(focused.projectId) &&
      listPanes(treesByProject[focused.projectId] ?? defaultPaneTree()).some((p) => p.id === focused.paneId);
    if (valid) return;
    for (const pid of visibleProjectIds) {
      const first = listPanes(treesByProject[pid] ?? defaultPaneTree())[0];
      if (first) {
        setFocused({ projectId: pid, paneId: first.id });
        return;
      }
    }
    setFocused(null);
  }, [focused, visibleProjectIds, treesByProject]);

  // B 计划后台回收:「非钉住 + 非可见」的项目 → 杀其全部 PTY + 停 fs watcher(pane tree
  // 与 claude/codex 长进程保留)。可见 = 钉住并排 ∪ active;切走即回收,切回时 TerminalPane
  // 重新挂载 spawn(pane tree 里的 cwd 即起点,历史由后端 transcript 回放兜底);claude 长进程
  // 不杀(切回 --resume 续接,杀掉反而丢运行中轮次)。`!` 命令同理保留(短命,自然结束)。
  // 比较前一组可见集,只回收「刚刚离开」的,避免初次挂载/每次渲染重复 kill。
  const prevVisibleRef = useRef<Set<ProjectId> | null>(null);
  useEffect(() => {
    const prev = prevVisibleRef.current;
    prevVisibleRef.current = new Set(visibleProjectIds);
    if (prev === null) return; // 首帧:不回收(等第一次真实的可见性变化)。
    const pinned = new Set(pinnedProjectIds);
    for (const pid of prev) {
      if (visibleProjectIds.includes(pid)) continue; // 仍可见。
      if (pinned.has(pid)) continue; // 钉住的项目即使被 active 切走也保留(detach 流程独立管理)。
      // 离开可见区 → 回收该项目的 PTY transport 池(前端 stop+kill,后端树杀收尾)。
      const pool = transportsRef.current;
      const prefix = `${pid}::`;
      for (const key of Array.from(pool.keys())) {
        if (!key.startsWith(prefix)) continue;
        const parts = key.split("::");
        const tabId = parts[2] ?? "";
        const t = pool.get(key);
        if (t) void t.stop(tabId).catch(() => {});
        pool.delete(key);
      }
      // fs watcher:pane unmount 走不到(项目整列不渲染时 FileTreePane 卸载会 stop,此处兜底
      // 「tree 保留但 pane 已不渲染」窗口期;后端引用计数幂等)。
      void invoke("stop_fs_watch", { projectId: pid }).catch(() => {});
      console.debug("[AppShell] bg-reclaim: project left visible set, PTY recycled:", pid);
    }
  }, [visibleProjectIds, pinnedProjectIds]);

  // 卸载时停掉所有 transport。
  useEffect(() => {
    return () => {
      for (const [, t] of transportsRef.current) {
        void t.stop("").catch(() => {});
      }
      transportsRef.current.clear();
      // 同步清理所有 claude transport(仅 unlisten;后端进程随 app 退出自然终止)。
      for (const [, ct] of claudeTransportsRef.current) {
        ct.stop();
      }
      claudeTransportsRef.current.clear();
      for (const [, xt] of codexTransportsRef.current) {
        xt.stop();
      }
      codexTransportsRef.current.clear();
      for (const [, srt] of shellRunTransportsRef.current) {
        srt.stop();
      }
      shellRunTransportsRef.current.clear();
    };
  }, []);

  // WT 式全局快捷键(window keydown,capture 阶段抢在 xterm 之前,避免终端把组合键当输入吞掉)。
  // 应用聚焦时生效(非系统级全局快捷键,无需 tauri-plugin-global-shortcut)。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!focused) return;
      const a = e.altKey;
      const s = e.shiftKey;
      const c = e.ctrlKey;
      const k = e.key;
      // Alt+Shift 系列:分屏 / 切焦点 / 关 pane。
      // 分屏键用 e.code(物理键位,不受 Shift 改变字符影响):Alt+Shift+- 的 e.key 是 "_",Alt+Shift++ 是 "+",
      // 用 e.code "Minus"/"Equal" 稳定匹配。
      if (a && s && !c) {
        if (e.code === "Minus") {
          e.preventDefault();
          splitFocused("vertical");
          return;
        }
        if (e.code === "Equal") {
          e.preventDefault();
          splitFocused("horizontal");
          return;
        }
        if (k === "ArrowUp") {
          e.preventDefault();
          moveFocus("up");
          return;
        }
        if (k === "ArrowDown") {
          e.preventDefault();
          moveFocus("down");
          return;
        }
        if (k === "ArrowLeft") {
          e.preventDefault();
          moveFocus("left");
          return;
        }
        if (k === "ArrowRight") {
          e.preventDefault();
          moveFocus("right");
          return;
        }
        if (k === "w" || k === "W") {
          e.preventDefault();
          handleClosePane(focused.projectId, focused.paneId);
          return;
        }
      }
      // Ctrl+Shift 系列:新 tab(复制当前活动 tab shellKind)/ 关 tab。
      if (c && s && !a) {
        if (k === "t" || k === "T") {
          e.preventDefault();
          const tree = treesByProject[focused.projectId];
          const at = tree && getActiveTab(tree, focused.paneId);
          if (at) void handleAddTab(focused.projectId, focused.paneId, at.shellKind);
          return;
        }
        if (k === "w" || k === "W") {
          e.preventDefault();
          const tree = treesByProject[focused.projectId];
          const at = tree && getActiveTab(tree, focused.paneId);
          if (at) handleCloseTab(focused.projectId, focused.paneId, at.id);
          return;
        }
      }
      // Ctrl+Tab / Ctrl+Shift+Tab:切 tab(循环)。
      if (c && k === "Tab") {
        e.preventDefault();
        cycleTab(e.shiftKey ? -1 : 1);
        return;
      }
      // Ctrl+Alt+数字:切焦点到对应项目(按 visibleProjectIds 顺序)。Ctrl+Alt+1 → 第 1 个,Ctrl+Alt+2 → 第 2 个。
      // 加 Ctrl 避开纯 Alt+数字 的系统/输入法冲突。焦点跳到目标项目的当前 pane(若焦点曾在该项目则复用其
      // paneId,否则落首个 pane),active 同步切换。
      if (a && c && !s && k >= "1" && k <= "9") {
        const idx = Number(k) - 1;
        const targetId = visibleProjectIds[idx];
        if (!targetId) return; // 数字超出可见项目数,忽略
        e.preventDefault();
        const tree = treesByProject[targetId];
        const paneId = focused?.projectId === targetId ? focused.paneId : listPanes(tree)[0]?.id;
        if (!paneId) return;
        setFocused({ projectId: targetId, paneId });
        if (targetId !== activeProjectId) onSelectProject(targetId);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [
    focused,
    treesByProject,
    visibleProjectIds,
    activeProjectId,
    onSelectProject,
    splitFocused,
    moveFocus,
    cycleTab,
    handleAddTab,
    handleCloseTab,
    handleClosePane,
  ]);

  const hasProject = visibleProjects.length > 0;

  // 并排区分组:布局偏好 groups 按当前项目数保形归一后切行(渲染两层 grid 用)。
  const layoutGroups = resolveGroups(pinnedLayout.groups, visibleProjects.length);
  const projectRows = chunkByGroups(visibleProjects, layoutGroups);
  const layoutRowFlow = pinnedLayout.flow === "row";

  // 聚焦项目(选中 shell 所属项目):供底部状态栏显示其绝对路径。
  const focusedProject = focused ? projects.find((p) => p.id === focused.projectId) ?? null : null;

  // 设置弹窗开关(AppShell 统一持有):入口在顶栏品牌区齿轮(原状态栏左下角),
  // 状态栏「新版本可用」chip 经 onOpenSettings("about") 直达更新页。
  // 设置浮层锚点:顶栏 logo 按钮(面板从它正下方左缘「点到面」展开);/config 等无锚入口缺省。
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  // 设置弹窗拖拽(IDEA 同款:标题栏即手柄)。卡片默认 flex 居中;首次按下标题时冻结当前
  // 实际位置转 fixed 定位,之后直接改 left/top(clamp 在视口内,至少留 80px 高度可见)。
  // 双击标题行回屏幕居中;关闭重开也回中(偏移不做跨开合记忆)。
  const [settingsPos, setSettingsPos] = useState<{ left: number; top: number } | null>(null);
  const settingsDragRef = useRef<{ sx: number; sy: number; sl: number; st: number } | null>(null);
  const beginSettingsDrag = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    // 手柄上的按钮(✕ 等)不触发拖拽。
    if ((e.target as HTMLElement).closest("button, input, select, a")) return;
    const card = (e.currentTarget as HTMLElement).closest(".mx-settings-modal") as HTMLElement | null;
    if (!card) return;
    const r = card.getBoundingClientRect();
    const base = settingsPos ?? { left: r.left, top: r.top };
    setSettingsPos(base);
    settingsDragRef.current = { sx: e.clientX, sy: e.clientY, sl: base.left, st: base.top };
    const onMove = (ev: MouseEvent) => {
      const d = settingsDragRef.current;
      if (!d) return;
      const left = Math.min(Math.max(8, d.sl + ev.clientX - d.sx), Math.max(8, window.innerWidth - card.offsetWidth - 8));
      const top = Math.min(Math.max(8, d.st + ev.clientY - d.sy), Math.max(8, window.innerHeight - 80));
      setSettingsPos({ left, top });
    };
    const onUp = () => {
      settingsDragRef.current = null;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    e.preventDefault();
  };
  const openSettings = useCallback((tab?: SettingsTab) => {
    if (tab) setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);

  // 跨组件开设置(#131 /doctor):ClaudePane 命令注册表经全局 CustomEvent 请求打开指定页
  // (环境体检在 general 页),避免 openSettings prop 沿 ClaudePane → AppShell 深钻透传。
  useEffect(() => {
    const onOpen = (e: Event) => {
      const tab = (e as CustomEvent<{ tab?: SettingsTab }>).detail?.tab;
      openSettings(tab);
    };
    window.addEventListener("mx-open-settings", onOpen);
    return () => window.removeEventListener("mx-open-settings", onOpen);
  }, [openSettings]);

  // 全部 claude tab 的对外状态汇总(供 StatusBar 跨 tab 显示「几个在跑/报错/等待」)。
  // useSyncExternalStore 订阅 claudeStatusRegistry,transport emit 时上报、关 tab 时注销。
  const claudeStatuses = useClaudeStatuses();
  // 全部 codex tab 的对外状态汇总(与 claude 并列,StatusBar 分别显示)。
  const codexStatuses = useCodexStatuses();

  // StatusBar 点击某个 AI 状态药丸 -> 跳到该状态第一个 claude tab:切项目 + 聚焦 pane + 切活动 tab。
  const handleFocusClaudeTab = useCallback(
    (projectId: string, tabId: string) => {
      const tree = treesByProject[projectId];
      if (!tree) return;
      const pane = findPaneByTabId(tree, tabId);
      if (!pane) return;
      if (projectId !== activeProjectId) onSelectProject(projectId);
      setFocused({ projectId, paneId: pane.id });
      handleSetActiveTab(projectId, pane.id, tabId);
    },
    [treesByProject, activeProjectId, onSelectProject, handleSetActiveTab],
  );

  // ── Fleet Worker(worktree 隔离的多 AI 并行会话)───────────────────────────
  // 创建上下文:ShellMenu 点「Fleet Worker」时的目标 pane。菜单打开前 pane body
  // onMouseDown 已 onFocusPane,故这里取 focused state 即目标 pane,各 pane 组件零透传。
  // direction:入口来自分屏菜单时的用户所选方向(worker 独立成新 pane);
  // 新建 tab 菜单入口为 undefined(worker tab 加入原 pane 的 tab 栈)。
  const [fleetCreateTarget, setFleetCreateTarget] = useState<{ projectId: string; paneId: string; direction?: SplitDirection } | null>(null);
  // 各项目已有 workers(对话框重名预显 + 「直接选现有」列表;后端校验为准)。打开对话框时拉取。
  const [fleetExistingWorkers, setFleetExistingWorkers] = useState<FleetWorkerView[]>([]);
  // 各项目 worker 记录数(StatusBar Fleet 徽标;0 = 无 worker 只显图标)。挂载时拉一次,
  // 创建成功/面板刷新时增量更新,状态栏自身不轮询。
  const [fleetWorkerCounts, setFleetWorkerCounts] = useState<Record<string, number>>({});
  // tabId → { projectId, workerId }:关 tab 时反查该解绑的 worker 记录(置 tabId=null,
  // 记录保留——worker 仍可从 FleetPanel 重新挂 tab 或直接合并)。创建流程绑定时写入。
  const fleetTabBindingsRef = useRef<Map<string, { projectId: string; workerId: string }>>(new Map());

  // 挂载时对全部项目拉一次 worker 数(徽标冷启动;新开窗口 hydrate 已有 worker 时可见)。
  useEffect(() => {
    let alive = true;
    for (const p of projects) {
      listFleetWorkers(p.id)
        .then((ws) => {
          if (alive) setFleetWorkerCounts((prev) => ({ ...prev, [p.id]: ws.length }));
        })
        .catch(() => {});
    }
    return () => {
      alive = false;
    };
  }, [projects]);

  // ShellMenu 附加菜单项(context 注入,ShellMenu 在 AI CLI 组末渲染)。
  const shellMenuExtras = useMemo<ShellMenuExtraItem[]>(() => {
    const projectId = focused?.projectId ?? activeProjectId;
    const paneId = focused?.paneId;
    if (!projectId || !paneId) return [];
    return [
      {
        label: "fleet.menu.newWorker",
        icon: <FleetIcon />,
        accent: "#f59e0b",
        onClick: (direction) => {
          // 打开创建/挂载对话框:拉该项目已有 workers(重名预显 + 「直接选现有」列表,
          // 失败降级为空)。direction 来自分屏菜单的用户所选方向(新建 tab 菜单为 undefined)。
          setFleetCreateTarget({ projectId, paneId, direction });
          listFleetWorkers(projectId)
            .then((ws) => setFleetExistingWorkers(ws))
            .catch(() => setFleetExistingWorkers([]));
        },
      },
    ];
  }, [focused, activeProjectId]);

  // 在 target 上落一个 worker tab 并绑定记录(创建与「选现有」挂载共用):
  // direction 有值按所选方向分新 pane(单 worker tab),否则加入原 pane tab 栈。
  // freshCreate = 全新建 worktree(全新话题,不自动恢复);重挂现有 worker 传 false
  // (transport 首启 autoResumeLatest 续接该 worktree 上次会话)。
  const spawnFleetTab = useCallback(
    async (
      target: { projectId: string; paneId: string; direction?: SplitDirection },
      worker: { id: string; provider: string; branch: string; worktreePath: string },
      freshCreate: boolean,
    ): Promise<string | undefined> => {
      const kind: ShellKind = worker.provider === "claude" ? "claudepane" : "codexpane";
      let tabId: string | undefined;
      if (target.direction) {
        // 分屏:新 pane 只含 worker tab(cwd=worktree,title=分支名),按所选方向从目标 pane 分出。
        const cur = treesByProject[target.projectId];
        if (!cur) return;
        const newPaneId = nextId("pane");
        tabId = nextId("tab");
        // 全新建的 worker 是全新话题:不自动恢复最近会话(与 handleAddTab 同口径);
        // 重挂现有 worker 走 autoResumeLatest 续接。
        if (freshCreate) manualAddedTabIdsRef.current.add(tabId);
        const newPane: PaneLeaf = {
          type: "pane",
          id: newPaneId,
          tabs: [createTab(tabId, kind, worker.branch, worker.worktreePath)],
          activeTabId: tabId,
        };
        const next = splitPaneWithPane(cur, target.paneId, target.direction, newPane);
        commitTree(target.projectId, next);
        setFocused({ projectId: target.projectId, paneId: newPaneId });
      } else {
        // freshCreate=false 的重挂不进 manualAddedTabIdsRef —— 但 handleAddTab 内部会写
        // 该集合,故重挂路径绕过 handleAddTab 直接改树(与分屏路径同构)。
        const cur = treesByProject[target.projectId];
        if (!cur) return;
        tabId = nextId("tab");
        if (freshCreate) manualAddedTabIdsRef.current.add(tabId);
        const next = addTab(cur, target.paneId, createTab(tabId, kind, worker.branch, worker.worktreePath));
        commitTree(target.projectId, next);
        setFocused({ projectId: target.projectId, paneId: target.paneId });
      }
      if (tabId) {
        void setFleetWorkerTab(target.projectId, worker.id, tabId).catch(() => {});
        fleetTabBindingsRef.current.set(tabId, { projectId: target.projectId, workerId: worker.id });
      }
      return tabId;
    },
    [treesByProject, commitTree],
  );

  // 对话框确认:后端建 worktree + 记录,成功后按入口建该 provider 的 AI tab
  // (cwd 指 worktree、title 为分支名),再把 tabId 绑定到 worker 记录。
  // 分屏菜单入口(target.direction 有值):按所选方向从目标 pane 分出新 pane,
  // 新 pane 单含 worker tab;新建 tab 菜单入口:worker tab 加入原 pane 的 tab 栈。
  const handleCreateFleetWorker = useCallback(
    async (taskId: string, provider: "claude" | "codex"): Promise<string | undefined> => {
      const target = fleetCreateTarget;
      if (!target) return;
      const record = await createFleetWorker(target.projectId, taskId, provider);
      const tabId = await spawnFleetTab(target, record, true);
      // 徽标 +1(乐观更新;面板下次打开会以真实列表覆盖)。
      setFleetWorkerCounts((prev) => ({ ...prev, [target.projectId]: (prev[target.projectId] ?? 0) + 1 }));
      return tabId;
    },
    [fleetCreateTarget, spawnFleetTab],
  );

  // 「直接选现有」:不建新 worktree。已挂 tab 的直接聚焦(切项目 + 聚焦 pane + 切活动
  // tab,复用现有会话);未挂的在目标 pane 按 target 动线建 tab + 绑定,transport 首启
  // autoResumeLatest 续接该 worktree 的上次会话。孤儿记录(worktree 目录已删)拒绝重挂。
  const handleAttachFleetWorker = useCallback(
    (worker: FleetWorkerView) => {
      const target = fleetCreateTarget;
      if (!target) return;
      // 已挂且 tab 真在树里 → 直接聚焦;tabId 残留但 tab 已不在(异常路径未解绑)→ 降级重挂。
      const attached = worker.tabId ? findPaneByTabId(treesByProject[target.projectId] ?? null, worker.tabId) : null;
      if (worker.tabId && attached) {
        handleFocusClaudeTab(target.projectId, worker.tabId);
        return;
      }
      if (!worker.worktreeExists) {
        // 孤儿:worktree 目录被外部删除,重挂无意义(会话 cwd 指向不存在的目录)。
        console.warn("[AppShell] attach rejected: worktree missing", worker.id);
        return;
      }
      void spawnFleetTab(target, worker, false);
    },
    [fleetCreateTarget, treesByProject, handleFocusClaudeTab, spawnFleetTab],
  );

  // conductor dispatch 卡确认(P2):后端建完 worktree 广播 `fleet-dispatch` → 主窗口
  // 自动挂 worker tab(目标 = 项目第一个 pane,指挥窗触发没有 focus 上下文)+ 注入首条
  // 指令。发送走后端 conductor_dispatch_send(send_to_session 未启动会自动拉起),重试
  // 3 次等 worker tab 的 transport 起进程;树里没该项目(极端时序)只告警——worker 记录
  // 已落盘,人可从 FleetPanel 手动挂载,不丢数据。
  const fleetDispatchRef = useRef({ treesByProject, spawnFleetTab });
  useEffect(() => {
    fleetDispatchRef.current = { treesByProject, spawnFleetTab };
  }, [treesByProject, spawnFleetTab]);
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    listen<FleetDispatchPayload>("fleet-dispatch", (e) => {
      const { projectId, worker, firstMessage } = e.payload;
      const { treesByProject: trees, spawnFleetTab: spawn } = fleetDispatchRef.current;
      const tree = trees[projectId];
      const anchor = tree ? listPanes(tree)[0] : null;
      if (!anchor) {
        console.warn("[AppShell] fleet-dispatch: project pane tree missing", projectId);
        return;
      }
      void (async () => {
        const tabId = await spawn({ projectId, paneId: anchor.id }, worker, true);
        if (!tabId || !firstMessage.trim()) return;
        // 首条指令:重试等 transport(start_claude_session/ensure_app_server)就位;
        // 后端 send 未启动会自动拉起,失败多为时序(pane 未挂载完成)。
        for (let i = 0; i < 3; i++) {
          if (cancelled) return;
          await new Promise((r) => setTimeout(r, 2000));
          try {
            await invoke("conductor_dispatch_send", { projectId, tabId, text: firstMessage });
            return;
          } catch (err) {
            if (i === 2) console.warn("[AppShell] fleet-dispatch first message failed:", err);
          }
        }
      })();
    })
      .then((u) => {
        if (cancelled) u();
        else unlisten = u;
      })
      .catch(() => {}); // 非 Tauri 环境:listen 抛错,静默
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // FleetPanel 列表回报:更新该项目的 Fleet 徽标计数(打开面板/刷新/合并/丢弃后都会触发)。
  const handleFleetWorkerCount = useCallback((projectId: string, count: number) => {
    setFleetWorkerCounts((prev) => (prev[projectId] === count ? prev : { ...prev, [projectId]: count }));
  }, []);

  return (
    // ShellMenuExtrasContext:Fleet Worker 菜单项经 context 注入 ShellMenu(避免沿 9 个
    // pane 组件透传 onFleetWorker)。范围 = 整个 shell(PaneSurface 各 pane 都在 main 内)。
    <ShellMenuExtrasContext.Provider value={shellMenuExtras}>
    <main className="relative isolate grid h-screen min-h-0 grid-rows-[var(--mx-titlebar-h)_1fr_var(--mx-statusbar-h)] overflow-hidden bg-[var(--mx-bg)]">
      {/* 背景图层:main 加 relative+isolate 建立 stacking context,背景层 z-[-1] 沉到所有内容
          之下(之前 fixed + auto z-index 在某些情况下浮到内容之上)。absolute inset-0 充满 main,
          图片 cover + blur(scale 1.15 防 blur 边缘渗白)+ 暗化遮罩。pointer-events-none 不挡交互。 */}
      {bgSetting.path && (
        <div aria-hidden className="pointer-events-none absolute inset-0 z-[-1] overflow-hidden">
          <div
            className="absolute inset-0"
            style={{
              backgroundImage: `url("${convertFileSrc(bgSetting.path)}")`,
              backgroundSize: "cover",
              backgroundPosition: "center",
              filter: bgSetting.blur > 0 ? `blur(${bgSetting.blur}px)` : undefined,
              transform: "scale(1.15)",
            }}
          />
          {/* 遮罩按主题明暗分叉:深色主题白字浮在图上,黑罩压暗图片保可读;
              浅色主题(intellij-light)文字/终端字都是深色,黑罩会把白玻璃压成灰泥、
              深色文字没进暗图 —— 反转为白纱提亮(同 dim 档),文字才落回亮底。 */}
          <div
            className="absolute inset-0"
            style={{
              background: `rgba(${isLightTheme(bgThemeId) ? "255, 255, 255" : "0, 0, 0"}, ${bgSetting.dim})`,
            }}
          />
        </div>
      )}
      <TopProjectBar
        projects={projects}
        activeProjectId={activeProjectId}
        pinnedProjectIds={pinnedProjectIds}
        onSelectProject={handleSelectFromDropdown}
        onTogglePin={handleTogglePin}
        onAddProject={onAddProject}
        onCloseProject={onCloseProject ? handleCloseProject : undefined}
        onDetachProject={onDetachProject ? handleDetachProject : undefined}
        detachedProjectIds={detachedProjectIds}
        singleProjectMode={singleProjectMode}
        onDockBack={onDockBack}
        recentProjects={recentProjects}
        onOpenRecent={handleOpenRecent}
        onRemoveRecent={onRemoveRecent}
        onOpenRecentToWindow={onOpenRecentToWindow}
        onNewWindow={onNewWindow}
        visibleProjectCount={visibleProjects.length}
        pinnedLayout={pinnedLayout}
        onPinnedLayoutChange={changePinnedLayout}
        onOpenSettings={openSettings}
        settingsOpen={settingsOpen}
        onCloseSettings={() => setSettingsOpen(false)}
      />
      {/* 左栏 shell 列表(ShellSidebar):长期使用基本用不到,2026-09-22 注释禁用——
          中央区整宽铺开直连顶栏/状态栏。恢复:外层 grid 改回
          grid-cols-[length:var(--mx-sidebar-w)_1fr] 并取消下方整段注释(组件/import 未删)。 */}
      <div className="relative grid min-h-0 grid-cols-[1fr]">
        {/* <div className="flex min-h-0 flex-col">
          {hasProject ? (
            <ShellSidebar
              visibleProjects={visibleProjects}
              treesByProject={treesByProject}
              focused={focused}
              onFocusPane={(ref) => focusPaneRef(ref.projectId, ref.paneId)}
              onClosePane={handleClosePane}
              onCreateShell={handleCreateShell}
            />
          ) : (
            <div className="grid place-items-center p-4 text-center text-xs text-[var(--mx-muted)]">
              {t("project.emptyHint")}
            </div>
          )}
        </div> */}
        {/* 中央区留白:紧凑贴边——上下零留白(终端区直贴顶栏/状态栏,原 py-2 的 8px 空带
            会稀释栏高、造成内容不居中的错觉),左右各 6px 与窗口边隔开(左栏禁用后左缘贴边,
            2026-09-22 补 pl 与右侧对称)。 */}
        <div className="min-h-0 min-w-0 px-[6px]">
          {hasProject ? (
            // 并排区两层嵌套 grid(布局偏好 = 流向 + 行分组):
            // 外层 = 组(row 流时组沿纵向均分行,column 沿横向均分列),
            // 内层 = 组内格子(方向与外层垂直)。groups 与项目数失配由 resolveGroups 保形归一
            // (存储不覆写,n 恢复后形态自动找回);组间/组内均 1fr 均分,gap 保持 6px 观感。
            // groups=[n] + row 时等价历史单排横排。容器变化由 TerminalPane 的 ResizeObserver
            // 自动 fit → resize_pty,无需额外接线。
            <div
              className="grid h-full min-h-0 min-w-0 gap-[6px]"
              style={
                layoutRowFlow
                  ? { gridTemplateRows: `repeat(${layoutGroups.length}, minmax(0, 1fr))` }
                  : { gridTemplateColumns: `repeat(${layoutGroups.length}, minmax(0, 1fr))` }
              }
            >
              {projectRows.map((rowProjects, i) => (
                <div
                  key={i}
                  className="grid min-h-0 min-w-0 gap-[6px]"
                  style={
                    layoutRowFlow
                      ? { gridTemplateColumns: `repeat(${rowProjects.length}, minmax(0, 1fr))` }
                      : { gridTemplateRows: `repeat(${rowProjects.length}, minmax(0, 1fr))` }
                  }
                >
                  {rowProjects.map((p) => (
                    <ProjectColumn
                      key={p.id}
                      project={p}
                      paneTree={treesByProject[p.id] ?? defaultPaneTree()}
                      focusedPaneId={focused?.projectId === p.id ? focused.paneId : null}
                      onFocusPane={(paneId) => focusPaneRef(p.id, paneId)}
                      getTransport={(paneId, tabId) => getTransport(p.id, paneId, tabId)}
                      getClaudeTransport={(paneId, tabId) => getClaudeTransport(p.id, paneId, tabId)}
                      getCodexTransport={(paneId, tabId) => getCodexTransport(p.id, paneId, tabId)}
                      getShellRunTransport={(paneId, tabId) => getShellRunTransport(p.id, paneId, tabId)}
                      onSplitPane={(paneId, kind, direction) => handleSplitWithKind(p.id, paneId, kind, direction)}
                      onClosePane={(paneId) => handleClosePane(p.id, paneId)}
                      onAddTab={(paneId, kind, cwd, title) => handleAddTab(p.id, paneId, kind, cwd, title)}
                      onResumeSession={(provider, sessionId, cwd) => handleResumeSession(p.id, provider, sessionId, cwd)}
                      onCloseTab={(paneId, tabId) => handleCloseTab(p.id, paneId, tabId)}
                      onSetActiveTab={(paneId, tabId) => handleSetActiveTab(p.id, paneId, tabId)}
                      onMeasurePane={(paneId, size) =>
                        paneRectsRef.current.set(surfaceKey(p.id, paneId), size)
                      }
                      onSetSplitRatio={(splitId, ratio, commit) =>
                        handleSetSplitRatio(p.id, splitId, ratio, commit)
                      }
                      onRenameTab={(paneId, tabId, title) => handleRenameTab(p.id, paneId, tabId, title)}
                      onToggleExpandPane={(paneId) => handleToggleExpandPane(p.id, paneId)}
                      expandedPaneIds={expandedPaneIdsByProject.get(p.id)}
                    />
                  ))}
                </div>
              ))}
            </div>
          ) : (
            <div className="grid h-full place-items-center text-xs text-[var(--mx-faint)]">
              {t("project.empty")}
            </div>
          )}
        </div>
        {/* 设置弹窗(2026-10-21 页化→IDEA 式居中模态):fixed 遮罩盖全窗压暗(z-[200] 对齐
            Dialog 约定),中央 pane 在遮罩下保持挂载(transport 池/xterm buffer 不丢)。
            遮罩**不响应点击关闭**(IDEA 同款模态,用户定调),✕/底部按钮/Esc 退出。 */}
        {settingsOpen && (
          <div
            className="fixed inset-0 z-[200] flex items-center justify-center bg-[var(--mx-overlay)]"
            style={{ animation: "mx-fade-in 160ms ease-out" }}
          >
            <div
              className="mx-settings-modal flex h-[min(660px,84vh)] w-[min(920px,94vw)] flex-col overflow-hidden rounded-[var(--mx-radius-lg)] border border-[var(--mx-border-strong)] bg-[var(--mx-surface)] shadow-2xl"
              style={settingsPos != null ? { position: "fixed", left: settingsPos.left, top: settingsPos.top, margin: 0 } : undefined}
            >
              <SettingsPage
                initialTab={settingsTab}
                onClose={() => {
                  setSettingsPos(null); // 关闭重开回屏幕居中(拖拽偏移不跨开合记忆)
                  setSettingsOpen(false);
                }}
                onTitlePointerDown={beginSettingsDrag}
                onTitleDoubleClick={() => setSettingsPos(null)}
              />
            </div>
          </div>
        )}
      </div>
      <StatusBar
        focusedProject={focusedProject}
        gitBranch={focusedProject ? gitBranchByRoot[focusedProject.rootPath] : undefined}
        claudeStatuses={claudeStatuses}
        codexStatuses={codexStatuses}
        onFocusClaudeTab={handleFocusClaudeTab}
        onOpenSettings={openSettings}
        onFocusFleetTab={handleFocusClaudeTab}
        fleetWorkerCount={focusedProject ? (fleetWorkerCounts[focusedProject.id] ?? 0) : 0}
        onFleetWorkerCount={handleFleetWorkerCount}
      />
      <InstallPromptModal prompt={installPrompt} onClose={() => setInstallPrompt(null)} />
      {/* AI tab 限额 toast(每工作目录每 provider 限 1;超限引导 Fleet Worker)。
          顶部偏下:比底部醒目、不挡输入框;文案较长可换行。 */}
      {aiLimitToast && (
        <Toast tone="warning" placement="top" onClose={() => setAiLimitToast(null)}>
          {aiLimitToast}
        </Toast>
      )}
      {/* Fleet Worker 创建对话框(ShellMenu Fleet 入口);target null 时不渲染。 */}
      <FleetCreateDialog
        target={fleetCreateTarget}
        existingWorkers={fleetExistingWorkers}
        onClose={() => setFleetCreateTarget(null)}
        onCreate={handleCreateFleetWorker}
        onAttach={handleAttachFleetWorker}
      />
    </main>
    </ShellMenuExtrasContext.Provider>
  );
}
