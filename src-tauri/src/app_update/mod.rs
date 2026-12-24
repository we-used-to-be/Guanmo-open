//! In-app updates are native-only. The webview chooses only a stable version;
//! neither a download URL, key, filesystem path nor an executable is accepted.
mod assets;
mod policy;
use assets::{save_portable, validate_manifest};
mod verify;
#[cfg(windows)]
mod windows;

use futures_util::StreamExt;
use serde::Serialize;
use std::{
    path::PathBuf,
    time::{Duration, Instant},
};
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tokio::sync::Mutex;

const BASE: &str = "https://github.com/we-used-to-be/Guanmo-open/releases/download";
const MAX_ASSET: usize = 128 * 1024 * 1024;
const MAX_MANIFEST: usize = 64 * 1024;

#[derive(Clone, Serialize)]
pub(crate) struct Progress {
    received: usize,
    total: Option<usize>,
}
struct Ready {
    channel: &'static str,
    version: String,
    name: String,
    signature: String,
    bytes: Vec<u8>,
    portable_file: Option<PathBuf>,
}
#[derive(Default)]
pub(crate) struct UpdateState(Mutex<Option<Ready>>);

fn embedded_key() -> &'static str {
    option_env!("GUANMO_UPDATE_PUBKEY").unwrap_or("")
}

#[tauri::command]
pub(crate) fn get_update_channel() -> &'static str {
    #[cfg(windows)]
    let identity = windows::packaged();
    #[cfg(not(windows))]
    let identity = None;
    // Unexpected Windows identification errors are not evidence of a standalone install.
    let Some(packaged) = identity else {
        return "manual";
    };
    policy::classify(
        cfg!(all(windows, target_arch = "x86_64")),
        packaged,
        option_env!("GUANMO_UPDATE_CHANNEL"),
        verify::public_key(embedded_key()).is_ok(),
    )
}

fn asset(channel: &str, version: &str) -> Result<String, String> {
    if !policy::new_stable_version(env!("CARGO_PKG_VERSION"), version) {
        return Err("只允许下载高于当前版本的稳定更新".into());
    }
    Ok(match channel {
        "nsis" => format!("Guanmo-{version}-x64-setup.exe"),
        "msi" => format!("Guanmo-{version}-x64.msi"),
        "portable" => format!("guanmo-portable-v{version}-x64.zip"),
        _ => return Err("此安装来源不支持应用内更新".into()),
    })
}

fn client() -> Result<reqwest::Client, String> {
    use reqwest::redirect::Policy;
    reqwest::Client::builder()
        .https_only(true)
        .user_agent("Guanmo-Desktop-Updater")
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(40))
        .timeout(Duration::from_secs(240))
        .redirect(Policy::custom(|a| {
            let u = a.url();
            if a.previous().len() < 5
                && u.scheme() == "https"
                && u.username().is_empty()
                && u.password().is_none()
                && u.port_or_known_default() == Some(443)
                && matches!(
                    u.host_str(),
                    Some(
                        "github.com"
                            | "release-assets.githubusercontent.com"
                            | "objects.githubusercontent.com"
                    )
                )
            {
                a.follow()
            } else {
                a.error("unsupported update redirect")
            }
        }))
        .build()
        .map_err(|_| "无法初始化安全下载".into())
}

async fn fetch(
    client: &reqwest::Client,
    url: &str,
    limit: usize,
    progress: Option<&Channel<Progress>>,
) -> Result<Vec<u8>, String> {
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|_| "下载连接失败，请检查网络后重试")?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(format!(
            "更新文件暂不可用（HTTP {}），请稍后重试",
            response.status().as_u16()
        ));
    }
    if response.content_length().is_some_and(|n| n > limit as u64) {
        return Err("更新文件超过大小限制".into());
    }
    let size = response.content_length().map(|n| n as usize);
    let mut bytes = Vec::with_capacity(size.unwrap_or(0));
    let mut stream = response.bytes_stream();
    let mut last = Instant::now();
    if let Some(c) = progress {
        let _ = c.send(Progress {
            received: 0,
            total: size,
        });
    }
    while let Some(step) = stream.next().await {
        let chunk = step.map_err(|_| "下载中断，请重试")?;
        if chunk.len() > limit - bytes.len() {
            return Err("更新文件超过大小限制".into());
        }
        bytes.extend_from_slice(&chunk);
        if last.elapsed() >= Duration::from_millis(120) {
            if let Some(c) = progress {
                let _ = c.send(Progress {
                    received: bytes.len(),
                    total: size,
                });
            }
            last = Instant::now();
        }
    }
    if bytes.is_empty() || size.is_some_and(|n| n != bytes.len()) {
        return Err("更新文件不完整，请重试".into());
    }
    if let Some(c) = progress {
        let _ = c.send(Progress {
            received: bytes.len(),
            total: size,
        });
    }
    Ok(bytes)
}

#[tauri::command]
pub(crate) async fn download_app_update(
    app: AppHandle,
    state: State<'_, UpdateState>,
    version: String,
    on_progress: Channel<Progress>,
) -> Result<(), String> {
    let channel = get_update_channel();
    let name = asset(channel, &version)?;
    let mut state = state.0.try_lock().map_err(|_| "另一个更新操作正在进行")?;
    if state.as_ref().is_some_and(|r| {
        r.channel == channel
            && r.version == version
            && r.portable_file.as_ref().is_none_or(|p| p.is_file())
    }) {
        return Ok(());
    }
    let url = format!("{BASE}/v{version}");
    let expected = format!("{url}/{name}");
    let c = client()?;
    let manifest = fetch(
        &c,
        &format!("{url}/update-{channel}.json"),
        MAX_MANIFEST,
        None,
    )
    .await?;
    let signature = validate_manifest(&manifest, &version, &expected)?;
    let bytes = fetch(&c, &expected, MAX_ASSET, Some(&on_progress)).await?;
    let dir = if channel == "portable" {
        Some(app.path().download_dir().map_err(|_| "无法找到下载目录")?)
    } else {
        None
    };
    let ready = tauri::async_runtime::spawn_blocking(move || -> Result<Ready, String> {
        let pk = verify::public_key(embedded_key())?;
        verify::verify_file(&pk, &signature, &name, &bytes)?;
        let portable_file = dir.map(|p| save_portable(&p, &name, &bytes)).transpose()?;
        let bytes = if portable_file.is_some() {
            Vec::new()
        } else {
            bytes
        };
        Ok(Ready {
            channel,
            version,
            name,
            signature,
            bytes,
            portable_file,
        })
    })
    .await
    .map_err(|_| "无法校验下载文件")??;
    *state = Some(ready);
    Ok(())
}

#[tauri::command]
pub(crate) async fn install_app_update(
    app: AppHandle,
    state: State<'_, UpdateState>,
    version: String,
) -> Result<(), String> {
    let state = state.0.try_lock().map_err(|_| "另一个更新操作正在进行")?;
    let ready = state.as_ref().ok_or("请先下载更新")?;
    let channel = get_update_channel();
    if !matches!(channel, "msi" | "nsis")
        || ready.channel != channel
        || ready.version != version
        || ready.name != asset(channel, &version)?
    {
        return Err("已下载的更新不属于当前安装版本".into());
    }
    if app.webview_windows().len() != 1 {
        return Err("请先关闭其他观墨窗口再安装".into());
    }
    let win = app.get_webview_window("main").ok_or("主窗口不可用")?;
    win.set_enabled(false)
        .map_err(|_| "无法暂停编辑，安装已中止")?;
    let result = (|| {
        let pk = verify::public_key(embedded_key())?;
        #[cfg(not(windows))]
        let _ = (&pk, &ready.signature, &ready.bytes);
        #[cfg(windows)]
        {
            windows::start(&app, ready, &pk)
        }
        #[cfg(not(windows))]
        {
            Err::<(), String>("此平台不支持安装".into())
        }
    })();
    if let Err(e) = result {
        let _ = win.set_enabled(true);
        return Err(e);
    }
    // Never turn a cancelled/failed launch into a successful quit.
    app.exit(0);
    Ok(())
}

#[tauri::command]
pub(crate) async fn reveal_portable_update(
    state: State<'_, UpdateState>,
    version: String,
) -> Result<(), String> {
    let state = state.0.try_lock().map_err(|_| "另一个更新操作正在进行")?;
    let p = state
        .as_ref()
        .filter(|r| {
            r.version == version && r.channel == "portable" && get_update_channel() == "portable"
        })
        .and_then(|r| r.portable_file.as_ref())
        .filter(|p| p.is_file())
        .and_then(|p| p.parent())
        .ok_or("没有可查看的已下载 ZIP")?;
    #[cfg(windows)]
    {
        windows::reveal(p)
    }
    #[cfg(not(windows))]
    {
        let _ = p;
        Err("此平台不支持打开下载目录".into())
    }
}
