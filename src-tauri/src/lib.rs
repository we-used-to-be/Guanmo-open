use serde::{Deserialize, Serialize};
use std::fs::OpenOptions;
use std::io::Read;
#[cfg(target_os = "windows")]
use std::process::Command;
use std::{
    collections::{HashMap, HashSet},
    ffi::OsString,
    fs,
    path::{Component, Path, PathBuf},
    sync::{Condvar, Mutex},
    time::Duration,
};
use tauri::{Emitter, Manager, State};
use tauri_plugin_fs::FsExt;

mod api_credentials;
mod api_http;
mod api_http_limits;
mod app_update;
mod background_library;
mod database_transactions;
mod diagnostics;
mod perf_monitor;
mod rag_index;
mod reading_close;
mod reading_reminder_notifications;
mod startup_metrics;
mod window_state;
mod window_transitions;
mod workspace_search;
use api_http::ApiOriginState;

const SECRET_FILE: &str = "secrets.json";
const FILE_ACCESS_GRANTS_FILE: &str = "file-access-grants.json";
const MAX_LEGACY_WORKSPACES: usize = 16;
const MAX_LEGACY_FILES: usize = 10_000;
const ALLOWED_TEXT_FILE_EXTENSIONS: [&str; 11] = [
    "md", "markdown", "mdx", "txt", "json", "html", "css", "js", "ts", "jsx", "tsx",
];
const ALLOWED_IMAGE_FILE_EXTENSIONS: [&str; 7] =
    ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"];
const OPEN_FILES_EVENT: &str = "guanmo:open-files";
const MAIN_WINDOW_REVEAL_FALLBACK_TIMEOUT: Duration = Duration::from_secs(10);
const FILE_TOO_LARGE_PREFIX: &str = "FILE_TOO_LARGE|";

fn reveal_main_window<R: tauri::Runtime>(window: &tauri::Window<R>) {
    if let Err(err) = window.show() {
        eprintln!("failed to show main window: {err}");
        return;
    }
    if let Err(err) = window.unminimize() {
        eprintln!("failed to unminimize main window: {err}");
    }
    if let Err(err) = window.set_focus() {
        eprintln!("failed to focus main window: {err}");
    }
}

#[derive(Default)]
struct FsAccessState {
    restore: FileAccessRestoreGate,
    workspaces: Mutex<HashSet<PathBuf>>,
    selected_files: Mutex<HashSet<PathBuf>>,
    markdown_asset_dirs: Mutex<HashSet<PathBuf>>,
    persistence: Mutex<()>,
    legacy_migration_completed: Mutex<bool>,
    legacy_migration: Mutex<()>,
    pending_legacy_workspaces: Mutex<HashSet<PathBuf>>,
    pending_legacy_files: Mutex<HashSet<PathBuf>>,
}

#[derive(Default)]
struct FileAccessRestoreGate {
    completed: Mutex<Option<bool>>,
    wake: Condvar,
}

impl FileAccessRestoreGate {
    fn wait_until_completed(&self) -> bool {
        let mut completed = self
            .completed
            .lock()
            .expect("file access restore state is poisoned");
        loop {
            if let Some(result) = *completed {
                return result;
            }
            completed = self
                .wake
                .wait(completed)
                .expect("file access restore state is poisoned");
        }
    }

    fn complete(&self, result: bool) {
        let mut completed = self
            .completed
            .lock()
            .expect("file access restore state is poisoned");
        *completed = Some(result);
        self.wake.notify_all();
    }
}

fn report_file_access_failure(stage: &str) {
    eprintln!("[file-access] {stage} failed");
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FileAccessRestoreStatus {
    restore_succeeded: bool,
    legacy_migration_completed: bool,
    workspace_count: usize,
    selected_file_count: usize,
    pending_count: usize,
}

#[derive(Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
struct PersistedFileAccess {
    #[serde(default)]
    workspaces: Vec<PathBuf>,
    #[serde(default)]
    selected_files: Vec<PathBuf>,
    #[serde(default)]
    legacy_migration_completed: bool,
    #[serde(default)]
    pending_legacy_workspaces: Vec<PathBuf>,
    #[serde(default)]
    pending_legacy_files: Vec<PathBuf>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LegacyFileAccessMigrationResult {
    status: &'static str,
    workspace_count: usize,
    file_count: usize,
    ignored_count: usize,
    pending_count: usize,
}

#[derive(Clone, Copy, Debug)]
enum FileAction {
    ReadText,
    WriteText,
    ReadBinary,
    WriteBinary,
    CreateFile,
    CreateDir,
    ReadDir,
    Exists,
    Remove,
    Reveal,
    RenameSource,
    RenameTarget,
}

impl FileAction {
    fn allows_selected_file(self) -> bool {
        !matches!(self, Self::CreateDir | Self::ReadDir)
    }

    fn allows_markdown_asset(self) -> bool {
        matches!(
            self,
            Self::ReadBinary | Self::WriteBinary | Self::Exists | Self::Remove | Self::Reveal
        )
    }
}

#[derive(Default)]
struct PendingOpenFiles(Mutex<Vec<String>>);

#[derive(Serialize)]
struct DirectoryEntry {
    name: String,
    #[serde(rename = "isDirectory")]
    is_directory: bool,
    #[serde(rename = "isFile")]
    is_file: bool,
    #[serde(rename = "fileIdentity", skip_serializing_if = "Option::is_none")]
    file_identity: Option<String>,
}

fn ensure_allowed_text_file_path(path: &Path) -> Result<(), String> {
    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .ok_or_else(|| "file extension is not allowed".to_string())?;

    if ALLOWED_TEXT_FILE_EXTENSIONS.contains(&extension.as_str()) {
        Ok(())
    } else {
        Err("file extension is not allowed".into())
    }
}

fn ensure_allowed_image_file_path(path: &Path) -> Result<(), String> {
    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .ok_or_else(|| "file extension is not allowed".to_string())?;

    if ALLOWED_IMAGE_FILE_EXTENSIONS.contains(&extension.as_str()) {
        Ok(())
    } else {
        Err("file extension is not allowed".into())
    }
}

fn ensure_allowed_text_or_image_file_path(path: &Path) -> Result<(), String> {
    ensure_allowed_text_file_path(path).or_else(|_| ensure_allowed_image_file_path(path))
}

fn is_markdown_file_path(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("md"))
        .unwrap_or(false)
}

fn resolve_open_file_path(path: PathBuf, cwd: &Path) -> Option<String> {
    let path = if path.is_absolute() {
        path
    } else {
        cwd.join(path)
    };
    if !path.is_file() || !is_markdown_file_path(&path) {
        return None;
    }
    let path = path.canonicalize().unwrap_or(path);
    Some(path.to_string_lossy().to_string())
}

fn collect_open_file_paths<I>(args: I, cwd: &Path) -> Vec<String>
where
    I: IntoIterator<Item = OsString>,
{
    args.into_iter()
        .filter_map(|arg| resolve_open_file_path(PathBuf::from(arg), cwd))
        .collect()
}

fn enqueue_open_files(state: &PendingOpenFiles, paths: Vec<String>) {
    let mut pending = state.0.lock().expect("pending open files lock poisoned");
    for path in paths {
        if !pending.iter().any(|item| item.eq_ignore_ascii_case(&path)) {
            pending.push(path);
        }
    }
}

fn ensure_safe_path(path: &Path) -> Result<(), String> {
    if !path.is_absolute() {
        return Err("path must be absolute".into());
    }
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err("parent directory traversal is not allowed".into());
    }
    Ok(())
}

fn canonical_dir(path: &Path) -> Result<PathBuf, String> {
    ensure_safe_path(path)?;
    let canonical = path.canonicalize().map_err(|err| err.to_string())?;
    if canonical.is_dir() {
        Ok(canonical)
    } else {
        Err("path is not a directory".into())
    }
}

fn canonical_existing_file(path: &Path) -> Result<PathBuf, String> {
    ensure_safe_path(path)?;
    let canonical = path.canonicalize().map_err(|err| err.to_string())?;
    if canonical.is_file() {
        Ok(canonical)
    } else {
        Err("path is not a file".into())
    }
}

fn normalized_target_path(path: &Path) -> Result<PathBuf, String> {
    ensure_safe_path(path)?;
    if path.exists() {
        return path.canonicalize().map_err(|err| err.to_string());
    }
    let parent = path
        .parent()
        .ok_or_else(|| "path parent is missing".to_string())?
        .canonicalize()
        .map_err(|err| err.to_string())?;
    let file_name = path
        .file_name()
        .ok_or_else(|| "file name is missing".to_string())?;
    Ok(parent.join(file_name))
}

fn is_inside(base: &Path, path: &Path) -> bool {
    path == base || path.starts_with(base)
}

fn is_allowed_workspace_path(state: &FsAccessState, path: &Path) -> Result<bool, String> {
    let workspaces = state
        .workspaces
        .lock()
        .map_err(|_| "workspace access state is poisoned".to_string())?;
    Ok(workspaces
        .iter()
        .any(|workspace| is_inside(workspace, path)))
}

fn is_allowed_selected_file(state: &FsAccessState, path: &Path) -> Result<bool, String> {
    let selected_files = state
        .selected_files
        .lock()
        .map_err(|_| "selected file access state is poisoned".to_string())?;
    Ok(selected_files.contains(path))
}

fn is_allowed_markdown_asset(state: &FsAccessState, path: &Path) -> Result<bool, String> {
    let asset_dirs = state
        .markdown_asset_dirs
        .lock()
        .map_err(|_| "Markdown asset access state is poisoned".to_string())?;
    Ok(asset_dirs.iter().any(|dir| is_inside(dir, path)))
}

fn is_authorized_for_action(
    state: &FsAccessState,
    path: &Path,
    action: FileAction,
) -> Result<bool, String> {
    if is_allowed_workspace_path(state, path)? {
        return Ok(true);
    }
    let selected_file_allowed = action
        .allows_selected_file()
        .then(|| is_allowed_selected_file(state, path))
        .transpose()
        .map(|allowed| allowed.unwrap_or(false))?;
    if selected_file_allowed {
        return Ok(true);
    }
    (action.allows_markdown_asset() && ensure_allowed_image_file_path(path).is_ok())
        .then(|| is_allowed_markdown_asset(state, path))
        .transpose()
        .map(|allowed| allowed.unwrap_or(false))
}

fn ensure_allowed_existing_text_file(
    state: &FsAccessState,
    path: &Path,
    action: FileAction,
) -> Result<PathBuf, String> {
    ensure_allowed_text_file_path(path)?;
    let canonical = canonical_existing_file(path)?;
    if is_authorized_for_action(state, &canonical, action)? {
        Ok(canonical)
    } else {
        Err("file is outside the selected workspace".into())
    }
}

fn ensure_allowed_target_text_file(
    state: &FsAccessState,
    path: &Path,
    action: FileAction,
) -> Result<PathBuf, String> {
    ensure_allowed_text_file_path(path)?;
    let normalized = normalized_target_path(path)?;
    if is_authorized_for_action(state, &normalized, action)? {
        Ok(normalized)
    } else {
        Err("file is outside the selected workspace".into())
    }
}

fn ensure_allowed_existing_image_file(
    state: &FsAccessState,
    path: &Path,
    action: FileAction,
) -> Result<PathBuf, String> {
    ensure_allowed_image_file_path(path)?;
    let canonical = canonical_existing_file(path)?;
    if is_authorized_for_action(state, &canonical, action)? {
        Ok(canonical)
    } else {
        Err("file is outside the selected workspace".into())
    }
}

fn ensure_allowed_target_image_file(
    state: &FsAccessState,
    path: &Path,
    action: FileAction,
) -> Result<PathBuf, String> {
    ensure_allowed_image_file_path(path)?;
    let normalized = normalized_target_path(path)?;
    if is_authorized_for_action(state, &normalized, action)? {
        Ok(normalized)
    } else {
        Err("file is outside the selected workspace".into())
    }
}

fn ensure_allowed_existing_supported_file(
    state: &FsAccessState,
    path: &Path,
    action: FileAction,
) -> Result<PathBuf, String> {
    ensure_allowed_text_or_image_file_path(path)?;
    let canonical = canonical_existing_file(path)?;
    if is_authorized_for_action(state, &canonical, action)? {
        Ok(canonical)
    } else {
        Err("file is outside the selected workspace".into())
    }
}

fn ensure_allowed_target_path(
    state: &FsAccessState,
    path: &Path,
    action: FileAction,
) -> Result<PathBuf, String> {
    let normalized = normalized_target_path(path)?;
    if is_authorized_for_action(state, &normalized, action)? {
        Ok(normalized)
    } else {
        Err("path is outside the selected workspace".into())
    }
}

fn ensure_allowed_dir(
    state: &FsAccessState,
    path: &Path,
    action: FileAction,
) -> Result<PathBuf, String> {
    let canonical = canonical_dir(path)?;
    if is_authorized_for_action(state, &canonical, action)? {
        Ok(canonical)
    } else {
        Err("directory is outside the selected workspace".into())
    }
}

fn snapshot_persisted_file_access(state: &FsAccessState) -> Result<PersistedFileAccess, String> {
    let mut workspaces = state
        .workspaces
        .lock()
        .map_err(|_| "workspace access state is poisoned".to_string())?
        .iter()
        .cloned()
        .collect::<Vec<_>>();
    let mut selected_files = state
        .selected_files
        .lock()
        .map_err(|_| "selected file access state is poisoned".to_string())?
        .iter()
        .cloned()
        .collect::<Vec<_>>();
    workspaces.sort();
    selected_files.sort();
    let legacy_migration_completed = *state
        .legacy_migration_completed
        .lock()
        .map_err(|_| "legacy migration state is poisoned".to_string())?;
    let mut pending_legacy_workspaces = state
        .pending_legacy_workspaces
        .lock()
        .map_err(|_| "pending legacy workspace state is poisoned".to_string())?
        .iter()
        .cloned()
        .collect::<Vec<_>>();
    let mut pending_legacy_files = state
        .pending_legacy_files
        .lock()
        .map_err(|_| "pending legacy file state is poisoned".to_string())?
        .iter()
        .cloned()
        .collect::<Vec<_>>();
    pending_legacy_workspaces.sort();
    pending_legacy_files.sort();
    Ok(PersistedFileAccess {
        workspaces,
        selected_files,
        legacy_migration_completed,
        pending_legacy_workspaces,
        pending_legacy_files,
    })
}

fn file_access_grants_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|err| err.to_string())?;
    fs::create_dir_all(&dir).map_err(|err| err.to_string())?;
    Ok(dir.join(FILE_ACCESS_GRANTS_FILE))
}

fn read_persisted_file_access(path: &Path) -> Result<PersistedFileAccess, String> {
    if !path.exists() {
        return Ok(PersistedFileAccess::default());
    }
    let text = fs::read_to_string(path).map_err(|err| err.to_string())?;
    serde_json::from_str(&text).map_err(|err| err.to_string())
}

fn persist_file_access(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<FsAccessState>();
    let _guard = state
        .persistence
        .lock()
        .map_err(|_| "file access persistence state is poisoned".to_string())?;
    let grants = snapshot_persisted_file_access(state.inner())?;
    let text = serde_json::to_string(&grants).map_err(|err| err.to_string())?;
    fs::write(file_access_grants_path(app)?, text).map_err(|err| err.to_string())
}

fn register_workspace_internal(
    app: &tauri::AppHandle,
    path: PathBuf,
    persist: bool,
) -> Result<PathBuf, String> {
    let canonical = canonical_dir(&path)?;
    app.fs_scope()
        .allow_directory(&canonical, true)
        .map_err(|err| err.to_string())?;
    app.asset_protocol_scope()
        .allow_directory(&canonical, true)
        .map_err(|err| err.to_string())?;
    let state = app.state::<FsAccessState>();
    state
        .workspaces
        .lock()
        .map_err(|_| "workspace access state is poisoned".to_string())?
        .insert(canonical.clone());
    if persist {
        persist_file_access(app)?;
    }
    Ok(canonical)
}

fn register_workspace(app: &tauri::AppHandle, path: PathBuf) -> Result<PathBuf, String> {
    let state = app.state::<FsAccessState>();
    state.restore.wait_until_completed();
    let _migration_guard = state
        .legacy_migration
        .lock()
        .map_err(|_| "legacy migration lock is poisoned".to_string())?;
    register_workspace_internal(app, path, true)
}

fn register_markdown_assets_dir(app: &tauri::AppHandle, path: PathBuf) -> Result<PathBuf, String> {
    let canonical = canonical_dir(&path)?;
    app.asset_protocol_scope()
        .allow_directory(&canonical, true)
        .map_err(|err| err.to_string())?;
    let state = app.state::<FsAccessState>();
    state
        .markdown_asset_dirs
        .lock()
        .map_err(|_| "Markdown asset access state is poisoned".to_string())?
        .insert(canonical.clone());
    Ok(canonical)
}

fn register_selected_file_internal(
    app: &tauri::AppHandle,
    path: PathBuf,
    persist: bool,
) -> Result<PathBuf, String> {
    ensure_allowed_text_or_image_file_path(&path)?;
    let normalized = normalized_target_path(&path)?;
    app.fs_scope()
        .allow_file(&normalized)
        .map_err(|err| err.to_string())?;
    app.asset_protocol_scope()
        .allow_file(&normalized)
        .map_err(|err| err.to_string())?;
    let state = app.state::<FsAccessState>();
    state
        .selected_files
        .lock()
        .map_err(|_| "selected file access state is poisoned".to_string())?
        .insert(normalized.clone());
    if is_markdown_file_path(&normalized) {
        let assets_dir = normalized
            .parent()
            .ok_or_else(|| "path parent is missing".to_string())?
            .join("assets");
        if assets_dir.is_dir() {
            register_markdown_assets_dir(app, assets_dir)?;
        }
    }
    if persist {
        persist_file_access(app)?;
    }
    Ok(normalized)
}

fn register_selected_file(app: &tauri::AppHandle, path: PathBuf) -> Result<PathBuf, String> {
    let state = app.state::<FsAccessState>();
    state.restore.wait_until_completed();
    let _migration_guard = state
        .legacy_migration
        .lock()
        .map_err(|_| "legacy migration lock is poisoned".to_string())?;
    register_selected_file_internal(app, path, true)
}

fn restore_persisted_file_access(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<FsAccessState>();
    let _migration_guard = state
        .legacy_migration
        .lock()
        .map_err(|_| "legacy migration lock is poisoned".to_string())?;
    let grants_path = file_access_grants_path(app).inspect_err(|_| {
        report_file_access_failure("restore.grants-path");
    })?;
    let grants = read_persisted_file_access(&grants_path).inspect_err(|_| {
        report_file_access_failure("restore.grants-read");
    })?;
    let PersistedFileAccess {
        workspaces,
        selected_files,
        legacy_migration_completed,
        pending_legacy_workspaces,
        pending_legacy_files,
    } = grants;
    *state
        .legacy_migration_completed
        .lock()
        .map_err(|_| "legacy migration state is poisoned".to_string())? =
        legacy_migration_completed;
    state
        .pending_legacy_workspaces
        .lock()
        .map_err(|_| "pending legacy workspace state is poisoned".to_string())?
        .extend(pending_legacy_workspaces);
    state
        .pending_legacy_files
        .lock()
        .map_err(|_| "pending legacy file state is poisoned".to_string())?
        .extend(pending_legacy_files);
    for workspace in workspaces {
        if workspace.exists() {
            if register_workspace_internal(app, workspace.clone(), false).is_err() {
                report_file_access_failure("restore.workspace-normalize");
                state
                    .pending_legacy_workspaces
                    .lock()
                    .map_err(|_| "pending legacy workspace state is poisoned".to_string())?
                    .insert(workspace);
            }
        } else if ensure_safe_path(&workspace).is_ok() {
            state
                .pending_legacy_workspaces
                .lock()
                .map_err(|_| "pending legacy workspace state is poisoned".to_string())?
                .insert(workspace);
        }
    }
    for file in selected_files {
        if file.is_file() {
            if register_selected_file_internal(app, file.clone(), false).is_err() {
                report_file_access_failure("restore.file-normalize");
                state
                    .pending_legacy_files
                    .lock()
                    .map_err(|_| "pending legacy file state is poisoned".to_string())?
                    .insert(file);
            }
        } else if !file.exists()
            && ensure_safe_path(&file).is_ok()
            && ensure_allowed_text_or_image_file_path(&file).is_ok()
        {
            state
                .pending_legacy_files
                .lock()
                .map_err(|_| "pending legacy file state is poisoned".to_string())?
                .insert(file);
        }
    }
    persist_file_access(app)
}

fn retry_pending_legacy_file_access(
    app: &tauri::AppHandle,
) -> Result<(usize, usize, usize), String> {
    let state = app.state::<FsAccessState>();
    let pending_workspaces = state
        .pending_legacy_workspaces
        .lock()
        .map_err(|_| "pending legacy workspace state is poisoned".to_string())?
        .iter()
        .cloned()
        .collect::<Vec<_>>();
    let pending_files = state
        .pending_legacy_files
        .lock()
        .map_err(|_| "pending legacy file state is poisoned".to_string())?
        .iter()
        .cloned()
        .collect::<Vec<_>>();
    let mut workspace_count = 0;
    let mut file_count = 0;
    let mut ignored_count = 0;

    for path in pending_workspaces {
        if ensure_safe_path(&path).is_err() {
            ignored_count += 1;
            state
                .pending_legacy_workspaces
                .lock()
                .map_err(|_| "pending legacy workspace state is poisoned".to_string())?
                .remove(&path);
            continue;
        }
        if !path.exists() {
            continue;
        }
        let remove_from_pending = match canonical_dir(&path) {
            Ok(path) => match register_workspace_internal(app, path, false) {
                Ok(_) => {
                    workspace_count += 1;
                    true
                }
                Err(_) => {
                    report_file_access_failure("migration.workspace-register");
                    false
                }
            },
            Err(_) => {
                report_file_access_failure("migration.workspace-normalize");
                false
            }
        };
        if remove_from_pending {
            state
                .pending_legacy_workspaces
                .lock()
                .map_err(|_| "pending legacy workspace state is poisoned".to_string())?
                .remove(&path);
        }
    }
    for path in pending_files {
        if ensure_safe_path(&path).is_err()
            || ensure_allowed_text_or_image_file_path(&path).is_err()
        {
            ignored_count += 1;
            state
                .pending_legacy_files
                .lock()
                .map_err(|_| "pending legacy file state is poisoned".to_string())?
                .remove(&path);
            continue;
        }
        if !path.exists() {
            continue;
        }
        let remove_from_pending = match canonical_existing_file(&path) {
            Ok(path) => match register_selected_file_internal(app, path, false) {
                Ok(_) => {
                    file_count += 1;
                    true
                }
                Err(_) => {
                    report_file_access_failure("migration.file-register");
                    false
                }
            },
            Err(_) => {
                report_file_access_failure("migration.file-normalize");
                false
            }
        };
        if remove_from_pending {
            state
                .pending_legacy_files
                .lock()
                .map_err(|_| "pending legacy file state is poisoned".to_string())?
                .remove(&path);
        }
    }
    Ok((workspace_count, file_count, ignored_count))
}

fn pending_legacy_path_count(state: &FsAccessState) -> Result<usize, String> {
    let workspace_count = state
        .pending_legacy_workspaces
        .lock()
        .map_err(|_| "pending legacy workspace state is poisoned".to_string())?
        .len();
    let file_count = state
        .pending_legacy_files
        .lock()
        .map_err(|_| "pending legacy file state is poisoned".to_string())?
        .len();
    Ok(workspace_count + file_count)
}

fn file_access_restore_status(
    state: &FsAccessState,
    restore_succeeded: bool,
) -> Result<FileAccessRestoreStatus, String> {
    let workspace_count = state
        .workspaces
        .lock()
        .map_err(|_| "workspace access state is poisoned".to_string())?
        .len();
    let selected_file_count = state
        .selected_files
        .lock()
        .map_err(|_| "selected file access state is poisoned".to_string())?
        .len();
    let legacy_migration_completed = *state
        .legacy_migration_completed
        .lock()
        .map_err(|_| "legacy migration state is poisoned".to_string())?;
    Ok(FileAccessRestoreStatus {
        restore_succeeded,
        legacy_migration_completed,
        workspace_count,
        selected_file_count,
        pending_count: pending_legacy_path_count(state)?,
    })
}

fn wait_for_file_access_restore_state(state: &FsAccessState) {
    state.restore.wait_until_completed();
}

fn migrate_legacy_file_access_blocking(
    app: tauri::AppHandle,
    workspace_paths: Vec<String>,
    file_paths: Vec<String>,
) -> Result<LegacyFileAccessMigrationResult, String> {
    let state = app.state::<FsAccessState>();
    wait_for_file_access_restore_state(state.inner());
    let _migration_guard = state
        .legacy_migration
        .lock()
        .map_err(|_| "legacy migration lock is poisoned".to_string())?;
    let already_migrated = *state
        .legacy_migration_completed
        .lock()
        .map_err(|_| "legacy migration state is poisoned".to_string())?;

    let mut ignored_count = if already_migrated {
        0
    } else {
        workspace_paths.len().saturating_sub(MAX_LEGACY_WORKSPACES)
            + file_paths.len().saturating_sub(MAX_LEGACY_FILES)
    };
    if !already_migrated {
        for path in workspace_paths.into_iter().take(MAX_LEGACY_WORKSPACES) {
            let path = PathBuf::from(path);
            if ensure_safe_path(&path).is_ok() {
                state
                    .pending_legacy_workspaces
                    .lock()
                    .map_err(|_| "pending legacy workspace state is poisoned".to_string())?
                    .insert(path);
            } else {
                ignored_count += 1;
            }
        }
        for path in file_paths.into_iter().take(MAX_LEGACY_FILES) {
            let path = PathBuf::from(path);
            if ensure_safe_path(&path).is_ok()
                && ensure_allowed_text_or_image_file_path(&path).is_ok()
            {
                state
                    .pending_legacy_files
                    .lock()
                    .map_err(|_| "pending legacy file state is poisoned".to_string())?
                    .insert(path);
            } else {
                ignored_count += 1;
            }
        }
        *state
            .legacy_migration_completed
            .lock()
            .map_err(|_| "legacy migration state is poisoned".to_string())? = true;
    }
    let (workspace_count, file_count, retry_ignored_count) =
        retry_pending_legacy_file_access(&app)?;
    ignored_count += retry_ignored_count;
    if let Err(err) = persist_file_access(&app) {
        if !already_migrated {
            *state
                .legacy_migration_completed
                .lock()
                .map_err(|_| "legacy migration state is poisoned".to_string())? = false;
        }
        return Err(err);
    }

    Ok(LegacyFileAccessMigrationResult {
        status: if already_migrated {
            "already_migrated"
        } else {
            "migrated"
        },
        workspace_count,
        file_count,
        ignored_count,
        pending_count: pending_legacy_path_count(state.inner())?,
    })
}

#[tauri::command]
async fn migrate_legacy_file_access(
    app: tauri::AppHandle,
    workspace_paths: Vec<String>,
    file_paths: Vec<String>,
) -> Result<LegacyFileAccessMigrationResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        migrate_legacy_file_access_blocking(app, workspace_paths, file_paths)
    })
    .await
    .map_err(|err| format!("file access migration task failed: {err}"))?
}

#[tauri::command]
async fn wait_for_file_access_restore(
    app: tauri::AppHandle,
) -> Result<FileAccessRestoreStatus, String> {
    let restore_succeeded = tauri::async_runtime::spawn_blocking({
        let app = app.clone();
        move || {
            let state = app.state::<FsAccessState>();
            state.restore.wait_until_completed()
        }
    })
    .await
    .map_err(|err| format!("file access restore wait failed: {err}"))?;
    let state = app.state::<FsAccessState>();
    file_access_restore_status(state.inner(), restore_succeeded)
}

fn secret_file_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|err| err.to_string())?;
    fs::create_dir_all(&dir).map_err(|err| err.to_string())?;
    Ok(dir.join(SECRET_FILE))
}

fn read_secret_map(path: &PathBuf) -> Result<HashMap<String, Vec<u8>>, String> {
    if !path.exists() {
        return Ok(HashMap::new());
    }
    let text = fs::read_to_string(path).map_err(|err| err.to_string())?;
    serde_json::from_str(&text).map_err(|err| err.to_string())
}

fn write_secret_map(path: &PathBuf, secrets: &HashMap<String, Vec<u8>>) -> Result<(), String> {
    let text = serde_json::to_string(secrets).map_err(|_| "安全存储编码失败")?;
    let temporary = path.with_extension("json.tmp");
    fs::write(&temporary, text).map_err(|_| "安全存储写入失败")?;
    fs::rename(&temporary, path).map_err(|_| "安全存储更新失败".into())
}

#[cfg(target_os = "windows")]
fn protect_secret(value: &str) -> Result<Vec<u8>, String> {
    use std::ptr::null;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptProtectData, CRYPT_INTEGER_BLOB};

    let bytes = value.as_bytes();
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };

    let ok = unsafe { CryptProtectData(&input, null(), null(), null(), null(), 0, &mut output) };
    if ok == 0 {
        return Err("failed to encrypt secret with Windows DPAPI".into());
    }

    let encrypted =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    unsafe {
        LocalFree(output.pbData as _);
    }
    Ok(encrypted)
}

#[cfg(target_os = "windows")]
fn unprotect_secret(value: &[u8]) -> Result<String, String> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptUnprotectData, CRYPT_INTEGER_BLOB};

    let input = CRYPT_INTEGER_BLOB {
        cbData: value.len() as u32,
        pbData: value.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };

    let ok =
        unsafe { CryptUnprotectData(&input, null_mut(), null(), null(), null(), 0, &mut output) };
    if ok == 0 {
        return Err("failed to decrypt secret with Windows DPAPI".into());
    }

    let decrypted =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    unsafe {
        LocalFree(output.pbData as _);
    }
    String::from_utf8(decrypted).map_err(|err| err.to_string())
}

#[cfg(not(target_os = "windows"))]
fn protect_secret(value: &str) -> Result<Vec<u8>, String> {
    let _ = value;
    Err("当前平台不支持系统安全存储".into())
}

#[cfg(not(target_os = "windows"))]
fn unprotect_secret(value: &[u8]) -> Result<String, String> {
    let _ = value;
    Err("当前平台不支持系统安全存储".into())
}

#[tauri::command]
fn authorize_workspace_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let path = canonical_dir(&PathBuf::from(path)).inspect_err(|_| {
        report_file_access_failure("authorize.workspace-normalize");
    })?;
    if !app.fs_scope().is_allowed(&path) {
        return Err("workspace was not selected by the user".into());
    }
    register_workspace(&app, path)
        .map(|_| ())
        .inspect_err(|_| report_file_access_failure("authorize.workspace-register"))
}

#[tauri::command]
fn authorize_selected_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let path = PathBuf::from(path);
    ensure_allowed_text_or_image_file_path(&path).inspect_err(|_| {
        report_file_access_failure("authorize.file-validate");
    })?;
    let normalized = normalized_target_path(&path).inspect_err(|_| {
        report_file_access_failure("authorize.file-normalize");
    })?;
    if !app.fs_scope().is_allowed(&normalized) {
        return Err("file was not selected by the user".into());
    }
    register_selected_file(&app, normalized)
        .map(|_| ())
        .inspect_err(|_| report_file_access_failure("authorize.file-register"))
}

fn read_bytes_with_limit<R: Read>(mut reader: R, limit: u64) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    reader
        .by_ref()
        .take(limit.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|err| err.to_string())?;
    if bytes.len() as u64 > limit {
        return Err(format!("{FILE_TOO_LARGE_PREFIX}{}|{limit}", bytes.len()));
    }
    Ok(bytes)
}

fn read_text_file_with_limit(path: &Path, max_bytes: Option<u64>) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|err| err.to_string())?;
    let bytes = if let Some(limit) = max_bytes {
        let actual_bytes = file.metadata().map_err(|err| err.to_string())?.len();
        if actual_bytes > limit {
            return Err(format!("{FILE_TOO_LARGE_PREFIX}{actual_bytes}|{limit}"));
        }
        read_bytes_with_limit(file, limit)?
    } else {
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)
            .map_err(|err| err.to_string())?;
        bytes
    };
    String::from_utf8(bytes).map_err(|err| err.to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RelinkCandidate {
    canonical_path: String,
    display_path: String,
    content: String,
    content_hash: String,
}

fn open_relink_read_guard(path: &Path) -> Result<fs::File, String> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // 不允许新的写入或重命名句柄，直到成果事务结束。
        options.share_mode(1); // FILE_SHARE_READ
    }
    options.open(path).map_err(|error| error.to_string())
}

#[cfg(windows)]
fn relink_path_from_handle(file: &fs::File) -> Result<PathBuf, String> {
    use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::GetFinalPathNameByHandleW;
    let handle = file.as_raw_handle();
    let length = unsafe { GetFinalPathNameByHandleW(handle, std::ptr::null_mut(), 0, 0) };
    if length == 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    let mut buffer = vec![0u16; length as usize + 1];
    let written =
        unsafe { GetFinalPathNameByHandleW(handle, buffer.as_mut_ptr(), buffer.len() as u32, 0) };
    if written == 0 || written as usize >= buffer.len() {
        return Err("无法核对候选文件的实际路径".into());
    }
    Ok(PathBuf::from(OsString::from_wide(
        &buffer[..written as usize],
    )))
}

#[cfg(windows)]
fn workspace_file_identity(file: &fs::File) -> Option<String> {
    use std::os::windows::{fs::MetadataExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        FileIdInfo, GetFileInformationByHandleEx, FILE_ID_INFO,
    };
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() || workspace_search::is_link(&metadata) {
        return None;
    }
    let mut info = std::mem::MaybeUninit::<FILE_ID_INFO>::uninit();
    let ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileIdInfo,
            info.as_mut_ptr().cast(),
            std::mem::size_of::<FILE_ID_INFO>() as u32,
        )
    };
    if ok == 0 {
        return None;
    }
    let info = unsafe { info.assume_init() };
    let id = u128::from_le_bytes(info.FileId.Identifier);
    (id != 0).then(|| {
        format!(
            "{:x}:{:032x}:{:x}",
            info.VolumeSerialNumber,
            id,
            metadata.creation_time()
        )
    })
}

#[cfg(not(windows))]
fn workspace_file_identity(_file: &fs::File) -> Option<String> {
    None
}

#[cfg(windows)]
fn directory_entry_file_identity(path: &Path) -> Option<String> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE,
    };
    let file = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .ok()?;
    // 连接点在枚举后变化时，不能向前端提供其他路径的身份。
    let actual = relink_path_from_handle(&file).ok()?;
    if !actual
        .to_string_lossy()
        .eq_ignore_ascii_case(&path.to_string_lossy())
    {
        return None;
    }
    workspace_file_identity(&file)
}

#[cfg(not(windows))]
fn directory_entry_file_identity(_path: &Path) -> Option<String> {
    None
}

fn open_relink_candidate(
    app: &tauri::AppHandle,
    path: &str,
) -> Result<(RelinkCandidate, fs::File), String> {
    use sha2::{Digest, Sha256};
    let state = app.state::<FsAccessState>();
    wait_for_file_access_restore_state(state.inner());
    let requested = PathBuf::from(path);
    if !is_markdown_file_path(&requested) {
        return Err("候选文件不是 Markdown 文件".into());
    }
    let canonical = ensure_allowed_existing_text_file(&state, &requested, FileAction::ReadText)?;
    if !is_markdown_file_path(&canonical) {
        return Err("候选文件不是 Markdown 文件".into());
    }
    let mut guard = open_relink_read_guard(&canonical)?;
    #[cfg(windows)]
    {
        let actual = relink_path_from_handle(&guard)?;
        if !actual
            .to_string_lossy()
            .eq_ignore_ascii_case(&canonical.to_string_lossy())
            || !is_markdown_file_path(&actual)
            || !is_authorized_for_action(&state, &actual, FileAction::ReadText)?
        {
            return Err("候选文件的实际路径已变化或未授权，请重新选择".into());
        }
    }
    let content = String::from_utf8(read_bytes_with_limit(&mut guard, 1536 * 1024)?)
        .map_err(|error| error.to_string())?;
    let canonical_path = canonical.to_string_lossy().into_owned();
    let display_path = canonical_path
        .strip_prefix(r"\\?\UNC\")
        .map(|path| format!(r"\\{path}"))
        .or_else(|| canonical_path.strip_prefix(r"\\?\").map(str::to_owned))
        .unwrap_or_else(|| canonical_path.clone());
    Ok((
        RelinkCandidate {
            canonical_path,
            display_path,
            content_hash: format!("{:x}", Sha256::digest(content.as_bytes())),
            content,
        },
        guard,
    ))
}

#[tauri::command]
fn inspect_reading_relink_candidate(
    app: tauri::AppHandle,
    path: String,
) -> Result<RelinkCandidate, String> {
    open_relink_candidate(&app, &path).map(|(candidate, _guard)| candidate)
}

#[tauri::command]
fn inspect_legacy_mark_candidate(
    app: tauri::AppHandle,
    path: String,
) -> Result<(RelinkCandidate, String), String> {
    let (candidate, guard) = open_relink_candidate(&app, &path)?;
    let identity = workspace_file_identity(&guard).ok_or("无法获取文件身份，请重新选择")?;
    Ok((candidate, identity))
}

fn open_workspace_relink_candidate(
    app: &tauri::AppHandle,
    root: &str,
    relative_path: &str,
) -> Result<(RelinkCandidate, fs::File), String> {
    let state = app.state::<FsAccessState>();
    let root = workspace_search::authorized_root(&state, Path::new(root))?;
    let target = workspace_relink_target(&root, relative_path)?;
    let (candidate, guard) = open_relink_candidate(app, &target.to_string_lossy())?;
    if !is_inside(&root, Path::new(&candidate.canonical_path)) {
        return Err("候选文件不在选择的工作区内".into());
    }
    Ok((candidate, guard))
}

fn workspace_relink_target(root: &Path, relative_path: &str) -> Result<PathBuf, String> {
    let relative = Path::new(relative_path);
    if relative.as_os_str().is_empty()
        || relative
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err("无效的工作区相对路径".into());
    }
    let mut target = root.to_path_buf();
    for part in relative.components() {
        target.push(part.as_os_str());
        let metadata = fs::symlink_metadata(&target).map_err(|error| error.to_string())?;
        if workspace_search::is_link(&metadata) {
            return Err("候选路径包含链接或重解析点".into());
        }
    }
    let canonical = target.canonicalize().map_err(|error| error.to_string())?;
    if !is_inside(root, &canonical) {
        return Err("候选文件不在选择的工作区内".into());
    }
    Ok(target)
}

#[tauri::command]
fn inspect_workspace_relink_candidate(
    app: tauri::AppHandle,
    root: String,
    relative_path: String,
) -> Result<RelinkCandidate, String> {
    open_workspace_relink_candidate(&app, &root, &relative_path)
        .map(|(candidate, _guard)| candidate)
}

#[tauri::command]
fn read_text_file_by_path(
    app: tauri::AppHandle,
    path: String,
    max_bytes: Option<u64>,
) -> Result<String, String> {
    let state = app.state::<FsAccessState>();
    wait_for_file_access_restore_state(state.inner());
    let path =
        ensure_allowed_existing_text_file(&state, &PathBuf::from(path), FileAction::ReadText)
            .inspect_err(|_| report_file_access_failure("read.text-authorize"))?;
    read_text_file_with_limit(&path, max_bytes).map_err(|err| {
        if !err.starts_with(FILE_TOO_LARGE_PREFIX) {
            report_file_access_failure("read.text");
        }
        err.to_string()
    })
}

#[tauri::command]
fn write_text_file_by_path(
    app: tauri::AppHandle,
    path: String,
    content: String,
) -> Result<(), String> {
    let state = app.state::<FsAccessState>();
    wait_for_file_access_restore_state(state.inner());
    let path =
        ensure_allowed_target_text_file(&state, &PathBuf::from(path), FileAction::WriteText)?;
    fs::write(path, content).map_err(|err| err.to_string())
}

#[tauri::command]
fn read_binary_file_by_path(
    app: tauri::AppHandle,
    path: String,
    max_bytes: Option<u64>,
) -> Result<Vec<u8>, String> {
    let state = app.state::<FsAccessState>();
    wait_for_file_access_restore_state(state.inner());
    let path =
        ensure_allowed_existing_image_file(&state, &PathBuf::from(path), FileAction::ReadBinary)
            .inspect_err(|_| report_file_access_failure("read.binary-authorize"))?;
    let file = fs::File::open(path).map_err(|err| err.to_string())?;
    let bytes = if let Some(limit) = max_bytes {
        read_bytes_with_limit(file, limit)
    } else {
        let mut file = file;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)
            .map_err(|err| err.to_string())?;
        Ok(bytes)
    };
    bytes.inspect_err(|_| {
        report_file_access_failure("read.binary");
    })
}

#[tauri::command]
fn write_binary_file_by_path(
    app: tauri::AppHandle,
    path: String,
    content: Vec<u8>,
) -> Result<(), String> {
    let state = app.state::<FsAccessState>();
    wait_for_file_access_restore_state(state.inner());
    let path =
        ensure_allowed_target_image_file(&state, &PathBuf::from(path), FileAction::WriteBinary)?;
    fs::write(path, content).map_err(|err| err.to_string())
}

#[tauri::command]
fn create_text_file_by_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let state = app.state::<FsAccessState>();
    wait_for_file_access_restore_state(state.inner());
    let path =
        ensure_allowed_target_text_file(&state, &PathBuf::from(path), FileAction::CreateFile)?;
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map(|_| ())
        .map_err(|err| err.to_string())
}

#[tauri::command]
fn path_exists(app: tauri::AppHandle, path: String) -> Result<bool, String> {
    let state = app.state::<FsAccessState>();
    wait_for_file_access_restore_state(state.inner());
    let path = ensure_allowed_target_path(&state, &PathBuf::from(path), FileAction::Exists)?;
    Ok(path.exists())
}

#[tauri::command]
fn review_document_accessible(app: tauri::AppHandle, path: String) -> bool {
    let state = app.state::<FsAccessState>();
    wait_for_file_access_restore_state(state.inner());
    is_review_document_accessible(state.inner(), &PathBuf::from(path))
}

fn is_local_review_probe_path(requested: &Path) -> bool {
    // Passive suggestions must not resolve an unsolicited UNC/device path
    // before the existing canonical-path authorization can be evaluated.
    #[cfg(windows)]
    {
        matches!(
            requested.components().next(),
            Some(std::path::Component::Prefix(prefix))
                if matches!(prefix.kind(), std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_))
        ) && requested.is_absolute()
    }
    #[cfg(not(windows))]
    {
        requested.is_absolute() && !requested.to_string_lossy().starts_with("//")
    }
}

fn is_review_document_accessible(state: &FsAccessState, requested: &Path) -> bool {
    if !is_local_review_probe_path(requested) || !is_markdown_file_path(requested) {
        return false;
    }
    let Ok(canonical) = ensure_allowed_existing_text_file(state, requested, FileAction::ReadText)
    else {
        return false;
    };
    is_markdown_file_path(&canonical) && fs::File::open(canonical).is_ok()
}

#[tauri::command]
fn remove_file_by_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let state = app.state::<FsAccessState>();
    wait_for_file_access_restore_state(state.inner());
    let _migration_guard = state
        .legacy_migration
        .lock()
        .map_err(|_| "legacy migration lock is poisoned".to_string())?;
    let path =
        ensure_allowed_existing_supported_file(&state, &PathBuf::from(path), FileAction::Remove)?;
    fs::remove_file(&path).map_err(|err| err.to_string())?;
    let removed_selected_grant = state
        .selected_files
        .lock()
        .map_err(|_| "selected file access state is poisoned".to_string())?
        .remove(&path);
    if removed_selected_grant {
        persist_file_access(&app)?;
    }
    Ok(())
}

#[tauri::command]
fn create_dir_by_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let state = app.state::<FsAccessState>();
    wait_for_file_access_restore_state(state.inner());
    let _migration_guard = state
        .legacy_migration
        .lock()
        .map_err(|_| "legacy migration lock is poisoned".to_string())?;
    let path = PathBuf::from(path);
    let parent = path
        .parent()
        .ok_or_else(|| "path parent is missing".to_string())?;
    let dir_name = path
        .file_name()
        .ok_or_else(|| "directory name is missing".to_string())?;
    let path = ensure_allowed_dir(&state, parent, FileAction::CreateDir)?.join(dir_name);
    fs::create_dir(&path).map_err(|err| err.to_string())?;
    register_workspace_internal(&app, path, true).map(|_| ())
}

fn resolve_markdown_preview_image(
    state: &FsAccessState,
    markdown_path: &Path,
    image_path: &Path,
) -> Result<PathBuf, String> {
    let markdown = ensure_allowed_existing_text_file(state, markdown_path, FileAction::ReadText)?;
    if !is_markdown_file_path(&markdown) {
        return Err("path is not a Markdown file".into());
    }
    ensure_allowed_image_file_path(image_path)?;
    // Relative references may legitimately contain `..`. Resolve the real target
    // first, then enforce containment/explicit grants (including symlink targets).
    if !image_path.is_absolute() {
        return Err("image path must be absolute".into());
    }
    let image = image_path.canonicalize().map_err(|err| err.to_string())?;
    if !image.is_file() {
        return Err("image path is not a file".into());
    }
    // Check both the requested extension and the canonical target (symlinks).
    ensure_allowed_image_file_path(&image)?;
    let directory = markdown
        .parent()
        .ok_or_else(|| "path parent is missing".to_string())?;
    if is_inside(directory, &image)
        || is_authorized_for_action(state, &image, FileAction::ReadBinary)?
    {
        Ok(image)
    } else {
        Err("image is outside the Markdown directory and authorized locations".into())
    }
}

#[tauri::command]
fn prepare_markdown_image(
    app: tauri::AppHandle,
    markdown_path: String,
    image_path: String,
) -> Result<String, String> {
    let state = app.state::<FsAccessState>();
    wait_for_file_access_restore_state(state.inner());
    let image = resolve_markdown_preview_image(
        &state,
        &PathBuf::from(markdown_path),
        &PathBuf::from(image_path),
    )?;
    // Preview-only, exact-file grant: do not authorize directory browsing, writes,
    // or a persistent selected-file grant just because a document references it.
    app.asset_protocol_scope()
        .allow_file(&image)
        .map_err(|err| err.to_string())?;
    Ok(image.to_string_lossy().into_owned())
}

#[tauri::command]
fn prepare_markdown_assets_dir(app: tauri::AppHandle, markdown_path: String) -> Result<(), String> {
    let state = app.state::<FsAccessState>();
    wait_for_file_access_restore_state(state.inner());
    let markdown_path = ensure_allowed_existing_text_file(
        &state,
        &PathBuf::from(markdown_path),
        FileAction::ReadText,
    )?;
    if !is_markdown_file_path(&markdown_path) {
        return Err("path is not a Markdown file".into());
    }
    let assets_dir = markdown_path
        .parent()
        .ok_or_else(|| "path parent is missing".to_string())?
        .join("assets");
    if !assets_dir.exists() {
        fs::create_dir(&assets_dir).map_err(|err| err.to_string())?;
    }
    register_markdown_assets_dir(&app, assets_dir).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::{
        is_authorized_for_action, is_review_document_accessible, read_bytes_with_limit,
        read_text_file_with_limit, resolve_markdown_preview_image, snapshot_persisted_file_access,
        FileAccessRestoreGate, FileAction, FsAccessState, PersistedFileAccess,
        FILE_TOO_LARGE_PREFIX,
    };
    use std::io::Cursor;
    use std::path::{Path, PathBuf};
    use std::sync::{mpsc, Arc};
    use std::thread;

    #[test]
    fn review_access_requires_existing_authorized_markdown() {
        let root = std::env::temp_dir().join(format!(
            "guanmo-review-access-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let file = root.join("sample.md");
        let other = root.join("sample.txt");
        std::fs::write(&file, "匿名").unwrap();
        std::fs::write(&other, "匿名").unwrap();
        let state = FsAccessState::default();
        assert!(!is_review_document_accessible(&state, &file));
        state
            .selected_files
            .lock()
            .unwrap()
            .insert(file.canonicalize().unwrap());
        assert!(is_review_document_accessible(&state, &file));
        assert!(!is_review_document_accessible(&state, &other));
        std::fs::remove_file(&file).unwrap();
        assert!(!is_review_document_accessible(&state, &file));
        std::fs::remove_file(&other).unwrap();
        std::fs::remove_dir(&root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn review_never_probes_unrequested_unc_or_device_paths() {
        use super::is_local_review_probe_path;
        assert!(is_local_review_probe_path(Path::new(r"C:\notes\sample.md")));
        assert!(is_local_review_probe_path(Path::new(
            r"\\?\C:\notes\sample.md"
        )));
        assert!(!is_local_review_probe_path(Path::new(
            r"\\server\share\sample.md"
        )));
        assert!(!is_local_review_probe_path(Path::new(
            r"\\?\UNC\server\share\sample.md"
        )));
        assert!(!is_local_review_probe_path(Path::new(
            r"\\.\C:\notes\sample.md"
        )));
        assert!(!is_local_review_probe_path(Path::new(r"C:sample.md")));
    }

    #[test]
    fn sidebar_prefix_preserves_the_display_parent_and_legacy_wire_format() {
        use super::{sidebar_child_prefix, DirectoryListing};
        let parent = if cfg!(windows) {
            r"D:\Notes\资料"
        } else {
            "/Notes/资料"
        };
        let root = if cfg!(windows) { r"D:\" } else { "/" };
        let prefix = sidebar_child_prefix(parent).unwrap();
        assert_eq!(sidebar_child_prefix(root).as_deref(), Some(root));
        for name in ["note.md", "日记 1.MD", "nested"] {
            assert_eq!(
                format!("{prefix}{name}"),
                Path::new(parent).join(name).to_str().unwrap()
            );
        }
        for path in [
            "relative",
            "//server/notes",
            r"\\server\notes",
            r"\\?\C:\Notes",
            r"\\.\C:\Notes",
        ] {
            assert_eq!(sidebar_child_prefix(path), None);
        }
        for component in ["..", ".", ""] {
            let separator = std::path::MAIN_SEPARATOR;
            assert_eq!(
                sidebar_child_prefix(&format!("{prefix}{component}{separator}sub")),
                None
            );
        }
        let legacy = serde_json::to_value(DirectoryListing::Plain(vec![])).unwrap();
        assert_eq!(legacy, serde_json::json!([]));
        let listing = serde_json::to_value(DirectoryListing::Sidebar {
            child_prefix: prefix.clone(),
            entries: vec![],
        })
        .unwrap();
        assert_eq!(
            listing,
            serde_json::json!({"childPrefix": prefix, "entries": []})
        );
    }

    #[test]
    fn workspace_relink_rejects_traversal_and_outside_paths() {
        let root = std::env::temp_dir().join(format!(
            "guanmo-workspace-relink-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let file = root.join("sample.md");
        std::fs::write(&file, "匿名").unwrap();
        assert_eq!(
            super::workspace_relink_target(&root, "sample.md").unwrap(),
            file
        );
        assert!(super::workspace_relink_target(&root, "../sample.md").is_err());
        assert!(super::workspace_relink_target(&root, &file.to_string_lossy()).is_err());
        assert!(super::workspace_relink_target(&root, "missing.md").is_err());
        std::fs::remove_file(&file).unwrap();
        std::fs::remove_dir(&root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn reading_relink_guard_blocks_writes_and_renames() {
        let file = std::env::temp_dir().join(format!(
            "guanmo-relink-lock-{}-{}.md",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let renamed = file.with_extension("moved.md");
        std::fs::write(&file, "匿名原文").unwrap();
        let identity = super::directory_entry_file_identity(&file.canonicalize().unwrap()).unwrap();
        let guard = super::open_relink_read_guard(&file).unwrap();
        assert_eq!(
            super::workspace_file_identity(&guard).as_deref(),
            Some(identity.as_str())
        );
        let actual = super::relink_path_from_handle(&guard).unwrap();
        assert!(actual
            .to_string_lossy()
            .eq_ignore_ascii_case(&file.canonicalize().unwrap().to_string_lossy()));
        assert!(std::fs::write(&file, "不应写入").is_err());
        assert!(std::fs::rename(&file, &renamed).is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "匿名原文");
        drop(guard);
        std::fs::rename(&file, &renamed).unwrap();
        assert_eq!(
            super::directory_entry_file_identity(&renamed.canonicalize().unwrap()).as_deref(),
            Some(identity.as_str())
        );
        std::fs::copy(&renamed, &file).unwrap();
        assert_ne!(
            super::directory_entry_file_identity(&file.canonicalize().unwrap()).as_deref(),
            Some(identity.as_str())
        );
        std::fs::remove_file(&file).unwrap();
        std::fs::remove_file(&renamed).unwrap();
    }

    #[test]
    fn markdown_preview_image_is_available_without_picker_and_does_not_grant_file_actions() {
        let root = std::env::temp_dir().join(format!(
            "guanmo-image-preview-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let notes = root.join("notes");
        std::fs::create_dir_all(notes.join("figures")).unwrap();
        let markdown = notes.join("test.md");
        let sibling = notes.join("模型111极图_文献配色.png");
        let nested = notes.join("figures/figure.png");
        let outside = root.join("private.png");
        let text = notes.join("secret.txt");
        for path in [&markdown, &sibling, &nested, &outside, &text] {
            std::fs::write(path, b"test").unwrap();
        }
        let state = FsAccessState::default();
        assert!(resolve_markdown_preview_image(&state, &markdown, &sibling).is_err());
        state
            .selected_files
            .lock()
            .unwrap()
            .insert(markdown.canonicalize().unwrap());

        // This reproduces the old mismatch: ordinary binary reads have no grant,
        // even though the image is a valid sibling of the selected Markdown file.
        assert!(!is_authorized_for_action(
            &state,
            &sibling.canonicalize().unwrap(),
            FileAction::ReadBinary
        )
        .unwrap());
        assert_eq!(
            resolve_markdown_preview_image(&state, &markdown, &sibling).unwrap(),
            sibling.canonicalize().unwrap()
        );
        assert_eq!(
            resolve_markdown_preview_image(&state, &markdown, &nested).unwrap(),
            nested.canonicalize().unwrap()
        );
        assert_eq!(
            resolve_markdown_preview_image(
                &state,
                &markdown,
                &notes.join("figures/../模型111极图_文献配色.png")
            )
            .unwrap(),
            sibling.canonicalize().unwrap()
        );
        assert!(resolve_markdown_preview_image(&state, &markdown, &outside).is_err());
        assert!(resolve_markdown_preview_image(&state, &markdown, &text).is_err());
        assert!(
            resolve_markdown_preview_image(&state, &markdown, &notes.join("missing.png")).is_err()
        );
        assert!(
            resolve_markdown_preview_image(&state, &markdown, &notes.join("../private.png"))
                .is_err()
        );
        assert!(resolve_markdown_preview_image(&state, &text, &sibling).is_err());
        for action in [
            FileAction::ReadBinary,
            FileAction::WriteBinary,
            FileAction::Remove,
        ] {
            assert!(
                !is_authorized_for_action(&state, &sibling.canonicalize().unwrap(), action)
                    .unwrap()
            );
        }
        // Explicitly selected external images retain their existing behavior.
        state
            .selected_files
            .lock()
            .unwrap()
            .insert(outside.canonicalize().unwrap());
        assert_eq!(
            resolve_markdown_preview_image(&state, &markdown, &outside).unwrap(),
            outside.canonicalize().unwrap()
        );
        // Remove only the unique temporary fixture created by this test.
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn bounded_text_read_rejects_over_limit_and_preserves_unbounded_compatibility() {
        let path = std::env::temp_dir().join(format!(
            "guanmo-issue-28-{}-{}.md",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::write(&path, "12345").unwrap();

        assert_eq!(read_text_file_with_limit(&path, Some(5)).unwrap(), "12345");
        assert_eq!(
            read_text_file_with_limit(&path, Some(4)).unwrap_err(),
            format!("{FILE_TOO_LARGE_PREFIX}5|4")
        );
        assert_eq!(read_text_file_with_limit(&path, None).unwrap(), "12345");

        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn bounded_text_read_rejects_bytes_arriving_after_size_check() {
        let grown_content = Cursor::new(b"123456".to_vec());
        assert_eq!(
            read_bytes_with_limit(grown_content, 5).unwrap_err(),
            format!("{FILE_TOO_LARGE_PREFIX}6|5")
        );
    }

    #[test]
    fn rejects_every_file_action_for_unauthorized_paths() {
        let state = FsAccessState::default();
        let path = Path::new("outside/secret.md");
        let actions = [
            FileAction::ReadText,
            FileAction::WriteText,
            FileAction::ReadBinary,
            FileAction::WriteBinary,
            FileAction::CreateFile,
            FileAction::CreateDir,
            FileAction::ReadDir,
            FileAction::Exists,
            FileAction::Remove,
            FileAction::Reveal,
            FileAction::RenameSource,
            FileAction::RenameTarget,
        ];

        for action in actions {
            assert!(!is_authorized_for_action(&state, path, action).unwrap());
        }
    }

    #[test]
    fn workspace_authorizes_all_file_actions_for_descendants() {
        let state = FsAccessState::default();
        state
            .workspaces
            .lock()
            .unwrap()
            .insert(PathBuf::from("workspace"));
        let path = Path::new("workspace/notes/draft.md");
        let actions = [
            FileAction::ReadText,
            FileAction::WriteText,
            FileAction::ReadBinary,
            FileAction::WriteBinary,
            FileAction::CreateFile,
            FileAction::CreateDir,
            FileAction::ReadDir,
            FileAction::Exists,
            FileAction::Remove,
            FileAction::Reveal,
            FileAction::RenameSource,
            FileAction::RenameTarget,
        ];

        for action in actions {
            assert!(is_authorized_for_action(&state, path, action).unwrap());
        }
    }

    #[test]
    fn selected_file_authorizes_only_exact_file_actions() {
        let state = FsAccessState::default();
        state
            .selected_files
            .lock()
            .unwrap()
            .insert(PathBuf::from("selected/draft.md"));

        assert!(is_authorized_for_action(
            &state,
            Path::new("selected/draft.md"),
            FileAction::ReadText,
        )
        .unwrap());
        assert!(!is_authorized_for_action(
            &state,
            Path::new("selected/sibling.md"),
            FileAction::ReadText,
        )
        .unwrap());
        assert!(!is_authorized_for_action(
            &state,
            Path::new("selected/draft.md"),
            FileAction::ReadDir,
        )
        .unwrap());
    }

    #[test]
    fn markdown_assets_allow_only_asset_actions() {
        let state = FsAccessState::default();
        state
            .markdown_asset_dirs
            .lock()
            .unwrap()
            .insert(PathBuf::from("notes/assets"));
        let image = Path::new("notes/assets/figure.png");

        assert!(is_authorized_for_action(&state, image, FileAction::ReadBinary).unwrap());
        assert!(is_authorized_for_action(&state, image, FileAction::WriteBinary).unwrap());
        assert!(!is_authorized_for_action(&state, image, FileAction::ReadText).unwrap());
        assert!(!is_authorized_for_action(&state, image, FileAction::ReadDir).unwrap());
        assert!(!is_authorized_for_action(
            &state,
            Path::new("notes/assets/secret.txt"),
            FileAction::Remove,
        )
        .unwrap());
    }

    #[test]
    fn persisted_access_snapshot_round_trips_workspaces_and_selected_files() {
        let state = FsAccessState::default();
        state
            .workspaces
            .lock()
            .unwrap()
            .insert(PathBuf::from("workspace"));
        state
            .selected_files
            .lock()
            .unwrap()
            .insert(PathBuf::from("selected/draft.md"));
        *state.legacy_migration_completed.lock().unwrap() = true;
        state
            .pending_legacy_files
            .lock()
            .unwrap()
            .insert(PathBuf::from(r"D:\offline\draft.md"));

        let snapshot = snapshot_persisted_file_access(&state).unwrap();
        let encoded = serde_json::to_string(&snapshot).unwrap();
        let decoded: PersistedFileAccess = serde_json::from_str(&encoded).unwrap();

        assert_eq!(decoded, snapshot);
        assert_eq!(decoded.workspaces, vec![PathBuf::from("workspace")]);
        assert_eq!(
            decoded.selected_files,
            vec![PathBuf::from("selected/draft.md")]
        );
        assert!(decoded.legacy_migration_completed);
        assert_eq!(
            decoded.pending_legacy_files,
            vec![PathBuf::from(r"D:\offline\draft.md")]
        );
    }

    #[test]
    fn persisted_access_without_migration_marker_defaults_to_false() {
        let decoded: PersistedFileAccess =
            serde_json::from_str(r#"{"workspaces":[],"selected_files":[]}"#).unwrap();

        assert!(!decoded.legacy_migration_completed);
        assert!(decoded.pending_legacy_workspaces.is_empty());
        assert!(decoded.pending_legacy_files.is_empty());
    }

    #[test]
    fn file_access_restore_gate_blocks_until_completion() {
        let gate = Arc::new(FileAccessRestoreGate::default());
        let waiter_gate = Arc::clone(&gate);
        let (started_tx, started_rx) = mpsc::channel();
        let waiter = thread::spawn(move || {
            started_tx.send(()).unwrap();
            waiter_gate.wait_until_completed()
        });

        started_rx.recv().unwrap();
        assert!(!waiter.is_finished());

        gate.complete(true);
        assert!(waiter.join().unwrap());
    }

    #[test]
    fn file_access_restore_gate_releases_failed_restore_without_deadlock() {
        let gate = Arc::new(FileAccessRestoreGate::default());
        let waiter_gate = Arc::clone(&gate);
        let waiter = thread::spawn(move || waiter_gate.wait_until_completed());

        gate.complete(false);
        assert!(!waiter.join().unwrap());
    }
}

#[tauri::command]
fn rename_text_file_by_path(
    app: tauri::AppHandle,
    old_path: String,
    new_path: String,
) -> Result<(), String> {
    let state = app.state::<FsAccessState>();
    wait_for_file_access_restore_state(state.inner());
    let _migration_guard = state
        .legacy_migration
        .lock()
        .map_err(|_| "legacy migration lock is poisoned".to_string())?;
    let old_path = ensure_allowed_existing_text_file(
        &state,
        &PathBuf::from(old_path),
        FileAction::RenameSource,
    )?;
    let new_path = ensure_allowed_target_text_file(
        &state,
        &PathBuf::from(new_path),
        FileAction::RenameTarget,
    )?;
    if new_path.exists() {
        return Err("file already exists".into());
    }
    fs::rename(&old_path, &new_path).map_err(|err| err.to_string())?;
    let mut selected_files = state
        .selected_files
        .lock()
        .map_err(|_| "selected file access state is poisoned".to_string())?;
    let moved_selected_grant = selected_files.remove(&old_path);
    if moved_selected_grant {
        selected_files.insert(new_path);
    }
    drop(selected_files);
    if moved_selected_grant {
        persist_file_access(&app)?;
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(untagged)]
enum DirectoryListing {
    Plain(Vec<DirectoryEntry>),
    Sidebar {
        #[serde(rename = "childPrefix")]
        child_prefix: String,
        entries: Vec<DirectoryEntry>,
    },
}

// This is the requested display parent, never the canonical authorization path.
// Only skip Tauri's join when normalizing path components is a no-op. UNC,
// verbatim/device and other non-standard paths continue through the old plugin.
fn sidebar_child_prefix(parent: &str) -> Option<String> {
    let path = Path::new(parent);
    if !path.is_absolute()
        || parent.starts_with('\\')
        || parent.starts_with("//")
        || (!cfg!(windows) && parent.contains('\\'))
        || parent.contains('\u{fffd}')
        || path.components().any(|part| part == Component::ParentDir)
        || path.components().collect::<PathBuf>().as_os_str() != path.as_os_str()
    {
        return None;
    }
    let mut prefix = parent.to_string();
    if !prefix.ends_with(std::path::MAIN_SEPARATOR) {
        prefix.push(std::path::MAIN_SEPARATOR);
    }
    Some(prefix)
}

#[tauri::command]
async fn read_dir_by_path(
    app: tauri::AppHandle,
    path: String,
    include_file_identity: Option<bool>,
    include_child_prefix: Option<bool>,
) -> Result<DirectoryListing, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let entries = read_directory(&app, &path, include_file_identity.unwrap_or(false))?;
        if include_child_prefix == Some(true) && !entries.is_empty() {
            if let Some(child_prefix) = sidebar_child_prefix(&path) {
                return Ok(DirectoryListing::Sidebar {
                    child_prefix,
                    entries,
                });
            }
        }
        Ok(DirectoryListing::Plain(entries))
    })
    .await
    .map_err(|error| error.to_string())?
}

fn read_directory(
    app: &tauri::AppHandle,
    path: &str,
    include_file_identity: bool,
) -> Result<Vec<DirectoryEntry>, String> {
    let state = app.state::<FsAccessState>();
    wait_for_file_access_restore_state(state.inner());
    let canonical = ensure_allowed_dir(&state, Path::new(path), FileAction::ReadDir)
        .inspect_err(|_| report_file_access_failure("read.directory-authorize"))?;
    let entries = fs::read_dir(canonical).map_err(|err| {
        report_file_access_failure("read.directory");
        err.to_string()
    })?;
    entries
        .map(|entry| {
            let entry = entry.map_err(|err| err.to_string())?;
            let file_type = entry.file_type().map_err(|err| err.to_string())?;
            let file_identity = if include_file_identity && file_type.is_file() {
                let path = entry.path();
                if is_markdown_file_path(&path) {
                    directory_entry_file_identity(&path)
                } else {
                    None
                }
            } else {
                None
            };
            Ok(DirectoryEntry {
                name: entry.file_name().to_string_lossy().to_string(),
                is_directory: file_type.is_dir(),
                is_file: file_type.is_file(),
                file_identity,
            })
        })
        .collect()
}

#[tauri::command]
fn reveal_file_in_folder(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let state = app.state::<FsAccessState>();
    wait_for_file_access_restore_state(state.inner());
    let path =
        ensure_allowed_existing_supported_file(&state, &PathBuf::from(path), FileAction::Reveal)?;

    #[cfg(target_os = "windows")]
    {
        Command::new("explorer.exe")
            .arg("/select,")
            .arg(path)
            .spawn()
            .map(|_| ())
            .map_err(|err| err.to_string())
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
        Err("当前平台暂不支持打开文件位置".into())
    }
}

#[tauri::command]
fn take_pending_open_files(
    app: tauri::AppHandle,
    state: State<'_, PendingOpenFiles>,
) -> Vec<String> {
    let mut pending = state.0.lock().expect("pending open files lock poisoned");
    std::mem::take(&mut *pending)
        .into_iter()
        .filter_map(|path| {
            register_selected_file(&app, PathBuf::from(&path))
                .ok()
                .map(|_| path)
        })
        .collect()
}

#[tauri::command]
fn has_pending_open_files(state: State<'_, PendingOpenFiles>) -> bool {
    let pending = state.0.lock().expect("pending open files lock poisoned");
    !pending.is_empty()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Release 冷启动埋点（未启用 startup-metrics feature 时为空实现）：
    // T0 进程启动时刻；T1 Tauri 初始化开始（Builder 构建前）。
    startup_metrics::mark_process_start();
    startup_metrics::mark("T1_TAURI_SETUP_START");
    let initial_cwd = std::env::current_dir().unwrap_or_default();
    let initial_paths = collect_open_file_paths(std::env::args_os().skip(1), &initial_cwd);
    let pending_open_files = PendingOpenFiles::default();
    enqueue_open_files(&pending_open_files, initial_paths);
    // 前导（cwd/参数解析/待打开文件入队）完成；下一段为 tauri::Builder 构造链。
    startup_metrics::mark("RUN_PROLOGUE_DONE");

    // 以下为纯语法拆分：manage/on_webview_event 的执行顺序与原链式写法完全一致，
    // 保留分段标记（PerfMonitorState 构造现为轻量空状态，System 延迟到首次
    // get_perf_snapshot 才初始化，此段不再有重操作）。
    let mut builder = tauri::Builder::default();
    startup_metrics::mark("BUILDER_DEFAULT_DONE");
    builder = builder
        .manage(FsAccessState::default())
        .manage(workspace_search::WorkspaceSearchState::default())
        .manage(workspace_search::RelinkSearchState::default())
        .manage(app_update::UpdateState::default())
        .manage(ApiOriginState::default())
        .manage(rag_index::RagIndexService::default())
        .manage(pending_open_files);
    startup_metrics::mark("MANAGE_LIGHT_DONE");
    builder = builder
        .manage(perf_monitor::PerfMonitorState::default())
        .on_webview_event(|webview, event| {
            if let tauri::WebviewEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                for path in paths {
                    if let Err(err) = register_selected_file(webview.app_handle(), path.clone()) {
                        eprintln!("failed to authorize dropped file: {err}");
                    }
                }
            }
        });

    // Builder 链（manage/on_webview_event 注册）构建完成；.plugin() 注册本身仅是入队。
    startup_metrics::mark("TAURI_BUILDER_CREATED");

    // 以下标记插件仅在 startup-metrics feature 下交错插入真实插件之间，
    // 不改变现有插件的相对顺序与行为；其 initialize 在 build() 内按注册顺序同步执行。
    #[cfg(feature = "startup-metrics")]
    {
        builder = builder.plugin(startup_metrics::init_marker("PLUGIN_INIT_BEGIN"));
    }

    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            let paths = collect_open_file_paths(
                args.into_iter().skip(1).map(OsString::from),
                Path::new(&cwd),
            );
            if !paths.is_empty() {
                enqueue_open_files(app.state::<PendingOpenFiles>().inner(), paths);
                let _ = app.emit(OPEN_FILES_EVENT, ());
            }
            if let Some(window) = app.get_webview_window("main") {
                if window.is_visible().unwrap_or(false) {
                    reveal_main_window(&window.as_ref().window());
                }
            }
        }));
    }

    #[cfg(feature = "startup-metrics")]
    {
        builder = builder.plugin(startup_metrics::init_marker(
            "PLUGIN_SINGLE_INSTANCE_INITIALIZED",
        ));
    }

    builder = builder.plugin(tauri_plugin_sql::Builder::default().build());
    #[cfg(feature = "startup-metrics")]
    {
        builder = builder.plugin(startup_metrics::init_marker("PLUGIN_SQL_INITIALIZED"));
    }
    builder = builder.plugin(tauri_plugin_fs::init());
    #[cfg(feature = "startup-metrics")]
    {
        builder = builder.plugin(startup_metrics::init_marker("PLUGIN_FS_INITIALIZED"));
    }
    builder = builder.plugin(tauri_plugin_dialog::init());
    #[cfg(feature = "startup-metrics")]
    {
        builder = builder.plugin(startup_metrics::init_marker("PLUGIN_DIALOG_INITIALIZED"));
    }
    builder = builder.plugin(tauri_plugin_shell::init());
    #[cfg(feature = "startup-metrics")]
    {
        builder = builder.plugin(startup_metrics::init_marker("PLUGIN_SHELL_INITIALIZED"));
    }
    builder = builder.plugin(tauri_plugin_notification::init());
    #[cfg(feature = "startup-metrics")]
    {
        builder = builder
            .plugin(startup_metrics::init_marker(
                "PLUGIN_NOTIFICATION_INITIALIZED",
            ))
            .plugin(startup_metrics::hook_observer())
            .on_page_load(|_webview, payload| {
                // 参考点位：事件分发时刻（事件循环内），非精确导航开始时刻。
                if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                    startup_metrics::mark("WEBVIEW_PAGE_LOAD_STARTED");
                }
            });
    }

    #[cfg(desktop)]
    {
        // 主窗口状态记忆：只保存和恢复大小、位置、最大化，不恢复全屏、可见性和装饰，
        // 且只跟踪主窗口。窗口保持隐藏，显示仍由前端在页面就绪后触发。
        builder = builder.plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                )
                .with_filter(|label| label == window_state::MAIN_WINDOW_LABEL)
                .build(),
        );
    }

    #[cfg(desktop)]
    {
        builder = builder.on_window_event(reading_close::before_close);
    }

    builder
        .setup(|app| {
            // setup 回调开始 ≡ T2：Tauri 在事件循环 Ready 事件内先完成 config 窗口
            // （OS 窗口 + WebView2 环境/控制器）创建，再执行本回调。
            startup_metrics::mark("SETUP_CALLBACK_START");
            startup_metrics::mark("T2_WINDOW_CREATED");
            diagnostics::install_panic_hook(app.handle().clone());
            if let Err(err) =
                reading_reminder_notifications::ensure_windows_notification_registration()
            {
                if err != "unsupported_platform" {
                    eprintln!("failed to initialize Windows notifications: {err}");
                }
            }
            // 插件已在窗口就绪阶段恢复状态；此时窗口仍隐藏，把越界的恢复结果约束回显示器工作区。
            if let Some(window) = app.get_webview_window(window_state::MAIN_WINDOW_LABEL) {
                window_state::ensure_main_window_within_work_area(&window);
            }
            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                let result = restore_persisted_file_access(&app_handle);
                app_handle
                    .state::<FsAccessState>()
                    .restore
                    .complete(result.is_ok());
                if let Err(err) = result {
                    eprintln!("failed to restore persisted file access: {err}");
                }
            });

            let fallback_app_handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(MAIN_WINDOW_REVEAL_FALLBACK_TIMEOUT);
                if let Some(window) = fallback_app_handle.get_webview_window("main") {
                    if !window.is_visible().unwrap_or(false) {
                        eprintln!("main window page load timed out; revealing fallback window");
                        reveal_main_window(&window.as_ref().window());
                    }
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            background_library::list_reading_backgrounds,
            background_library::read_reading_background,
            background_library::import_reading_background,
            background_library::delete_reading_background,
            background_library::download_reading_background,
            reading_reminder_notifications::get_windows_notification_status,
            reading_reminder_notifications::show_windows_notification,
            reading_reminder_notifications::schedule_reading_reminder_notification,
            reading_reminder_notifications::list_pending_reading_reminder_notification_ids,
            reading_reminder_notifications::cancel_reading_reminder_notification,
            api_credentials::configure_api_connection,
            authorize_workspace_path,
            authorize_selected_path,
            migrate_legacy_file_access,
            wait_for_file_access_restore,
            prepare_markdown_assets_dir,
            prepare_markdown_image,
            read_text_file_by_path,
            write_text_file_by_path,
            read_binary_file_by_path,
            write_binary_file_by_path,
            create_text_file_by_path,
            path_exists,
            review_document_accessible,
            remove_file_by_path,
            create_dir_by_path,
            rename_text_file_by_path,
            read_dir_by_path,
            workspace_search::search_workspace,
            workspace_search::search_relink_candidates,
            workspace_search::cancel_relink_search,
            workspace_search::cancel_workspace_search,
            workspace_search::read_workspace_search_match,
            reveal_file_in_folder,
            take_pending_open_files,
            has_pending_open_files,
            app_update::get_update_channel,
            app_update::download_app_update,
            app_update::install_app_update,
            app_update::reveal_portable_update,
            api_http::authorize_api_origin,
            api_http::list_authorized_api_origins,
            api_http::revoke_api_origin,
            api_http::external_http_request,
            api_http::external_http_stream,
            api_http::cancel_external_http_request,
            api_http::acknowledge_external_http_stream,
            database_transactions::rag_ingest::probe_rag_document,
            database_transactions::persist_document_transaction,
            database_transactions::persist_pending_embeddings_transaction,
            database_transactions::replace_chat_answer_transaction,
            database_transactions::persist_memory_intake_transaction,
            database_transactions::persist_chat_message_with_memory_intake,
            database_transactions::persist_memory_v2_transaction,
            database_transactions::persist_memory_v3_transaction,
            database_transactions::confirm_memory_candidate_transaction,
            database_transactions::import_backup_transaction,
            database_transactions::remove_knowledge_document_by_path,
            database_transactions::upsert_reading_mark,
            database_transactions::get_reading_mark,
            database_transactions::load_reading_marks,
            database_transactions::load_reading_marks_page,
            database_transactions::delete_reading_mark,
            inspect_reading_relink_candidate,
            inspect_legacy_mark_candidate,
            inspect_workspace_relink_candidate,
            database_transactions::read_relink_snapshot,
            database_transactions::commit_reading_relink,
            database_transactions::commit_reading_relink_batch,
            database_transactions::commit_legacy_mark_migration,
            database_transactions::commit_workspace_relink,
            database_transactions::set_reading_artifact_organization,
            database_transactions::save_reading_artifact_category,
            database_transactions::delete_reading_artifact_category,
            rag_index::get_rag_index_state,
            rag_index::estimate_rag_index_memory,
            rag_index::initialize_rag_index,
            rag_index::cancel_rag_index_initialization,
            rag_index::search_rag_index,
            rag_index::refresh_rag_index_document,
            rag_index::remove_rag_index_document,
            perf_monitor::get_perf_snapshot,
            perf_monitor::get_system_memory_snapshot,
            diagnostics::record_diagnostic_event,
            diagnostics::get_diagnostics_mode,
            diagnostics::set_diagnostics_mode,
            diagnostics::clear_diagnostics,
            diagnostics::open_diagnostics_dir,
            diagnostics::export_diagnostics_zip,
            startup_metrics::record_startup_metrics,
            window_transitions::begin_fullscreen_dwm_transition,
            window_transitions::end_fullscreen_dwm_transition,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                diagnostics::record_exit(app);
            }
        });
}
