mod claude;
mod codex;
mod conductor;
mod filetree;
mod fleet;
mod providers;
mod pty;
mod relay;
mod shell_run;
mod state;
mod system;
mod updater;
mod windows;

use claude::providers_mirror::save_providers_snapshot;
use claude::commands::{
    claude_settings_changed, exec_claude_tool_local, fork_claude_session, get_claude_config_path,
    get_claude_session_model, interrupt_claude_turn, kill_claude, list_claude_catalog_models,
    list_claude_models, stop_claude_task,
    read_claude_history_events, read_claude_settings_env, request_claude_context_usage,
    respond_claude_permission, send_claude_message, set_claude_model, start_claude_session,
    write_claude_settings_env,
};
use claude::ClaudeRegistry;
use codex::commands::{
    apply_codex_provider, codex_config_changed, get_codex_current_model, get_codex_session_model,
    kill_codex, list_codex_models, read_codex_provider_info, respond_codex_approval,
    send_codex_message, set_codex_session_model,
};
use codex::CodexRegistry;
use filetree::commands::{ensure_dir, list_dir, list_files, read_file, resolve_local_paths, start_fs_watch, stop_fs_watch, write_file};
use filetree::FsWatcherRegistry;
use fleet::commands::{
    create_fleet_worker, list_external_worktrees, list_fleet_workers, merge_fleet_worker,
    preview_fleet_merge, remove_external_worktree, remove_fleet_worker, set_fleet_worker_tab,
};
use log::LevelFilter;
use providers::balance::query_provider_balance;
use providers::commands::probe_provider_endpoint;
use relay::{get_relay_status, save_relay_config, relay_login, relay_register, relay_change_password, relay_logout};
use pty::commands::{kill_pty, resize_pty, spawn_pty, write_pty};
use pty::PtyRegistry;
use shell_run::commands::{kill_shell_command, run_shell_command};
use shell_run::ShellRunRegistry;
use state::commands::{
    add_claude_allowed_tool, add_project_note, close_project, hydrate_window, list_project_notes,
    open_project, open_recent_project, remove_project_note, remove_recent_project, save_pane_tree,
    save_window_bounds, set_active_project, set_locale, set_terminal_font_size, set_theme,
};
use system::commands::{
    check_cli_update, check_commands_installed, check_dev_environment, delete_ai_cli_session,
    fix_defender_exclusions, get_ai_cli_session_messages, get_git_branch, get_perf_stats,
    get_system_memory, list_ai_cli_providers, list_ai_cli_sessions, list_usage_rollups, list_ai_activity,
    reveal_in_folder,
    list_request_log,
};
use system::ides::{detect_ides, open_in_ide};
use std::collections::HashSet;
use std::sync::Mutex;

use tauri::{Emitter, Listener, Manager};
use tauri_plugin_log::{Builder as LogBuilder, Target, TargetKind};
use windows::{close_project_window, open_new_workspace_window, open_project_window};

/// 已被前端 show 过的窗口 label 集合(多窗口隔离:主窗口与每个独立项目窗口各自首帧 show)。
/// `show()` 本身幂等;此集合仅用于日志去重 + 让兜底定时器在前端已 show 时跳过。
struct WindowsShown(Mutex<HashSet<String>>);

impl WindowsShown {
    /// 标记 label 为已 show。返回 true 表示由本调用者首次标记(应由其负责真正 show)。
    fn mark(&self, label: &str) -> bool {
        let mut set = self.0.lock().expect("WindowsShown mutex poisoned");
        set.insert(label.to_string())
    }
}

/// 解析日志落盘目录，按优先级返回首个**可写**目录（`None` 表示无可用目录）：
///
/// 1. 可执行文件同级的 `logs/`（即安装目录内，便携：程序装哪日志就在哪）；
/// 2. Tauri 标准 `app_log_dir()`（Windows 下 `%LOCALAPPDATA%\com.txuystudio.terminal\logs`，
///    跨机器稳定可写）；
/// 3. 均不可写 → `None`（调用方降级为仅 stdout/webview，绝不阻断启动）。
///
/// 可写性用 `is_writable` 试写探测，而非仅 `create_dir_all`：Program Files 等受保护目录下，
/// 普通用户对已存在目录 `create_dir_all` 可能成功但写文件仍失败，必须试写确认。
///
/// 注意：perMachine MSI 装到 `Program Files\txuyStudio` 时，普通用户对安装目录无写权限，
/// 第 1 项会失败而降级到第 2 项（`%LOCALAPPDATA%`）。若希望日志真正落到安装目录，
/// 需用 perUser 安装（NSIS 默认 currentUser）或装到用户可写位置。
///
/// 绝不能用编译期 `env!("CARGO_MANIFEST_DIR")`：那会把开发机源码路径编译进二进制，
/// 装到别的机器后目录不可创建，令 `tauri-plugin-log` 的 `Builder::setup` 失败 → 闪退。
fn resolve_log_dir(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    // 1. 安装目录内 `logs/`（可执行文件同级）。
    if let Some(exe_dir) = std::env::current_exe()
        .ok()
        .and_then(|e| e.parent().map(|p| p.to_path_buf()))
    {
        let install_logs = exe_dir.join("logs");
        if is_writable(&install_logs) {
            return Some(install_logs);
        }
    }
    // 2. Tauri 标准日志目录（%LOCALAPPDATA%）。
    if let Ok(p) = app.path().app_log_dir() {
        if is_writable(&p) {
            return Some(p);
        }
    }
    None
}

/// 探测目录可写性：先 `create_dir_all`，再试写一个临时文件确认。
/// 仅 `create_dir_all` 成功不足以下结论——受保护目录可能目录已存在、能建子目录但写文件被拒。
fn is_writable(dir: &std::path::Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".muxy_probe_{}", std::process::id()));
    let ok = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&probe)
        .and_then(|mut f| {
            use std::io::Write;
            f.write_all(b"0")
        })
        .is_ok();
    let _ = std::fs::remove_file(&probe);
    ok
}

/// 构建日志插件。优先用 `resolve_log_dir` 返回的可写目录；无可用目录则降级为仅 stdout/webview，
/// **不阻断启动**。
///
/// 关键：`tauri-plugin-log` 的 `Folder` target 在目录不可创建时返回 `Err`，会令
/// `Builder::setup` 失败进而闪退。这里先用 `is_writable` 试写探测确认目录可写，
/// 探测失败就不挂文件 target，保证进程能起来（日志至少进 stdout/webview）。
fn build_log_plugin(app: &tauri::AppHandle) -> tauri::plugin::TauriPlugin<tauri::Wry> {
    let log_dir = resolve_log_dir(app);

    let mut builder = LogBuilder::new()
        .level(LevelFilter::Info);
    match &log_dir {
        Some(dir) => {
            // 在 log 插件注册前用 stderr 报告落盘位置（此时 log 宏尚未生效）。
            eprintln!("[txuyStudio] log dir: {}", dir.display());
            builder = builder.targets([
                Target::new(TargetKind::Folder {
                    path: dir.clone(),
                    file_name: None,
                }),
                Target::new(TargetKind::Stdout),
                Target::new(TargetKind::Webview),
            ]);
        }
        None => {
            // 连兜底目录都不可写。仅 stdout/webview，至少不闪退。
            eprintln!("[txuyStudio] no writable log dir, falling back to stdout/webview only");
            builder = builder.targets([
                Target::new(TargetKind::Stdout),
                Target::new(TargetKind::Webview),
            ]);
        }
    }
    builder.build()
}

#[tauri::command]
fn get_app_info() -> String {
    "txuyStudio AI CLI Workspace".to_string()
}

/// 重设全部窗口图标(前端检测到系统休眠唤醒后调用)。
///
/// 唤醒后 Windows 任务栏图标偶发退化为默认 exe 图标(WebView2 回收/Explorer 图标缓存
/// 失效的已知现象);`WM_SETICON` 重发即恢复。幂等、微秒级,全部失败也仅 warn。
#[tauri::command]
fn refresh_window_icons(app: tauri::AppHandle) {
    let icon = match app.default_window_icon() {
        Some(i) => i.clone(),
        None => {
            log::warn!("refresh_window_icons: no default window icon configured");
            return;
        }
    };
    let windows = app.webview_windows();
    let count = windows.len();
    for (label, win) in windows {
        if let Err(e) = win.set_icon(icon.clone()) {
            log::warn!("refresh_window_icons: set icon for {label} failed: {e}");
        }
    }
    log::debug!("refresh_window_icons: refreshed {count} window(s)");
}

/// 显示窗口(由前端首帧 splash 渲染后调用),消除 WebView2 冷启动阶段的原生白屏。
///
/// 背景:窗口默认 `visible:false`(见 `tauri.conf.json`)。WebView2 冷启动 + 加载
/// `index.html` + 解析 JS bundle 期间,若窗口已显示则是纯白屏(内联 splash 此时尚未
/// 被 WebView 解析)。改为等前端首帧渲染完毕、splash 已上屏后再 show,
/// 用户看到的第一帧即深色 splash。
///
/// 兜底:setup 内另挂一个 4s 定时器强制 show 主窗口——万一前端 JS 崩溃/调不到本命令,
/// 窗口不会永远不出现。前端正常路径会先于该定时器触发 show。
/// `show()` 本身幂等;`WindowsShown` 集合仅用于日志区分来源 + 让定时器在前端已 show 时跳过,
/// 且按 window label 隔离(主窗口与每个独立项目窗口各自首帧 show)。
///
/// 复用于独立项目窗口:它们同样 `visible:false` 建窗,前端首帧调用本命令 show。
#[tauri::command]
fn show_window(app: tauri::AppHandle, window: tauri::Window) {
    let label = window.label().to_string();
    let shown = app.state::<WindowsShown>();
    // mark 返回 true 表示本调用者首次标记该窗口 → 由其真正 show,避免并发双路径重复日志。
    if shown.mark(&label) {
        let _ = window.show();
        log::debug!("show_window: window {label} shown by frontend");
    } else {
        log::trace!("show_window: window {label} already shown, skip");
    }
}

/// 关闭确认的一次性放行票据(按窗口 label)。
///
/// `confirm_close_window`(用户在弹窗点「关闭」)与 `close_project_window`(dock back
/// 显式操作)先登记票据再 `close()`——close 触发的 `CloseRequested` 消费票据直接放行
/// (归档/子进程回收照常走原路径),与「不再提示」持久偏好解耦:不勾选记住时,
/// 单次关闭同样放行,下次叉窗仍弹确认。
#[derive(Default)]
pub(crate) struct CloseConfirmTickets(std::sync::Mutex<std::collections::HashSet<String>>);

/// 消费一次性关闭票据(命中即移除)。true = 本次 close 放行。
pub(crate) fn take_close_ticket(app: &tauri::AppHandle, label: &str) -> bool {
    let Some(tickets) = app.try_state::<CloseConfirmTickets>() else {
        return false;
    };
    tickets.0.lock().map(|mut set| set.remove(label)).unwrap_or(false)
}

/// 登记一次性关闭票据(放行下一次该窗口的 CloseRequested)。
pub(crate) fn grant_close_ticket(app: &tauri::AppHandle, label: &str) {
    if let Some(tickets) = app.try_state::<CloseConfirmTickets>() {
        if let Ok(mut set) = tickets.0.lock() {
            set.insert(label.to_string());
        }
    }
}

/// 判定窗口本次关闭是否需要弹确认(手抖保护)。需要 = 有关联项目 且 未被偏好/票据豁免。
///
/// - `skip_close_confirm == Some(true)`(用户勾过「不再提示」):放行;
/// - 一次性票据命中(confirm/dock-back 程序性关闭):放行;
/// - 窗口无关联项目(空白工作台/已移除项目的 detach 窗口):无损失,放行;
/// - 其余(有关联工作):需确认——`prevent_close` + emit 让前端弹窗。
fn close_needs_confirm(app: &tauri::AppHandle, label: &str) -> bool {
    if let Some(state) = app.try_state::<state::AppState>() {
        if let Ok(snap) = state.inner.lock() {
            if snap.skip_close_confirm == Some(true) {
                return false;
            }
        }
    }
    if take_close_ticket(app, label) {
        return false;
    }
    windows::window_has_projects(app, label)
}

/// 应用退出前同步回收全部子进程/句柄(PTY/claude/codex/`!` shell/fs watcher)。
///
/// portable-pty child drop 不 kill,`.cmd` 包装下 node 更是孙子进程——不主动回收,
/// PowerShell/claude/codex/node 会在应用退出后继续存活,随使用天数累积拖慢整机。
/// 必须同步执行(ExitRequested 时 async runtime 即将关闭,spawn_blocking 不保证跑完):
/// 先 prevent_exit → 本函数 taskkill /F /T 杀整棵树 → app.exit(0)。
fn shutdown_all(app: &tauri::AppHandle) {
    log::info!("shutdown_all: killing all child sessions and stopping fs watchers");
    app.state::<PtyRegistry>().kill_all_blocking();
    app.state::<ClaudeRegistry>().kill_all_blocking();
    app.state::<CodexRegistry>().kill_all_blocking();
    app.state::<ShellRunRegistry>().kill_all_blocking();
    app.state::<FsWatcherRegistry>().stop_all();
    // 实况记录兜底 flush:30s 防抖窗口内的拍/XP 在此同步落盘(同步执行,
    // ExitRequested 后没有异步机会)。
    conductor::flush_stage_on_exit(app);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        // 日志插件在 setup 内注册（需要 AppHandle 解析日志目录）。
        // 详见 `build_log_plugin`：目录不可用时降级为 stdout，不阻断启动。
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        // 自动更新:检查 GitHub Releases 的 latest.json(TAURI_SIGNING_* 签名验签);
        // 前端 SettingsModal 消费(检查/下载/安装/重启),process 插件提供 relaunch。
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // 全局窗口事件:独立项目窗口(`project-` 前缀)被关闭时
        // (用户叉窗 / dock-back 命令 / app 退出),emit `project-window-closed`,
        // 主窗口据此清除 detached 标记、恢复项目显示。统一在 Builder 挂载,
        // 覆盖所有关闭路径,无需在建窗处逐个挂。
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let label = window.label();
                // 指挥窗关闭 = 隐藏(封层管理):常驻监控不随窗口开关中断,顶栏入口随时重开。
                // 不触发确认/归档/子进程回收(conductor 无自有子进程)。
                if label == conductor::CONDUCTOR_WINDOW_LABEL {
                    api.prevent_close();
                    conductor::persist_bounds_on_close(window.app_handle(), window);
                    let _ = window.hide();
                    log::info!("conductor window close requested: hidden (monitoring continues)");
                    return;
                }
                // Agent 实况独立窗同口径:关闭 = 隐藏(2026-11-19),无自有子进程。
                if label == conductor::STAGE_WINDOW_LABEL {
                    api.prevent_close();
                    conductor::persist_stage_bounds_on_close(window.app_handle(), window);
                    let _ = window.hide();
                    log::info!("agent-stage window close requested: hidden");
                    return;
                }
                // 关闭确认(手抖保护):有关联项目的窗口且未被偏好/票据豁免 → 阻止本次
                // 关闭,emit 让前端弹确认;用户确认后走 confirm_close_window(票据放行,
                // 归档/回收逻辑在放行路径照常执行)。空白工作台/勾过「不再提示」直接放行。
                if close_needs_confirm(window.app_handle(), label) {
                    log::info!("close confirm: blocking close of {label}, emitting close-confirm-requested");
                    api.prevent_close();
                    let _ = window.app_handle().emit("close-confirm-requested", label);
                    return;
                }
                if let Some(project_id) = label.strip_prefix(windows::PROJECT_WINDOW_PREFIX) {
                    log::info!("project window close requested: {label}, emitting project-window-closed");
                    let _ = window.app_handle().emit("project-window-closed", label);
                    // 叉窗/dock back 时前端 JS cleanup 不可达(kill_pty 等发不出来),
                    // 后端兜底回收该项目全部子进程 + fs watcher,否则 detach/dock 循环累积孤儿。
                    windows::kill_project_sessions(window.app_handle(), project_id);
                }
                // 工作台窗口关闭:其项目归档进最近历史 + kill 会话(main 不走此路径)。
                if windows::is_workspace_window(label) {
                    windows::archive_workspace_projects(window.app_handle(), label);
                }
                // 主窗口关闭:兜底补存窗口 bounds(#132)——前端防抖 350ms 内的最后一次
                // resize/移动在此同步落盘(紧接退出流程,没有异步机会)。
                if label == "main" {
                    windows::persist_main_bounds_on_close(window.app_handle(), window);
                }
                // 放行关闭后:若剩下的只有隐藏指挥窗 → 销毁它放行应用退出。ExitRequested
                // {code:None} 只在「全部窗口关闭」时触发,隐藏窗一直占着窗口数会导致
                // 关掉所有工作窗口后应用不退( conductor 无未保存态,直接销毁无损)。
                conductor::destroy_if_last(window.app_handle(), label);
            }
        })
        .setup(|app| {
            // 日志插件在 setup 最早期注册：它需要 AppHandle 来运行时解析日志目录
            //（绝不能用编译期 `env!("CARGO_MANIFEST_DIR")`，否则打包到别的机器
            // 因目录不可创建而令 setup 失败 → 闪退）。`build_log_plugin` 内部在
            // 目录不可用时降级为 stdout，注册本身不会返回 Err。
            let log_plugin = build_log_plugin(&app.handle());
            app.handle().plugin(log_plugin)?;

            // 从磁盘加载持久化状态（失败回退空快照，不阻断启动），
            // 再 manage 为全局 AppState。
            log::info!("txuyStudio starting, loading persisted state…");
            let mut snapshot = state::persistence::load(app.handle());
            // 启动兜底:workspace 窗口不持久化重建,若上次会话被强杀/崩溃,其项目没走
            // CloseRequested 归档流程,会以 owner=workspace-N 滞留(主窗口不可见、也不在
            // 历史)。这里统一归档进最近项目历史(workspace_active 一并清空,窗口已不存在)。
            {
                let orphaned: Vec<state::ProjectRecord> = snapshot
                    .projects
                    .iter()
                    .filter(|p| p.owner_window.starts_with(windows::WORKSPACE_WINDOW_PREFIX))
                    .cloned()
                    .collect();
                if !orphaned.is_empty() {
                    log::info!(
                        "startup: archiving {} orphaned workspace project(s) into recent history",
                        orphaned.len()
                    );
                    snapshot
                        .projects
                        .retain(|p| !p.owner_window.starts_with(windows::WORKSPACE_WINDOW_PREFIX));
                    state::archive_recent(&mut snapshot, orphaned);
                    snapshot.workspace_active.clear();
                    if let Err(e) = state::persistence::save(app.handle(), &snapshot) {
                        log::error!("startup: archive orphaned projects persist failed: {e}");
                    }
                }
            }
            log::info!(
                "state loaded: {} project(s), active = {:?}",
                snapshot.projects.len(),
                snapshot.active_project_id
            );
            // 主窗口大小/位置恢复(#132):取走 bounds 后再 manage(WindowBounds 是 Copy),
            // 在下方任何 show 之前应用,首帧即上次大小(不会先默认尺寸再跳变)。
            let main_bounds = snapshot.main_window_bounds;
            app.manage(state::AppState::new(snapshot));
            if let Some(b) = main_bounds {
                windows::restore_main_window_bounds(&app.handle(), b);
            }

            // tauri 2.11.3 内存缓解(H3):Pending::Emit 队列只在「存在 Rust 侧监听且被回调」
            // 时排水(event/listener.rs 的 maybe_pending),本项目无任何 Rust 监听 -> 并发 emit
            // 撞锁时该次 payload(String)永久驻留(严格随事件量增长)。注册一个哑监听让排水
            // 条件成立,零成本(上游修复前的缓解;PTY 输出已另行合批降消息数,见读循环注释)。
            let _ = app.listen("mx-drain", |_| {});

            // AI 事件总线:把本地 claude-event/codex-event 转投 broadcast,供中继转发给手机。
            // 必须早于 relay 任务启动(任务一上线就订阅)。
            relay::bus::install(app.handle());

            // Conductor(全局指挥)规则层:manage ConductorState + AiBus 订阅 watcher。
            // 必须晚于 bus::install(watcher 订阅 AiBus)。
            conductor::install(app.handle());

            // 注册「已 show 窗口」记录集(供 show_window 命令 + 兜底定时器去重)。
            app.manage(WindowsShown(Mutex::new(HashSet::new())));

            // 移动伴侣出站中继:加载 relay.json(含本机身份),已配置则后台任务连接
            // (纯出站零防火墙;任务断线自愈,换配置经 generation 换代号即时生效)。
            match relay::config::load_or_init(app.handle()) {
                Ok(relay_cfg) => {
                    app.manage(std::sync::Arc::new(relay::RelayHandle::new(relay_cfg)));
                    relay::spawn_task(app.handle());
                }
                Err(e) => {
                    log::warn!("[relay] 配置加载失败,功能停用: {e}");
                    app.manage(std::sync::Arc::new(relay::RelayHandle::new(Default::default())));
                }
            }

            // 白屏消除策略(dev / release 区分):
            //
            // - **release(打包)**:主窗口默认 visible:false,由前端首帧 show_window 显示。
            //   WebView2 冷启动 + 加载 index.html + 解析 JS bundle 期间若窗口已显示则是纯白屏
            //   (内联 splash 此时尚未被解析);等前端首帧 splash 上屏后再 show,首帧即深色 splash。
            //   另挂 4s 兜底定时器:前端 JS 崩溃/卡死调不到 show_window 时强制 show,避免窗口永不出现。
            //   打包后 WebView2 加载本地静态 bundle 远快于 4s,正常路径稳定先于定时器。
            //
            // - **dev**:`cfg!(debug_assertions)` 下立即 show 主窗口——dev 下 WebView2 加载
            //   Vite dev server(localhost:1420)冷启动慢(依赖优化扫描 3s+),若等前端首帧 show,
            //   窗口会隐藏近 4s 才出现,观感比改之前(立即可见、仅短暂白屏)更差。dev 白屏可接受,
            //   故 dev 立即可见;前端首帧仍会调 show_window(幂等,WindowsShown 已标记 main 则跳过)。
            let app_handle = app.handle().clone();
            if cfg!(debug_assertions) {
                if let Some(main_win) = app_handle.get_webview_window("main") {
                    // 标记 main 已 show,使前端后续 show_window 调用走幂等跳过分支(不重复日志)。
                    let _ = app_handle.state::<WindowsShown>().mark("main");
                    let _ = main_win.show();
                    // dev 标识:任务栏标题加 (dev),与 prod 视觉区分(dev 数据目录也已独立,见 persistence)。
                    let _ = main_win.set_title("txuyStudio (dev)");
                    log::debug!("show_window: dev build, main window shown immediately");
                }
            } else {
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(4000));
                    if let Some(main_win) = app_handle.get_webview_window("main") {
                        let shown = app_handle.state::<WindowsShown>();
                        if shown.mark("main") {
                            let _ = main_win.show();
                            log::warn!("show_window: fallback timer forced main window visible (frontend did not call show_window in time)");
                        }
                    }
                });
            }
            Ok(())
        })
        .manage(PtyRegistry::default())
        .manage(FsWatcherRegistry::default())
        .manage(ClaudeRegistry::default())
        .manage(CodexRegistry::default())
        .manage(ShellRunRegistry::default())
        .manage(CloseConfirmTickets::default())
        .invoke_handler(tauri::generate_handler![
            get_app_info,
            // 休眠唤醒后重设窗口图标(任务栏图标退化恢复)。
            refresh_window_icons,
            // 启动白屏消除:窗口默认 hidden,前端首帧渲染后调 show_window 显示。
            show_window,
            // 关闭确认(手抖保护):用户在确认弹窗点「关闭」后的票据放行关窗。
            windows::confirm_close_window,
            // 「不再提示」偏好写入(弹窗勾选与设置开关双写同一字段)。
            state::commands::set_skip_close_confirm,
            // PTY（阶段 3：已按 projectId 归属分桶，close_project 时 kill 整个项目）
            spawn_pty,
            write_pty,
            resize_pty,
            kill_pty,
            // claude 自渲染对话(stream-json 长进程;start 启动/重启,send 写 stdin,/compact 真生效)
            start_claude_session,
            // 恢复会话历史回填:读 jsonl 转与实时事件同构的序列(glm 代理 --resume 不重放历史的兜底)
            read_claude_history_events,
            // 回溯历史消息:jsonl 截断分叉成新会话文件,前端 --resume 分叉实现真回溯
            fork_claude_session,
            // 批准被拒工具时本地执行(Bash/Edit/Write),结果经 tool_result 原地回传(claude cli 同语义)
            exec_claude_tool_local,
            send_claude_message,
            interrupt_claude_turn,
            // 停止单个后台任务(control_request stop_task,零延迟直停;取代借道消息的排队方案)
            stop_claude_task,
            request_claude_context_usage,
            respond_claude_permission,
            get_claude_config_path,
            get_claude_session_model,
            set_claude_model,
            kill_claude,
            claude_settings_changed,
            list_claude_models,
            list_claude_catalog_models,
            read_claude_settings_env,
            write_claude_settings_env,
            save_providers_snapshot,
            // codex 自渲染对话(常驻 codex app-server 长连接;send=ensure 进程+thread/start|
            // resume+turn/start,事件流见 codex/mod.rs;审批响应/respond;model 目录读 catalog)
            send_codex_message,
            kill_codex,
            respond_codex_approval,
            list_codex_models,
            get_codex_current_model,
            apply_codex_provider,
            read_codex_provider_info,
            // 供应商端点探测(拉模型列表 + 延迟测速合一,走后端避开 WebView CORS)
            probe_provider_endpoint,
            query_provider_balance,
            // 移动伴侣(出站中继状态/配置保存+重启任务)
            get_relay_status,
            save_relay_config,
            // 移动伴侣:中继账密登录(登录/注册/改密/登出,v4 纯账密)
            relay_login,
            relay_register,
            relay_change_password,
            relay_logout,
            // 请求日志(用量「请求日志」页:逐请求明细,倒序 3000 条上限)
            list_request_log, list_ai_activity,
            codex_config_changed,
            get_codex_session_model,
            set_codex_session_model,
            // `!` 命令内联执行 PowerShell(不走 PTY;一次性进程,stdout/stderr 逐行流式 emit shell-event)
            run_shell_command,
            kill_shell_command,
            // 多项目状态与持久化(阶段 2)
            hydrate_window,
            open_project,
            close_project,
            set_active_project,
            // 最近项目历史(+ 菜单「历史项目」恢复/删除)
            open_recent_project,
            remove_recent_project,
            // 项目随记(2026-12-07:想法/设计速记,自动带 git 分支+最近提交上下文)
            add_project_note,
            list_project_notes,
            remove_project_note,
            set_locale,
            set_terminal_font_size,
            set_theme,
            save_window_bounds,
            save_pane_tree,
            add_claude_allowed_tool,
            // Fleet Worker(worktree 隔离的多 AI 并行会话;建/列/合并/丢弃/tab 绑定)
            create_fleet_worker,
            list_fleet_workers,
            preview_fleet_merge,
            merge_fleet_worker,
            remove_fleet_worker,
            set_fleet_worker_tab,
            // 外部 worktree(`-fleet/` 目录下无记录的,如其他 AI 会话建的):列出/删除
            list_external_worktrees,
            remove_external_worktree,
            // 独立项目窗口(阶段 4:右击项目「在新窗口打开」)
            open_project_window,
            close_project_window,
            // 空白工作台窗口(多主窗口:+ 菜单「新窗口」,项目按窗口归属隔离)
            open_new_workspace_window,
            // Conductor(全局指挥)规则层:状态卡快照(含 ack)/指挥窗开关/bounds 持久化
            conductor::commands::conductor_snapshot,
            conductor::commands::conductor_tool_beats,
            conductor::commands::open_conductor_window,
            conductor::commands::save_conductor_window_bounds,
            // Agent 实况独立窗(2026-11-19):开关 + bounds 持久化(落 conductor.json stage_bounds)
            conductor::commands::open_stage_window,
            conductor::commands::save_stage_window_bounds,
            // Conductor P1:驿站(增/路由/投递/移除)+ 决策卡三动作 + 大脑手动触发 + 配置读写
            conductor::commands::conductor_inbox_add,
            // pane 直投孵化(2026-11-26):输入框一键排队 + 只读列表(取消复用 inbox_remove)
            conductor::commands::conductor_inbox_incubate,
            conductor::commands::conductor_inbox_pending_for,
            conductor::commands::conductor_inbox_route,
            conductor::commands::conductor_inbox_dispatch,
            conductor::commands::conductor_inbox_requeue,
            // 编辑孵化条目(2026-12-07:未投出的 Pending/Queued 可改文案/目标)
            conductor::commands::conductor_inbox_update,
            // 手动排序孵化条目(2026-12-07:堆栈执行顺序手动调整,投递链顶部优先)
            conductor::commands::conductor_inbox_move,
            conductor::commands::conductor_inbox_set_repeat,
            conductor::commands::conductor_inbox_remove,
            conductor::commands::conductor_decision_respond,
            conductor::commands::conductor_decision_remove,
            conductor::commands::conductor_task_cancel,
            // 项目级指挥台开关(2026-11-16):静音项目的会话事件不进感知链
            conductor::commands::conductor_project_mute,
            conductor::commands::conductor_dispatch_accept,
            conductor::commands::conductor_dispatch_send,
            conductor::commands::conductor_auto_approve_cancel,
            conductor::commands::conductor_plan_create,
            conductor::commands::conductor_plan_control,
            conductor::commands::conductor_plan_remove,
            conductor::commands::conductor_plan_retry,
            conductor::commands::conductor_memory_add,
            conductor::commands::conductor_memory_confirm,
            conductor::commands::conductor_memory_delete,
            conductor::commands::conductor_memory_import_seed,
            conductor::commands::conductor_suggest_now,
            conductor::commands::conductor_config_get,
            conductor::commands::conductor_config_set,
            // 大脑端点独立配置(2026-11-13):拉模型目录(url/token 未保存也能试)
            conductor::commands::conductor_brain_probe,
            // prompt 技艺文件(2026-11-18):拆步/验收 system prompt 外置可编辑
            conductor::commands::conductor_prompt_open,
            conductor::commands::conductor_prompt_reset,
            // 系统环境查询（内存占用 + git 分支 + 命令安装检测 + AI CLI 会话列表/删除/消息流/provider 注册表）
            get_system_memory,
            get_perf_stats,
            get_git_branch,
            check_cli_update,
            check_commands_installed,
            detect_ides, open_in_ide,
            list_ai_cli_providers,
            list_ai_cli_sessions,
            list_usage_rollups,
            delete_ai_cli_session,
            get_ai_cli_session_messages,
            // 资源管理器定位文件/目录(/select 选中或打开所在文件夹)
            reveal_in_folder,
            // 开发者环境体检(Defender 排除项只读检测,防 pnpm 等被杀软拦截)
            // + 一键 UAC 修复(批量加排除:pnpm store/bun/cargo/node/claude/codex/本应用)
            check_dev_environment,
            fix_defender_exclusions,
            // 嵌入式文件树(方案 C:list_dir 只读列一层 + notify 实时监听 + read_file 预览 + write_file M2 编辑落盘)
            list_dir,
            list_files,
            read_file,
            // 会话流文件链接:路径候选批量存在性探测(标蓝判定;reveal 走 system::reveal_in_folder)
            resolve_local_paths,
            start_fs_watch,
            stop_fs_watch,
            write_file,
            // 笔记 pane:首次建笔记时创建 notes/ 目录(write_file 不建父目录)。
            ensure_dir,
            // 应用更新(自定义更新源:设置填 MinIO base URL 即切自有源,空 = GitHub 默认)
            updater::check_for_updates,
            updater::download_and_install_update,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    // 退出回收:最后一个窗口关闭触发 ExitRequested{code:None} → 阻止默认退出 →
    // 同步杀全部子进程树/停 watcher → 主动 exit(0)。防跨重启孤儿进程累积。
    // **必须匹配 code:None**(只拦「窗口全关」):exit(0) 自身会再触发 ExitRequested
    // {code:Some(0)},若对其也 prevent_exit 会 prevent→exit→prevent 死循环退不出去。
    app.run(|app_handle, event| {
        if let tauri::RunEvent::ExitRequested { code: None, api, .. } = event {
            api.prevent_exit();
            shutdown_all(app_handle);
            app_handle.exit(0);
        }
    });
}
