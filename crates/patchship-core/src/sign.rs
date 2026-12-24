//! Request signing. The gateway checks the same text with Web Crypto.
//!
//! The key itself is never sent. Each request carries a key id, a timestamp, a
//! nonce and an HMAC-SHA256 over all of them plus the body hash.

use std::fmt;
use std::io;

use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

use crate::hash::ContentHash;

/// How far the two clocks may differ before a request is refused.
pub const MAX_CLOCK_SKEW_SECS: u64 = 300;

const PREFIX: &str = "psk1";

/// A per-project upload key: `psk1_<id>_<secret>`.
#[derive(Clone, PartialEq, Eq)]
pub struct UploadKey {
    id: String,
    secret: [u8; 32],
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
#[error("the upload key is not valid, run `patchship connect` to create a new one")]
pub struct BadKey;

impl UploadKey {
    pub fn generate() -> io::Result<Self> {
        let bytes: [u8; 36] = random()?;
        let (id, secret) = bytes.split_at(4);
        Ok(Self {
            id: hex(id),
            secret: secret.try_into().map_err(io::Error::other)?,
        })
    }

    pub fn parse(text: &str) -> Result<Self, BadKey> {
        let mut parts = text.trim().split('_');
        let (Some(PREFIX), Some(id), Some(secret), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err(BadKey);
        };
        let id_is_hex = id.len() == 8 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        let secret: ContentHash = secret.parse().map_err(|_| BadKey)?;
        if !id_is_hex {
            return Err(BadKey);
        }
        Ok(Self {
            id: id.to_owned(),
            secret: *secret.as_bytes(),
        })
    }

    /// The full key. Only for saving it as a secret, never for logs.
    pub fn reveal(&self) -> String {
        format!("{PREFIX}_{}_{}", self.id, hex(&self.secret))
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn sign(&self, request: &Request<'_>) -> String {
        let mut mac =
            Hmac::<Sha256>::new_from_slice(&self.secret).expect("HMAC takes any key size");
        mac.update(request.text().as_bytes());
        hex(&mac.finalize().into_bytes())
    }

    /// A link that works for five minutes. It gives the browser that opens it a
    /// cookie, so that this browser sees each save at once.
    pub fn developer_link(&self, site: &str, now: u64, preview: bool) -> String {
        let kind = if preview { "preview" } else { "live" };
        let host = site.split_once("://").map_or(site, |(_, host)| host);
        let expires = now + MAX_CLOCK_SKEW_SECS;
        let mut mac =
            Hmac::<Sha256>::new_from_slice(&self.secret).expect("HMAC takes any key size");
        mac.update(format!("patchship-developer-v1\nlink {kind}\n{host}\n{expires}").as_bytes());
        let signature = hex(&mac.finalize().into_bytes());
        format!("{site}/_patchship/developer?token={expires}.{signature}")
    }
}

/// Keeps the secret out of logs and panic messages.
impl fmt::Debug for UploadKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "UploadKey({}, secret hidden)", self.id)
    }
}

/// Everything the signature covers.
pub struct Request<'a> {
    pub method: &'a str,
    /// The path and query, for example `/_patchship/push`.
    pub path: &'a str,
    pub host: &'a str,
    pub timestamp: u64,
    pub nonce: &'a str,
    pub body: ContentHash,
}

impl Request<'_> {
    fn text(&self) -> String {
        format!(
            "patchship-v1\n{}\n{}\n{}\n{}\n{}\n{}",
            self.method, self.host, self.path, self.timestamp, self.nonce, self.body
        )
    }
}

pub fn nonce() -> io::Result<String> {
    random::<16>().map(|bytes| hex(&bytes))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn random<const N: usize>() -> io::Result<[u8; N]> {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).map_err(io::Error::other)?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str =
        "psk1_00c0ffee_000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";

    fn request<'a>(path: &'a str, nonce: &'a str, body: &[u8]) -> Request<'a> {
        Request {
            method: "POST",
            path,
            host: "example.com",
            timestamp: 1_800_000_000,
            nonce,
            body: ContentHash::of(body),
        }
    }

    #[test]
    fn a_key_round_trips_and_two_keys_differ() {
        let key = UploadKey::generate().unwrap();
        assert_eq!(UploadKey::parse(&key.reveal()).unwrap(), key);
        assert_ne!(UploadKey::generate().unwrap(), key);
        assert_ne!(nonce().unwrap(), nonce().unwrap());
    }

    #[test]
    fn bad_keys_are_refused() {
        for bad in [
            "",
            "psk1",
            "psk2_00c0ffee_00",
            &KEY[..KEY.len() - 1],
            &format!("{KEY}_x"),
        ] {
            assert_eq!(UploadKey::parse(bad), Err(BadKey), "{bad}");
        }
        assert!(UploadKey::parse(&format!("  {KEY}\n")).is_ok());
    }

    #[test]
    fn debug_output_never_shows_the_secret() {
        let key = UploadKey::parse(KEY).unwrap();
        let shown = format!("{key:?}");
        assert_eq!(shown, "UploadKey(00c0ffee, secret hidden)");
    }

    #[test]
    fn every_signed_part_changes_the_signature() {
        let key = UploadKey::parse(KEY).unwrap();
        let base = key.sign(&request("/_patchship/push", "n1", b"body"));
        assert_eq!(base, key.sign(&request("/_patchship/push", "n1", b"body")));
        assert_ne!(base, key.sign(&request("/_patchship/undo", "n1", b"body")));
        assert_ne!(base, key.sign(&request("/_patchship/push", "n2", b"body")));
        assert_ne!(base, key.sign(&request("/_patchship/push", "n1", b"b0dy")));
        let mut other_host = request("/_patchship/push", "n1", b"body");
        other_host.host = "evil.example";
        assert_ne!(base, key.sign(&other_host));
        let mut later = request("/_patchship/push", "n1", b"body");
        later.timestamp += 1;
        assert_ne!(base, key.sign(&later));
    }
}
