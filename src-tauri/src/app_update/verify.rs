//! Adapt Tauri CLI's base64-wrapped Minisign file format to its maintained verifier.
//! No app-specific signature algorithms. Trusted comment MUST match the exact file
//! selected for this release, not just another valid file from the same signer.
use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};

fn text(wrapped: &str) -> Result<String, String> {
    if wrapped.len() > 8192 {
        return Err("更新签名信息过长".into());
    }
    STANDARD
        .decode(wrapped.trim())
        .ok()
        .and_then(|b| String::from_utf8(b).ok())
        .ok_or_else(|| "更新签名格式无效".into())
}

pub(super) fn public_key(encoded: &str) -> Result<PublicKey, String> {
    PublicKey::decode(&text(encoded)?).map_err(|_| "此版本未配置有效的更新公钥".into())
}

pub(super) fn verify_file(
    pk: &PublicKey,
    sig: &str,
    name: &str,
    bytes: &[u8],
) -> Result<(), String> {
    verify_reader(pk, sig, name, bytes)
}

pub(super) fn verify_reader(
    pk: &PublicKey,
    sig: &str,
    name: &str,
    mut input: impl std::io::Read,
) -> Result<(), String> {
    let s = Signature::decode(&text(sig)?).map_err(|_| "更新包签名格式无效")?;
    let mut verifier = pk.verify_stream(&s).map_err(|_| "更新签名不匹配")?;
    let mut chunk = [0u8; 32 * 1024];
    loop {
        let count = input
            .read(&mut chunk)
            .map_err(|_| "无法读取待校验的更新文件")?;
        if count == 0 {
            break;
        }
        verifier.update(&chunk[..count]);
    }
    verifier
        .finalize()
        .map_err(|_| "更新包签名校验失败，未安装")?;
    // Only inspect trusted fields after the complete signature and comment verified.
    let mut names = s
        .trusted_comment()
        .split('\t')
        .filter_map(|field| field.strip_prefix("file:"));
    if names.next() != Some(name) || names.next().is_some() {
        return Err("签名与此版本或安装渠道不匹配，未安装".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    // Public TEST vector from this project's Tauri CLI. Its temporary private
    // key was deleted. The production trust root comes only from build config.
    const KEY:&str="dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDNBQjU5NUVGQ0JDRjBDMkMKUldRc0RNL0w3NVcxT2xaSit3K3BxV1kyL2Q4Zi91Y3lZM0FqY3VWT01CNkx5b1pCWkJPT01Bd3IK";
    const SIG:&str="dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVRc0RNL0w3NVcxT2tiUUdWRU5rU0pxYW9CL0loRC9lWisxOCtJdzJrQ0Q1V0hNeVJLYXZ0WkRjdUxJcDJtM1BFdDNQaW5la0ZoUnMzVWE5SFdHdG5PUWl5TEZreXg3UUFRPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk3OTYyNDkzCWZpbGU6R3Vhbm1vLTIuMS4wLXg2NC1zZXR1cC5leGUKYzFHUTFyYXgvcHo1eVE4M2FGVXk2SDZaQUsyaGlZRGhDVmRXa0VHYjNXRFFBd09YQTUySnpCODhRa1JHcVNNNVlweS8xdUxLT0RucWVMb3FZLzBPQlE9PQo=";
    const NAME: &str = "Guanmo-2.1.0-x64-setup.exe";
    const DATA: &[u8] = b"demo update payload for signed data verification\n";
    #[test]
    fn accepts_exact_cli_signed_payload() {
        verify_file(&public_key(KEY).unwrap(), SIG, NAME, DATA).unwrap();
    }
    #[test]
    fn rejects_a_different_payload() {
        assert!(verify_file(&public_key(KEY).unwrap(), SIG, NAME, b"incomplete").is_err());
    }
    #[test]
    fn rejects_wrong_channel_or_version_even_for_valid_bytes() {
        for wrong in ["Guanmo-2.1.0-x64.msi", "Guanmo-3.0.0-x64-setup.exe"] {
            assert!(verify_file(&public_key(KEY).unwrap(), SIG, wrong, DATA).is_err());
        }
    }
    #[test]
    fn unusable_signature_or_key_fails_closed() {
        assert!(public_key("invalid").is_err());
        assert!(verify_file(&public_key(KEY).unwrap(), "invalid", NAME, DATA).is_err());
    }
}
