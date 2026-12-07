import { invoke } from "@tauri-apps/api/core";
import type { SessionKind } from "./sessions";

/** 支持会话记录的 AI CLI provider 类型(暂接 claude / codex,后期扩展在此加)。 */
export type AiCliKind = Extract<SessionKind, "claude" | "codex">;

/** provider 注册表项(供下拉框渲染,与后端 AiCliProviderInfo 对齐 + 额外 accent/glyph 供 UI)。 */
export type AiCliProviderInfo = {
  id: AiCliKind;
  label: string;
  accent: string;
  glyph: string;
};

/**
 * AI CLI provider 注册表(单一真源)。加新 CLI 时在此加一条 + 后端 list_ai_cli_providers
 * 加一条 + list/get/delete 加分支 + 写 scan/parse 实现,前端下拉框/列表/详情自动出现。
 */
export const AI_CLI_PROVIDERS: AiCliProviderInfo[] = [
  { id: "claude", label: "Claude", accent: "#7c3aed", glyph: "C" },
  { id: "codex", label: "Codex", accent: "#22d3ee", glyph: "X" },
];

/** kind → 显示名(从注册表派生,保留兼容旧引用)。 */
export const AI_CLI_LABEL: Record<AiCliKind, string> = {
  claude: "Claude",
  codex: "Codex",
};

/**
 * AI CLI(Claude / Codex)会话列表项(与后端 `system::AiCliSessionListItem` camelCase 对齐)。
 *
 * 两种 CLI 自身都会把会话写入本地:Claude → `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`;
 * Codex → `~/.codex/sessions/` 下按年月日分目录的 `rollout-*.jsonl`(全局平铺,按 cwd 过滤)。
 * 这里只**读取并展示**既存数据。
 * sessionId 取文件名 uuid,与本应用 PTY 的 sessionId(`spawn_pty` 生成的 UUIDv4)是两套体系——不可混用。
 */
export type AiCliSessionListItem = {
  /** 该会话所属 provider id("claude"/"codex"/...),与后端 providerId 对齐。 */
  providerId: AiCliKind;
  sessionId: string;
  /** 标题:Claude 取最后一条 ai-title;Codex 取首条 user_message(截断)。无则 null。 */
  title: string | null;
  /** 首行 timestamp(ISO8601)。 */
  startedAt: string | null;
  /** 末行 timestamp(ISO8601,最近活动)。 */
  lastAt: string | null;
  /** 对话规模:Claude 计 user/assistant 行数;Codex 计 user_message 事件数。 */
  messageCount: number;
  /** git 分支。 */
  gitBranch: string | null;
  /** 真实项目路径(从行内 cwd 反推)。 */
  cwd: string | null;
};

/** 单条会话消息(消息流详情,与后端 `system::AiCliSessionMessage` camelCase 对齐)。 */
export type AiCliSessionMessage = {
  role: "user" | "assistant";
  timestamp: string | null;
  text: string;
  toolUse?: { name: string; inputBrief: string } | null;
  toolResult?: string | null;
  /** assistant 侧思考摘要(codex rollout reasoning.summary 拼接;claude 恒 null)。 */
  thinking?: string | null;
};

/** 按 cwd 末段分组后的会话组(参考 cc-switch SessionDirectoryGroup 简化版)。 */
export type SessionProjectGroup = {
  /** 分组 key(cwd 小写;无 cwd 用 UNKNOWN_PROJECT_KEY)。 */
  key: string;
  /** 原始 cwd(组内会话的项目路径,null 表示未知)。 */
  cwd: string | null;
  /** 显示名:cwd 末段(项目名);无 cwd → "未知项目"。 */
  label: string;
  /** 该项目下的会话(组内按 lastAt 降序)。 */
  sessions: AiCliSessionListItem[];
};

/** 未知项目分组 key(cwd 缺失的会话归此组,与 cc-switch UNKNOWN_PROJECT_DIR_KEY 同义)。 */
export const UNKNOWN_PROJECT_KEY = "__unknown_project__";

/** 取路径末段作项目名(Windows `\` / POSIX `/` 都兼容),与 cc-switch getBaseName 同实现。 */
function pathBasename(value?: string | null): string {
  if (!value) return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  const normalized = trimmed.replace(/[\\/]+$/, "");
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

/**
 * fleet worktree cwd → `{ mainCwd, taskId }`(与后端 `fleet::commands::fleet_root_dir` 的
 * `<项目根>-fleet\<taskId>` 约定对齐):倒数第二段以 `-fleet` 结尾且末段(taskId)非空时命中,
 * 主项目 cwd = 倒数第二段去掉 `-fleet` 后缀还原。启发式识别,不查 fleet 记录——worker
 * 已合并/删除后其历史会话仍能正确归组。
 */
export function parseFleetCwd(
  cwd: string | null | undefined,
): { mainCwd: string; taskId: string } | null {
  if (!cwd) return null;
  let s = cwd.trim();
  // Windows verbatim 前缀(claude/codex 写 jsonl 的 cwd 可能带),与 normalizeCwdForCompare 同处理。
  if (s.length >= 4 && (s.startsWith("\\\\?\\") || s.startsWith("\\\\.\\"))) {
    s = s.slice(4);
  }
  const parts = s.split(/[\\/]/).filter(Boolean);
  if (parts.length < 3) return null;
  const carrier = parts[parts.length - 2];
  if (!carrier.endsWith("-fleet") || carrier === "-fleet") return null;
  const projectDir = carrier.slice(0, -"-fleet".length);
  const taskId = parts[parts.length - 1];
  if (!projectDir || !taskId) return null;
  const sep = s.includes("\\") ? "\\" : "/";
  const mainCwd = [...parts.slice(0, -2), projectDir].join(sep);
  return { mainCwd, taskId };
}

/**
 * 按 cwd 末段(项目)分组会话(全局扫后的前端聚合)。
 *
 * - 分组 key 用 [[normalizeCwdForCompare]](去 verbatim 前缀 + 小写,Windows 路径不区分
 *   大小写,避免同项目分两组);无 cwd 归 UNKNOWN_PROJECT_KEY。
 * - **Fleet worker 会话归主项目组**:cwd 命中 [[parseFleetCwd]](`<项目根>-fleet\<taskId>`)
 *   时按主项目 cwd 归组(否则每个 worker 碎成一个 taskId 组);会话行的 `item.cwd` 保持
 *   worktree 原值,行级 fleet 标识由 UI 从 `gitBranch`(fleet/<taskId>)呈现。
 * - label 取 cwd 末段(项目名);无 cwd → "未知项目"。
 * - 组内会话按 lastAt 降序;组间按组内最新 lastAt 降序(活跃项目在前)。
 * - `currentCwd` 传入时:匹配该 cwd 的组**强制排第一**(当前项目置顶),其余仍按 lastAt 降序。
 *
 * 参考 cc-switch `groupSessionsByProviderAndDirectory`(已读源码),这里只做单层目录分组
 * (provider 维度已由下拉框处理,不在此二次嵌套)。
 */
export function groupSessionsByProject(
  items: AiCliSessionListItem[],
  currentCwd?: string | null,
): SessionProjectGroup[] {
  const currentKey = currentCwd?.trim() ? normalizeCwdForCompare(currentCwd) : null;
  const groupMap = new Map<string, SessionProjectGroup>();
  const order: string[] = [];

  for (const it of items) {
    const cwd = it.cwd?.trim() || null;
    const fleet = cwd ? parseFleetCwd(cwd) : null;
    const groupCwd = fleet ? fleet.mainCwd : cwd;
    const key = groupCwd ? normalizeCwdForCompare(groupCwd) : UNKNOWN_PROJECT_KEY;
    let group = groupMap.get(key);
    if (!group) {
      group = {
        key,
        cwd: groupCwd,
        label: groupCwd ? (pathBasename(groupCwd) || groupCwd) : "session.unknownProject",
        sessions: [],
      };
      groupMap.set(key, group);
      order.push(key);
    }
    group.sessions.push(it);
  }

  // 组内按 lastAt 降序;组间按组内最新 lastAt 降序。
  const groups = order.map((k) => groupMap.get(k)!);
  for (const g of groups) {
    g.sessions.sort((a, b) => (b.lastAt ?? "").localeCompare(a.lastAt ?? ""));
  }
  groups.sort((a, b) => {
    // 当前项目组强制置顶。
    if (currentKey && a.key === currentKey) return -1;
    if (currentKey && b.key === currentKey) return 1;
    const aLast = a.sessions[0]?.lastAt ?? "";
    const bLast = b.sessions[0]?.lastAt ?? "";
    return bLast.localeCompare(aLast);
  });
  return groups;
}

/** 判断某分组是否是「当前项目组」(cwd 规范化匹配,与分组 key 同口径)。供 UI 高亮用。 */
export function isCurrentProjectGroup(group: SessionProjectGroup, currentCwd?: string | null): boolean {
  const currentKey = currentCwd?.trim() ? normalizeCwdForCompare(currentCwd) : null;
  return !!currentKey && group.key === currentKey;
}

/**
 * 规范化 cwd 供比较:去 Windows verbatim 前缀 `\\?\`(claude/codex 写入 jsonl 的 cwd 可能带,
 * 如 `\\?\D:\work\rust\muxy_rust`)+ trim + 小写。统一后再比,避免同目录因前缀差异匹配失败。
 */
export function normalizeCwdForCompare(cwd: string | null | undefined): string {
  if (!cwd) return "";
  let s = cwd.trim();
  // Windows verbatim 前缀(4 字符):\\?\ 或 \\.\,去之让 D:\... 与 \\?\D:\... 视作同目录。
  if (s.length >= 4 && (s.startsWith("\\\\?\\") || s.startsWith("\\\\.\\"))) {
    s = s.slice(4);
  }
  return s.toLowerCase();
}

/**
 * 工具碎片会话判定(2026-12-02「恢复最近会话捡到碎片」修复)。
 *
 * 背景:headless 工具跑 `claude -p` / `codex exec`(如 openviking 记忆插件的 relevance
 * compressor、各类一次姓提炼)会在**项目 cwd 的会话目录**里留下微型会话 jsonl——
 * 实测碎片 = 1 条 user(工具系统 prompt,"You are a ... utility")+ 1 条 assistant,
 * title 回退链(ai-title > summary > 首条 user 行截 60 字符)兜出来的就是工具 prompt 原文。
 * 这些碎片的 lastAt 恒最新,「恢复最近会话」不加甄别会捡到它:tab 被重启/首启时
 * --resume 挂上碎片会话 + 回填也只有碎片那 20 来行——真会话(几万行)从消息流消失,
 * 列表短到滚不动(用户口径:「处理完之后,之前的记录都没了,列表滚动不了,只有已处理的」;
 * 碎片恰好是处理建议卡触发插件压缩记忆时产生,所以「处理完」后高发)。
 *
 * 判据(命中任一即视为碎片,跳过):
 * ① messageCount < 3:值得自动续接的会话至少两轮问答(碎片恒 2);纯一次姓问答会话
 *   被跳过可接受——自动恢复取更早的真会话仍比挂上碎片强;
 * ② 首条用户消息是工具系统 prompt 或探针(经 title 回退链可见):/^you are (a|an) /i
 *   (工具系统 prompt)或 /^reply with exactly/i(连通性探针,本仓 muxy_rust 会话目录
 *   实测 3 条消息的 "reply with exactly: ok" 碎片恰越过 ① 的门槛)——正经用户输入
 *   不会这么开头,兜住 messageCount 更高格式的碎片。
 */
function isUtilityFragment(it: AiCliSessionListItem): boolean {
  if ((it.messageCount ?? 0) < 3) return true;
  const t = it.title ?? "";
  return /^you are (a|an) /i.test(t) || /^reply with exactly/i.test(t);
}

/**
 * 取**当前工作空间(cwd)下**最近一条会话(同目录才纳入,跨项目不混)。
 *
 * 设计原则(用户明确):「当前工作空间下统一性」--自动恢复 / ↻「恢复上一次」都必须是同目录的会话,
 * 不能取到别的项目的最近会话。cwd 比较走 [[normalizeCwdForCompare]](去 verbatim 前缀 + 小写),
 * 容忍 `\\?\D:\...` 与 `D:\...` 形态差异。无匹配返回 null(调用方降级为不恢复/显示空)。
 * 工具碎片会话([[isUtilityFragment]])恒跳过——见其文档(2026-12-02)。
 *
 * `excludeSessionIds`:要跳过的会话 id(默认恢复多 tab 时,先恢复的 tab 已认领最近一条,
 * 后恢复的取次近,避免两条 claude 进程挂同一 session 互相分支)。
 */
export function mostRecentSessionInCwd(
  items: AiCliSessionListItem[],
  cwd: string | null | undefined,
  excludeSessionIds?: ReadonlySet<string>,
): AiCliSessionListItem | null {
  const key = normalizeCwdForCompare(cwd);
  if (!key) return null;
  const same = items.filter(
    (it) =>
      normalizeCwdForCompare(it.cwd) === key &&
      !excludeSessionIds?.has(it.sessionId) &&
      !isUtilityFragment(it),
  );
  if (same.length === 0) return null;
  same.sort((a, b) => (b.lastAt ?? "").localeCompare(a.lastAt ?? ""));
  return same[0];
}

/**
 * provider → 续接(restore)某历史会话的 CLI 命令(供会话列表详情展示文本,用户手动复制粘贴)。
 * - claude: `claude resume <sessionId>`。
 * - codex: `codex resume <sessionId>`。
 */
export function resumeCommandFor(providerId: AiCliKind, sessionId: string): string {
  return `${providerId} resume ${sessionId}`;
}

/**
 * 拉取 provider 注册表(供下拉框渲染)。失败回退到本地硬编码 AI_CLI_PROVIDERS。
 */
export async function fetchAiCliProviders(): Promise<AiCliProviderInfo[]> {
  try {
    const list = await invoke<{ id: string; label: string }[]>("list_ai_cli_providers");
    // 用本地注册表补 accent/glyph(后端只返回 id/label)。
    return list
      .map((p) => {
        const meta = AI_CLI_PROVIDERS.find((m) => m.id === p.id);
        return meta ?? { id: p.id as AiCliKind, label: p.label, accent: "#94a3b8", glyph: "?" };
      });
  } catch {
    return AI_CLI_PROVIDERS;
  }
}

/**
 * 拉取指定 provider 的所有会话(轻量列表,不含消息正文)。
 *
 * 后端为**全局扫描**(扫该 provider 下所有项目,不按 rootPath 过滤),`rootPath` 现仅用于
 * 后端路径校验契约(绝对路径 + 无 `..`)——传入任意合法绝对路径即可(通常传当前项目 cwd 作占位)。
 * 每条会话自带 `cwd` 字段,前端用 `groupSessionsByProject` 按 cwd 末段分组展示。
 *
 * 失败(非 Tauri 环境 / 后端报错 / 无该 provider 历史)统一返回 `[]`,
 * 与 mock/浏览器兜底一致:空态而非崩溃。
 */
export async function fetchAiCliSessions(
  rootPath: string,
  providerId: AiCliKind,
): Promise<AiCliSessionListItem[]> {
  try {
    return await invoke<AiCliSessionListItem[]>("list_ai_cli_sessions", {
      rootPath,
      kind: providerId,
    });
  } catch {
    return [];
  }
}

/**
 * 删除某 provider 的指定会话记录文件。
 *
 * - Claude:删 `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`。
 * - Codex:在 `~/.codex/sessions/` 下遍历找 `session_meta.id == sessionId` 的 rollout 文件删除
 *   (Codex 文件名含 sessionId 但格式为 `rollout-<ts>-<sessionId>.jsonl`,也按文件名匹配兜底)。
 *
 * 成功返回 true;文件不存在或失败返回 false(静默刷新,不弹错)。
 */
export async function deleteAiCliSession(
  rootPath: string,
  providerId: AiCliKind,
  sessionId: string,
): Promise<boolean> {
  try {
    return await invoke<boolean>("delete_ai_cli_session", { rootPath, kind: providerId, sessionId });
  } catch (e) {
    console.error("[deleteAiCliSession] invoke failed", { rootPath, providerId, sessionId, e });
    return false;
  }
}

/**
 * 读取单个会话的消息流(用于会话列表右栏详情展示)。
 *
 * 失败(非 Tauri / 后端报错 / session 不存在)统一返回 `[]`,详情区空态而非崩溃。
 */
export async function fetchAiCliSessionMessages(
  rootPath: string,
  providerId: AiCliKind,
  sessionId: string,
): Promise<AiCliSessionMessage[]> {
  try {
    return await invoke<AiCliSessionMessage[]>("get_ai_cli_session_messages", {
      rootPath,
      kind: providerId,
      sessionId,
    });
  } catch {
    return [];
  }
}
