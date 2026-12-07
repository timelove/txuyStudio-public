/**
 * StageShell —— agent-stage 独立窗的根界面(label === "agent-stage" 的 webview 渲染)。
 *
 * **数据面板形态(2026-11-27,用户:「综合使用感受后,agent 实况好像没啥用,不如改为
 * 直接的数据面板更好」)**:内容从游戏台(引擎舞台/XP/拍流,2026-11-19 形态)整体换成
 * 复用设置里的用量面板(UsagePanel:Hero 汇总 + 趋势图 + 请求日志 + 供应商/模型分布
 * + 定价)——同一组件双落点,零新数据链。窗口壳不变:30px 自绘标题栏 + ✕ 隐藏
 * (后端 CloseRequested → hide,隐藏常驻随时重开)+ bounds 防抖落 conductor.json
 * stage_bounds(save_stage_window_bounds,后端 CloseRequested 再兜底补存)。
 *
 * 游戏台组件(StagePanel/EngineCore)随之退役删除;sessionColor/toolColor 迁至
 * stageColors 直接引用(StatusBar)。
 */
import { useEffect, type CSSProperties } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useTranslation } from "react-i18next";
import { UsagePanel } from "../components/UsagePanel";

/** bounds 防抖(与主窗口 350ms 同口径)。 */
const BOUNDS_DEBOUNCE_MS = 350;

export function StageShell() {
  const { t } = useTranslation();

  // 窗口 bounds 防抖持久化(镜像 ConductorShell;落 conductor.json stage_bounds)。
  useEffect(() => {
    const win = getCurrentWindow();
    let timer: number | undefined;
    const flush = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void (async () => {
          try {
            if (await win.isMinimized()) return;
            const scale = await win.scaleFactor();
            if (await win.isMaximized()) {
              await invoke("save_stage_window_bounds", {
                bounds: { x: 0, y: 0, width: 0, height: 0, maximized: true },
              });
              return;
            }
            const pos = await win.outerPosition();
            const size = await win.outerSize();
            await invoke("save_stage_window_bounds", {
              bounds: {
                x: Math.round(pos.x / scale),
                y: Math.round(pos.y / scale),
                width: Math.round(size.width / scale),
                height: Math.round(size.height / scale),
                maximized: false,
              },
            });
          } catch {
            /* 非 Tauri / 失败:静默 */
          }
        })();
      }, BOUNDS_DEBOUNCE_MS);
    };
    let cancelled = false;
    let unresized: (() => void) | undefined;
    let unmoved: (() => void) | undefined;
    win.onResized(flush).then((u) => (cancelled ? u() : (unresized = u))).catch(() => {});
    win.onMoved(flush).then((u) => (cancelled ? u() : (unmoved = u))).catch(() => {});
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      unresized?.();
      unmoved?.();
    };
  }, []);

  return (
    // 标题栏高度独立(30px,指挥窗同款)。
    <div
      className="flex h-screen flex-col bg-[var(--mx-bg)] text-[var(--mx-text)]"
      style={{ "--mx-titlebar-h": "30px" } as CSSProperties}
    >
      {/* 铭牌行(自绘标题栏,decorations:false):面板名 + 副标题,右侧 ✕ = 隐藏。 */}
      <header
        data-tauri-drag-region
        className="flex h-[length:var(--mx-titlebar-h)] shrink-0 select-none items-center gap-2 px-3"
      >
        <span className="text-[13px] font-bold tracking-[0.04em] uppercase">
          {t("conductor.stage.title")}
        </span>
        <span className="truncate text-[10px] opacity-60">{t("conductor.stage.subtitle")}</span>
        <div className="ml-auto flex items-center" onMouseDown={(e) => e.stopPropagation()}>
          <button
            type="button"
            aria-label={t("conductor.hide")}
            title={t("conductor.hide")}
            onClick={() => {
              // close 走后端 CloseRequested → prevent_close + hide(语义集中在后端)。
              getCurrentWindow().close().catch(() => {});
            }}
            className="flex h-6 w-6 cursor-pointer items-center justify-center rounded text-[var(--mx-muted)] transition-colors hover:bg-[var(--mx-hover-bg)] hover:text-[var(--mx-text)]"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
      </header>

      {/* 数据面板本体:UsagePanel(与设置 → 用量同一组件,模块级 SWR 缓存双落点共享,
          重开零等待)。容器 px-5 py-3.5 + 滚动——UsagePanel 顶部筛选带 sticky 按
          「容器 pt-3.5(14px)」口径设计(-top-[14px] 补偿,-mx-5/px-5 横贯全宽)。 */}
      <main className="mx-scroll-pretty min-h-0 flex-1 overflow-y-auto px-5 py-3.5">
        <UsagePanel />
      </main>
    </div>
  );
}
