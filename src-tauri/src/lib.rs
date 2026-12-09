use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, Theme, WebviewUrl, Window, WindowEvent};

struct DaemonChild(Mutex<Option<Child>>);

#[tauri::command]
fn set_window_theme(window: Window, theme: String) {
    let target = if theme == "dark" {
        Theme::Dark
    } else {
        Theme::Light
    };
    let _ = window.set_theme(Some(target));
}

#[tauri::command]
fn start_window_drag(window: Window) {
    let _ = window.start_dragging();
}

fn daemon_is_listening() -> bool {
    let addr = "127.0.0.1:4321".parse().unwrap();
    TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_ok()
}

fn find_daemon_entry() -> Option<PathBuf> {
    let mut candidates = vec![
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../packages/daemon/dist/index.js"),
    ];
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("packages/daemon/dist/index.js"));
    }
    candidates.into_iter().find(|p| p.exists())
}

fn find_node_binary() -> String {
    if let Some(path) = option_env!("COVE_DESKTOP_NODE") {
        if PathBuf::from(path).is_file() {
            return path.to_owned();
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let nvm_dir = PathBuf::from(&home).join(".nvm/versions/node");
        if let Ok(entries) = std::fs::read_dir(nvm_dir) {
            let mut bins: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path().join("bin/node"))
                .filter(|p| p.exists())
                .collect();
            bins.sort();
            if let Some(latest) = bins.pop() {
                return latest.to_string_lossy().to_string();
            }
        }
    }
    for c in ["/opt/homebrew/bin/node", "/usr/local/bin/node"] {
        if PathBuf::from(c).exists() {
            return c.to_string();
        }
    }
    "node".to_string()
}

fn ensure_daemon_running() -> Option<Child> {
    if daemon_is_listening() {
        return None;
    }
    let entry = find_daemon_entry()?;
    let node_bin = find_node_binary();
    let workspace_root = entry.parent()?.parent()?.parent()?.parent()?;
    let current_path = std::env::var("PATH").unwrap_or_default();
    let node_dir = PathBuf::from(&node_bin)
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let enriched_path = format!(
        "{}:/opt/homebrew/bin:/usr/local/bin:{}",
        node_dir, current_path
    );

    let child = Command::new(node_bin)
        .arg(&entry)
        .current_dir(workspace_root)
        .env("PATH", enriched_path)
        .spawn()
        .ok()?;

    let deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < deadline {
        if daemon_is_listening() {
            break;
        }
        thread::sleep(Duration::from_millis(120));
    }

    Some(child)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let spawned_daemon = ensure_daemon_running();

    tauri::Builder::default()
        .manage(DaemonChild(Mutex::new(spawned_daemon)))
        .invoke_handler(tauri::generate_handler![set_window_theme, start_window_drag])
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_theme(Some(Theme::Dark));
                let url: tauri::Url = "http://127.0.0.1:4321".parse().unwrap();
                let _ = window.navigate(url);
                let _ = WebviewUrl::External("http://127.0.0.1:4321".parse().unwrap());
            }

            let show_item = MenuItem::with_id(app, "show", "显示 CoveStack", true, None::<&str>)?;
            let browser_item =
                MenuItem::with_id(app, "open_browser", "在浏览器中打开", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出 CoveStack", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &browser_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("CoveStack")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                    "open_browser" => {
                        let _ = Command::new("open").arg("http://localhost:4321").spawn();
                    }
                    "quit" => {
                        if let Some(state) = app.try_state::<DaemonChild>() {
                            if let Ok(mut guard) = state.0.lock() {
                                if let Some(mut child) = guard.take() {
                                    let _ = child.kill();
                                }
                            }
                        }
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            let _ = tray_builder.build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running CoveWorker desktop");
}
