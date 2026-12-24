//! Windows-only handoff. Never accept executable names, args or paths over IPC.
use super::{verify, Ready};
use minisign_verify::PublicKey;
use std::{
    ffi::{OsStr, OsString},
    fs::{self, File, OpenOptions},
    io::Write,
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::OpenOptionsExt,
    },
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};
use windows_sys::Win32::{
    Foundation::{APPMODEL_ERROR_NO_PACKAGE, ERROR_INSUFFICIENT_BUFFER},
    Storage::{FileSystem::FILE_SHARE_READ, Packaging::Appx::GetCurrentPackageFullName},
    System::SystemInformation::GetSystemDirectoryW,
    UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOW},
};

pub(super) fn packaged() -> Option<bool> {
    let mut count = 0;
    // A size probe is enough; ambiguous failures NEVER enable the standalone updater.
    match unsafe { GetCurrentPackageFullName(&mut count, std::ptr::null_mut()) } {
        ERROR_INSUFFICIENT_BUFFER if count > 0 => Some(true),
        APPMODEL_ERROR_NO_PACKAGE => Some(false),
        _ => None,
    }
}

fn wide(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain(std::iter::once(0)).collect()
}
fn open(file: &Path, params: &OsStr) -> Result<(), String> {
    let verb = wide(OsStr::new("open"));
    let file = wide(file.as_os_str());
    let params = wide(params);
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            file.as_ptr(),
            params.as_ptr(),
            std::ptr::null(),
            SW_SHOW,
        )
    };
    if (result as isize) <= 32 {
        return Err(format!(
            "Windows 未启动操作（代码 {}）。如取消了授权，可稍后重试。",
            result as isize
        ));
    }
    Ok(())
}
fn msiexec() -> Result<PathBuf, String> {
    let mut buf = [0u16; 32768];
    let n = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    if n == 0 || n >= buf.len() {
        return Err("无法定位 Windows Installer 服务".into());
    }
    Ok(PathBuf::from(OsString::from_wide(&buf[..n])).join("msiexec.exe"))
}
pub(super) fn reveal(dir: &Path) -> Result<(), String> {
    if !dir.is_absolute() || !dir.is_dir() {
        return Err("下载目录不存在".into());
    }
    open(dir, OsStr::new(""))
}

pub(super) fn start(app: &AppHandle, pkg: &Ready, pk: &PublicKey) -> Result<(), String> {
    let root = app
        .path()
        .app_cache_dir()
        .map_err(|_| "无法找到应用缓存")?
        .join("signed-update-staging");
    fs::create_dir_all(&root).map_err(|_| "无法创建更新缓存目录")?;
    let dir = tempfile::Builder::new()
        .prefix("verified-")
        .tempdir_in(&root)
        .map_err(|_| "无法创建独立安装目录")?;
    let path = dir.path().join(&pkg.name);
    {
        let mut out = File::create_new(&path).map_err(|_| "无法创建安装文件")?;
        out.write_all(&pkg.bytes)
            .and_then(|()| out.sync_all())
            .map_err(|_| "无法写入安装文件，请检查空间")?;
    }
    // Re-open the exact on-disk bytes read-only, denying write/delete sharing.
    // Keep this handle alive through ShellExecute; no unverified replacement.
    let guard = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(&path)
        .map_err(|_| "无法锁定安装文件")?;
    if guard.metadata().map_err(|_| "无法读取安装文件")?.len() != pkg.bytes.len() as u64 {
        return Err("安装文件不完整".into());
    }
    verify::verify_reader(pk, &pkg.signature, &pkg.name, &guard)?;
    match pkg.channel {
        "nsis" => open(&path, OsStr::new("/P /UPDATE /R"))?,
        "msi" => {
            let mut args = OsString::from("/i \"");
            args.push(&path);
            args.push("\" /passive /norestart AUTOLAUNCHAPP=True");
            open(&msiexec()?, &args)?;
        }
        _ => return Err("此渠道不允许执行安装程序".into()),
    }
    // The installer runs after the application exits. Do not delete the path
    // until it is certainly no longer in use; do not remove existing staging data.
    let _ = dir.keep();
    Ok(())
}
