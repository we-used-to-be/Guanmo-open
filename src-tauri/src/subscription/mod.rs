//! Separate identity for the optional Windows foreground provider. Never install it as the global AI client.
mod oauth;
use futures_util::StreamExt;
use oauth::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    fs,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_shell::ShellExt;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::Mutex,
};
use tokio_util::sync::CancellationToken;
use url::Url;
use uuid::Uuid;
#[derive(Clone, Serialize, Deserialize)]
struct Profile {
    #[serde(default)]
    refresh_uncertain: bool,
    #[serde(default)]
    revoke_uncertain: bool,
    label: String,
    subject: String,
    client: String,
    access: String,
    refresh: String,
    id: String,
    scope: String,
    expiry: u64,
}
#[derive(Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Billing {
    #[default]
    Never,
    Subscription,
    Api,
}
#[derive(Default, Clone, Serialize, Deserialize)]
struct Vault {
    billing: Billing,
    host: String,
    profiles: BTreeMap<String, Profile>,
    active: Option<String>,
    model: Option<String>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub supported: bool,
    billing: Billing,
    revision: u64,
    generation: String,
    accounts: Vec<(String, String)>,
    active: Option<String>,
    model: Option<String>,
    permitted: bool,
}
type Receipt = std::sync::Arc<std::sync::Mutex<Option<String>>>;
struct Inner {
    revision: u64,
    renewing: Option<(String, String, Receipt)>,
    cooldown: Option<(String, Instant)>,
    vault: Option<Vault>,
    lease: Option<fs::File>,
    epoch: String,
    scope: CancellationToken,
    attempt: Option<CancellationToken>,
    models: Vec<Model>,
    turn: Option<(String, Instant, CancellationToken)>,
}
impl Default for Inner {
    fn default() -> Self {
        Self {
            revision: 0,
            renewing: None,
            cooldown: None,
            vault: None,
            lease: None,
            epoch: uuid(),
            scope: CancellationToken::new(),
            attempt: None,
            models: vec![],
            turn: None,
        }
    }
}
#[derive(Default)]
pub struct Subscription {
    inner: Mutex<Inner>,
    refresh: Mutex<()>,
    registration: Mutex<()>,
}
fn uuid() -> String {
    Uuid::new_v4().to_string()
}
fn enabled() -> Result<(), String> {
    if cfg!(target_os = "windows") {
        Ok(())
    } else {
        Err("仅 Windows 桌面支持此连接".into())
    }
}
fn persist(app: &AppHandle, v: &Vault) -> Result<(), String> {
    let p = super::secret_file_path(app)?.with_file_name("guanmo-subscription.json");
    let sealed = super::protect_secret(&serde_json::to_string(v).map_err(|_| "安全配置编码失败")?)?;
    super::write_secret_map(&p, &[("v1".into(), sealed)].into_iter().collect())
}
impl Inner {
    fn load(&mut self, app: &AppHandle) -> Result<(), String> {
        enabled()?;
        if self.vault.is_some() {
            return Ok(());
        }
        let path = super::secret_file_path(app)?.with_file_name("guanmo-subscription.json");
        let existed = path
            .with_extension("lock")
            .try_exists()
            .map_err(|_| "无法确认账户存储状态")?;
        let lock = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(path.with_extension("lock"))
            .map_err(|_| "账户存储不可用")?;
        lock.try_lock().map_err(|_| "账户存储已被其他实例占用")?;
        let map = super::read_secret_map(&path)?;
        let v = match map.get("v1") {
            Some(b) => {
                serde_json::from_str(&super::unprotect_secret(b)?).map_err(|_| "账户存储损坏")?
            }
            None if map.is_empty()
                && !existed
                && !path.try_exists().map_err(|_| "无法确认计费来源")? =>
            {
                let v = Vault::default();
                persist(app, &v)?;
                v
            }
            None => return Err("未知账户存储版本".into()),
        };
        self.lease = Some(lock);
        self.vault = Some(v);
        Ok(())
    }
    fn v(&self) -> &Vault {
        self.vault.as_ref().expect("loaded")
    }
    fn snapshot(&self) -> Snapshot {
        let v = self.v();
        Snapshot {
            supported: true,
            billing: v.billing,
            revision: self.revision,
            generation: self.epoch.clone(),
            accounts: v
                .profiles
                .iter()
                .map(|(k, p)| (k.clone(), p.label.clone()))
                .collect(),
            active: v.active.clone(),
            model: v.model.clone(),
            permitted: v
                .active
                .as_ref()
                .and_then(|k| v.profiles.get(k))
                .is_some_and(|p| {
                    !p.access.is_empty()
                        && (!p.refresh_uncertain
                            || self
                                .renewing
                                .as_ref()
                                .is_some_and(|(e, _, _)| e == &self.epoch))
                        && granted(&p.scope)
                }),
        }
    }
    fn reset(&mut self) {
        self.revision += 1;
        self.cooldown = None;
        self.epoch = uuid();
        self.scope.cancel();
        self.scope = CancellationToken::new();
        if let Some(p) = self.attempt.take() {
            p.cancel()
        }
        if let Some((_, _, p)) = self.turn.take() {
            p.cancel()
        }
        self.models.clear()
    }
    fn commit(&mut self, app: &AppHandle, v: Vault) -> Result<(), String> {
        persist(app, &v)?;
        self.vault = Some(v);
        Ok(())
    }
}
#[derive(Clone, Deserialize, Serialize)]
pub struct Model {
    pub slug: String,
    pub display_name: String,
}
#[tauri::command]
pub async fn subscription_status(
    app: AppHandle,
    state: State<'_, Subscription>,
) -> Result<Snapshot, String> {
    if !cfg!(windows) {
        return Ok(Snapshot {
            supported: false,
            billing: Billing::Never,
            revision: 0,
            generation: String::new(),
            accounts: vec![],
            active: None,
            model: None,
            permitted: false,
        });
    }
    let mut s = state.inner.lock().await;
    s.load(&app)?;
    Ok(s.snapshot())
}
#[tauri::command]
pub async fn subscription_cancel_login(state: State<'_, Subscription>) -> Result<(), String> {
    if let Some(p) = state.inner.lock().await.attempt.take() {
        p.cancel()
    }
    Ok(())
}
const JWKS: &str = "https://auth.openai.com/.well-known/jwks.json";
const REVOKE: &str = "https://auth.openai.com/api/accounts/oauth/revoke";
const MODELS: &str = "https://api.openai.com/v1/models";
async fn fetch(
    app: &AppHandle,
    url: &str,
    form: Option<&[(&str, &str)]>,
    bearer: Option<&str>,
) -> Result<(u16, Vec<u8>), String> {
    if ![DISCOVERY, TOKEN, JWKS, REVOKE, MODELS].contains(&url) {
        return Err("未授权的网络目标".into());
    }
    let body = form.map(|data| {
        url::form_urlencoded::Serializer::new(String::new())
            .extend_pairs(data.iter().copied())
            .finish()
    });
    let state = app.state::<super::api_http::ApiOriginState>();
    let future = async {
        let _permit = state.subscription_permit().await?;
        let u = Url::parse(url).map_err(|_| "地址无效")?;
        let host = u.host_str().ok_or("地址无效")?;
        let addr = super::api_http::resolve_target(&u)
            .await
            .map_err(|_| "网络地址不可用")?;
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(20))
            .resolve_to_addrs(host, &addr)
            .build()
            .map_err(|_| "网络初始化失败")?;
        let mut req = if let Some(b) = body {
            client
                .post(url)
                .header("Content-Type", "application/x-www-form-urlencoded")
                .body(b)
        } else {
            client.get(url)
        };
        if let Some(b) = bearer {
            req = req.bearer_auth(b)
        }
        let res = req.send().await.map_err(|_| "官方服务无法连接")?;
        let status = res.status().as_u16();
        let mut data = vec![];
        let mut stream = res.bytes_stream();
        while let Some(c) = stream.next().await {
            let c = c.map_err(|_| "连接中断")?;
            state.subscription_receive(c.len())?;
            if data.len() + c.len() > 1024 * 1024 {
                return Err("账户响应超过限制".into());
            }
            data.extend_from_slice(&c)
        }
        if bearer.is_some_and(|b| !b.is_empty() && data.windows(b.len()).any(|s| s == b.as_bytes()))
        {
            return Err("拒绝返回包含凭据的响应".into());
        }
        Ok((status, data))
    };
    tokio::time::timeout(Duration::from_secs(20), future)
        .await
        .map_err(|_| "账户请求超时")?
}
fn http_err(status: u16) -> String {
    match status {
        400 => "请求格式或模型不可用",
        401 => "授权已失效，请重新登录",
        403 => "账号、工作区或地区不具备权限",
        429 => "用量受限，请稍后重试或查看 ChatGPT 用量",
        503 => "服务暂时不可用，请稍后重试",
        _ => "官方服务请求失败",
    }
    .to_owned()
}
async fn json(
    app: &AppHandle,
    url: &str,
    form: Option<&[(&str, &str)]>,
    bearer: Option<&str>,
) -> Result<Value, String> {
    let (code, body) = fetch(app, url, form, bearer).await?;
    if code != 200 {
        return Err(http_err(code));
    }
    serde_json::from_slice(&body).map_err(|_| "官方服务返回无效数据".into())
}
async fn discovery(app: &AppHandle) -> Result<(), String> {
    let d = json(app, DISCOVERY, None, None).await?;
    if d["issuer"] != ISSUER
        || d["jwks_uri"] != JWKS
        || d["token_endpoint"] != TOKEN
        || d["revocation_endpoint"] != REVOKE
    {
        return Err("官方身份配置已变化，请更新观墨".into());
    }
    Ok(())
}
async fn receive(listener: &TcpListener, attempt: &Attempt) -> Result<(String, String), String> {
    let (mut stream, peer) = listener.accept().await.map_err(|_| "无法接收回调")?;
    if !peer.ip().is_loopback() {
        return Err("拒绝外部回调".into());
    }
    let mut buf = vec![];
    let mut b = [0; 512];
    loop {
        let n = stream.read(&mut b).await.map_err(|_| "无法读取回调")?;
        if n == 0 || buf.len() + n > 16384 {
            return Err("回调报文无效".into());
        }
        buf.extend_from_slice(&b[..n]);
        if buf.windows(4).any(|x| x == b"\r\n\r\n") {
            break;
        }
    }
    let req = std::str::from_utf8(&buf).map_err(|_| "回调格式无效")?;
    let mut lines = req.split("\r\n");
    let mut line = lines.next().unwrap_or("").split(' ');
    if line.next() != Some("GET") {
        return Err("回调方法无效".into());
    }
    let target = line.next().ok_or("回调路径无效")?;
    if line.next() != Some("HTTP/1.1") || line.next().is_some() {
        return Err("回调格式无效".into());
    }
    let hosts: Vec<_> = lines
        .take_while(|s| !s.is_empty())
        .filter_map(|h| h.split_once(':'))
        .filter(|(k, _)| k.eq_ignore_ascii_case("host"))
        .map(|(_, v)| v.trim())
        .collect();
    let expected = listener
        .local_addr()
        .map_err(|_| "回调端口无效")?
        .to_string();
    if hosts != [expected.as_str()] {
        return Err("回调来源无效".into());
    }
    let result = attempt.callback(target);
    stream.write_all(b"HTTP/1.1 200 OK\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nReturn to Guanmo to check the result.").await.ok();
    result
}
#[tauri::command]
pub async fn subscription_login(
    app: AppHandle,
    state: State<'_, Subscription>,
    account: Option<String>,
) -> Result<Snapshot, String> {
    let _registration = state
        .registration
        .try_lock()
        .map_err(|_| "账户操作尚未结束")?;
    let (host, prior, token, epoch) = {
        let mut s = state.inner.lock().await;
        s.load(&app)?;
        let mut v = s.v().clone();
        if v.host.is_empty() {
            v.host = format!("urn:uuid:{}", uuid());
            s.commit(&app, v.clone())?
        }
        let prior = account
            .as_ref()
            .map(|k| v.profiles.get(k).cloned().ok_or("无对应账户"))
            .transpose()?;
        if let Some(p) = s.attempt.take() {
            p.cancel()
        }
        let token = CancellationToken::new();
        s.attempt = Some(token.clone());
        (v.host, prior, token, s.epoch.clone())
    };
    let run = async {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|_| "本机回调端口不可用")?;
        let a = Attempt::new(
            listener.local_addr().map_err(|_| "回调端口不可用")?.port(),
            prior.as_ref().map(|p| p.client.clone()),
        )?;
        let mut url = a.url(&host);
        if let Some(p) = &prior {
            if !p.id.is_empty() {
                url.query_pairs_mut().append_pair("id_token_hint", &p.id);
            }
        }
        #[allow(deprecated)]
        app.shell()
            .open(url.as_str(), None)
            .map_err(|_| "无法打开系统浏览器")?;
        let (client, code) = receive(&listener, &a).await?;
        drop(listener);
        let t: Token = serde_json::from_value(
            json(
                &app,
                TOKEN,
                Some(&[
                    ("grant_type", "authorization_code"),
                    ("client_id", &client),
                    ("code", &code),
                    ("code_verifier", &a.verifier),
                    ("redirect_uri", &a.uri),
                    ("resource", RESOURCE),
                ]),
                None,
            )
            .await?,
        )
        .map_err(|_| "授权结果无效")?;
        validate_token(&t)?;
        discovery(&app).await?;
        let id = t.id_token.ok_or("缺少身份凭证")?;
        let subject = validate_id(&id, &json(&app, JWKS, None, None).await?, &client, &a.nonce)?;
        if prior
            .as_ref()
            .is_some_and(|p| p.subject != subject || p.client != client)
        {
            return Err("返回身份与原注册不一致".into());
        }
        if !granted(t.scope.as_deref().unwrap_or_default()) {
            return Err("未获得订阅推理权限。原连接保持不变。".into());
        }
        let _refresh = state.refresh.lock().await;
        let mut s = state.inner.lock().await;
        if s.epoch != epoch || token.is_cancelled() {
            return Err("授权已取消".into());
        }
        let mut v = s.v().clone();
        let old = v.profiles.iter().find(|(_, p)| p.client == client);
        if old.is_some_and(|(_, p)| p.subject != subject) {
            return Err("注册身份不匹配".into());
        }
        let key = old.map(|(k, _)| k.clone()).unwrap_or_else(uuid);
        let label = old
            .map(|(_, p)| p.label.clone())
            .unwrap_or_else(|| format!("ChatGPT · {}", &key[..8]));
        v.profiles.insert(
            key.clone(),
            Profile {
                refresh_uncertain: false,
                revoke_uncertain: false,
                label,
                subject,
                client,
                access: t.access_token,
                refresh: t
                    .refresh_token
                    .filter(|v| !v.is_empty())
                    .ok_or("缺少续期凭证")?,
                id,
                scope: t.scope.unwrap_or_default(),
                expiry: now().saturating_add(t.expires_in),
            },
        );
        v.active = Some(key);
        v.model = None;
        s.commit(&app, v)?;
        s.reset();
        Ok(s.snapshot())
    };
    tokio::select! {biased; _=token.cancelled()=>Err("授权已取消".into()),r=tokio::time::timeout(Duration::from_secs(180),run)=>r.map_err(|_|"授权超时")?}
}
// Production binds this boundary to the official token endpoint and protected vault.
// Tests substitute only network/DPAPI, not the serialization or epoch checks.
trait RenewalIo: Sync {
    async fn renew(&self, p: &Profile) -> Result<(u16, Vec<u8>), String>;
    fn persist(&self, v: &Vault) -> Result<(), String>;
}
impl RenewalIo for AppHandle {
    async fn renew(&self, p: &Profile) -> Result<(u16, Vec<u8>), String> {
        let form = [
            ("grant_type", "refresh_token"),
            ("client_id", p.client.as_str()),
            ("refresh_token", p.refresh.as_str()),
            ("resource", RESOURCE),
        ];
        fetch(self, TOKEN, Some(&form), None).await
    }
    fn persist(&self, v: &Vault) -> Result<(), String> {
        persist(self, v)
    }
}
async fn access(app: &AppHandle, state: &Subscription, epoch: &str) -> Result<String, String> {
    renew_once(app, state, epoch).await
}
async fn renew_once(
    io: &impl RenewalIo,
    state: &Subscription,
    epoch: &str,
) -> Result<String, String> {
    let _refresh = state.refresh.lock().await;
    let (key, p, receipt) = {
        let mut s = state.inner.lock().await;
        if s.epoch != epoch {
            return Err("连接已变化".into());
        }
        if s.cooldown
            .as_ref()
            .is_some_and(|(e, t)| e == epoch && t.elapsed() < Duration::from_secs(30))
        {
            return Err("订阅续期暂不可用，请稍后再试".into());
        }
        let mut v = s.vault.clone().ok_or("未登录")?;
        let key = v.active.clone().ok_or("未登录")?;
        let p = v.profiles.get_mut(&key).ok_or("未登录")?;
        if p.access.is_empty() || !granted(&p.scope) {
            return Err("缺少订阅授权，请重新登录".into());
        }
        if p.refresh_uncertain {
            return Err("上一次续期结果未知，请重新连接".into());
        }
        if p.expiry > now() + 60 {
            return Ok(p.access.clone());
        }
        let before = p.clone();
        p.refresh_uncertain = true;
        io.persist(&v)?;
        s.vault = Some(v);
        let receipt = Receipt::default();
        s.renewing = Some((epoch.into(), key.clone(), receipt.clone()));
        (key, before, receipt)
    };
    // Do not cancel a dispatched rotation on logout: an empty 200 for an obsolete
    // token does not prove that the latest token was revoked. Keep its receipt in Rust.
    let response = io.renew(&p).await;
    let mut s = state.inner.lock().await;
    let known =
        |token: &str| *receipt.lock().unwrap_or_else(|e| e.into_inner()) = Some(token.to_owned());
    s.renewing = None;
    // Selecting another model or explicitly returning to API changes the turn epoch,
    // not the credential family. Never lose its latest rotation or revive a detached grant.
    let same_grant = s.v().active.as_deref() == Some(key.as_str())
        && s.v().profiles.get(&key).is_some_and(|record| {
            record.client == p.client
                && record.subject == p.subject
                && record.refresh == p.refresh
                && record.refresh_uncertain
        });
    let same_epoch = s.epoch == epoch;
    let current_epoch = s.epoch.clone();
    let (code, data) = match response {
        Ok(v) => v,
        Err(e) => {
            if same_grant {
                let mut v = s.v().clone();
                if let Some(r) = v.profiles.get_mut(&key) {
                    r.refresh_uncertain = false;
                    r.revoke_uncertain = true;
                }
                s.cooldown = Some((current_epoch.clone(), Instant::now()));
                io.persist(&v)?;
                s.vault = Some(v);
            }
            return Err(e);
        }
    };
    let mut v = s.v().clone();
    if code != 200 {
        let e: Value = serde_json::from_slice(&data).unwrap_or(Value::Null);
        let terminal = terminal_refresh(code, &e);
        // A definite OAuth rejection gives no new token; ambiguous 5xx/transport
        // failures must never turn an old-token acknowledgement into revocation proof.
        let explicit_rejection = matches!(code, 400 | 401 | 403 | 429);
        // Nothing in a rejection certifies the latest grant family (in particular
        // a reused or invalidated token). An overlapping logout remains unconfirmed.
        if !same_grant {
            return Err("连接已变化".into());
        }
        let record = v.profiles.get_mut(&key).ok_or("账户不存在")?;
        record.refresh_uncertain = false;
        record.revoke_uncertain |= !explicit_rejection;
        if terminal {
            clear_grant(record);
            v.model = None;
            s.reset();
        } else {
            s.cooldown = Some((current_epoch.clone(), Instant::now()));
        }
        // If persistence fails, preserve the pre-dispatch uncertainty and fail closed.
        if terminal {
            s.vault = Some(v.clone())
        }
        io.persist(&v)?;
        s.vault = Some(v);
        return Err(if terminal {
            "订阅续期授权已失效，请重新连接".into()
        } else {
            http_err(code)
        });
    }
    let t: Token = serde_json::from_slice(&data).map_err(|_| "续期结果未知，请重新连接")?;
    validate_token(&t)?;
    // A successful exchange must return the replacement refresh token. An
    // incomplete/repeated token cannot certify the latest grant family.
    let latest = t
        .refresh_token
        .as_deref()
        .filter(|r| !r.is_empty() && *r != p.refresh)
        .ok_or("续期结果缺少替换凭据，请重新连接")?;
    known(latest);
    if !same_grant {
        return Err("连接已变化".into());
    }
    let record = v.profiles.get_mut(&key).ok_or("账户不存在")?;
    record.access = t.access_token.clone();
    record.refresh = latest.into();
    record.refresh_uncertain = false;
    record.revoke_uncertain = false;
    if let Some(sc) = t.scope {
        record.scope = sc
    }
    record.expiry = now().saturating_add(t.expires_in);
    let ok = granted(&record.scope);
    if !ok {
        v.model = None;
        s.reset();
        s.vault = Some(v.clone());
    }
    io.persist(&v)?;
    s.vault = Some(v);
    if !ok {
        return Err("订阅权限已取消".into());
    }
    if !same_epoch {
        return Err("连接已变化".into());
    }
    Ok(t.access_token)
}
fn clear_grant(p: &mut Profile) {
    p.access.clear();
    p.refresh.clear();
    p.id.clear();
    p.scope.clear();
    p.expiry = 0;
    p.refresh_uncertain = false;
}
fn terminal_refresh(status: u16, e: &Value) -> bool {
    matches!(status, 400 | 401 | 403)
        && matches!(
            e["error"].as_str().or_else(|| e["error"]["code"].as_str()),
            Some(
                "invalid_grant"
                    | "invalid_refresh_token"
                    | "token_expired"
                    | "refresh_token_expired"
                    | "refresh_token_invalidated"
                    | "refresh_token_reused"
            )
        )
}
fn visible_models(data: &Value) -> Result<Vec<Model>, String> {
    let mut seen = std::collections::HashSet::new();
    let mut models = vec![];
    for v in data["models"].as_array().ok_or("模型列表格式错误")? {
        if v["visibility"] != "list" {
            continue;
        }
        let slug = v["slug"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 200)
            .ok_or("模型标识无效")?;
        let display = v["display_name"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 256)
            .ok_or("模型名称无效")?;
        if !seen.insert(slug) {
            return Err("模型标识重复".into());
        }
        models.push(Model {
            slug: slug.into(),
            display_name: display.into(),
        })
    }
    Ok(models)
}
#[tauri::command]
pub async fn subscription_models(
    app: AppHandle,
    state: State<'_, Subscription>,
    generation: String,
) -> Result<Vec<Model>, String> {
    let key = access(&app, &state, &generation).await?;
    let data = json(&app, MODELS, None, Some(&key)).await?;
    let models = visible_models(&data)?;
    let mut s = state.inner.lock().await;
    if s.epoch != generation {
        return Err("连接已变化".into());
    }
    if s.v()
        .model
        .as_ref()
        .is_some_and(|k| !models.iter().any(|m| &m.slug == k))
    {
        let mut v = s.v().clone();
        v.model = None;
        s.commit(&app, v)?;
        s.reset()
    }
    s.models = models.clone();
    Ok(models)
}
#[tauri::command]
pub async fn subscription_select(
    app: AppHandle,
    state: State<'_, Subscription>,
    generation: String,
    model: Option<String>,
) -> Result<Snapshot, String> {
    let mut s = state.inner.lock().await;
    s.load(&app)?;
    if s.epoch != generation {
        return Err("连接已变化".into());
    }
    if let Some(k) = &model {
        if !s.snapshot().permitted || !s.models.iter().any(|m| m.slug == *k) {
            return Err("请刷新并选择账户可用模型".into());
        }
    }
    let mut v = s.v().clone();
    v.billing = if model.is_some() {
        Billing::Subscription
    } else {
        Billing::Api
    };
    v.model = model;
    s.commit(&app, v)?;
    s.reset();
    Ok(s.snapshot())
}
#[tauri::command]
pub async fn subscription_logout(
    app: AppHandle,
    state: State<'_, Subscription>,
    generation: String,
) -> Result<bool, String> {
    let _registration = state
        .registration
        .try_lock()
        .map_err(|_| "账户操作尚未结束")?;
    {
        let mut s = state.inner.lock().await;
        s.load(&app)?;
    }
    let pending = detach(&*state, &generation, |v| persist(&app, v)).await?;
    let _refresh = state.refresh.lock().await;
    let (token, _) = pending.latest();
    if token.is_empty() || discovery(&app).await.is_err() {
        return Ok(false);
    }
    let ack = fetch(
        &app,
        REVOKE,
        Some(&[
            ("token", token.as_str()),
            ("token_type_hint", "refresh_token"),
            ("client_id", &pending.client),
        ]),
        None,
    )
    .await;
    Ok(pending.acknowledged(&token, &ack))
}
struct Disconnection {
    client: String,
    previous: String,
    uncertain: bool,
    receipt: Option<Receipt>,
}
impl Disconnection {
    fn acknowledged(&self, sent: &str, response: &Result<(u16, Vec<u8>), String>) -> bool {
        let (latest, certain) = self.latest();
        certain && latest == sent && matches!(response,Ok((200,b)) if b.is_empty())
    }
    fn latest(&self) -> (String, bool) {
        if let Some(r) = &self.receipt {
            if let Some(new) = r.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                return (new.clone(), true);
            }
        }
        (
            self.previous.clone(),
            !self.uncertain && self.receipt.is_none(),
        )
    }
}
async fn detach(
    state: &Subscription,
    generation: &str,
    save: impl FnOnce(&Vault) -> Result<(), String>,
) -> Result<Disconnection, String> {
    let mut s = state.inner.lock().await;
    if s.epoch != generation {
        return Err("连接已变化".into());
    }
    let mut v = s.v().clone();
    let k = v.active.take().ok_or("未登录")?;
    let p = v.profiles.get_mut(&k).ok_or("未登录")?;
    let pending = Disconnection {
        client: p.client.clone(),
        previous: p.refresh.clone(),
        uncertain: p.refresh_uncertain || p.revoke_uncertain,
        receipt: s
            .renewing
            .as_ref()
            .filter(|(_, account, _)| account == &k)
            .map(|(_, _, r)| r.clone()),
    };
    clear_grant(p);
    v.model = None;
    s.reset();
    s.vault = Some(v.clone());
    save(&v)?;
    Ok(pending)
}
#[tauri::command]
pub async fn subscription_begin_turn(
    state: State<'_, Subscription>,
    generation: String,
) -> Result<String, String> {
    let mut s = state.inner.lock().await;
    if s.epoch != generation
        || s.vault.as_ref().and_then(|v| v.model.as_ref()).is_none()
        || !s.snapshot().permitted
    {
        return Err("订阅连接未就绪".into());
    }
    if let Some((_, _, t)) = s.turn.take() {
        t.cancel()
    }
    let id = uuid();
    s.turn = Some((id.clone(), Instant::now(), s.scope.child_token()));
    Ok(id)
}
#[tauri::command]
pub async fn subscription_end_turn(
    state: State<'_, Subscription>,
    turn: String,
) -> Result<(), String> {
    let mut s = state.inner.lock().await;
    if s.turn.as_ref().is_some_and(|(id, _, _)| id == &turn) {
        if let Some((_, _, t)) = s.turn.take() {
            t.cancel()
        }
    }
    Ok(())
}
pub(crate) async fn authorize(
    app: &AppHandle,
    generation: &str,
    turn: &str,
    body: &[u8],
) -> Result<(String, CancellationToken), String> {
    let state = app.state::<Subscription>();
    let check = |s: &Inner| -> Result<CancellationToken, String> {
        let (id, start, token) = s.turn.as_ref().ok_or("不是活动的前台轮次")?;
        if id != turn
            || s.epoch != generation
            || start.elapsed() > Duration::from_secs(300)
            || token.is_cancelled()
        {
            return Err("前台轮次已过期".into());
        }
        Ok(token.clone())
    };
    {
        let s = state.inner.lock().await;
        check(&s)?;
        validate_body(body, s.v().model.as_deref().ok_or("未选择模型")?)?;
    }
    let token = access(app, &state, generation).await?;
    let s = state.inner.lock().await;
    Ok((token, check(&s)?))
}
fn validate_body(bytes: &[u8], model: &str) -> Result<(), String> {
    if bytes.len() > 2 * 1024 * 1024 {
        return Err("请求超过大小限制".into());
    }
    let v: Value = serde_json::from_slice(bytes).map_err(|_| "请求格式错误")?;
    let obj = v.as_object().ok_or("请求格式错误")?;
    if obj
        .keys()
        .any(|k| !["model", "input", "stream", "store", "tools", "include"].contains(&k.as_str()))
        || v["model"] != model
        || v["stream"] != true
        || v["store"] != false
        || v["input"].as_array().is_none_or(Vec::is_empty)
        || v.get("include")
            .is_some_and(|v| v != &serde_json::json!(["reasoning.encrypted_content"]))
    {
        return Err("订阅请求超出前台允许范围".into());
    }
    for item in v["input"].as_array().unwrap() {
        match item["type"].as_str() {
            None | Some("message")
                if matches!(
                    item["role"].as_str(),
                    Some("user" | "assistant" | "developer")
                ) && (item["content"].is_string()
                    || item["role"] == "assistant"
                        && item["content"].as_array().is_some_and(|a| {
                            a.iter().all(|c| {
                                matches!(c["type"].as_str(), Some("output_text" | "refusal"))
                            })
                        })) => {}
            Some("function_call")
                if item["namespace"] == "guanmo" && item["arguments"].is_string() => {}
            Some("function_call_output")
                if item["call_id"].is_string() && item["output"].is_string() => {}
            Some("reasoning") => {}
            _ => return Err("不允许的订阅输入".into()),
        }
    }
    if let Some(tools) = v.get("tools") {
        let t = tools.as_array().ok_or("工具格式错误")?;
        if t.len() != 1
            || t[0]["type"] != "namespace"
            || t[0]["name"] != "guanmo"
            || t[0]["tools"].as_array().is_none_or(|a| {
                a.is_empty()
                    || a.len() > 9
                    || a.iter().any(|f| {
                        f["type"] != "function"
                            || !matches!(
                                f["name"].as_str(),
                                Some(
                                    "search_knowledge"
                                        | "search_memory"
                                        | "read_reading_artifacts"
                                        | "save_memory"
                                        | "propose_create_reading_reminder"
                                        | "web_search"
                                        | "read_selection_context"
                                        | "read_context_file"
                                        | "replace_current_tab_text"
                                )
                            )
                    })
            })
        {
            return Err("不允许的订阅工具".into());
        }
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn visibility_labels_order_empty_and_duplicates() {
        let data = json!({"models":[{"slug":"b","display_name":"B","visibility":"list"},{"slug":"hidden","visibility":"hide"},{"slug":"a","display_name":"A","visibility":"list"}]});
        let v = visible_models(&data).unwrap();
        assert_eq!(
            v.iter().map(|x| x.slug.as_str()).collect::<Vec<_>>(),
            ["b", "a"]
        );
        assert!(visible_models(&json!({"data":[]})).is_err());
        assert!(visible_models(&json!({"models":[]})).unwrap().is_empty());
        assert!(visible_models(&json!({"models":[data["models"][0],data["models"][0]]})).is_err());
    }
    struct FakeRenewal {
        calls: std::sync::atomic::AtomicUsize,
        writes: std::sync::atomic::AtomicUsize,
        barrier: tokio::sync::Notify,
        release: tokio::sync::Notify,
        invalid: bool,
        fixture: std::sync::Mutex<Option<(u16, Vec<u8>)>>,
    }
    impl RenewalIo for FakeRenewal {
        async fn renew(&self, p: &Profile) -> Result<(u16, Vec<u8>), String> {
            assert_eq!(p.client, "fixture-client");
            assert_eq!(p.refresh, "fixture-old");
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.barrier.notify_one();
            self.release.notified().await;
            if let Some(v) = self.fixture.lock().unwrap().take() {
                return Ok(v);
            }
            if self.invalid {
                return Ok((400, br#"{"error":"invalid_grant"}"#.to_vec()));
            }
            Ok((200,br#"{"access_token":"fixture-new","refresh_token":"fixture-rotated","token_type":"Bearer","expires_in":3600}"#.to_vec()))
        }
        fn persist(&self, _: &Vault) -> Result<(), String> {
            self.writes
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        }
    }
    async fn seed(
        invalid: bool,
    ) -> (
        std::sync::Arc<Subscription>,
        std::sync::Arc<FakeRenewal>,
        String,
    ) {
        let state = std::sync::Arc::new(Subscription::default());
        let mut s = state.inner.lock().await;
        let p = Profile {
            refresh_uncertain: false,
            revoke_uncertain: false,
            label: "fixture".into(),
            client: "fixture-client".into(),
            subject: "fixture-user".into(),
            access: "expired".into(),
            refresh: "fixture-old".into(),
            id: String::new(),
            scope: "resource.invoke chatgpt.tokens.use.direct".into(),
            expiry: 0,
        };
        s.vault = Some(Vault {
            active: Some("account".into()),
            model: Some("m".into()),
            profiles: [("account".into(), p)].into_iter().collect(),
            ..Default::default()
        });
        let e = s.epoch.clone();
        drop(s);
        (
            state,
            std::sync::Arc::new(FakeRenewal {
                calls: 0.into(),
                writes: 0.into(),
                barrier: Default::default(),
                release: Default::default(),
                invalid,
                fixture: Default::default(),
            }),
            e,
        )
    }
    #[tokio::test]
    async fn refresh_single_flight_and_atomic_rotation() {
        let (state, io, e) = seed(false).await;
        let a = renew_once(&*io, &state, &e);
        let b = renew_once(&*io, &state, &e);
        let release = async {
            io.barrier.notified().await;
            io.release.notify_one()
        };
        let (x, y, _) = tokio::join!(a, b, release);
        assert_eq!(x.unwrap(), "fixture-new");
        assert_eq!(y.unwrap(), "fixture-new");
        assert_eq!(io.calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(io.writes.load(std::sync::atomic::Ordering::SeqCst), 2);
        assert_eq!(
            state.inner.lock().await.v().profiles["account"].refresh,
            "fixture-rotated"
        );
    }
    #[tokio::test]
    async fn logout_wins_against_refresh_in_flight() {
        let (state, io, e) = seed(false).await;
        let change = async {
            io.barrier.notified().await;
            let pending = detach(&state, &e, |_| Ok(())).await.unwrap();
            assert!(!state.inner.lock().await.snapshot().permitted);
            // Hypothetical empty 200 on the previous token cannot certify anything yet.
            assert!(!pending.latest().1);
            assert!(!pending.acknowledged("fixture-old", &Ok((200, vec![]))));
            io.release.notify_one();
            let _wait = state.refresh.lock().await;
            assert_eq!(pending.latest(), ("fixture-rotated".into(), true));
            assert!(!pending.acknowledged("fixture-old", &Ok((200, vec![]))));
            assert!(pending.acknowledged("fixture-rotated", &Ok((200, vec![]))));
        };
        let (result, _) = tokio::join!(renew_once(&*io, &state, &e), change);
        assert!(result.is_err());
        assert_eq!(io.writes.load(std::sync::atomic::Ordering::SeqCst), 1);
    }
    #[tokio::test]
    async fn malformed_success_cannot_use_access_or_attest_revocation_with_old_token() {
        for replacement in [None, Some(""), Some("fixture-old")] {
            let (state, io, e) = seed(false).await;
            let mut body =
                json!({"token_type":"Bearer","access_token":"unusable-new","expires_in":3600});
            if let Some(r) = replacement {
                body["refresh_token"] = json!(r)
            }
            *io.fixture.lock().unwrap() = Some((200, serde_json::to_vec(&body).unwrap()));
            io.release.notify_one();
            assert!(renew_once(&*io, &state, &e).await.is_err());
            {
                let s = state.inner.lock().await;
                assert!(!s.snapshot().permitted);
                assert_ne!(s.v().profiles["account"].access, "unusable-new");
            }
            let disconnected = detach(&state, &e, |_| Ok(())).await.unwrap();
            assert!(!disconnected.acknowledged("fixture-old", &Ok((200, vec![]))));
        }
    }
    #[tokio::test]
    async fn old_token_empty_200_after_rejected_inflight_refresh_is_not_revocation_proof() {
        let (state, io, e) = seed(true).await;
        let disconnect = async {
            io.barrier.notified().await;
            let pending = detach(&state, &e, |_| Ok(())).await.unwrap();
            io.release.notify_one();
            let _wait = state.refresh.lock().await;
            assert!(!pending.acknowledged("fixture-old", &Ok((200, vec![]))));
        };
        let (r, _) = tokio::join!(renew_once(&*io, &state, &e), disconnect);
        assert!(r.is_err());
    }
    #[tokio::test]
    async fn changing_source_during_rotation_preserves_latest_grant_not_old_turn() {
        let (state, io, e) = seed(false).await;
        let change = async {
            io.barrier.notified().await;
            {
                let mut s = state.inner.lock().await;
                s.reset();
                let v = s.vault.as_mut().unwrap();
                v.billing = Billing::Api;
                v.model = None;
            }
            io.release.notify_one();
        };
        let (result, _) = tokio::join!(renew_once(&*io, &state, &e), change);
        assert!(result.is_err());
        let s = state.inner.lock().await;
        assert!(s.v().billing == Billing::Api && s.v().model.is_none());
        assert_eq!(s.v().profiles["account"].refresh, "fixture-rotated");
        let persisted = serde_json::to_vec(s.v()).unwrap();
        let decoded: Vault = serde_json::from_slice(&persisted).unwrap();
        assert!(decoded.billing == Billing::Api);
        let mut legacy = serde_json::to_value(&decoded).unwrap();
        legacy.as_object_mut().unwrap().remove("billing");
        assert!(serde_json::from_value::<Vault>(legacy).is_err());
    }
    #[tokio::test]
    async fn revoked_grant_does_not_keep_trying() {
        let (state, io, e) = seed(true).await;
        let release = async {
            io.barrier.notified().await;
            io.release.notify_one()
        };
        let (result, _) = tokio::join!(renew_once(&*io, &state, &e), release);
        assert!(result.is_err());
        let s = state.inner.lock().await;
        assert!(s.v().model.is_none());
        assert!(s.v().profiles["account"].refresh.is_empty());
        assert_ne!(s.epoch, e);
    }
    #[tokio::test]
    async fn documented_terminal_refresh_codes_clear_only_credentials_keep_binding_and_billing() {
        for code in [
            "invalid_grant",
            "invalid_refresh_token",
            "token_expired",
            "refresh_token_expired",
            "refresh_token_invalidated",
            "refresh_token_reused",
        ] {
            for value in [json!(code), json!({"code":code})] {
                let (state, io, e) = seed(false).await;
                state.inner.lock().await.vault.as_mut().unwrap().billing = Billing::Subscription;
                *io.fixture.lock().unwrap() =
                    Some((401, serde_json::to_vec(&json!({"error":value})).unwrap()));
                io.release.notify_one();
                assert!(renew_once(&*io, &state, &e).await.is_err());
                let s = state.inner.lock().await;
                assert!(s.v().profiles["account"].refresh.is_empty());
                assert!(s.snapshot().billing == Billing::Subscription && !s.snapshot().permitted);
                assert_eq!(s.v().profiles["account"].client, "fixture-client");
            }
        }
    }
    #[tokio::test]
    async fn temporary_rejection_is_bounded_and_ambiguous_rotation_never_claims_remote_success() {
        for (status, code, uncertain) in [
            (503, "token_expired", true),
            (400, "invalid_client", false),
            (429, "temporarily_unavailable", false),
        ] {
            let (state, io, e) = seed(false).await;
            *io.fixture.lock().unwrap() =
                Some((status, serde_json::to_vec(&json!({"error":code})).unwrap()));
            io.release.notify_one();
            assert!(renew_once(&*io, &state, &e).await.is_err());
            assert!(renew_once(&*io, &state, &e).await.is_err());
            assert_eq!(io.calls.load(std::sync::atomic::Ordering::SeqCst), 1);
            assert!(state.inner.lock().await.snapshot().permitted);
            let p = detach(&state, &e, |_| Ok(())).await.unwrap();
            assert_eq!(p.latest(), ("fixture-old".into(), !uncertain));
        }
    }
    #[test]
    fn isolated_epoch_cancels_turn_and_attempt() {
        let mut s = Inner::default();
        let old = s.epoch.clone();
        let scope = s.scope.clone();
        let pending = CancellationToken::new();
        let turn = scope.child_token();
        s.turn = Some(("anonymous".into(), Instant::now(), turn.clone()));
        s.attempt = Some(pending.clone());
        s.models.push(Model {
            slug: "test".into(),
            display_name: "test".into(),
        });
        s.reset();
        assert_ne!(old, s.epoch);
        assert!(scope.is_cancelled() && turn.is_cancelled() && pending.is_cancelled());
        assert!(s.turn.is_none() && s.models.is_empty() && !s.scope.is_cancelled());
    }
    #[test]
    fn strictly_foreground_text_and_namespaced_local_tools_only() {
        let mut body = json!({"model":"fixture","store":false,"stream":true,"input":[{"role":"developer","content":"fixture"}]});
        let valid = |v: &Value| validate_body(&serde_json::to_vec(v).unwrap(), "fixture").is_ok();
        assert!(valid(&body));
        for (k, v) in [
            ("store", json!(true)),
            ("stream", json!(false)),
            ("model", json!("other")),
            ("previous_response_id", json!("r")),
            ("background", json!(false)),
            ("input", json!([])),
            ("input", json!([{"type":"additional_tools","tools":[]}])),
            (
                "input",
                json!([{"role":"user","content":[{"type":"input_file","file_url":"https://example.org/x"}]}]),
            ),
            ("tools", json!([{"type":"web_search"}])),
        ] {
            let mut bad = body.clone();
            bad[k] = v;
            assert!(!valid(&bad), "{k}")
        }
        body["tools"] = json!([{"type":"namespace","name":"guanmo","tools":[{"type":"function","name":"read_context_file"}]}]);
        assert!(valid(&body));
        body["tools"][0]["tools"][0]["name"] = json!("arbitrary_shell");
        assert!(!valid(&body));
        assert!(validate_body(&vec![0; 2 * 1024 * 1024 + 1], "fixture").is_err());
    }
    #[tokio::test]
    async fn real_loopback_callback_is_exact_and_single_consumer() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let attempt = Attempt::new(addr.port(), None).unwrap();
        let line = format!(
            "GET /auth/callback?state={}&code=demo&client_id=issued HTTP/1.1\r\nHost: {}\r\n\r\n",
            attempt.state, addr
        );
        let sender = tokio::spawn(async move {
            let mut socket = tokio::net::TcpStream::connect(addr).await.unwrap();
            socket.write_all(line.as_bytes()).await.unwrap();
            let mut response = String::new();
            socket.read_to_string(&mut response).await.unwrap();
            response
        });
        let v = receive(&listener, &attempt).await.unwrap();
        drop(listener);
        assert_eq!(v, ("issued".into(), "demo".into()));
        assert!(!sender.await.unwrap().contains("code=demo"));
        assert!(tokio::net::TcpStream::connect(addr).await.is_err());
    }
}
