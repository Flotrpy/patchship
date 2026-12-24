//! Project-relative paths that look the same on every operating system.

use std::fmt;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};

/// A path relative to the project root, always written with `/`.
///
/// It can never point outside the root, so it is safe to use as a key in
/// manifests that are shared between Windows, macOS and Linux.
#[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct RelPath(String);

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
#[error("`{0}` is not a safe project-relative path")]
pub struct UnsafePath(pub String);

impl RelPath {
    pub fn new(text: impl Into<String>) -> Result<Self, UnsafePath> {
        let text = text.into();
        let safe = !text.is_empty()
            && !text.contains(['\\', '\0', ':'])
            && text
                .split('/')
                .all(|part| !part.is_empty() && part != "." && part != "..");
        if safe {
            Ok(Self(text))
        } else {
            Err(UnsafePath(text))
        }
    }

    /// Returns `None` when `path` is not inside `root`.
    pub fn from_root(root: &Path, path: &Path) -> Option<Self> {
        let mut parts = Vec::new();
        for component in path.strip_prefix(root).ok()?.components() {
            match component {
                Component::Normal(part) => parts.push(part.to_str()?),
                Component::CurDir => {}
                _ => return None,
            }
        }
        Self::new(parts.join("/")).ok()
    }

    pub fn to_abs(&self, root: &Path) -> PathBuf {
        let mut path = root.to_path_buf();
        path.extend(self.0.split('/'));
        path
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn file_name(&self) -> &str {
        self.0.rsplit('/').next().unwrap_or(&self.0)
    }

    /// The lowercase extension without the dot, or an empty string.
    pub fn extension(&self) -> String {
        match self.file_name().rsplit_once('.') {
            Some((stem, extension)) if !stem.is_empty() => extension.to_ascii_lowercase(),
            _ => String::new(),
        }
    }

    pub fn starts_with_dir(&self, dir: &str) -> bool {
        self.0
            .strip_prefix(dir)
            .is_some_and(|rest| rest.starts_with('/'))
    }
}

impl TryFrom<String> for RelPath {
    type Error = UnsafePath;

    fn try_from(text: String) -> Result<Self, Self::Error> {
        Self::new(text)
    }
}

impl From<RelPath> for String {
    fn from(path: RelPath) -> Self {
        path.0
    }
}

impl fmt::Display for RelPath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl fmt::Debug for RelPath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}", self.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_paths_that_could_escape_the_root() {
        for bad in [
            "",
            "..",
            "../a",
            "a/../b",
            "/etc/passwd",
            "a//b",
            "./a",
            "C:/x",
            "a\\b",
            "a/",
            "a\0b",
        ] {
            assert!(RelPath::new(bad).is_err(), "{bad:?} should be rejected");
        }
        for good in ["a", "src/App.tsx", "app/[slug]/page.tsx", "..a/b..", ".env"] {
            assert!(RelPath::new(good).is_ok(), "{good:?} should be accepted");
        }
    }

    #[test]
    fn a_manifest_cannot_smuggle_in_an_unsafe_path() {
        assert!(serde_json::from_str::<RelPath>("\"../secret\"").is_err());
        assert!(serde_json::from_str::<RelPath>("\"src/a.ts\"").is_ok());
    }

    #[test]
    fn converts_to_and_from_native_paths() {
        let root = std::env::temp_dir().join("site");
        let path = root.join("src").join("App.tsx");
        let rel = RelPath::from_root(&root, &path).unwrap();
        assert_eq!(rel.as_str(), "src/App.tsx");
        assert_eq!(rel.to_abs(&root), path);
        assert_eq!(RelPath::from_root(&root, &std::env::temp_dir()), None);
        assert_eq!(RelPath::from_root(&root, &root), None);
    }

    #[test]
    fn reads_extensions_and_folders() {
        let path = |text: &str| RelPath::new(text).unwrap();
        assert_eq!(path("a/Logo.PNG").extension(), "png");
        assert_eq!(path("a/.env").extension(), "");
        assert!(path("api/hello/main.go").starts_with_dir("api/hello"));
        assert!(!path("api/hello2/main.go").starts_with_dir("api/hello"));
    }
}
