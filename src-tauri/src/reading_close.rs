//! Give the main renderer one synchronous, bounded opportunity to save its UI cache.
//! No new IPC command or frontend window permission is exposed.
#[cfg(desktop)]
use std::sync::atomic::{AtomicU8, Ordering};
#[cfg(desktop)]
use tauri::{Manager, Runtime, Window, WindowEvent};

#[cfg(desktop)]
static CLOSE_PHASE: AtomicU8 = AtomicU8::new(0); // idle, waiting, release once

#[cfg(desktop)]
fn release<R: Runtime>(window: &Window<R>) {
    if CLOSE_PHASE
        .compare_exchange(1, 2, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
        && window.close().is_err()
    {
        CLOSE_PHASE.store(0, Ordering::SeqCst);
    }
}

// A dispatched event without a registered handler is not a storage receipt.
#[cfg(desktop)]
const CAPTURE_JS: &str = "(() => { const detail = { saved: false }; return window.dispatchEvent(new CustomEvent('guanmo:before-native-close', { cancelable: true, detail })) && detail.saved === true; })()";

#[cfg(desktop)]
pub fn before_close<R: Runtime>(window: &Window<R>, event: &WindowEvent) {
    let WindowEvent::CloseRequested { api, .. } = event else {
        return;
    };
    if window.label() != crate::window_state::MAIN_WINDOW_LABEL {
        return;
    }
    match CLOSE_PHASE.compare_exchange(0, 1, Ordering::SeqCst, Ordering::SeqCst) {
        Err(2) => {
            CLOSE_PHASE.store(0, Ordering::SeqCst);
            return;
        }
        Err(_) => {
            api.prevent_close();
            return;
        }
        Ok(_) => {}
    }
    let Some(webview) = window.get_webview_window(window.label()) else {
        CLOSE_PHASE.store(0, Ordering::SeqCst);
        return;
    };
    api.prevent_close();
    // The callback runs after synchronous listeners (and localStorage.setItem) return.
    // Resume the normal close path even if this optional reading cache is unavailable.
    let closing = window.clone();
    let result = webview.eval_with_callback(CAPTURE_JS, move |result| {
        if result == "true" {
            release(&closing);
        } else {
            // If a ref was between renders, give the live page one final bounded
            // chance. Never loop or hold the normal close indefinitely.
            let closing = closing.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(45));
                if CLOSE_PHASE.load(Ordering::SeqCst) != 1 {
                    return;
                }
                if let Some(wv) = closing.get_webview_window(closing.label()) {
                    let done = closing.clone();
                    if wv
                        .eval_with_callback(CAPTURE_JS, move |reply| {
                            if reply != "true" {
                                eprintln!("Reading position cache not confirmed during close");
                            }
                            release(&done);
                        })
                        .is_ok()
                    {
                        return;
                    }
                }
                release(&closing);
            });
        }
    });
    if result.is_err() {
        release(window);
        return;
    }
    let fallback = window.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(1200));
        release(&fallback);
    });
}
