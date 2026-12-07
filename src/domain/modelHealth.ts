/**
 * 模型健康登记(2026-12-07):API Error(503 节点保护/上游异常/过载)时把模型标记为
 * 「近期异常」——模型选择器条目视觉置灰 + 原生 title 悬浮说明错误摘要;该模型成功
 * 完成一轮自动清除。claude/codex 共用一张表(模型名空间天然区分,claude 全名/codex slug)。
 *
 * 语义边界(与 claudeRetry.isRetryableApiError 对齐):
 * - 只登记**可重试类**错误(5xx/429/overloaded/网络类 = 服务端/网关问题,「这个模型暂时
 *   不可用」的语义成立);权限/配额/输入类不登记(那是配置问题,置灰误导)。
 * - **置灰但不禁用点击**:恢复只能靠「该模型再跑通一轮」,禁用会堵死用户强选的逃生门
 *   (用户看到网关公告说恢复了,强选试一把 → 跑通 → 标记自动清)。
 * - 跨 tab/跨 pane 共享:任一 tab 用该模型成功即清(异常是 per-model 全局事实)。
 *
 * 存储:内存 Map + localStorage `mx.modelHealth`(重启保留——节点保护常持续数分钟到
 * 数小时,进程内丢标记会让用户重复踩坑)。轻量订阅(选择器打开时读一次即可,不强制实时)。
 */

export interface ModelHealthEntry {
  /** 错误摘要(result 事件 error 原文截断)。 */
  error: string;
  /** 标记时刻(epoch ms)。 */
  at: number;
}

export type ModelHealthMap = Record<string, ModelHealthEntry>;

const STORAGE_KEY = "mx.modelHealth";
const MAX_ERROR_LEN = 200;
/** 标记过期(24h):节点保护再久也该复测了,防陈年标记永久置灰。 */
const ENTRY_TTL_MS = 24 * 60 * 60 * 1000;

let cache: ModelHealthMap | null = null;
const listeners = new Set<() => void>();

function load(): ModelHealthMap {
  if (cache) return cache;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    cache = raw ? (JSON.parse(raw) as ModelHealthMap) : {};
  } catch {
    cache = {};
  }
  // 读时惰性清过期(TTL 外的标记视同不存在,不回写——下次 mark 时自然覆盖)。
  const now = Date.now();
  for (const k of Object.keys(cache)) {
    if (now - cache[k].at > ENTRY_TTL_MS) delete cache[k];
  }
  return cache;
}

function persist() {
  if (!cache) return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cache));
  } catch {
    /* 隐私模式/配额:内存态仍可用,丢失持久化可接受 */
  }
  for (const fn of listeners) fn();
}

/** 全量快照(渲染层读;调用方不修改)。 */
export function getModelHealth(): Readonly<ModelHealthMap> {
  return load();
}

/** 单模型条目(TTL 过期返回 undefined)。 */
export function getModelHealthEntry(model: string | null | undefined): ModelHealthEntry | undefined {
  const m = model?.trim();
  if (!m) return undefined;
  const e = load()[m];
  if (!e) return undefined;
  return Date.now() - e.at > ENTRY_TTL_MS ? undefined : e;
}

/**
 * 标记模型异常(同模型只刷新 error/at,覆盖旧摘要)。
 * @returns true=本次实际写入(条目新建或 error 文案变化)。
 */
export function markModelUnhealthy(model: string | null | undefined, error: string): boolean {
  const m = model?.trim();
  if (!m) return false;
  const brief = error.trim().slice(0, MAX_ERROR_LEN);
  const map = load();
  const prev = map[m];
  if (prev && prev.error === brief && Date.now() - prev.at < 60_000) return false;
  map[m] = { error: brief, at: Date.now() };
  persist();
  return true;
}

/** 清除异常标记(该模型成功完成一轮时调;无标记时零开销)。 */
export function markModelHealthy(model: string | null | undefined): void {
  const m = model?.trim();
  if (!m) return;
  const map = load();
  if (!map[m]) return;
  delete map[m];
  persist();
}

/** 订阅标记变化(选择器等轻量刷新;返回退订函数)。 */
export function subscribeModelHealth(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** 悬浮说明文案(原生 title 用,单行)。 */
export function healthTooltip(entry: ModelHealthEntry): string {
  const time = new Date(entry.at).toLocaleTimeString();
  return `⚠ 近期异常(${time}):${entry.error}`;
}
