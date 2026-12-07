/**
 * 全局设置 Provider —— 包裹应用,提供终端 + Monaco 编辑器的全局字体大小、背景图设置。
 *
 * 与 [[I18nProvider]] 平行:独立 Context,不耦合语言设置(locale 链路已稳定,不动)。
 * 两者在 App 里并列包裹,组件按需 `useI18n()` / `useSettings()` 各取所需。
 *
 * - `initialFontSize`:App 在 hydrate 后从后端 `snap.terminalFontSize` 传入(权威值)。
 *   undefined 时用 `DEFAULT_FONT_SIZE`(13)。
 * - `changeFontSize(n)`:clamp 到 [MIN, MAX] + round → setState + invoke 后端
 *   `set_terminal_font_size` 落盘 state.json(权威持久化)。失败仅 warn 不回滚(本地已是
 *   用户期望值,下次 hydrate 修正,与 I18nProvider.changeLanguage 同策略)。
 * - Codex sandbox 全局默认档已移除(2026-09-29):每 tab 在 CodexPane 状态栏切换,
 *   新会话初始档 = DEFAULT_CODEX_SANDBOX(workspace-write),不再有全局设置项。
 *
 * 通过 [[useSettings]] 暴露 `{ fontSize, changeFontSize, bgSetting, changeBgSetting,
 * showPromptBanner, changeShowPromptBanner }`。
 */
import { createContext, useContext, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { clampFontSize, DEFAULT_FONT_SIZE } from "./index";
import { DEFAULT_BG_SETTING, type BgSetting } from "../domain/bg";

/** 背景图设置的 localStorage 键(纯视觉,不走后端 state.json)。 */
const BG_SETTING_KEY = "mx.bgSetting";

/** 消息流顶部悬浮条(当前问题吸顶条)显示开关的 localStorage 键(纯视觉,不走后端)。 */
const SHOW_PROMPT_BANNER_KEY = "mx.showPromptBanner";

/** AI 提问自动选择开关的 localStorage 键(2026-11-26 用户:「非批准工具调用的选择选项
 *  加自动选开关,根据阈值做自动选择」)。纯 pane 本地行为(answerQuestion 同链发消息),
 *  不涉后端,不走 state.json。 */
const AUTO_ANSWER_KEY = "mx.autoAnswerQuestion";

/** 自动选择等待秒数的 localStorage 键(阈值:问题出现后等 N 秒无人介入才代选)。 */
const AUTO_ANSWER_DELAY_KEY = "mx.autoAnswerDelaySec";

const AUTO_ANSWER_DELAY_MIN = 5;
const AUTO_ANSWER_DELAY_MAX = 300;

/** 读自动选择等待秒数(缺省/损坏回退 30,clamp 到 [5,300])。 */
function loadAutoAnswerDelaySec(): number {
  try {
    const raw = Number(localStorage.getItem(AUTO_ANSWER_DELAY_KEY));
    if (!Number.isFinite(raw)) return 30;
    return Math.min(AUTO_ANSWER_DELAY_MAX, Math.max(AUTO_ANSWER_DELAY_MIN, Math.round(raw)));
  } catch {
    return 30;
  }
}

/** 从 localStorage 读悬浮条开关(缺省/损坏回退 true = 显示)。 */
function loadShowPromptBanner(): boolean {
  try {
    const raw = localStorage.getItem(SHOW_PROMPT_BANNER_KEY);
    return raw == null ? true : raw === "1";
  } catch {
    return true;
  }
}

/** 从 localStorage 读背景图设置(损坏/缺字段回退默认)。 */
function loadBgSetting(): BgSetting {
  try {
    const raw = localStorage.getItem(BG_SETTING_KEY);
    if (!raw) return DEFAULT_BG_SETTING;
    const parsed = JSON.parse(raw) as Partial<BgSetting>;
    return {
      path: typeof parsed.path === "string" ? parsed.path : "",
      blur: typeof parsed.blur === "number" ? parsed.blur : DEFAULT_BG_SETTING.blur,
      dim: typeof parsed.dim === "number" ? parsed.dim : DEFAULT_BG_SETTING.dim,
    };
  } catch {
    return DEFAULT_BG_SETTING;
  }
}

type SettingsContextValue = {
  /** 当前字体大小(px),已 clamp 到 [MIN, MAX]。 */
  fontSize: number;
  /** 改字体大小:clamp + round + setState + 后端落盘。 */
  changeFontSize: (size: number) => void;
  /** 背景图设置(path 空 = 关)。 */
  bgSetting: BgSetting;
  /** 改背景图设置(局部合并)+ localStorage 持久化。 */
  changeBgSetting: (patch: Partial<BgSetting>) => void;
  /** 消息流顶部悬浮条(当前问题吸顶条)是否显示。 */
  showPromptBanner: boolean;
  /** 切换悬浮条显示 + localStorage 持久化。 */
  changeShowPromptBanner: (show: boolean) => void;
  /** 关闭含项目的窗口前是否跳过确认弹窗(手抖保护);undefined = 弹确认。 */
  skipCloseConfirm: boolean;
  /** 切换关闭确认豁免 + 后端 state.json 持久化(弹窗勾选与设置开关双写同一字段)。 */
  changeSkipCloseConfirm: (skip: boolean) => void;
  /** AI 提问(AskUserQuestion 选项卡)自动选择开关;false = 恒等人点(默认)。 */
  autoAnswerQuestion: boolean;
  /** 切换自动选择 + localStorage 持久化。 */
  changeAutoAnswerQuestion: (on: boolean) => void;
  /** 自动选择等待秒数(阈值,默认 30;到点无人介入才代选,人在场时来得及自己点)。 */
  autoAnswerDelaySec: number;
  /** 改等待秒数(clamp [5,300])+ localStorage 持久化。 */
  changeAutoAnswerDelaySec: (sec: number) => void;
};

const SettingsContext = createContext<SettingsContextValue | null>(null);

export function SettingsProvider({
  initialFontSize,
  initialSkipCloseConfirm,
  children,
}: {
  initialFontSize?: number;
  /** hydrate 读到的后端偏好(undefined/未设 = false,即默认弹确认)。 */
  initialSkipCloseConfirm?: boolean;
  children: ReactNode;
}) {
  const [fontSize, setFontSize] = useState<number>(
    () => initialFontSize ?? DEFAULT_FONT_SIZE,
  );
  const [bgSetting, setBgSetting] = useState<BgSetting>(loadBgSetting);
  const [showPromptBanner, setShowPromptBanner] = useState<boolean>(loadShowPromptBanner);
  const [skipCloseConfirm, setSkipCloseConfirm] = useState<boolean>(
    () => initialSkipCloseConfirm ?? false,
  );
  const [autoAnswerQuestion, setAutoAnswerQuestion] = useState<boolean>(() => {
    try {
      return localStorage.getItem(AUTO_ANSWER_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [autoAnswerDelaySec, setAutoAnswerDelaySec] = useState<number>(loadAutoAnswerDelaySec);

  const changeAutoAnswerQuestion = (on: boolean) => {
    setAutoAnswerQuestion(on);
    try {
      localStorage.setItem(AUTO_ANSWER_KEY, on ? "1" : "0");
    } catch {
      /* 写失败(隐私模式)忽略,仅内存生效 */
    }
  };

  const changeAutoAnswerDelaySec = (sec: number) => {
    const clamped = Math.min(AUTO_ANSWER_DELAY_MAX, Math.max(AUTO_ANSWER_DELAY_MIN, Math.round(sec)));
    setAutoAnswerDelaySec(clamped);
    try {
      localStorage.setItem(AUTO_ANSWER_DELAY_KEY, String(clamped));
    } catch {
      /* 写失败(隐私模式)忽略,仅内存生效 */
    }
  };

  const changeSkipCloseConfirm = (skip: boolean) => {
    setSkipCloseConfirm(skip);
    invoke("set_skip_close_confirm", { skip }).catch((e) =>
      console.warn("[settings] set_skip_close_confirm backend failed:", e),
    );
  };

  const changeShowPromptBanner = (show: boolean) => {
    setShowPromptBanner(show);
    try {
      localStorage.setItem(SHOW_PROMPT_BANNER_KEY, show ? "1" : "0");
    } catch {
      /* 写失败(隐私模式)忽略,仅内存生效 */
    }
  };

  const changeBgSetting = (patch: Partial<BgSetting>) => {
    setBgSetting((prev) => {
      const next = { ...prev, ...patch };
      try {
        localStorage.setItem(BG_SETTING_KEY, JSON.stringify(next));
      } catch {
        /* 写失败(隐私模式)忽略,仅内存生效 */
      }
      return next;
    });
  };

  const changeFontSize = (size: number) => {
    const clamped = clampFontSize(size);
    setFontSize(clamped);
    invoke("set_terminal_font_size", { fontSize: clamped }).catch((e) =>
      console.warn("[settings] set_terminal_font_size backend failed:", e),
    );
  };

  return (
    <SettingsContext.Provider
      value={{ fontSize, changeFontSize, bgSetting, changeBgSetting, showPromptBanner, changeShowPromptBanner, skipCloseConfirm, changeSkipCloseConfirm, autoAnswerQuestion, changeAutoAnswerQuestion, autoAnswerDelaySec, changeAutoAnswerDelaySec }}
    >
      {children}
    </SettingsContext.Provider>
  );
}

/** 取当前设置(字体大小 + 背景图 + 消息流悬浮条开关)。须在 SettingsProvider 内使用。 */
export function useSettings(): SettingsContextValue {
  const ctx = useContext(SettingsContext);
  if (!ctx) throw new Error("useSettings must be used within SettingsProvider");
  return ctx;
}
