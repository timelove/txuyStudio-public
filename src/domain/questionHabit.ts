/**
 * AI 提问自动选择的「习惯记忆」(2026-11-26 用户:「不一定选推荐项,要根据我的记忆、
 * 习惯等有自己的判断」):记录用户**手点**过的选项,自动代选时优先沿用同类问题的
 * 历史偏好——无记忆才退回 (Recommended)/第一项。
 *
 * - 仅记录人手点(timer 代选不记录):否则第一次代选错→记忆错→以后全错,自我强化。
 * - 匹配粒度 = 归一化问题文本(trim + 压空白 + 小写):同义问题不同空白/大小写视为同类。
 *   命中后调用方还须校验 label 仍在当前选项里(选项措辞变了就不沿用)。
 * - 纯 localStorage(与背景图/悬浮条开关同域,不上后端);上限 300 条,超出按时间戳
 *   删最旧——习惯是滚动的,老记忆让位新记忆。
 */

const HABITS_KEY = "mx.questionHabits";
const HABITS_CAP = 300;

type HabitEntry = { label: string; ts: number; count: number };
type HabitMap = Record<string, HabitEntry>;

/** 归一化问题文本作 key。 */
function normalizeQuestion(q: string): string {
  return q.trim().replace(/\s+/g, " ").toLowerCase();
}

function loadHabits(): HabitMap {
  try {
    const raw = localStorage.getItem(HABITS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as HabitMap;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveHabits(map: HabitMap): void {
  try {
    const keys = Object.keys(map);
    if (keys.length > HABITS_CAP) {
      // 按 ts 最旧优先删,截到容量内。
      keys
        .sort((a, b) => (map[a]?.ts ?? 0) - (map[b]?.ts ?? 0))
        .slice(0, keys.length - HABITS_CAP)
        .forEach((k) => delete map[k]);
    }
    localStorage.setItem(HABITS_KEY, JSON.stringify(map));
  } catch {
    /* 写失败(隐私模式/超配额)忽略,仅内存生效 */
  }
}

/** 记录一次手点(仅人点调用;question 取 pendingQuestion.question,label 取所点选项)。 */
export function recordQuestionHabit(question: string, label: string): void {
  if (!question.trim() || !label.trim()) return;
  const map = loadHabits();
  const key = normalizeQuestion(question);
  const prev = map[key];
  map[key] = { label, ts: Date.now(), count: (prev?.count ?? 0) + 1 };
  saveHabits(map);
}

/** 查历史偏好:命中返回 label(调用方校验 label 仍在当前选项里才可用);无记忆 null。 */
export function lookupQuestionHabit(question: string): string | null {
  if (!question.trim()) return null;
  const hit = loadHabits()[normalizeQuestion(question)];
  return hit?.label ?? null;
}
