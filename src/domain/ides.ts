/**
 * IDE 检测与打开(2026-11-26 用户:「打开项目,检测电脑上有的 ide 即可」)。
 * 后端 system/ides.rs 实作(文件系统探测,检测到什么列什么);本模块是前端薄封装:
 * 非 Tauri 环境 detect 返回 [] / open 静默 reject(纯浏览器兜底无此能力)。
 */
import { invoke } from "@tauri-apps/api/core";

export type IdeInfo = {
  /** 稳定 id:"vscode"/"cursor"/"zed"/"jb-idea"/…(open_in_ide 按它再解析 launcher)。 */
  id: string;
  /** 展示名:"VS Code"/"Cursor"/"Zed"/"IntelliJ IDEA"/… */
  name: string;
};

/** 探测本机可用 IDE(菜单打开时调用;亚毫秒级文件探测)。 */
export async function detectIdes(): Promise<IdeInfo[]> {
  try {
    return await invoke<IdeInfo[]>("detect_ides");
  } catch {
    return [];
  }
}

/** 用指定 IDE 打开项目目录(spawn 后立即返回,不等 IDE 退出)。 */
export async function openInIde(ideId: string, path: string): Promise<void> {
  try {
    await invoke("open_in_ide", { ideId, path });
  } catch (e) {
    console.warn("[ides] open failed:", e);
  }
}
