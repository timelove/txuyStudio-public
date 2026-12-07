//! IDE 检测与打开(2026-11-26 用户:「加个打开 ide 功能,vs code/zed/idea,打开项目,
//! 检测电脑上有的 ide 即可」)。
//!
//! 设计:
//! - 检测全走**文件系统 stat/目录枚举**,不 spawn where.exe(菜单打开时探测,进程开销
//!   几十 ms/次;stat 十来个路径 + 读 1-2 个目录是亚毫秒级)。探测不到的候选直接跳过,
//!   前端「检测到什么列什么」,没有就不渲染该组菜单项。
//! - launcher 解析在 detect 与 open 各做一次(开销亚毫秒,open 不需要前端回传路径,
//!   只传 id——避免把本机安装路径暴露进前端状态)。
//! - 打开 = spawn 后立即 drop Child(std Drop 不 kill,进程自然脱离),GUI 由 IDE 自己起。

use serde::Serialize;
use std::path::PathBuf;

/// 前端可见的 IDE 条目(id 是稳定键,open_in_ide 按它再解析 launcher)。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeInfo {
    /// 稳定 id:"vscode"/"cursor"/"zed"/"jb-idea"/"jb-pycharm"/…
    pub id: String,
    /// 展示名:"VS Code"/"Cursor"/"Zed"/"IntelliJ IDEA"/…
    pub name: String,
}

/// JetBrains Toolbox scripts 候选(script 文件名 → 展示名)。Toolbox 装的 IDE 都会在
/// `%LOCALAPPDATA%\JetBrains\Toolbox\scripts\` 生成 `<name>.cmd` 启动器,存在即装。
const JB_SCRIPTS: &[(&str, &str)] = &[
    ("idea", "IntelliJ IDEA"),
    ("pycharm", "PyCharm"),
    ("webstorm", "WebStorm"),
    ("goland", "GoLand"),
    ("rider", "Rider"),
    ("clion", "CLion"),
    ("phpstorm", "PhpStorm"),
    ("studio", "Android Studio"),
];

/// where.exe PATH 兜底(2026-11-26 实测补充):VS Code 自定义盘安装(D:\Program Files
/// (x86)\Microsoft VS Code\bin\code.cmd)不在固定路径上,只在 PATH——stat 漏检,
/// where 找 CLI 启动器(.cmd/.exe 带目录参数行为与 Code.exe 一致)。
fn which_first(name: &str) -> Option<PathBuf> {
    crate::system::commands::command_no_window("where.exe")
        .arg(name)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| {
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .next()
                .map(|l| PathBuf::from(l.trim()))
        })
        .filter(|p| !p.as_os_str().is_empty())
}

/// 单个候选探测结果:(id, 展示名, launcher 路径, 是否 .cmd 脚本)。
type Resolved = (String, String, PathBuf, bool);

/// 解析本机可用 IDE 列表(含 launcher 内部信息,不透出前端)。
fn resolve_ides() -> Vec<Resolved> {
    let mut out: Vec<Resolved> = vec![];
    let local = std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| dirs_home().join("AppData").join("Local"));

    // — VS Code / Cursor / Zed:固定路径 stat 优先(user/system scope),miss 后 where.exe
    //   PATH 兜底(自定义盘安装,实测 D:\Program Files (x86) 案例)。launcher 是 .exe
    //   直启、.cmd 走 cmd /C,按扩展名判。 —
    let exe_candidates: [(&str, &str, Vec<PathBuf>, &str); 3] = [
        (
            "vscode",
            "VS Code",
            vec![
                local.join("Programs").join("Microsoft VS Code").join("Code.exe"),
                PathBuf::from(r"C:\Program Files\Microsoft VS Code\Code.exe"),
            ],
            "code.cmd",
        ),
        (
            "cursor",
            "Cursor",
            vec![local.join("Programs").join("cursor").join("Cursor.exe")],
            "cursor.cmd",
        ),
        (
            "zed",
            "Zed",
            vec![local.join("Programs").join("Zed").join("Zed.exe")],
            "zed.exe",
        ),
    ];
    for (id, name, paths, where_name) in exe_candidates {
        if let Some(p) = paths.iter().find(|p| p.is_file()) {
            out.push((id.into(), name.into(), p.clone(), false));
        } else if let Some(p) = which_first(where_name) {
            let is_cmd = p.extension().is_some_and(|e| e.eq_ignore_ascii_case("cmd"));
            out.push((id.into(), name.into(), p, is_cmd));
        }
    }

    // — JetBrains:Toolbox scripts(.cmd,需 cmd /C 启动) —
    let jb_scripts = local.join("JetBrains").join("Toolbox").join("scripts");
    if jb_scripts.is_dir() {
        for (file, name) in JB_SCRIPTS {
            let p = jb_scripts.join(format!("{file}.cmd"));
            if p.is_file() {
                out.push((format!("jb-{file}"), name.to_string(), p, true));
            }
        }
    }

    // — JetBrains Program Files 兜底(非 Toolbox 手动/scoop 安装):
    //   `C:\Program Files\JetBrains\<产品目录>\bin\idea64.exe` 一层枚举。 —
    let pf_jb = PathBuf::from(r"C:\Program Files\JetBrains");
    if pf_jb.is_dir() {
        if let Ok(entries) = std::fs::read_dir(&pf_jb) {
            for e in entries.flatten() {
                let bin = e.path().join("bin");
                // 目录名含 idea 视为 IDEA(「IntelliJ IDEA Ultimate」等变体);
                // 其余 JetBrains 产品目录名各异,只认 idea64.exe 这一个通用入口,
                // 其他产品走 Toolbox scripts 已覆盖(手动装 PyCharm 等罕见,不穷举)。
                let dir_name = e.file_name().to_string_lossy().to_lowercase();
                if dir_name.contains("idea") {
                    let p = bin.join("idea64.exe");
                    if p.is_file() && !out.iter().any(|(id, _, _, _)| id == "jb-idea") {
                        out.push(("jb-idea".into(), "IntelliJ IDEA".into(), p, false));
                    }
                }
            }
        }
    }

    out
}

/// LOCALAPPDATA 缺失时的兜底 home(实际 Windows 恒有该 env,防御性)。
fn dirs_home() -> PathBuf {
    std::env::var("USERPROFILE")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."))
}

/// 探测本机可用 IDE(前端菜单渲染数据源;亚毫秒级,async 仅为不占主线程)。
#[tauri::command]
pub async fn detect_ides() -> Result<Vec<IdeInfo>, String> {
    Ok(resolve_ides()
        .into_iter()
        .map(|(id, name, _, _)| IdeInfo { id, name })
        .collect())
}

/// 用指定 IDE 打开路径(项目目录或单个文件——2026-11-27 文件树右键复用:Code.exe/
/// idea64.exe/Toolbox 启动器带文件路径 = 打开该文件,带目录 = 打开项目)。spawn 后立即
/// 返回(不等 IDE 退出);launcher 解析失败(IDE 被卸载等)报错给前端 toast 链路。
#[tauri::command]
pub async fn open_in_ide(ide_id: String, path: String) -> Result<(), String> {
    if !std::path::Path::new(&path).exists() {
        return Err(format!("路径不存在: {path}"));
    }
    let hit = resolve_ides()
        .into_iter()
        .find(|(id, _, _, _)| *id == ide_id)
        .ok_or_else(|| format!("未检测到该 IDE(可能已被卸载): {ide_id}"))?;
    let (_, _, launcher, is_script) = hit;

    let mut spawn = if is_script {
        // .cmd 启动器:cmd /C 带路径参数;CREATE_NO_WINDOW 防控制台闪现(GUI 照常起)。
        let mut c = crate::system::commands::command_no_window("cmd");
        c.args(["/C"]).arg(&launcher).arg(&path);
        c
    } else {
        // exe 直启:Code.exe/Zed.exe/idea64.exe 带目录参数 = 打开该目录。
        let mut c = crate::system::commands::command_no_window(&launcher.to_string_lossy());
        c.arg(&path);
        c
    };
    spawn
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("启动 IDE 失败: {e}"))
}
