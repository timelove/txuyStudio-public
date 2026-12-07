/**
 * pane 输入框附件(2026-11-26 用户:「文件选取 + 拖拽文件进来,限制 3 个,选取后缩略图展示」)。
 *
 * 通道分工(按 CLI 原生能力,非纸面格式):
 * - **图片**:claude 走 stdin stream-json 的 base64 image block(对齐 Messages API content
 *   数组);codex 走 app-server turn/start 的 `{type:"localImage", path}`(0.166 schema 实证,
 *   本地路径直传免 base64)。缩略图用 asset 协议(convertFileSrc,tauri.conf assetProtocol 已开)。
 * - **非图片文件**:路径以 `[附件] path` 追加进消息文本(CLI 自己 Read/Grep)。
 *
 * 拖拽:Tauri WebView2 默认 dragDropEnabled 拦掉 HTML5 drop(dataTransfer 拿不到本地路径),
 * 走 `getCurrentWebview().onDragDropEvent`(payload 带物理坐标 paths)。position 除以
 * devicePixelRatio 转逻辑像素,与传入元素 rect 判命中——多 pane 并排时各自监听同一全局
 * 事件,只有命中自己矩形的收文件。非 Tauri mock 环境 API 调用失败静默(选取/拖拽均 no-op)。
 */
import { useCallback, useEffect, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";

/** 单个附件(前端展示态;后端 invoke 时序列化为 camelCase 同形)。 */
export type PaneAttachment = {
  path: string;
  name: string;
  /** 图片(png/jpg/jpeg/gif/webp/bmp,按扩展名判定)走原生 image 通道;其余走路径文本。 */
  isImage: boolean;
  /** 图片 MIME(仅 isImage 有意义,claude base64 block 用;codex localImage 不需要)。 */
  mediaType: string;
};

/** 图片扩展名 → MIME(小写匹配)。 */
const IMAGE_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
};

/** 路径 → 附件描述(扩展名判图片;name 取最后一段路径)。 */
export function classifyAttachment(path: string): PaneAttachment {
  const norm = path.replace(/\\/g, "/");
  const name = norm.slice(norm.lastIndexOf("/") + 1) || norm;
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  const mime = IMAGE_EXT[ext];
  return { path, name, isImage: !!mime, mediaType: mime ?? "" };
}

/** 缩略图 URL(asset 协议;非图片返回 null 由 UI 走文件 chip)。 */
export function attachmentThumbUrl(a: PaneAttachment): string | null {
  return a.isImage ? convertFileSrc(a.path) : null;
}

/** 附件选取 + 拖拽 + 缩略图状态(两 pane 同构共用)。上限 max(默认 3,超出静默截断)。 */
export function usePaneAttachments(
  rootRef: { current: HTMLElement | null },
  max = 3,
): {
  attachments: PaneAttachment[];
  /** 已满(= max):选取按钮置灰、拖入忽略。 */
  full: boolean;
  /** 拖拽悬停命中本区域(pane 根高亮用)。 */
  dragOver: boolean;
  addPaths: (paths: string[]) => void;
  remove: (path: string) => void;
  clear: () => void;
  pick: () => void;
} {
  const [attachments, setAttachments] = useState<PaneAttachment[]>([]);
  const [dragOver, setDragOver] = useState(false);

  const addPaths = useCallback(
    (paths: string[]) => {
      if (!paths.length) return;
      setAttachments((cur) => {
        const room = max - cur.length;
        if (room <= 0) return cur;
        const seen = new Set(cur.map((a) => a.path.toLowerCase()));
        const next = paths.filter((p) => !seen.has(p.toLowerCase())).slice(0, room).map(classifyAttachment);
        return next.length ? [...cur, ...next] : cur;
      });
    },
    [max],
  );

  const remove = useCallback((path: string) => {
    setAttachments((cur) => cur.filter((a) => a.path !== path));
  }, []);

  const clear = useCallback(() => setAttachments([]), []);

  const pick = useCallback(() => {
    // tauri-plugin-dialog 多选:图片过滤 + 全部文件(非图片也允许,走路径文本通道)。
    open({
      multiple: true,
      filters: [
        { name: "Images", extensions: Object.keys(IMAGE_EXT) },
        { name: "All files", extensions: ["*"] },
      ],
    })
      .then((res) => {
        if (Array.isArray(res)) addPaths(res);
        else if (typeof res === "string") addPaths([res]);
      })
      .catch(() => {}); // 非 Tauri 环境 / 用户取消:静默
  }, [addPaths]);

  useEffect(() => {
    let alive = true;
    let un: Promise<{ (): void }> | null = null;
    // 动态 import:mock 环境(bun run dev 无 Tauri)模块解析也会失败时不炸整体加载。
    import("@tauri-apps/api/webview")
      .then(({ getCurrentWebview }) => {
        if (!alive) return;
        try {
          un = getCurrentWebview().onDragDropEvent((ev) => {
            const p = ev.payload as {
              type: "enter" | "over" | "exit" | "drop";
              paths?: string[];
              position: { x: number; y: number };
            };
            const el = rootRef.current;
            if (!el) return;
            // 物理像素 → 逻辑像素(WebView 缩放);与元素视口坐标同口径。
            const scale = window.devicePixelRatio || 1;
            const x = p.position.x / scale;
            const y = p.position.y / scale;
            const r = el.getBoundingClientRect();
            const hit = x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
            if (p.type === "enter" || p.type === "over") {
              setDragOver(hit);
              return;
            }
            if (p.type === "exit") {
              setDragOver(false);
              return;
            }
            // drop:命中本区域才收(多 pane 各自判定,只有命中者收)。
            setDragOver(false);
            if (hit && p.paths?.length) addPaths(p.paths);
          });
        } catch {
          // 非 Tauri:getCurrentWebview 抛错,拖拽不可用(选取按钮同样静默)。
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
      if (un) un.then((f) => f());
    };
  }, [rootRef, addPaths]);

  return { attachments, full: attachments.length >= max, dragOver, addPaths, remove, clear, pick };
}
