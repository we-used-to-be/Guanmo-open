//! Release channel identity and version checks. See tests below.
fn stable(s: &str) -> Option<[u64; 3]> {
    if s.len() > 64 {
        return None;
    }
    let mut n = [0; 3];
    let mut parts = s.split('.');
    for v in &mut n {
        let part = parts.next()?;
        if part.is_empty()
            || !part.bytes().all(|b| b.is_ascii_digit())
            || (part.starts_with('0') && part.len() > 1)
        {
            return None;
        }
        *v = part.parse().ok()?;
    }
    if parts.next().is_some() {
        None
    } else {
        Some(n)
    }
}
pub(super) fn new_stable_version(current: &str, requested: &str) -> bool {
    matches!((stable(current), stable(requested)), (Some(a),Some(b)) if b > a)
}
pub(super) fn classify(
    supported: bool,
    packaged: bool,
    marker: Option<&str>,
    key: bool,
) -> &'static str {
    // Package identity is independent of whether this CPU has GitHub artifacts.
    if packaged || marker == Some("store") {
        return "store";
    }
    if !supported {
        return "manual";
    }
    match (key, marker) {
        (true, Some("nsis")) => "nsis",
        (true, Some("msi")) => "msi",
        (true, Some("portable")) => "portable",
        _ => "manual",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_exact_new_stable_release_identifiers_enter_urls() {
        assert!(new_stable_version("1.14.0", "1.15.0"));
        assert!(new_stable_version("1.9.0", "1.10.0"));
        for bad in [
            "1.14.0",
            "0.0.9",
            "1.015.0",
            "v1.15.0",
            "1.15.0-rc.1",
            "1.15.0+meta",
            "1.15.0/abc",
            "1.15.0?foo",
            "1.15.0.1",
        ] {
            assert!(!new_stable_version("1.14.0", bad), "{bad}");
        }
    }
    #[test]
    fn packaged_windows_precedes_standalone_marker() {
        assert_eq!(classify(true, true, Some("nsis"), true), "store");
        assert_eq!(classify(true, false, Some("store"), false), "store");
        assert_eq!(classify(false, true, Some("nsis"), true), "store");
        assert_eq!(classify(false, false, Some("store"), false), "store");
        assert_eq!(classify(false, false, Some("nsis"), true), "manual");
    }
    #[test]
    fn unrecognized_build_or_missing_key_never_installs() {
        for marker in [None, Some("release"), Some("")] {
            assert_eq!(classify(true, false, marker, true), "manual");
        }
        for name in ["nsis", "msi", "portable"] {
            assert_eq!(classify(true, false, Some(name), false), "manual");
            assert_eq!(classify(false, false, Some(name), true), "manual");
            assert_eq!(classify(true, false, Some(name), true), name);
        }
    }
}
