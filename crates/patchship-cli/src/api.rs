//! Talks to the gateway on the user's own site.

use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use flate2::Compression;
use flate2::write::GzEncoder;
use patchship_core::hash::ContentHash;
use patchship_core::manifest::{FileInfo, Tree};
use patchship_core::path::RelPath;
use patchship_core::sign::{Request, UploadKey, nonce};
use serde::Deserialize;
use serde::de::DeserializeOwned;

/// Hosts refuse request bodies above 4.5 MB.
const MAX_UPLOAD_BYTES: usize = 4_400_000;

pub struct Api {
    agent: ureq::Agent,
    url: String,
    host: String,
    key: UploadKey,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Base {
    pub id: ContentHash,
    pub files: BTreeMap<RelPath, FileInfo>,
    #[serde(default)]
    pub env: Vec<String>,
    /// For Next.js: the sources of the deployment, passed on to the worker.
    #[serde(default)]
    pub next: Option<serde_json::Value>,
}

impl Base {
    pub fn tree(&self) -> Tree {
        Tree(self.files.clone())
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct Usage {
    pub saves: u64,
    pub writes: u64,
}

#[derive(Clone, Debug, Deserialize)]
pub struct VersionInfo {
    pub id: String,
    pub at: u64,
    pub deployment: String,
    pub sources: Vec<RelPath>,
    pub changed: u64,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Status {
    pub live: Option<String>,
    pub deployment: String,
    pub base: Option<Base>,
    pub usage: Usage,
    pub stored: BTreeSet<ContentHash>,
    /// Files that visitors should be getting on top of the last deploy.
    #[serde(default)]
    pub expected: BTreeMap<RelPath, ContentHash>,
    pub versions: Vec<VersionInfo>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Changed {
    pub live: Option<String>,
    /// False when visitors may keep seeing the old version for a while.
    pub fresh: bool,
    pub usage: Usage,
}

/// What a visitor gets.
#[derive(Clone, Debug, Default)]
pub struct Visit {
    pub status: u16,
    pub version: Option<String>,
    pub server: String,
    pub age: u64,
    pub content_type: String,
    pub text: String,
}

/// An answer from the gateway that says no, with a reason for people.
#[derive(Debug, thiserror::Error, Deserialize)]
#[error("{message}")]
pub struct Refused {
    #[serde(rename = "error")]
    pub code: String,
    pub message: String,
}

impl Api {
    pub fn new(url: &str, key: UploadKey) -> Self {
        let config = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(30)))
            .timeout_connect(Some(Duration::from_secs(10)))
            // Errors carry a reason in the body, so they are read like answers.
            .http_status_as_error(false)
            // A redirect would change the signed address.
            .max_redirects(0)
            .user_agent(concat!("patchship/", env!("CARGO_PKG_VERSION")))
            .build();
        let host = url.split_once("://").map_or(url, |(_, host)| host);
        Self {
            agent: config.into(),
            url: url.to_owned(),
            host: host.to_owned(),
            key,
        }
    }

    pub fn status(&self) -> Result<Status> {
        self.call("GET", "/_patchship/status", &[])
    }

    /// Returns the answer and how many bytes were sent.
    pub fn push(&self, pack: &[u8]) -> Result<(Changed, usize)> {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(pack)?;
        let sent = encoder.finish()?;
        if sent.len() > MAX_UPLOAD_BYTES {
            bail!("This change is too large to ship live, even compressed. Use a normal deploy.");
        }
        Ok((self.call("POST", "/_patchship/push", &sent)?, sent.len()))
    }

    pub fn undo(&self, live: &str) -> Result<Changed> {
        let body = serde_json::to_vec(&serde_json::json!({ "live": live }))?;
        self.call("POST", "/_patchship/undo", &body)
    }

    /// Loads the page like a visitor: without the key and without cookies.
    pub fn visit(&self, path: &str) -> Result<Visit> {
        let mut response = self
            .agent
            .get(format!("{}{path}", self.url))
            .call()
            .with_context(|| format!("{} could not be reached", self.host))?;
        let header = |name: &str| {
            let value = response.headers().get(name)?;
            value.to_str().ok().map(str::to_owned)
        };
        Ok(Visit {
            version: header("x-patchship-version"),
            server: header("server").unwrap_or_default(),
            age: header("age").and_then(|age| age.parse().ok()).unwrap_or(0),
            content_type: header("content-type").unwrap_or_default(),
            status: response.status().as_u16(),
            text: response.body_mut().read_to_string().unwrap_or_default(),
        })
    }

    fn call<T: DeserializeOwned>(&self, method: &str, path: &str, body: &[u8]) -> Result<T> {
        let timestamp = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
        let nonce = nonce()?;
        let signature = self.key.sign(&Request {
            method,
            path,
            host: &self.host,
            timestamp,
            nonce: &nonce,
            body: ContentHash::of(body),
        });
        let address = format!("{}{path}", self.url);
        let headers = [
            ("x-patchship-key", self.key.id()),
            ("x-patchship-timestamp", &timestamp.to_string()),
            ("x-patchship-nonce", &nonce),
            ("x-patchship-signature", &signature),
        ];
        let result = if method == "GET" {
            let request = headers
                .iter()
                .fold(self.agent.get(&address), |request, (name, value)| {
                    request.header(*name, *value)
                });
            request.call()
        } else {
            let request = headers
                .iter()
                .fold(self.agent.post(&address), |request, (name, value)| {
                    request.header(*name, *value)
                });
            request.content_type("application/octet-stream").send(body)
        };
        let mut response = result.with_context(|| {
            format!(
                "{} could not be reached, check your internet connection",
                self.host
            )
        })?;
        let status = response.status().as_u16();
        if response.headers().contains_key("x-vercel-mitigated") {
            bail!(
                "Vercel's protection against attacks is blocking programs on {} right now. \
                 Wait a few minutes. If it stays, look at Firewall in the Vercel dashboard: \
                 Attack Mode also blocks PatchShip.",
                self.host
            );
        }
        let text = response
            .body_mut()
            .with_config()
            .limit(64 * 1024 * 1024)
            .read_to_string()
            .context("The answer from the site was cut off.")?;
        if status == 200 {
            return serde_json::from_str(&text).context(
                "The site answered in an unexpected way. Update patchship, then deploy once.",
            );
        }
        Err(match serde_json::from_str::<Refused>(&text) {
            Ok(refused) => refused.into(),
            Err(_) => anyhow::anyhow!(
                "{} answered with status {status} and without PatchShip. \
                 Run `patchship connect`, then deploy once.",
                self.host
            ),
        })
    }
}
