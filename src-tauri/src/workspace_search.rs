use crate::{
    canonical_dir, ensure_safe_path, is_allowed_workspace_path, is_markdown_file_path,
    read_bytes_with_limit, wait_for_file_access_restore_state, FsAccessState,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, File, Metadata, OpenOptions},
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::Manager;
use tokio_util::sync::CancellationToken;

const MAX_FILE_BYTES: u64 = 1536 * 1024;
const MAX_SCAN_BYTES: u64 = 128 * 1024 * 1024;
const MAX_ENTRIES: usize = 20_000;
const MAX_HITS: usize = 500;
const MAX_QUERY_LENGTH: usize = 200;
const MAX_RELINK_CANDIDATES: usize = 10;
const RELINK_SEARCH_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_DEPTH: usize = 5;
const EXCLUDED: &[&str] = &[
    ".git",
    ".next",
    ".turbo",
    ".vite",
    "build",
    "coverage",
    "dist",
    "node_modules",
    "target",
];

#[derive(Default)]
pub(crate) struct WorkspaceSearchState {
    active: Mutex<Option<(String, CancellationToken)>>,
    scan_lock: tokio::sync::Mutex<()>,
}

#[derive(Default)]
pub(crate) struct RelinkSearchState {
    active: Mutex<HashMap<String, (u64, CancellationToken)>>,
    next_generation: AtomicU64,
}

fn register_relink_search(
    state: &RelinkSearchState,
    request_id: &str,
    token: CancellationToken,
) -> Result<u64, String> {
    let generation = state.next_generation.fetch_add(1, Ordering::Relaxed);
    let mut active = state.active.lock().map_err(|err| err.to_string())?;
    if let Some((_, previous)) = active.insert(request_id.to_owned(), (generation, token)) {
        previous.cancel();
    }
    Ok(generation)
}

fn cancel_relink_search_request(state: &RelinkSearchState, request_id: &str) {
    if let Ok(active) = state.active.lock() {
        if let Some((_, token)) = active.get(request_id) {
            token.cancel();
        }
    }
}

fn finish_relink_search(state: &RelinkSearchState, request_id: &str, generation: u64) {
    if let Ok(mut active) = state.active.lock() {
        if active
            .get(request_id)
            .is_some_and(|(active_generation, _)| *active_generation == generation)
        {
            active.remove(request_id);
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Match {
    line: usize,
    column: usize,
    before: String,
    matched: String,
    after: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FileMatches {
    relative_path: String,
    version: String,
    matches: Vec<Match>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SearchResult {
    files: Vec<FileMatches>,
    too_large: usize,
    unreadable: usize,
    invalid_utf8: usize,
    scan_limited: bool,
    results_limited: bool,
    timed_out: bool,
}

#[derive(Serialize)]
pub(crate) struct MatchFile {
    path: String,
    content: String,
    version: String,
}

pub(crate) fn is_link(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    metadata.file_type().is_symlink()
}

pub(crate) fn authorized_root(state: &FsAccessState, root: &Path) -> Result<PathBuf, String> {
    wait_for_file_access_restore_state(state);
    let root = canonical_dir(root)?;
    let workspaces = state.workspaces.lock().map_err(|err| err.to_string())?;
    if workspaces.contains(&root) {
        Ok(root)
    } else {
        Err("工作区未授权".into())
    }
}

fn check_candidate(state: &FsAccessState, root: &Path, path: &Path) -> Result<(), String> {
    let relative = path.strip_prefix(root).map_err(|err| err.to_string())?;
    let mut current = root.to_owned();
    for component in relative.components() {
        let Component::Normal(name) = component else {
            return Err("无效的工作区路径".into());
        };
        current.push(name);
        if is_link(&fs::symlink_metadata(&current).map_err(|err| err.to_string())?) {
            return Err("工作区搜索跳过链接".into());
        }
    }
    if path.canonicalize().map_err(|err| err.to_string())? != path
        || !is_allowed_workspace_path(state, path)?
    {
        return Err("文件不在已授权的工作区内".into());
    }
    Ok(())
}

#[cfg(windows)]
fn verify_open_file(file: &File, path: &Path) -> Result<(), String> {
    use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::GetFinalPathNameByHandleW;

    let handle = file.as_raw_handle();
    // Compare against the opened handle so a path replacement after enumeration
    // cannot redirect the actual read outside the selected workspace.
    let mut buffer = [0u16; 512];
    let mut length =
        unsafe { GetFinalPathNameByHandleW(handle, buffer.as_mut_ptr(), buffer.len() as u32, 0) };
    let resolved = if length as usize >= buffer.len() {
        let mut long_path = vec![0u16; length as usize + 1];
        length = unsafe {
            GetFinalPathNameByHandleW(handle, long_path.as_mut_ptr(), long_path.len() as u32, 0)
        };
        if length == 0 || length as usize >= long_path.len() {
            return Err("无法校验已打开的文件".into());
        }
        std::ffi::OsString::from_wide(&long_path[..length as usize])
    } else {
        if length == 0 {
            return Err("无法校验已打开的文件".into());
        }
        std::ffi::OsString::from_wide(&buffer[..length as usize])
    };
    if Path::new(&resolved) != path {
        return Err("文件路径已变化".into());
    }
    Ok(())
}

fn open_candidate(state: &FsAccessState, root: &Path, path: &Path) -> Result<(File, u64), String> {
    if !is_markdown_file_path(path) || !path.starts_with(root) {
        return Err("只支持 Markdown 文件".into());
    }
    #[cfg(not(windows))]
    check_candidate(state, root, path)?;
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path).map_err(|err| err.to_string())?;
    let metadata = file.metadata().map_err(|err| err.to_string())?;
    if !metadata.is_file() || is_link(&metadata) {
        return Err("目标不是 Markdown 文件".into());
    }
    #[cfg(windows)]
    verify_open_file(&file, path)?;
    if !is_allowed_workspace_path(state, path)? {
        return Err("文件不在已授权的工作区内".into());
    }
    Ok((file, metadata.len()))
}

fn version(content: &str) -> String {
    format!("{:x}", Sha256::digest(content.as_bytes()))
}

fn matches_in_file(
    content: &str,
    needle: &str,
    limit: usize,
    token: &CancellationToken,
) -> Vec<Match> {
    let lowered = content.to_ascii_lowercase();
    if !lowered.contains(needle) {
        return Vec::new();
    }
    let mut matches = Vec::new();
    let mut line_number = 0;
    let mut previous_cr = false;
    for (line, folded) in content
        .split_inclusive(['\r', '\n'])
        .zip(lowered.split_inclusive(['\r', '\n']))
    {
        if token.is_cancelled() {
            break;
        }
        if previous_cr && line == "\n" {
            previous_cr = false;
            continue;
        }
        line_number += 1;
        previous_cr = line.ends_with('\r');
        let line = line.trim_end_matches(['\r', '\n']);
        let folded = folded.trim_end_matches(['\r', '\n']);
        let mut previous = 0;
        let mut column = 0;
        for (from, _) in folded.match_indices(needle) {
            let to = from + needle.len();
            column += line[previous..from].encode_utf16().count();
            previous = from;
            let start = line[..from]
                .char_indices()
                .rev()
                .nth(63)
                .map_or(0, |(i, _)| i);
            let end = line[to..]
                .char_indices()
                .nth(64)
                .map_or(line.len(), |(i, _)| to + i);
            matches.push(Match {
                line: line_number,
                column,
                before: line[start..from].to_owned(),
                matched: line[from..to].to_owned(),
                after: line[to..end].to_owned(),
            });
            if matches.len() == limit {
                return matches;
            }
        }
    }
    matches
}

struct Scan<'a> {
    state: &'a FsAccessState,
    root: &'a Path,
    token: &'a CancellationToken,
    needle: &'a str,
    expected_hash: Option<&'a str>,
    result: SearchResult,
    entries: usize,
    entries_limited: bool,
    bytes: u64,
    hits: usize,
}

impl Scan<'_> {
    fn run(mut self) -> SearchResult {
        self.directory(self.root, 0);
        self.result.scan_limited |= self.entries_limited;
        self.result
            .files
            .sort_by(|left, right| left.relative_path.cmp(&right.relative_path));
        self.result
    }

    fn stopped(&self) -> bool {
        self.token.is_cancelled() || self.result.scan_limited || self.result.results_limited
    }

    fn directory(&mut self, path: &Path, depth: usize) {
        if self.stopped() {
            return;
        }
        let Ok(entries) = check_candidate(self.state, self.root, path)
            .and_then(|_| fs::read_dir(path).map_err(|err| err.to_string()))
        else {
            self.result.unreadable += 1;
            return;
        };
        let mut paths = Vec::new();
        for entry in entries {
            if self.token.is_cancelled() {
                return;
            }
            if self.entries == MAX_ENTRIES {
                self.entries_limited = true;
                break;
            }
            self.entries += 1;
            match entry {
                Ok(entry) => paths.push(entry),
                Err(_) => self.result.unreadable += 1,
            }
        }
        paths.sort_by_cached_key(|entry| {
            let name = entry.file_name();
            (name.to_string_lossy().to_ascii_lowercase(), name)
        });
        for entry in paths {
            if self.stopped() {
                break;
            }
            let path = entry.path();
            match entry.metadata() {
                Ok(metadata) if is_link(&metadata) => {}
                Ok(metadata) if metadata.is_dir() && depth < MAX_DEPTH => {
                    let name = entry.file_name();
                    if !EXCLUDED
                        .iter()
                        .any(|dir| name.to_string_lossy().eq_ignore_ascii_case(dir))
                    {
                        self.directory(&path, depth + 1);
                    }
                }
                Ok(metadata) if metadata.is_file() && is_markdown_file_path(&path) => {
                    self.file(&path);
                }
                Err(_) => self.result.unreadable += 1,
                _ => {}
            }
        }
    }

    fn file(&mut self, path: &Path) {
        let Ok((file, size)) = open_candidate(self.state, self.root, path) else {
            self.result.unreadable += 1;
            return;
        };
        if size > MAX_FILE_BYTES {
            self.result.too_large += 1;
            return;
        }
        let remaining = MAX_SCAN_BYTES - self.bytes;
        if size > remaining {
            self.result.scan_limited = true;
            return;
        }
        let bytes = match read_bytes_with_limit(file, remaining.min(MAX_FILE_BYTES)) {
            Ok(bytes) => bytes,
            Err(error) if error.starts_with(crate::FILE_TOO_LARGE_PREFIX) => {
                if remaining < MAX_FILE_BYTES {
                    self.result.scan_limited = true;
                } else {
                    self.result.too_large += 1;
                }
                return;
            }
            Err(_) => {
                self.result.unreadable += 1;
                return;
            }
        };
        self.bytes += bytes.len() as u64;
        let Ok(content) = String::from_utf8(bytes) else {
            self.result.invalid_utf8 += 1;
            return;
        };
        if let Some(expected_hash) = self.expected_hash {
            let file_hash = version(&content);
            if file_hash.eq_ignore_ascii_case(expected_hash) {
                self.result.files.push(FileMatches {
                    relative_path: path
                        .strip_prefix(self.root)
                        .unwrap()
                        .to_string_lossy()
                        .replace('\\', "/"),
                    version: file_hash,
                    matches: Vec::new(),
                });
                if self.result.files.len() > MAX_RELINK_CANDIDATES {
                    self.result.files.truncate(MAX_RELINK_CANDIDATES);
                    self.result.results_limited = true;
                }
            }
            return;
        }
        let remaining_hits = MAX_HITS - self.hits;
        let mut matches = matches_in_file(&content, self.needle, remaining_hits + 1, self.token);
        if matches.len() > remaining_hits {
            self.result.results_limited = true;
            matches.truncate(remaining_hits);
        }
        if !matches.is_empty() {
            self.hits += matches.len();
            self.result.files.push(FileMatches {
                relative_path: path
                    .strip_prefix(self.root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/"),
                version: version(&content),
                matches,
            });
        }
    }
}

#[tauri::command]
pub(crate) async fn search_workspace(
    app: tauri::AppHandle,
    root_path: String,
    query: String,
    request_id: String,
) -> Result<SearchResult, String> {
    let query = query.trim();
    if query.is_empty() || query.chars().count() > MAX_QUERY_LENGTH || query.contains(['\r', '\n'])
    {
        return Err("请输入 1 到 200 个字符的单行关键词".into());
    }
    if request_id.is_empty() || request_id.len() > 64 {
        return Err("无效的搜索请求".into());
    }
    let state = app.state::<WorkspaceSearchState>();
    let token = CancellationToken::new();
    {
        let mut active = state.active.lock().map_err(|err| err.to_string())?;
        if let Some((_, previous)) = active.replace((request_id.clone(), token.clone())) {
            previous.cancel();
        }
    }
    let needle = query.to_ascii_lowercase();
    let worker_token = token.clone();
    let worker_app = app.clone();
    let result = tokio::select! {
        _ = token.cancelled() => Ok(SearchResult::default()),
        lock = state.scan_lock.lock() => {
            let result = tauri::async_runtime::spawn_blocking(move || {
                let access = worker_app.state::<FsAccessState>();
                let root = authorized_root(&access, Path::new(&root_path))?;
                let scan = Scan {
                    state: &access, root: &root, token: &worker_token, needle: &needle,
                    result: SearchResult::default(), entries: 0, entries_limited: false, bytes: 0, hits: 0,
                    expected_hash: None,
                };
                Ok(scan.run())
            }).await;
            drop(lock);
            result.map_err(|err| err.to_string()).and_then(|result| result)
        }
    };
    let mut active = state.active.lock().map_err(|err| err.to_string())?;
    if active.as_ref().is_some_and(|(id, _)| id == &request_id) {
        active.take();
    }
    result
}

#[tauri::command]
pub(crate) fn cancel_workspace_search(app: tauri::AppHandle, request_id: String) {
    let state = app.state::<WorkspaceSearchState>();
    if let Ok(active) = state.active.lock() {
        if let Some((_, token)) = active.as_ref().filter(|(id, _)| id == &request_id) {
            token.cancel();
        }
    };
}

#[tauri::command]
pub(crate) async fn search_relink_candidates(
    app: tauri::AppHandle,
    root_path: String,
    content_hash: String,
    request_id: String,
) -> Result<SearchResult, String> {
    if content_hash.len() != 64
        || !content_hash.bytes().all(|byte| byte.is_ascii_hexdigit())
        || request_id.is_empty()
        || request_id.len() > 64
    {
        return Err("候选搜索条件无效".into());
    }
    let state = app.state::<RelinkSearchState>();
    let token = CancellationToken::new();
    let generation = register_relink_search(&state, &request_id, token.clone())?;
    let worker_token = token.clone();
    let worker_app = app.clone();
    let shared = app.state::<WorkspaceSearchState>();
    let deadline = tokio::time::sleep(RELINK_SEARCH_TIMEOUT);
    tokio::pin!(deadline);
    let result = tokio::select! {
        _ = token.cancelled() => Ok(SearchResult::default()),
        _ = &mut deadline => Ok(SearchResult { timed_out: true, ..SearchResult::default() }),
        lock = shared.scan_lock.lock() => {
            let mut task = tauri::async_runtime::spawn_blocking(move || {
                let access = worker_app.state::<FsAccessState>();
                let root = authorized_root(&access, Path::new(&root_path))?;
                let scan = Scan {
                    state: &access,
                    root: &root,
                    token: &worker_token,
                    needle: "",
                    expected_hash: Some(&content_hash),
                    result: SearchResult::default(),
                    entries: 0,
                    entries_limited: false,
                    bytes: 0,
                    hits: 0,
                };
                Ok(scan.run())
            });
            let result = tokio::select! {
                result = &mut task => result.map_err(|err| err.to_string()).and_then(|result| result),
                _ = &mut deadline => {
                    token.cancel();
                    let _ = task.await;
                    Ok(SearchResult { timed_out: true, ..SearchResult::default() })
                },
                _ = token.cancelled() => {
                    let _ = task.await;
                    Ok(SearchResult::default())
                },
            };
            drop(lock);
            result
        }
    };
    finish_relink_search(&state, &request_id, generation);
    result
}

#[tauri::command]
pub(crate) fn cancel_relink_search(app: tauri::AppHandle, request_id: String) {
    let state = app.state::<RelinkSearchState>();
    cancel_relink_search_request(&state, &request_id);
}

#[tauri::command]
pub(crate) async fn read_workspace_search_match(
    app: tauri::AppHandle,
    root_path: String,
    relative_path: String,
) -> Result<MatchFile, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<FsAccessState>();
        let root = authorized_root(&state, Path::new(&root_path))?;
        let relative = Path::new(&relative_path);
        let segments: Vec<_> = relative.components().collect();
        if segments.is_empty()
            || segments.len() > MAX_DEPTH + 1
            || segments
                .iter()
                .any(|segment| !matches!(segment, Component::Normal(_)))
            || segments[..segments.len() - 1].iter().any(|segment| {
                EXCLUDED.iter().any(|dir| {
                    segment
                        .as_os_str()
                        .to_string_lossy()
                        .eq_ignore_ascii_case(dir)
                })
            })
        {
            return Err("无效的搜索结果路径".into());
        }
        let path = root.join(relative);
        ensure_safe_path(&path)?;
        check_candidate(&state, &root, &path)?;
        let (file, size) = open_candidate(&state, &root, &path)?;
        if size > MAX_FILE_BYTES {
            return Err("文件超过 1.5 MiB".into());
        }
        let bytes = read_bytes_with_limit(file, MAX_FILE_BYTES)?;
        let content = String::from_utf8(bytes).map_err(|err| err.to_string())?;
        Ok(MatchFile {
            path: path.to_string_lossy().into_owned(),
            version: version(&content),
            content,
        })
    })
    .await
    .map_err(|err| err.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn matches_literal_text_with_editor_columns() {
        let token = CancellationToken::new();
        let hits = matches_in_file("标题\r\n😀中文。中文\rCODE (x)", "中文", 10, &token);
        assert_eq!(hits.len(), 2);
        assert_eq!((hits[0].line, hits[0].column), (2, 2));
        assert_eq!((hits[1].line, hits[1].column), (2, 5));
        let hits = matches_in_file("标题\r\n😀中文。中文\rCODE (x)", "code (x)", 10, &token);
        assert_eq!((hits[0].line, hits[0].column), (3, 0));
        assert_eq!(hits[0].matched, "CODE (x)");
        token.cancel();
        assert!(matches_in_file("中文", "中", 10, &token).is_empty());
    }

    #[test]
    fn scopes_scan_and_enforces_file_limits() {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base =
            std::env::temp_dir().join(format!("guanmo-search-{}-{suffix}", std::process::id()));
        let root = base.join("root");
        let sibling = base.join("root-other");
        fs::create_dir_all(root.join("node_modules")).unwrap();
        fs::create_dir_all(&sibling).unwrap();
        let ordinary = root.join("a.MD");
        let malformed = root.join("bad.md");
        let large = root.join("large.md");
        let exact = root.join("exact.md");
        let ignored = root.join("node_modules").join("ignored.md");
        let outside = sibling.join("outside.md");
        fs::write(&ordinary, "中文").unwrap();
        fs::write(&malformed, [0xff]).unwrap();
        File::create(&large)
            .unwrap()
            .set_len(MAX_FILE_BYTES + 1)
            .unwrap();
        let mut at_limit = vec![b' '; MAX_FILE_BYTES as usize];
        at_limit[..6].copy_from_slice("中文".as_bytes());
        fs::write(&exact, at_limit).unwrap();
        fs::write(&ignored, "中文").unwrap();
        fs::write(&outside, "中文").unwrap();
        let state = FsAccessState::default();
        let root = root.canonicalize().unwrap();
        let sibling = sibling.canonicalize().unwrap();
        state
            .workspaces
            .lock()
            .unwrap()
            .extend([root.clone(), sibling.clone()]);
        assert!(open_candidate(&state, &root, &sibling.join("outside.md")).is_err());
        assert!(open_candidate(
            &state,
            &root,
            &root.join("..").join("root-other").join("outside.md")
        )
        .is_err());
        let mut scan = Scan {
            state: &state,
            root: &root,
            token: &CancellationToken::new(),
            needle: "中",
            result: SearchResult::default(),
            entries: 0,
            entries_limited: false,
            bytes: 0,
            hits: 0,
            expected_hash: None,
        };
        scan.directory(&root, 0);
        assert_eq!(
            scan.result
                .files
                .iter()
                .map(|file| file.relative_path.as_str())
                .collect::<Vec<_>>(),
            ["a.MD", "exact.md"]
        );
        assert_eq!(
            (
                scan.result.too_large,
                scan.result.invalid_utf8,
                scan.result.unreadable
            ),
            (1, 1, 0)
        );
        // Spend the last two entry slots on a directory with three valid hits.
        // Enumeration order is filesystem-dependent, so each entry must match.
        for file in [&ordinary, &malformed, &large, &exact, &ignored] {
            fs::remove_file(file).unwrap();
        }
        fs::remove_dir(root.join("node_modules")).unwrap();
        let capped_files = [
            root.join("one.md"),
            root.join("two.md"),
            root.join("three.md"),
        ];
        for file in &capped_files {
            fs::write(file, "中文").unwrap();
        }
        let capped = Scan {
            entries: MAX_ENTRIES - 2,
            result: SearchResult::default(),
            bytes: 0,
            hits: 0,
            ..scan
        };
        let result = capped.run();
        assert!(result.scan_limited);
        assert_eq!(result.files.len(), 2);
        for file in capped_files.into_iter().chain([outside]) {
            fs::remove_file(file).unwrap();
        }
        fs::remove_dir(root).unwrap();
        fs::remove_dir(sibling).unwrap();
        fs::remove_dir(base).unwrap();
    }

    #[test]
    fn relink_hash_search_finds_unchanged_moves_and_excludes_changed_paths() {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base = std::env::temp_dir().join(format!(
            "guanmo-relink-search-{}-{suffix}",
            std::process::id()
        ));
        let root = base.join("authorized-root");
        let outside = base.join("outside-root");
        fs::create_dir_all(root.join("new-parent/nested")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let original = "# 标题\n**唯一**的原文引用\n正文保持不变\n";

        // Single-file rename and parent-directory rename both preserve the exact file hash.
        fs::write(root.join("renamed.md"), original).unwrap();
        fs::write(root.join("new-parent/nested/moved.md"), original).unwrap();
        // A byte-identical copy is intentionally surfaced as a second candidate.
        fs::write(root.join("same-content-copy.md"), original).unwrap();
        // Path reuse with changed content and same-name/different-content are rejected.
        fs::write(root.join("old-name.md"), "旧路径已被新文件复用\n").unwrap();
        // This file is outside the selected root and must not be enumerated.
        fs::write(outside.join("moved-outside.md"), original).unwrap();

        let mut sample_bytes = original.len() * 3 + "旧路径已被新文件复用\n".len();
        for index in 0..256 {
            let filler = format!("# 匿名样本 {index}\n{}\n", "无关正文 ".repeat(256));
            sample_bytes += filler.len();
            fs::write(root.join(format!("filler-{index:03}.md")), filler).unwrap();
        }

        let state = FsAccessState::default();
        let root = root.canonicalize().unwrap();
        state.workspaces.lock().unwrap().insert(root.clone());
        let expected_hash = version(original);
        let mut elapsed = Vec::new();
        let mut quote_elapsed = Vec::new();
        let mut result = SearchResult::default();
        for _ in 0..5 {
            let started = std::time::Instant::now();
            result = Scan {
                state: &state,
                root: &root,
                token: &CancellationToken::new(),
                needle: "",
                expected_hash: Some(&expected_hash),
                result: SearchResult::default(),
                entries: 0,
                entries_limited: false,
                bytes: 0,
                hits: 0,
            }
            .run();
            elapsed.push(started.elapsed().as_millis());

            let started = std::time::Instant::now();
            let mut quote_result = Scan {
                state: &state,
                root: &root,
                token: &CancellationToken::new(),
                needle: "唯一的原文引用",
                expected_hash: None,
                result: SearchResult::default(),
                entries: 0,
                entries_limited: false,
                bytes: 0,
                hits: 0,
            }
            .run();
            quote_result
                .files
                .retain(|file| file.version.eq_ignore_ascii_case(&expected_hash));
            assert!(quote_result.files.is_empty());
            quote_elapsed.push(started.elapsed().as_millis());
        }
        elapsed.sort_unstable();
        quote_elapsed.sort_unstable();
        assert_eq!(
            result
                .files
                .iter()
                .map(|file| file.relative_path.as_str())
                .collect::<Vec<_>>(),
            [
                "new-parent/nested/moved.md",
                "renamed.md",
                "same-content-copy.md"
            ]
        );
        assert!(result
            .files
            .iter()
            .all(|file| file.version == expected_hash));
        assert_eq!(result.files[0].matches.len(), 0);
        eprintln!(
            "匿名重关联样本：260 个 Markdown 文件、{:.2} MiB；旧引文+SHA-256 搜索中位数 {} ms（0 个候选），完整 SHA-256 搜索中位数 {} ms（3 个候选，含同内容副本歧义）；各 5 次 Rust 测试构建。",
            sample_bytes as f64 / (1024.0 * 1024.0),
            quote_elapsed[2],
            elapsed[2],
        );

        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn relink_hash_search_caps_candidates_and_marks_truncation() {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base = std::env::temp_dir().join(format!(
            "guanmo-relink-search-cap-{}-{suffix}",
            std::process::id()
        ));
        fs::create_dir_all(&base).unwrap();
        let content = "相同匿名内容";
        for index in 0..=MAX_RELINK_CANDIDATES {
            fs::write(base.join(format!("copy-{index:02}.md")), content).unwrap();
        }
        let state = FsAccessState::default();
        let root = base.canonicalize().unwrap();
        state.workspaces.lock().unwrap().insert(root.clone());
        let result = Scan {
            state: &state,
            root: &root,
            token: &CancellationToken::new(),
            needle: "",
            expected_hash: Some(&version(content)),
            result: SearchResult::default(),
            entries: 0,
            entries_limited: false,
            bytes: 0,
            hits: 0,
        }
        .run();
        assert_eq!(result.files.len(), MAX_RELINK_CANDIDATES);
        assert!(result.results_limited);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn relink_search_cancellation_is_per_request_and_stale_finish_is_ignored() {
        let state = RelinkSearchState::default();
        let first = CancellationToken::new();
        let second = CancellationToken::new();
        let first_generation = register_relink_search(&state, "first", first.clone()).unwrap();
        let second_generation = register_relink_search(&state, "second", second.clone()).unwrap();

        cancel_relink_search_request(&state, "first");
        assert!(first.is_cancelled());
        assert!(!second.is_cancelled());
        finish_relink_search(&state, "first", first_generation);
        assert!(state.active.lock().unwrap().contains_key("second"));

        let replacement = CancellationToken::new();
        let replacement_generation =
            register_relink_search(&state, "second", replacement.clone()).unwrap();
        assert!(second.is_cancelled());
        assert!(!replacement.is_cancelled());
        finish_relink_search(&state, "second", second_generation);
        assert!(state.active.lock().unwrap().contains_key("second"));
        finish_relink_search(&state, "second", replacement_generation);
        assert!(!state.active.lock().unwrap().contains_key("second"));
    }
}
