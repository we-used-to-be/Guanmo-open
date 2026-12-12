//! Read-only desktop ingest probe. Never open the input file or accept a database URL.
use super::database_path;
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{sqlite::SqliteConnectOptions, Connection, Row, SqliteConnection};
use std::{
    path::Path,
    time::{Duration, Instant},
};
use tauri::AppHandle;
use tokio::sync::Semaphore;

const PATH_BYTES: usize = 128 * 1024;
const FIELD_BYTES: usize = 4096;
const DB_ERROR: &str = "rag_probe_database_unavailable";
static PROBE: Semaphore = Semaphore::const_new(1);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProbeRequest {
    file_path: String,
    normalized_path: String,
    title: String,
    content_hash: String,
    embedding_model: Option<String>,
    preprocess_version: String,
}

#[derive(Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Counts {
    total_chunks: i64,
    embedded_chunks: i64,
    compatible_chunks: i64,
}

#[derive(Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    unchanged: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    document_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    revision: Option<String>,
    counts: Counts,
}

// Match pathIdentity.ts (including ECMAScript trim), not rag_index.rs or SQLite NOCASE.
// UNC prefixes collapse to a single slash here. Do not canonicalize dot segments or NFC.
fn identity(path: &str) -> String {
    let mut value = path
        .trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
        .replace('\\', "/")
        .to_lowercase();
    if value.starts_with("//?/unc/") {
        value.replace_range(..8, "//");
    } else if value.starts_with("//?/") {
        value.drain(..4);
    }
    let mut slash = false;
    value.retain(|c| {
        let keep = c != '/' || !slash;
        slash = c == '/';
        keep
    });
    value
}

impl ProbeRequest {
    fn validate(&self) -> Result<(), &'static str> {
        if self.file_path.len() > PATH_BYTES
            || self.file_path.contains('\0')
            || self.normalized_path.is_empty()
            || self.normalized_path.len() > PATH_BYTES
            || identity(&self.file_path) != self.normalized_path
            || self.title.len() > PATH_BYTES
            || self.content_hash.len() != 64
            || !self
                .content_hash
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            || self
                .embedding_model
                .as_ref()
                .is_some_and(|m| m.is_empty() || m.len() > FIELD_BYTES)
            || self.preprocess_version.is_empty()
            || self.preprocess_version.len() > FIELD_BYTES
        {
            return Err("rag_probe_invalid_request");
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn probe_rag_document(
    app: AppHandle,
    request: ProbeRequest,
) -> Result<ProbeResult, &'static str> {
    request.validate()?;
    let _permit = PROBE.try_acquire().map_err(|_| "rag_probe_busy")?;
    probe_file(&database_path(&app).map_err(|_| DB_ERROR)?, &request).await
}

async fn probe_file(path: &Path, request: &ProbeRequest) -> Result<ProbeResult, &'static str> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .create_if_missing(false)
        .row_buffer_size(2)
        .busy_timeout(Duration::from_secs(1));
    let mut db = SqliteConnection::connect_with(&options)
        .await
        .map_err(|_| DB_ERROR)?;
    let start = Instant::now();
    db.lock_handle()
        .await
        .map_err(|_| DB_ERROR)?
        .set_progress_handler(4096, move || start.elapsed() < Duration::from_secs(5));
    let result = probe(&mut db, request).await;
    db.close().await.map_err(|_| DB_ERROR)?;
    result
}

async fn probe(
    db: &mut SqliteConnection,
    request: &ProbeRequest,
) -> Result<ProbeResult, &'static str> {
    // Metadata and counts must observe the same snapshot, even on a concurrent rename.
    let mut tx = db.begin().await.map_err(|_| DB_ERROR)?;
    let mut candidate = None;
    {
        // Raw UNIQUE does not rule out a second normalized alias, even on an exact hit.
        let mut rows = sqlx::query(
            "SELECT rowid, CASE WHEN length(CAST(file_path AS BLOB)) <= ? THEN file_path END
             FROM documents",
        )
        .bind(PATH_BYTES as i64)
        .fetch(&mut *tx);
        while let Some(row) = rows.try_next().await.map_err(|_| DB_ERROR)? {
            let path: &str = row.try_get(1).map_err(|_| DB_ERROR)?;
            if path.is_empty() || path.contains('\0') {
                return Err("rag_probe_invalid_path");
            }
            if path == request.file_path || identity(path) == request.normalized_path {
                if candidate.is_some() {
                    return Err("rag_probe_ambiguous_path");
                }
                candidate = Some((
                    row.try_get::<i64, _>(0).map_err(|_| DB_ERROR)?,
                    path.to_owned(),
                ));
            }
        }
    }
    let Some((rowid, path)) = candidate else {
        tx.commit().await.map_err(|_| DB_ERROR)?;
        return Ok(ProbeResult::default());
    };
    // No document content, chunk text or embedding payload crosses this projection.
    let metadata = sqlx::query(
        "SELECT id, title, content_hash, last_modified, created_at FROM documents
         WHERE rowid = ? AND length(CAST(id AS BLOB)) BETWEEN 1 AND ?
           AND length(CAST(title AS BLOB)) <= ?
           AND (content_hash IS NULL OR length(CAST(content_hash AS BLOB)) <= ?)",
    )
    .bind(rowid)
    .bind(FIELD_BYTES as i64)
    .bind(PATH_BYTES as i64)
    .bind(FIELD_BYTES as i64)
    .fetch_one(&mut *tx)
    .await
    .map_err(|_| DB_ERROR)?;
    let id: String = metadata.try_get(0).map_err(|_| DB_ERROR)?;
    let title: &str = metadata.try_get(1).map_err(|_| DB_ERROR)?;
    let hash: Option<&str> = metadata.try_get(2).map_err(|_| DB_ERROR)?;
    let modified: i64 = metadata.try_get(3).map_err(|_| DB_ERROR)?;
    let created: i64 = metadata.try_get(4).map_err(|_| DB_ERROR)?;
    // Keep loadDocumentIndexMetadata's null-model and zero-chunk semantics.
    let (total_chunks, embedded_chunks, compatible_chunks): (i64, i64, i64) = sqlx::query_as(
        "SELECT COUNT(c.id), COUNT(e.chunk_id),
          COALESCE(SUM(CASE WHEN ?2 IS NULL THEN 1
            WHEN e.embedding_model = ?2 AND e.preprocess_version = ?3
              AND e.input_hash IS NOT NULL AND e.input_hash <> '' THEN 1 ELSE 0 END), 0)
         FROM chunks c LEFT JOIN embeddings e ON e.chunk_id = c.id WHERE c.document_id = ?1",
    )
    .bind(&id)
    .bind(&request.embedding_model)
    .bind(&request.preprocess_version)
    .fetch_one(&mut *tx)
    .await
    .map_err(|_| DB_ERROR)?;
    tx.commit().await.map_err(|_| DB_ERROR)?;
    let counts = Counts {
        total_chunks,
        embedded_chunks,
        compatible_chunks,
    };
    // Only a metadata revision. Apply must still validate the actual old chunks and vectors
    // under its write transaction: equal counts do not imply identical payloads.
    let snapshot = serde_json::to_vec(&(&id, path, title, hash, modified, created, &counts))
        .map_err(|_| DB_ERROR)?;
    Ok(ProbeResult {
        unchanged: hash == Some(request.content_hash.as_str())
            && title == request.title
            && (request.embedding_model.is_none() || compatible_chunks == total_chunks),
        document_id: Some(id),
        revision: Some(format!("{:x}", Sha256::digest(snapshot))),
        counts,
    })
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_pool;
    use super::*;

    fn request() -> ProbeRequest {
        ProbeRequest {
            file_path: "X:/fixture/sample.md".into(),
            normalized_path: "x:/fixture/sample.md".into(),
            title: "sample.md".into(),
            content_hash: format!("{:x}", Sha256::digest("测试\r\n🧪")),
            embedding_model: Some("fixture-a".into()),
            preprocess_version: "markdown-structured-v3".into(),
        }
    }

    async fn insert(db: &mut SqliteConnection, req: &ProbeRequest) {
        sqlx::query(
            "INSERT INTO documents VALUES ('fixture-20261212', ?, ?, ?, ?, 1799999999500, 1)",
        )
        .bind(&req.file_path)
        .bind(&req.title)
        .bind("测试\r\n🧪")
        .bind(&req.content_hash)
        .execute(db)
        .await
        .unwrap();
    }

    #[test]
    fn path_identity_and_input_boundaries() {
        for (raw, key) in [
            (
                " \u{feff}\\\\?\\UNC\\Server\\Share\\\\a.md ",
                "/server/share/a.md",
            ),
            ("//SERVER///Share/a.md", "/server/share/a.md"),
            ("\\\\?\\C:\\A\\\\B.md", "c:/a/b.md"),
            ("É/İ/ΟΣ/🧪.Md", "é/i\u{307}/ος/🧪.md"),
            ("\u{85}/A", "\u{85}/a"),
        ] {
            assert_eq!(identity(raw), key);
        }
        assert_ne!(identity("é.md"), identity("e\u{301}.md"));
        let mut req = request();
        req.validate().unwrap();
        req.content_hash = "12345678".into();
        assert!(req.validate().is_err());
        req = request();
        req.normalized_path = "x:/other.md".into();
        assert!(req.validate().is_err());
        assert!(serde_json::from_value::<ProbeRequest>(serde_json::json!({
            "filePath": "f", "normalizedPath":"f", "contentHash":"a".repeat(64), "title":"",
            "preprocessVersion":"v", "embeddingModel":null, "sql":"SELECT 1"
        }))
        .is_err());
    }

    #[tokio::test]
    async fn missing_alias_and_ambiguous_exact_match() {
        let pool = test_pool().await;
        let mut db = pool.acquire().await.unwrap();
        let mut req = request();
        let missing = probe(&mut db, &req).await.unwrap();
        assert!(!missing.unchanged && missing.document_id.is_none() && missing.revision.is_none());
        assert_eq!(missing.counts.total_chunks, 0);
        req.file_path = "\\\\?\\UNC\\例子\\İ\\A.md".into();
        insert(&mut db, &req).await;
        req.file_path = "//例子/i\u{307}//a.md".into();
        req.normalized_path = identity(&req.file_path);
        let hit = probe(&mut db, &req).await.unwrap();
        assert!(hit.unchanged);
        assert_eq!(hit.document_id.as_deref(), Some("fixture-20261212"));
        sqlx::query("INSERT INTO documents VALUES ('alias', ?, 'other', '', NULL, 0, 0)")
            .bind(&req.file_path)
            .execute(&mut *db)
            .await
            .unwrap();
        assert_eq!(
            probe(&mut db, &req).await.unwrap_err(),
            "rag_probe_ambiguous_path"
        );
        sqlx::query("SELECT 1").execute(&mut *db).await.unwrap();
    }

    #[tokio::test]
    async fn metadata_revision_and_eligibility() {
        let pool = test_pool().await;
        let mut db = pool.acquire().await.unwrap();
        let mut req = request();
        insert(&mut db, &req).await;
        let first = probe(&mut db, &req).await.unwrap();
        assert!(first.unchanged);
        req.title = "other".into();
        assert!(!probe(&mut db, &req).await.unwrap().unchanged);
        req = request();
        req.content_hash = format!("{:x}", Sha256::digest("测试\n🧪"));
        assert!(!probe(&mut db, &req).await.unwrap().unchanged);
        req = request();
        sqlx::query("UPDATE documents SET content_hash=NULL")
            .execute(&mut *db)
            .await
            .unwrap();
        let absent = probe(&mut db, &req).await.unwrap();
        assert!(!absent.unchanged);
        assert_ne!(first.revision, absent.revision);
        sqlx::query("UPDATE documents SET content_hash=?")
            .bind(&req.content_hash)
            .execute(&mut *db)
            .await
            .unwrap();
        sqlx::raw_sql("INSERT INTO chunks VALUES ('c','fixture-20261212','',NULL,0,1,1,NULL,NULL,'text',1,1);
                       INSERT INTO embeddings VALUES ('c','[1]','fixture-a','markdown-structured-v3','hash');")
            .execute(&mut *db).await.unwrap();
        let hit = probe(&mut db, &req).await.unwrap();
        assert!(hit.unchanged);
        assert_ne!(hit.revision, first.revision);
        assert_eq!(hit.revision, probe(&mut db, &req).await.unwrap().revision);
        req.embedding_model = Some("fixture-b".into());
        assert!(!probe(&mut db, &req).await.unwrap().unchanged);
        req = request();
        for sql in [
            "UPDATE embeddings SET preprocess_version='old'",
            "UPDATE embeddings SET preprocess_version='markdown-structured-v3', input_hash=NULL",
            "UPDATE embeddings SET input_hash=''",
            "DELETE FROM embeddings",
        ] {
            sqlx::query(sql).execute(&mut *db).await.unwrap();
            let miss = probe(&mut db, &req).await.unwrap();
            assert_eq!((miss.unchanged, miss.counts.compatible_chunks), (false, 0));
        }
        req.embedding_model = None;
        let unconfigured = probe(&mut db, &req).await.unwrap();
        assert!(unconfigured.unchanged);
        let counts = unconfigured.counts;
        assert_eq!(
            (
                counts.total_chunks,
                counts.embedded_chunks,
                counts.compatible_chunks
            ),
            (1, 0, 1)
        );
    }

    #[tokio::test]
    async fn unavailable_database_is_not_a_miss() {
        let mut db = SqliteConnection::connect("sqlite::memory:").await.unwrap();
        assert_eq!(probe(&mut db, &request()).await.unwrap_err(), DB_ERROR);
    }

    // Probe-only workload: 200 documents, one changed, n old chunks each with 1,024 finite
    // components. Raw microseconds: first probe, two warmups, ten measured probes. Every
    // command opens a fresh read-only connection; the OS page cache is not flushed.
    #[tokio::test]
    #[ignore = "anonymous temporary SQLite timing; run explicitly with --ignored --nocapture"]
    async fn anonymous_probe_profile() {
        use std::time::{SystemTime, UNIX_EPOCH};
        let dir = std::env::temp_dir().join(format!(
            "rag-probe-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("fixture.db");
        for n in [100, 1000] {
            let pool = test_pool().await;
            let mut db = pool.acquire().await.unwrap();
            let mut req = request();
            assert_eq!(probe_file(&path, &req).await.unwrap_err(), DB_ERROR);
            assert!(!path.exists());
            insert(&mut db, &req).await;
            sqlx::query("WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<199)
                INSERT INTO documents SELECT 'd'||i, 'X:/fixture/'||i||'.md', 'other', '', NULL, 1, 1 FROM seq")
                .execute(&mut *db).await.unwrap();
            let mut seed = 20261212u32;
            for i in 0..n {
                let id = format!("chunk-{i}");
                sqlx::query("INSERT INTO chunks VALUES (?, 'fixture-20261212', '', NULL, ?, 1, 1, NULL, NULL, 'text', 1, 1)")
                    .bind(&id).bind(i).execute(&mut *db).await.unwrap();
                let vector: Vec<f64> = (0..1024)
                    .map(|_| {
                        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                        (f64::from(seed % 2001) - 1000.) / 1000.
                    })
                    .collect();
                sqlx::query("INSERT INTO embeddings VALUES (?,?,?,?,?)")
                    .bind(&id)
                    .bind(serde_json::to_string(&vector).unwrap())
                    .bind(&req.embedding_model)
                    .bind(&req.preprocess_version)
                    .bind("a".repeat(64))
                    .execute(&mut *db)
                    .await
                    .unwrap();
            }
            let snapshot = db.serialize(None).await.unwrap();
            std::fs::write(&path, &snapshot).unwrap();
            req.content_hash = format!("{:x}", Sha256::digest("changed"));
            let mut samples = Vec::new();
            for i in 0..13 {
                let start = Instant::now();
                let result = probe_file(&path, &req).await.unwrap();
                samples.push(start.elapsed().as_micros());
                assert!(!result.unchanged);
                assert_eq!(result.counts.compatible_chunks, n);
                if i == 0 {
                    let encoded = serde_json::to_string(&result).unwrap();
                    assert!(encoded.len() < 256);
                    println!("delta={n} bytes={} result={encoded}", encoded.len());
                }
            }
            println!("delta={n} us={samples:?}");
            assert_eq!(std::fs::read(&path).unwrap(), snapshot.as_ref());
            std::fs::remove_file(&path).unwrap();
        }
        std::fs::remove_dir(&dir).unwrap();
    }
}
