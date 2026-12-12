use crate::{
    ensure_allowed_existing_image_file, wait_for_file_access_restore_state, FileAction,
    FsAccessState,
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{
    ipc::{Channel, Response},
    Manager,
};
use tokio::sync::Semaphore;

const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;
const MAX_LOCAL_BACKGROUNDS: usize = 3;
static LIBRARY_LOCK: Mutex<()> = Mutex::new(());
// Admit two bursts of three thumbnails plus the selected image. Only two jobs read at once.
static READ_REQUESTS: Semaphore = Semaphore::const_new(2 * (MAX_LOCAL_BACKGROUNDS + 1));
static READ_WORKERS: Semaphore = Semaphore::const_new(2);

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalBackground {
    id: String,
    label: String,
    extension: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundLibrary {
    downloaded_official_ids: Vec<String>,
    local_backgrounds: Vec<LocalBackground>,
}

fn library_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|err| err.to_string())?
        .join("reading-backgrounds");
    fs::create_dir_all(&dir).map_err(|err| err.to_string())?;
    Ok(dir)
}

fn local_index_path(dir: &Path) -> PathBuf {
    dir.join("local-index.json")
}

fn read_local_index(dir: &Path) -> Result<Vec<LocalBackground>, String> {
    let path = local_index_path(dir);
    if !path.exists() {
        return Ok(Vec::new());
    }
    let items: Vec<LocalBackground> =
        serde_json::from_slice(&fs::read(path).map_err(|err| err.to_string())?)
            .map_err(|err| err.to_string())?;
    Ok(items
        .into_iter()
        .filter(|item| {
            valid_local_id(&item.id)
                && valid_extension(&item.extension)
                && dir
                    .join(format!("{}.{}", item.id, item.extension))
                    .is_file()
                && dir.join(format!("{}-thumb.jpg", item.id)).is_file()
        })
        .take(MAX_LOCAL_BACKGROUNDS)
        .collect())
}

fn write_local_index(dir: &Path, items: &[LocalBackground]) -> Result<(), String> {
    let pending = dir.join("local-index.json.tmp");
    fs::write(
        &pending,
        serde_json::to_vec(items).map_err(|err| err.to_string())?,
    )
    .map_err(|err| err.to_string())?;
    fs::rename(pending, local_index_path(dir)).map_err(|err| err.to_string())
}

fn valid_local_id(id: &str) -> bool {
    id.len() == 36
        && id.chars().enumerate().all(|(i, ch)| {
            if [8, 13, 18, 23].contains(&i) {
                ch == '-'
            } else {
                ch.is_ascii_hexdigit()
            }
        })
}

fn valid_extension(extension: &str) -> bool {
    matches!(extension, "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp")
}

const OFFICIAL_ASSET_REVISION: &str = "main";

fn official_urls(id: &str) -> Option<[String; 2]> {
    let version = match id {
        "snow" => "f33e23c7",
        "sea" => "fb5a9480",
        "stars" => "923d854b",
        _ => return None,
    };
    Some([
        format!("https://cdn.jsdelivr.net/gh/we-used-to-be/Guanmo-open@{OFFICIAL_ASSET_REVISION}/resources/reading-backgrounds/{id}.png?v={version}"),
        format!("https://raw.githubusercontent.com/we-used-to-be/Guanmo-open/refs/heads/main/resources/reading-backgrounds/{id}.png"),
    ])
}

fn official_url(id: &str) -> Option<String> {
    official_urls(id).map(|urls| urls[0].clone())
}

fn official_size(id: &str) -> Option<u64> {
    match id {
        "snow" => Some(1_967_810),
        "sea" => Some(1_851_369),
        "stars" => Some(2_089_812),
        _ => None,
    }
}

#[tauri::command]
pub fn list_reading_backgrounds(app: tauri::AppHandle) -> Result<BackgroundLibrary, String> {
    let _guard = LIBRARY_LOCK
        .lock()
        .map_err(|_| "background library lock failed")?;
    let dir = library_dir(&app)?;
    Ok(BackgroundLibrary {
        downloaded_official_ids: ["snow", "sea", "stars"]
            .into_iter()
            .filter(|id| {
                dir.join(format!("{id}.png"))
                    .metadata()
                    .map(|metadata| Some(metadata.len()) == official_size(id))
                    .unwrap_or(false)
            })
            .map(str::to_string)
            .collect(),
        local_backgrounds: read_local_index(&dir)?,
    })
}

#[tauri::command]
pub async fn read_reading_background(
    app: tauri::AppHandle,
    id: String,
    thumbnail: bool,
) -> Result<Response, String> {
    background_response(move || read_library_image(&library_dir(&app)?, &id, thumbnail)).await
}

async fn background_response(
    read: impl FnOnce() -> Result<Vec<u8>, String> + Send + 'static,
) -> Result<Response, String> {
    let request = READ_REQUESTS
        .try_acquire()
        .map_err(|_| "background read queue full")?;
    let worker = READ_WORKERS
        .acquire()
        .await
        .map_err(|_| "background reader closed")?;
    tauri::async_runtime::spawn_blocking(move || {
        // Dropping the waiter cannot cancel a running filesystem call or free its slot.
        let _permits = (request, worker);
        read().map(Response::new)
    })
    .await
    .map_err(|_| "background read failed")?
}

fn read_library_image(dir: &Path, id: &str, thumbnail: bool) -> Result<Vec<u8>, String> {
    let path = if official_url(id).is_some() && !thumbnail {
        dir.join(format!("{id}.png"))
    } else {
        let item = read_local_index(dir)?
            .into_iter()
            .find(|item| item.id == id)
            .ok_or("background not found")?;
        if thumbnail {
            dir.join(format!("{}-thumb.jpg", item.id))
        } else {
            dir.join(format!("{}.{}", item.id, item.extension))
        }
    };
    let expected = official_size(id);
    if expected.is_some() && path.metadata().map(|metadata| metadata.len()).ok() != expected {
        return Err("official background needs download".into());
    }
    let file = fs::File::open(path).map_err(|err| err.to_string())?;
    let bytes = crate::read_bytes_with_limit(file, MAX_IMAGE_BYTES as u64)?;
    if expected.is_some_and(|size| bytes.len() as u64 != size) {
        return Err("official background needs download".into());
    }
    Ok(bytes)
}

#[tauri::command]
pub fn import_reading_background(
    app: tauri::AppHandle,
    path: String,
    id: String,
    thumbnail: Vec<u8>,
) -> Result<LocalBackground, String> {
    if !valid_local_id(&id) {
        return Err("invalid background id".into());
    }
    if thumbnail.len() > 200_000 || !thumbnail.starts_with(&[0xff, 0xd8, 0xff]) {
        return Err("invalid background thumbnail".into());
    }
    let state = app.state::<FsAccessState>();
    wait_for_file_access_restore_state(state.inner());
    let source =
        ensure_allowed_existing_image_file(&state, &PathBuf::from(path), FileAction::ReadBinary)?;
    let extension = source
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !valid_extension(&extension) {
        return Err("unsupported background format".into());
    }
    let bytes = crate::read_bytes_with_limit(
        fs::File::open(&source).map_err(|err| err.to_string())?,
        MAX_IMAGE_BYTES as u64,
    )?;
    let label = source
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("本地背景")
        .chars()
        .take(48)
        .collect();
    let item = LocalBackground {
        id,
        label,
        extension,
    };
    let _guard = LIBRARY_LOCK
        .lock()
        .map_err(|_| "background library lock failed")?;
    let dir = library_dir(&app)?;
    let mut items = read_local_index(&dir)?;
    if items.len() >= MAX_LOCAL_BACKGROUNDS {
        return Err("最多添加 3 张背景".into());
    }
    if items.iter().any(|existing| existing.id == item.id) {
        return Err("background already exists".into());
    }
    let image_path = dir.join(format!("{}.{}", item.id, item.extension));
    let thumbnail_path = dir.join(format!("{}-thumb.jpg", item.id));
    fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&image_path)
        .and_then(|mut file| file.write_all(&bytes))
        .map_err(|err| err.to_string())?;
    if let Err(err) = fs::write(&thumbnail_path, thumbnail) {
        let _ = fs::remove_file(&image_path);
        return Err(err.to_string());
    }
    items.push(item.clone());
    if let Err(err) = write_local_index(&dir, &items) {
        let _ = fs::remove_file(&image_path);
        let _ = fs::remove_file(&thumbnail_path);
        return Err(err);
    }
    Ok(item)
}

#[tauri::command]
pub fn delete_reading_background(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let _guard = LIBRARY_LOCK
        .lock()
        .map_err(|_| "background library lock failed")?;
    let dir = library_dir(&app)?;
    let mut items = read_local_index(&dir)?;
    let index = items
        .iter()
        .position(|item| item.id == id)
        .ok_or("background not found")?;
    let item = items.remove(index);
    let image = dir.join(format!("{}.{}", item.id, item.extension));
    let thumbnail = dir.join(format!("{}-thumb.jpg", item.id));
    let image_pending = dir.join(format!("{}.delete", item.id));
    let thumbnail_pending = dir.join(format!("{}-thumb.delete", item.id));
    fs::rename(&image, &image_pending).map_err(|err| err.to_string())?;
    if let Err(err) = fs::rename(&thumbnail, &thumbnail_pending) {
        let _ = fs::rename(&image_pending, &image);
        return Err(err.to_string());
    }
    if let Err(err) = write_local_index(&dir, &items) {
        let _ = fs::rename(&image_pending, &image);
        let _ = fs::rename(&thumbnail_pending, &thumbnail);
        return Err(err);
    }
    let _ = fs::remove_file(image_pending);
    let _ = fs::remove_file(thumbnail_pending);
    Ok(())
}

#[tauri::command]
pub async fn download_reading_background(
    app: tauri::AppHandle,
    id: String,
    progress: Channel<u8>,
) -> Result<(), String> {
    let urls = official_urls(&id).ok_or("unknown official background")?;
    let expected_size = official_size(&id).ok_or("unknown official background")?;
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(90))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|err| err.to_string())?;
    let mut response = None;
    let mut last_error = String::from("background download failed");
    for url in urls {
        match client.get(url).send().await {
            Ok(candidate)
                if candidate.status().is_success()
                    && candidate
                        .content_length()
                        .is_some_and(|size| size != expected_size) =>
            {
                last_error = "invalid background size".into();
            }
            Ok(candidate) if candidate.status().is_success() => {
                response = Some(candidate);
                break;
            }
            Ok(candidate) => last_error = format!("HTTP {}", candidate.status()),
            Err(err) => last_error = err.to_string(),
        }
    }
    let response = response.ok_or(last_error)?;
    let total = response.content_length().unwrap_or(expected_size);
    if total != expected_size {
        return Err("invalid background size".into());
    }
    let mut bytes = Vec::with_capacity(total as usize);
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|err| err.to_string())?;
        if bytes.len() + chunk.len() > MAX_IMAGE_BYTES {
            return Err("background exceeds size limit".into());
        }
        bytes.extend_from_slice(&chunk);
        let _ = progress.send(((bytes.len() as u64 * 100) / total).min(99) as u8);
    }
    if bytes.len() as u64 != expected_size || !bytes.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10])
    {
        return Err("invalid background download".into());
    }
    let _guard = LIBRARY_LOCK
        .lock()
        .map_err(|_| "background library lock failed")?;
    let dir = library_dir(&app)?;
    let pending = dir.join(format!("{id}.png.tmp"));
    fs::write(&pending, bytes).map_err(|err| err.to_string())?;
    fs::rename(pending, dir.join(format!("{id}.png"))).map_err(|err| err.to_string())?;
    let _ = progress.send(100);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn background_ids_cannot_escape_the_owned_directory() {
        assert!(valid_local_id("00000000-0000-0000-0000-000000000001"));
        assert!(!valid_local_id("../outside"));
        assert!(!valid_extension("../png"));
        assert!(official_url("../outside").is_none());
    }

    #[test]
    fn library_reads_require_registration_and_enforce_size_limits() {
        let dir = std::env::temp_dir().join(format!(
            "guanmo-background-read-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        let id = "00000000-0000-0000-0000-000000000001";
        let path = dir.join(format!("{id}.png"));
        let thumbnail = [0xff, 0xd8, 0xff];
        fs::write(dir.join(format!("{id}-thumb.jpg")), thumbnail).unwrap();
        fs::write(&path, [0x89]).unwrap();
        assert!(read_library_image(&dir, "../outside", false).is_err());
        assert!(read_library_image(&dir, id, false).is_err());
        assert!(read_library_image(&dir, id, true).is_err());
        let item = LocalBackground {
            id: id.into(),
            label: "匿名".into(),
            extension: "png".into(),
        };
        write_local_index(&dir, &[item]).unwrap();
        assert_eq!(read_library_image(&dir, id, true).unwrap(), thumbnail);
        for size in [1 << 20, 8 << 20, MAX_IMAGE_BYTES] {
            let expected = vec![0xab; size];
            fs::write(&path, &expected).unwrap();
            assert_eq!(read_library_image(&dir, id, false).unwrap(), expected);
        }
        fs::OpenOptions::new()
            .append(true)
            .open(path)
            .unwrap()
            .write_all(&[1])
            .unwrap();
        assert!(read_library_image(&dir, id, false).is_err());

        for (id, size) in [
            ("snow", 1_967_810),
            ("sea", 1_851_369),
            ("stars", 2_089_812),
        ] {
            let path = dir.join(format!("{id}.png"));
            fs::write(&path, [0x89]).unwrap();
            assert!(read_library_image(&dir, id, false).is_err());
            fs::write(&path, vec![0x89; size]).unwrap();
            assert_eq!(read_library_image(&dir, id, false).unwrap().len(), size);
            assert!(read_library_image(&dir, id, true).is_err());
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn raw_reads_queue_a_gallery_and_keep_permits_until_blocking_work_finishes() {
        use tauri::ipc::{InvokeResponseBody, IpcResponse};
        use tokio::sync::oneshot;

        // Hold one slot and cancel the caller of a second, still-blocked read.
        let held = READ_WORKERS.try_acquire().unwrap();
        let (started, ready) = oneshot::channel();
        let (resume, paused) = std::sync::mpsc::channel();
        let caller = tokio::spawn(background_response(move || {
            started.send(()).unwrap();
            paused
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap();
            Ok(vec![0])
        }));
        ready.await.unwrap();
        caller.abort();
        assert!(matches!(caller.await, Err(e) if e.is_cancelled()));
        assert_eq!(READ_WORKERS.available_permits(), 0);

        let mut gallery = Vec::new();
        for n in 0..4 {
            let mut pending = Box::pin(background_response(move || Ok(vec![n, 0, 255])));
            assert!(futures_util::poll!(&mut pending).is_pending());
            gallery.push(pending);
        }
        let queued = READ_REQUESTS.try_acquire_many(3).unwrap();
        assert!(
            matches!(background_response(|| Ok(vec![])).await, Err(e) if e == "background read queue full")
        );
        drop(queued);
        resume.send(()).unwrap();
        drop(held);
        for (n, response) in gallery.into_iter().enumerate() {
            match response.await.unwrap().body().unwrap() {
                InvokeResponseBody::Raw(bytes) => assert_eq!(bytes, [n as u8, 0, 255]),
                InvokeResponseBody::Json(_) => panic!("expected raw IPC bytes"),
            }
        }
        assert!(background_response(|| Err("read failed".into()))
            .await
            .is_err());
        let _all = READ_REQUESTS.acquire_many(8).await.unwrap();
        assert_eq!(READ_WORKERS.available_permits(), 2);
    }

    #[test]
    fn index_can_be_updated_without_losing_existing_backgrounds() {
        let dir = std::env::temp_dir().join(format!(
            "guanmo-background-index-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        let first = LocalBackground {
            id: "00000000-0000-0000-0000-000000000001".into(),
            label: "第一张".into(),
            extension: "png".into(),
        };
        let second = LocalBackground {
            id: "00000000-0000-0000-0000-000000000002".into(),
            label: "第二张".into(),
            extension: "png".into(),
        };
        write_local_index(&dir, std::slice::from_ref(&first)).unwrap();
        write_local_index(&dir, &[first, second]).unwrap();
        let saved: Vec<LocalBackground> =
            serde_json::from_slice(&fs::read(local_index_path(&dir)).unwrap()).unwrap();
        assert_eq!(saved.len(), 2);
        fs::remove_file(local_index_path(&dir)).unwrap();
        fs::remove_dir(&dir).unwrap();
    }
}
