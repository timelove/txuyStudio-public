/**
 * 「用 IDE 打开」右键菜单项组(2026-11-26 共享抽层:ProjectTabs 项目目录 / FileTreePane
 * 文件与目录)。挂载(ContextMenuContent open)时探测本机 IDE(亚毫秒文件探测),
 * 检测到才渲染——检测中/没有都不占菜单空间;path 传文件或目录皆可(launcher 均接受)。
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { detectIdes, openInIde, type IdeInfo } from "../domain/ides";
import { ContextMenuItem } from "./ui/ContextMenu";

export function IdeOpenItems({ path }: { path: string }) {
  const { t } = useTranslation();
  const [ides, setIdes] = useState<IdeInfo[]>([]);
  useEffect(() => {
    let cancelled = false;
    void detectIdes().then((list) => {
      if (!cancelled) setIdes(list);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  if (ides.length === 0) return null;
  return (
    <>
      {ides.map((ide) => (
        <ContextMenuItem key={ide.id} onSelect={() => void openInIde(ide.id, path)}>
          {t("project.openInIde", { ide: ide.name })}
        </ContextMenuItem>
      ))}
    </>
  );
}
