//! Project settings and the upload key.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use patchship_core::change::{Framework, Host};
use patchship_core::sign::UploadKey;
use serde::{Deserialize, Serialize};

use crate::handlers::Limits;

pub const CONFIG_FILE: &str = "patchship.json";
pub const KEY_VARIABLE: &str = "PATCHSHIP_KEY";

/// Written by `patchship connect`. Holds no secrets, so it can be committed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    #[serde(rename = "$schema", skip_serializing_if = "Option::is_none", default)]
    pub schema: Option<String>,
    pub host: HostName,
    pub framework: FrameworkName,
    /// The address of the live site, without a slash at the end.
    pub url: String,
    /// The host's id of the project. The upload key is saved under it.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub project: Option<String>,
    /// The host's id of the store, so that `disconnect` can offer to delete it.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub store: Option<String>,
    /// Settings for handlers in `handlers/`, by name.
    #[serde(skip_serializing_if = "BTreeMap::is_empty", default)]
    pub handlers: BTreeMap<String, Limits>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HostName {
    Vercel,
    Netlify,
    Cloudflare,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FrameworkName {
    Vite,
    Next,
}

impl From<HostName> for Host {
    fn from(name: HostName) -> Self {
        match name {
            HostName::Vercel => Self::Vercel,
            HostName::Netlify => Self::Netlify,
            HostName::Cloudflare => Self::Cloudflare,
        }
    }
}

impl Config {
    pub fn host(&self) -> Host {
        self.host.into()
    }

    pub fn framework(&self) -> Framework {
        match self.framework {
            FrameworkName::Vite => Framework::Vite,
            FrameworkName::Next => Framework::Next,
        }
    }

    /// What the upload key is called in the keychain.
    pub fn key_name(&self) -> String {
        self.project.clone().unwrap_or_else(|| self.url.clone())
    }

    pub fn save(&self, root: &Path) -> Result<()> {
        let text = serde_json::to_string_pretty(self)? + "\n";
        fs::write(root.join(CONFIG_FILE), text).context("patchship.json could not be written.")
    }

    pub fn load(root: &Path) -> Result<Self> {
        let path = root.join(CONFIG_FILE);
        let text = fs::read_to_string(&path).with_context(|| {
            format!("There is no {CONFIG_FILE} here. Run `patchship connect` first.")
        })?;
        let config: Self = serde_json::from_str(&text).with_context(|| {
            format!("{CONFIG_FILE} has a mistake. Fix it or run `patchship connect`.")
        })?;
        let is_local = config.url.starts_with("http://localhost:")
            || config.url.starts_with("http://127.0.0.1:");
        if !(config.url.starts_with("https://") || is_local) || config.url.ends_with('/') {
            bail!("`url` in {CONFIG_FILE} must start with https:// and not end with a slash.");
        }
        Ok(config)
    }
}

/// Finds the project folder: the nearest one upward with a `patchship.json`.
pub fn find_root(start: &Path) -> Option<PathBuf> {
    start
        .ancestors()
        .find(|folder| folder.join(CONFIG_FILE).is_file())
        .map(Path::to_path_buf)
}

/// The key comes from the environment in CI, and from the system keychain on a
/// developer's computer. It is never written to a file or printed.
pub fn load_key(config: &Config) -> Result<UploadKey> {
    let text = match std::env::var(KEY_VARIABLE) {
        Ok(text) => text,
        Err(_) => keychain(&config.key_name())?
            .get_password()
            .with_context(|| {
                format!(
                    "There is no upload key for {} on this computer. Run `patchship connect`, \
                 or set {KEY_VARIABLE} in CI.",
                    config.url
                )
            })?,
    };
    // While a key is being replaced, the variable may hold two. The first is new.
    let first = text.split(',').next().unwrap_or_default();
    Ok(UploadKey::parse(first)?)
}

pub fn keychain(name: &str) -> Result<keyring::Entry> {
    keyring::Entry::new("patchship", name).context("The system keychain could not be opened.")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn load(text: &str) -> Result<Config> {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join(CONFIG_FILE), text).unwrap();
        Config::load(dir.path())
    }

    #[test]
    fn reads_a_config_and_explains_mistakes() {
        let good = r#"{"host":"vercel","framework":"vite","url":"https://a.example"}"#;
        assert_eq!(load(good).unwrap().host(), Host::Vercel);
        for (bad, message) in [
            (
                good.replace("https://a.example", "https://a.example/"),
                "not end with a slash",
            ),
            (good.replace("https", "http"), "must start with https"),
            (good.replace("vercel", "heroku"), "has a mistake"),
        ] {
            let error = format!("{:#}", load(&bad).unwrap_err());
            assert!(error.contains(message), "{error}");
        }
    }

    #[test]
    fn finds_the_project_from_a_folder_inside_it() {
        let dir = tempfile::tempdir().unwrap();
        let inner = dir.path().join("src/ui");
        fs::create_dir_all(&inner).unwrap();
        assert_eq!(find_root(&inner), None);
        fs::write(dir.path().join(CONFIG_FILE), "{}").unwrap();
        assert_eq!(find_root(&inner).as_deref(), Some(dir.path()));
    }
}
