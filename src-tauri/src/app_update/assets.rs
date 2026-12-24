//! Signed release manifest selection and non-destructive portable ZIP delivery.
use serde::Deserialize;
use std::{collections::HashMap, io::Write, path::PathBuf};
#[derive(Deserialize)]
struct Manifest {
    version: String,
    platforms: HashMap<String, Entry>,
}
#[derive(Deserialize)]
struct Entry {
    url: String,
    signature: String,
}
pub(super) fn validate_manifest(
    bytes: &[u8],
    version: &str,
    expected_url: &str,
) -> Result<String, String> {
    let m: Manifest = serde_json::from_slice(bytes).map_err(|_| "更新清单格式无效")?;
    let entry = m
        .platforms
        .get("windows-x86_64")
        .ok_or("没有与本机匹配的更新")?;
    if m.version != version || entry.url != expected_url {
        return Err("更新清单与当前版本或渠道不匹配".into());
    }
    if entry.signature.is_empty() || entry.signature.len() > 8192 {
        return Err("缺少有效的更新签名".into());
    }
    Ok(entry.signature.clone())
}

pub(super) fn save_portable(
    dir: &std::path::Path,
    canonical: &str,
    data: &[u8],
) -> Result<PathBuf, String> {
    // Write only a fully verified ZIP. Never overwrite existing user data.
    let mut tmp = tempfile::NamedTempFile::new_in(dir)
        .map_err(|_| "无法在下载目录创建文件，请检查空间与权限")?;
    tmp.write_all(data)
        .and_then(|()| tmp.as_file().sync_all())
        .map_err(|_| "无法保存更新 ZIP，请检查磁盘空间")?;
    let stem = canonical.strip_suffix(".zip").ok_or("便携包名称无效")?;
    for n in 0..100 {
        let dest = dir.join(if n == 0 {
            canonical.to_owned()
        } else {
            format!("{stem} ({n}).zip")
        });
        match tmp.persist_noclobber(&dest) {
            Ok(_) => return Ok(dest),
            Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => {
                tmp = e.file;
            }
            Err(_) => return Err("无法保存更新 ZIP，请检查下载目录权限".into()),
        }
    }
    Err("下载目录有过多重名 ZIP，请整理后重试".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn manifest_pins_version_target_and_url() {
        let src=br#"{"version":"2.0.0","platforms":{"windows-x86_64":{"url":"https://a/b","signature":"sig"}}}"#;
        assert_eq!(
            validate_manifest(src, "2.0.0", "https://a/b").unwrap(),
            "sig"
        );
        assert!(validate_manifest(src, "2.0.1", "https://a/b").is_err());
        assert!(validate_manifest(src, "2.0.0", "https://a/c").is_err());
        assert!(validate_manifest(b"{}", "2.0.0", "https://a/b").is_err());
    }
    #[test]
    fn portable_does_not_overwrite_an_existing_file() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("test.zip"), b"mine").unwrap();
        let saved = save_portable(d.path(), "test.zip", b"download").unwrap();
        assert_eq!(std::fs::read(saved).unwrap(), b"download");
        assert_eq!(std::fs::read(d.path().join("test.zip")).unwrap(), b"mine");
    }
}
