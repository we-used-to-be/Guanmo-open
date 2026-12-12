//! OAuth public-client protocol. No secret-bearing type implements Debug or leaves Rust.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use ring::{
    rand::{SecureRandom, SystemRandom},
    signature,
};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;
pub const ISSUER: &str = "https://auth.openai.com";
pub const TOKEN: &str = "https://auth.openai.com/api/accounts/oauth/token";
pub const RESOURCE: &str = "https://api.openai.com/v1";
pub const DISCOVERY: &str = "https://auth.openai.com/.well-known/openid-configuration";
const SCOPES: &str =
    "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const FIRST: &str = "dynamic_agent_client";
pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |v| v.as_secs())
}
fn random() -> Result<String, String> {
    let mut b = [0; 32];
    SystemRandom::new()
        .fill(&mut b)
        .map_err(|_| "随机源不可用")?;
    Ok(B64.encode(b))
}
pub struct Attempt {
    pub state: String,
    pub nonce: String,
    pub verifier: String,
    pub uri: String,
    pub client: Option<String>,
}
impl Attempt {
    pub fn new(port: u16, client: Option<String>) -> Result<Self, String> {
        Ok(Self {
            state: random()?,
            nonce: random()?,
            verifier: random()?,
            uri: format!("http://127.0.0.1:{port}/auth/callback"),
            client,
        })
    }
    pub fn url(&self, host: &str) -> Url {
        let mut u = Url::parse("https://auth.openai.com/api/accounts/authorize").unwrap();
        let mut q = u.query_pairs_mut();
        q.append_pair("client_id", self.client.as_deref().unwrap_or(FIRST));
        if self.client.is_none() {
            q.append_pair("agent_name_hint", "Guanmo");
        }
        q.append_pair("ext_agent_host_id", host)
            .append_pair("response_type", "code")
            .append_pair("redirect_uri", &self.uri)
            .append_pair("scope", SCOPES)
            .append_pair("resource", RESOURCE)
            .append_pair("state", &self.state)
            .append_pair("nonce", &self.nonce)
            .append_pair("code_challenge_method", "S256")
            .append_pair(
                "code_challenge",
                &B64.encode(Sha256::digest(self.verifier.as_bytes())),
            );
        drop(q);
        u
    }
    pub fn callback(&self, target: &str) -> Result<(String, String), String> {
        if !target.starts_with("/auth/callback?") || target.contains('#') {
            return Err("回调路径无效".into());
        }
        let u = Url::parse(&format!("http://127.0.0.1{target}")).map_err(|_| "回调无效")?;
        let mut entries = std::collections::HashMap::new();
        for (k, v) in u.query_pairs() {
            if entries.insert(k.into_owned(), v.into_owned()).is_some() {
                return Err("重复回调字段".into());
            }
        }
        if entries.get("state") != Some(&self.state) {
            return Err("回调校验失败".into());
        }
        if entries.contains_key("error") {
            return Err("未获用户授权".into());
        }
        let id = entries
            .remove("client_id")
            .or_else(|| self.client.clone())
            .ok_or("缺少应用注册")?;
        if self.client.as_ref().is_some_and(|x| x != &id)
            || id == FIRST
            || id.is_empty()
            || id.len() > 256
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
        {
            return Err("应用注册不匹配".into());
        }
        let code = entries
            .remove("code")
            .filter(|x| !x.is_empty() && x.len() <= 4096)
            .ok_or("无效授权码")?;
        Ok((id, code))
    }
}
#[derive(Deserialize)]
pub struct Token {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub id_token: Option<String>,
    pub token_type: String,
    pub expires_in: u64,
    pub scope: Option<String>,
}
pub fn granted(scope: &str) -> bool {
    ["resource.invoke", "chatgpt.tokens.use.direct"]
        .iter()
        .all(|s| scope.split_whitespace().any(|v| v == *s))
}
pub fn validate_token(t: &Token) -> Result<(), String> {
    if !t.token_type.eq_ignore_ascii_case("bearer")
        || t.access_token.is_empty()
        || t.expires_in == 0
        || t.access_token.len() > 65536
    {
        return Err("授权令牌格式无效".into());
    }
    Ok(())
}
pub fn validate_id(jwt: &str, jwks: &Value, audience: &str, nonce: &str) -> Result<String, String> {
    let fail = || "身份签名或声明无效".to_owned();
    let parts: Vec<_> = jwt.split('.').collect();
    if parts.len() != 3 || jwt.len() > 65536 {
        return Err(fail());
    }
    let decode = |s: &str| B64.decode(s).map_err(|_| fail());
    let json = |s: &str| -> Result<Value, String> {
        serde_json::from_slice(&decode(s)?).map_err(|_| fail())
    };
    let h = json(parts[0])?;
    let kid = h["kid"].as_str().ok_or_else(fail)?;
    if h["alg"] != "RS256" || h.get("crit").is_some() {
        return Err(fail());
    }
    let mut keys = jwks["keys"]
        .as_array()
        .ok_or_else(fail)?
        .iter()
        .filter(|k| {
            k["kid"] == kid
                && k["kty"] == "RSA"
                && k.get("alg").is_none_or(|x| x == "RS256")
                && k.get("use").is_none_or(|x| x == "sig")
        });
    let k = keys.next().ok_or_else(fail)?;
    if keys.next().is_some() {
        return Err(fail());
    }
    let n = decode(k["n"].as_str().ok_or_else(fail)?)?;
    let e = decode(k["e"].as_str().ok_or_else(fail)?)?;
    signature::RsaPublicKeyComponents { n, e }
        .verify(
            &signature::RSA_PKCS1_2048_8192_SHA256,
            format!("{}.{}", parts[0], parts[1]).as_bytes(),
            &decode(parts[2])?,
        )
        .map_err(|_| fail())?;
    let c = json(parts[1])?;
    let aud = c["aud"].as_str() == Some(audience)
        || c["aud"].as_array().is_some_and(|a| {
            a.iter().any(|v| v == audience) && (a.len() == 1 || c["azp"] == audience)
        });
    let time = now();
    if !aud
        || c.get("azp").is_some_and(|a| a != audience)
        || c["iss"] != ISSUER
        || c["nonce"] != nonce
        || c["exp"].as_u64().unwrap_or(0) <= time
        || c["nbf"].as_u64().unwrap_or(0) > time + 30
    {
        return Err(fail());
    }
    c["sub"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 256)
        .map(str::to_owned)
        .ok_or_else(fail)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn distinct_and_bound() {
        let a = Attempt::new(4671, None).unwrap();
        let b = Attempt::new(4672, None).unwrap();
        assert_ne!(a.state, b.state);
        assert_ne!(a.nonce, b.nonce);
        assert_ne!(a.verifier, b.verifier);
        let valid = format!(
            "/auth/callback?state={}&code=test&client_id=issued",
            a.state
        );
        assert!(a.callback(&valid).is_ok());
        assert!(b.callback(&valid).is_err());
        assert!(a.callback(&(valid + "&code=dup")).is_err());
        assert!(a.callback("/callback?code=x").is_err());
        assert!(!granted("openid resource.invoke"));
        assert!(granted(SCOPES));
    }
    #[test]
    fn rejects_untrusted_identity() {
        assert!(validate_id("eyJhbGciOiJub25lIn0.e30.", &serde_json::json!({}), "x", "n").is_err())
    }
    #[test]
    fn signed_identity_is_bound_to_nonce_client_issuer_key_and_expiry() {
        let f: Value = serde_json::from_str(include_str!(
            "../../../tests/subscription/oidc-public.fixture"
        ))
        .unwrap();
        let join = |k: &str| {
            f[k].as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap())
                .collect::<Vec<_>>()
                .join(".")
        };
        let valid_string = join("valid");
        let expired = join("expired");
        let valid = valid_string.as_str();
        let keys = &f["jwks"];
        assert_eq!(
            validate_id(valid, keys, "test-client", "test-nonce").unwrap(),
            "anonymous-user"
        );
        for (jwt, a, n) in [
            (valid, "other", "test-nonce"),
            (valid, "test-client", "other"),
            (expired.as_str(), "test-client", "test-nonce"),
        ] {
            assert!(validate_id(jwt, keys, a, n).is_err())
        }
        assert!(validate_id(
            valid,
            &serde_json::json!({"keys":[]}),
            "test-client",
            "test-nonce"
        )
        .is_err());
    }
}
