//! Compiles API handlers written in Rust or Go to WebAssembly.
//!
//! A handler is a folder in `handlers/` with a `Cargo.toml` or a `go.mod`. Its
//! name is the folder's name, and it answers at `/api/<name>`.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{Context, Result, bail};
use patchship_core::change::Host;
use patchship_core::hash::ContentHash;
use patchship_core::index::Index;
use patchship_core::path::RelPath;
use serde::{Deserialize, Serialize};

/// What a handler may use. The defaults are in the gateway.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Limits {
    /// Names of the variables on the host that the handler may read.
    #[serde(default)]
    pub env: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_mb: Option<u32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Language {
    Rust,
    Go,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Handler {
    name: String,
    language: Language,
    /// Changes whenever a source file of the handler changes.
    sources: ContentHash,
}

/// Finds the handlers and what they are made of.
fn find(index: &Index) -> Result<Vec<Handler>> {
    let mut files: BTreeMap<&str, Vec<(&str, ContentHash)>> = BTreeMap::new();
    for (path, entry) in index.iter() {
        if let Some((name, file)) = path
            .as_str()
            .strip_prefix("handlers/")
            .and_then(|rest| rest.split_once('/'))
        {
            files.entry(name).or_default().push((file, entry.hash));
        }
    }
    let mut found = Vec::new();
    for (name, files) in files {
        let has = |wanted: &str| files.iter().any(|(file, _)| *file == wanted);
        let language = match (has("Cargo.toml"), has("go.mod")) {
            (true, _) => Language::Rust,
            (false, true) => Language::Go,
            (false, false) => continue,
        };
        let is_plain = name
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-'))
            && !name.starts_with('-');
        if !is_plain || name == "patchship" {
            bail!(
                "handlers/{name} needs another name: lowercase letters, numbers and dashes only."
            );
        }
        let text: String = files
            .iter()
            .map(|(file, hash)| format!("{file} {hash}\n"))
            .collect();
        found.push(Handler {
            name: name.to_owned(),
            language,
            sources: ContentHash::of(text.as_bytes()),
        });
    }
    Ok(found)
}

pub struct Handlers {
    root: PathBuf,
}

/// Cloudflare does not let a Worker compile WebAssembly that arrives later.
pub fn check_host(index: &Index, host: Host) -> Result<()> {
    if host == Host::Cloudflare
        && let Some(handler) = find(index)?.first()
    {
        bail!(
            "handlers/{} cannot run on Cloudflare, which does not allow new programs without a deploy.",
            handler.name
        );
    }
    Ok(())
}

impl Handlers {
    pub fn new(root: &Path) -> Self {
        Self {
            root: root.to_path_buf(),
        }
    }

    /// Returns the finished files by their path in the version. Handlers that
    /// did not change are not compiled again.
    pub fn build(
        &self,
        index: &Index,
        limits: &BTreeMap<String, Limits>,
    ) -> Result<BTreeMap<RelPath, PathBuf>> {
        let handlers = find(index)?;
        if let Some(name) = limits
            .keys()
            .find(|name| !handlers.iter().any(|handler| handler.name == **name))
        {
            bail!("patchship.json has settings for the handler `{name}`, which does not exist.");
        }
        let folder = self.root.join(".patchship/handlers");
        if !handlers.is_empty() {
            fs::create_dir_all(&folder)?;
        }
        let built: Vec<Result<PathBuf>> = std::thread::scope(|scope| {
            let jobs: Vec<_> = handlers
                .iter()
                .map(|handler| {
                    let folder = &folder;
                    scope.spawn(move || self.compile(handler, folder))
                })
                .collect();
            jobs.into_iter()
                .map(|job| {
                    job.join()
                        .unwrap_or_else(|_| bail!("A compiler thread stopped."))
                })
                .collect()
        });
        let mut files = BTreeMap::new();
        for (handler, wasm) in handlers.iter().zip(built) {
            files.insert(
                RelPath::new(format!("_handlers/{}.wasm", handler.name))?,
                wasm?,
            );
            if let Some(limits) = limits.get(&handler.name) {
                let path = folder.join(format!("{}.json", handler.name));
                fs::write(&path, serde_json::to_vec(limits)?)?;
                files.insert(
                    RelPath::new(format!("_handlers/{}.json", handler.name))?,
                    path,
                );
            }
        }
        Ok(files)
    }

    fn compile(&self, handler: &Handler, folder: &Path) -> Result<PathBuf> {
        let done = folder.join(format!("{}-{}.wasm", handler.name, handler.sources.short()));
        if done.is_file() {
            return Ok(done);
        }
        let sources = self.root.join("handlers").join(&handler.name);
        let partial = folder.join(format!("{}.partial.wasm", handler.name));
        match handler.language {
            Language::Rust => {
                let target = self.root.join(".patchship/cargo");
                let mut command = Command::new("cargo");
                command
                    .args([
                        "build",
                        "--release",
                        "--quiet",
                        "--target",
                        "wasm32-wasip1",
                        "--message-format=json-render-diagnostics",
                    ])
                    .env("CARGO_TARGET_DIR", &target)
                    // These make a rebuild after a small edit quick.
                    .env("CARGO_PROFILE_RELEASE_INCREMENTAL", "true")
                    .env("CARGO_PROFILE_RELEASE_OPT_LEVEL", "s")
                    .env("CARGO_PROFILE_RELEASE_STRIP", "true");
                let hint = "Install Rust from https://rustup.rs, then run: rustup target add wasm32-wasip1";
                let printed = run(command, &sources, &handler.name, hint)?;
                let wasm = executable(&printed).with_context(|| {
                    format!(
                        "handlers/{} did not build a program. It needs a src/main.rs.",
                        handler.name
                    )
                })?;
                fs::copy(wasm, &partial)?;
            }
            Language::Go => {
                let mut command = Command::new("go");
                command
                    .args(["build", "-trimpath", "-ldflags=-s -w", "-o"])
                    .arg(&partial)
                    .arg(".")
                    .env("GOOS", "wasip1")
                    .env("GOARCH", "wasm");
                run(
                    command,
                    &sources,
                    &handler.name,
                    "Install Go from https://go.dev/dl",
                )?;
            }
        }
        remove_older(folder, &handler.name);
        fs::rename(&partial, &done)?;
        Ok(done)
    }
}

/// Runs a compiler. Its messages are the best explanation of what is wrong.
fn run(mut command: Command, folder: &Path, name: &str, hint: &str) -> Result<String> {
    let output = command
        .current_dir(folder)
        .stdin(Stdio::null())
        .output()
        .with_context(|| format!("handlers/{name} could not be compiled. {hint}"))?;
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).into_owned());
    }
    let errors = String::from_utf8_lossy(&output.stderr);
    if errors.contains("can't find crate for `std`")
        || errors.contains("target may not be installed")
    {
        bail!("Rust cannot build for WebAssembly yet. Run: rustup target add wasm32-wasip1");
    }
    bail!("handlers/{name} does not compile:\n{}", errors.trim())
}

/// Reads where Cargo put the program.
fn executable(printed: &str) -> Option<PathBuf> {
    printed
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .filter(|message| message["reason"] == "compiler-artifact")
        .filter_map(|message| message["executable"].as_str().map(PathBuf::from))
        .next_back()
}

fn remove_older(folder: &Path, name: &str) {
    for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
        let file = entry.file_name();
        let hash = file.to_str().and_then(|file| {
            file.strip_prefix(name)?
                .strip_prefix('-')?
                .strip_suffix(".wasm")
        });
        // The hash has no dash, so `hello` never matches `hello-go`.
        if hash.is_some_and(|hash| hash.len() == 12 && !hash.contains('-')) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn index(files: &[&str]) -> (tempfile::TempDir, Index) {
        let dir = tempfile::tempdir().unwrap();
        for file in files {
            let path = dir.path().join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, file).unwrap();
        }
        let mut index = Index::default();
        index.refresh(dir.path());
        (dir, index)
    }

    #[test]
    fn finds_handlers_by_their_project_file() {
        let (dir, mut index) = index(&[
            "handlers/a/Cargo.toml",
            "handlers/a/src/main.rs",
            "handlers/b/go.mod",
            "handlers/notes/readme.md",
            "handlers/readme.md",
            "src/App.tsx",
        ]);
        let found = find(&index).unwrap();
        let names: Vec<_> = found
            .iter()
            .map(|handler| (handler.name.as_str(), handler.language))
            .collect();
        assert_eq!(names, [("a", Language::Rust), ("b", Language::Go)]);

        fs::write(dir.path().join("handlers/a/src/main.rs"), "new").unwrap();
        index.refresh(dir.path());
        let changed = find(&index).unwrap();
        assert_ne!(changed[0].sources, found[0].sources);
        assert_eq!(changed[1], found[1]);
    }

    #[test]
    fn refuses_names_that_cannot_be_an_address() {
        for name in ["Hello", "a_b", "patchship"] {
            let (_dir, index) = index(&[&format!("handlers/{name}/go.mod")]);
            assert!(
                find(&index)
                    .unwrap_err()
                    .to_string()
                    .contains("another name"),
                "{name}"
            );
        }
    }

    #[test]
    fn removes_only_older_builds_of_the_same_handler() {
        let dir = tempfile::tempdir().unwrap();
        for file in [
            "hello-0123456789ab.wasm",
            "hello-go-0123456789ab.wasm",
            "hello.json",
        ] {
            fs::write(dir.path().join(file), "").unwrap();
        }
        remove_older(dir.path(), "hello");
        assert!(!dir.path().join("hello-0123456789ab.wasm").exists());
        assert!(
            dir.path().join("hello-go-0123456789ab.wasm").exists()
                && dir.path().join("hello.json").exists()
        );
    }
}
