//! One window per download, like IDM: it first asks where to save the file,
//! then shows the progress of that download. Windows are independent, so
//! several captured downloads can wait for the user at the same time.

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};

use nbs_core::NewDownload;
use parking_lot::Mutex;
use serde::Serialize;
use tauri::window::Color;
use tauri::{AppHandle, LogicalSize, Manager, Theme, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::state::AppState;

/// Keep in sync with `capabilities/download-window.json`.
const LABEL_PREFIX: &str = "dl-";
const WIDTH: f64 = 560.0;
/// Initial height; the page then resizes the window to fit its content.
const HEIGHT: f64 = 507.0;
const CASCADE_STEP: f64 = 34.0;
const CASCADE_SLOTS: usize = 8;

/// A download waiting for the user to confirm it.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingDownload {
    pub url: String,
    pub file_name: Option<String>,
    pub file_size: Option<u64>,
    pub headers: Vec<(String, String)>,
    pub source: Option<String>,
}

#[derive(Debug, Clone)]
pub enum Content {
    /// Asking the user what to do with this link.
    Pending(PendingDownload),
    /// Showing the progress of the download with this id.
    Download(String),
}

struct OpenWindow {
    slot: usize,
    content: Content,
}

/// Contents of the open download windows, by window label.
#[derive(Default)]
pub struct DownloadWindows {
    next: AtomicUsize,
    open: Mutex<HashMap<String, OpenWindow>>,
}

impl DownloadWindows {
    /// Reserves a label and the first free position in the cascade.
    fn reserve(&self, content: Content) -> (String, usize) {
        let label = format!("{LABEL_PREFIX}{}", self.next.fetch_add(1, Ordering::Relaxed));
        let mut open = self.open.lock();
        let slot = (0..).find(|s| open.values().all(|w| w.slot != *s)).unwrap_or(0);
        open.insert(label.clone(), OpenWindow { slot, content });
        (label, slot)
    }

    pub fn content(&self, label: &str) -> Option<Content> {
        self.open.lock().get(label).map(|w| w.content.clone())
    }

    /// The window's pending download has been added under `id`.
    pub fn assign(&self, label: &str, id: &str) {
        if let Some(w) = self.open.lock().get_mut(label) {
            w.content = Content::Download(id.to_string());
        }
    }

    pub fn closed(&self, label: &str) {
        self.open.lock().remove(label);
    }

    fn label_for(&self, id: &str) -> Option<String> {
        let open = self.open.lock();
        open.iter().find(|(_, w)| matches!(&w.content, Content::Download(d) if d == id)).map(|(l, _)| l.clone())
    }
}

pub fn is_download_window(label: &str) -> bool {
    label.starts_with(LABEL_PREFIX)
}

/// Asks the user about `pending` in a new window. Returns immediately. If the
/// window cannot be created the download is kept, paused, in the main list.
pub fn ask(app: &AppHandle, pending: PendingDownload) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        if let Err(e) = open(&app, Content::Pending(pending.clone())) {
            eprintln!("cannot open download window: {e}");
            let _ = state.manager.add(NewDownload {
                url: pending.url,
                file_name: pending.file_name,
                headers: pending.headers,
                source: pending.source,
                start: false,
                ..Default::default()
            });
            crate::show_main_window(&app);
        }
    });
}

/// Shows the progress window of a download, reusing the one already open.
pub fn show_progress(app: &AppHandle, id: String) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let existing = app.state::<AppState>().windows.label_for(&id);
        if let Some(window) = existing.and_then(|label| app.get_webview_window(&label)) {
            let _ = window.unminimize();
            let _ = window.set_focus();
        } else if let Err(e) = open(&app, Content::Download(id)) {
            eprintln!("cannot open download window: {e}");
        }
    });
}

/// Resizes a download window to the height of its content.
pub fn fit(window: &WebviewWindow, height: f64) -> tauri::Result<()> {
    window.set_size(LogicalSize::new(WIDTH, height))
}

fn open(app: &AppHandle, content: Content) -> tauri::Result<WebviewWindow> {
    let state = app.state::<AppState>();
    let asking = matches!(content, Content::Pending(_));
    let (label, slot) = state.windows.reserve(content);
    let result = build(app, &label, slot, asking);
    if result.is_err() {
        state.windows.closed(&label);
    }
    result
}

fn build(app: &AppHandle, label: &str, slot: usize, asking: bool) -> tauri::Result<WebviewWindow> {
    let theme = app.state::<AppState>().settings.lock().theme.clone();
    let (theme, background) = match theme.as_str() {
        "light" => (Some(Theme::Light), Some(Color(255, 255, 255, 255))),
        "dark" => (Some(Theme::Dark), Some(Color(19, 19, 27, 255))),
        _ => (None, None),
    };
    let mut builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App("download.html".into()))
        .title("Download File Info")
        .inner_size(WIDTH, HEIGHT)
        // GTK ignores `fit` on windows that are not resizable.
        .resizable(cfg!(target_os = "linux"))
        .maximizable(false)
        // A question must not get lost behind the browser; progress may.
        .always_on_top(asking)
        .theme(theme);
    if let Some(color) = background {
        builder = builder.background_color(color);
    }
    builder = match cascade_position(app, slot) {
        Some((x, y)) => builder.position(x, y),
        None => builder.center(),
    };
    builder.build()
}

/// Centered on the primary monitor, shifted so windows do not cover each other.
fn cascade_position(app: &AppHandle, slot: usize) -> Option<(f64, f64)> {
    let monitor = app.primary_monitor().ok()??;
    let scale = monitor.scale_factor();
    let origin = monitor.position().to_logical::<f64>(scale);
    let size = monitor.size().to_logical::<f64>(scale);
    let offset = ((slot % CASCADE_SLOTS) as f64 - 2.0) * CASCADE_STEP;
    let x = origin.x + ((size.width - WIDTH) / 2.0 + offset).max(0.0);
    let y = origin.y + ((size.height - HEIGHT) / 2.0 - 40.0 + offset).max(0.0);
    Some((x, y))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pending(url: &str) -> Content {
        Content::Pending(PendingDownload { url: url.into(), ..Default::default() })
    }

    #[test]
    fn captures_keep_their_own_window() {
        let windows = DownloadWindows::default();
        let (a, slot_a) = windows.reserve(pending("https://x.org/a.zip"));
        let (b, slot_b) = windows.reserve(pending("https://x.org/b.zip"));
        assert_ne!(a, b);
        assert_ne!(slot_a, slot_b);
        assert!(matches!(windows.content(&a), Some(Content::Pending(p)) if p.url == "https://x.org/a.zip"));
        assert!(matches!(windows.content(&b), Some(Content::Pending(p)) if p.url == "https://x.org/b.zip"));

        windows.assign(&a, "id-a");
        assert_eq!(windows.label_for("id-a"), Some(a.clone()));
        assert!(matches!(windows.content(&b), Some(Content::Pending(_))));

        windows.closed(&a);
        assert_eq!(windows.label_for("id-a"), None);
        let (c, slot_c) = windows.reserve(pending("https://x.org/c.zip"));
        assert_ne!(c, a);
        assert_eq!(slot_c, slot_a);
    }
}
