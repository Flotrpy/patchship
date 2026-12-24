//! Turns a save into a live version: check, build, compare, upload.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use patchship_core::change::{Framework, Reason, changed_packages, needs_deploy};
use patchship_core::hash::{ContentHash, hash_files};
use patchship_core::index::Index;
use patchship_core::manifest::{FileInfo, Overlay, PROTOCOL, PushHeader, Tree, encode_pack};
use patchship_core::path::RelPath;

use crate::api::{Api, Refused, Usage};
use crate::config::Config;
use crate::handlers::{Handlers, check_host};
use crate::worker::{Built, Worker};

pub struct Shipper {
    root: PathBuf,
    config: Config,
    api: Api,
    worker: Worker,
    handlers: Handlers,
    base_id: ContentHash,
    base: Tree,
    /// Sources of the deployment that the worker has not been told about yet.
    new_sources: Option<serde_json::Value>,
    live: Option<String>,
    /// Versions this session has seen. Going back to one of them, as undo does,
    /// cannot hide anybody else's work.
    seen: BTreeSet<String>,
    stored: BTreeSet<ContentHash>,
    guard: Guard,
    /// Ships to the private preview instead of the live site.
    preview: bool,
    last: Option<Tree>,
}

pub enum Outcome {
    /// The build is the same as before, so there is nothing to show.
    NoChange,
    Live(Shipped),
    NeedsDeploy(BTreeSet<Reason>),
}

pub struct Shipped {
    pub version: String,
    /// Only the developer sees it.
    pub preview: bool,
    pub files: usize,
    pub bytes: usize,
    pub took: Duration,
    pub fresh: bool,
    pub usage: Usage,
}

/// Files that need a normal deploy when they change, as they were at the start.
#[derive(Default)]
struct Guard {
    files: BTreeMap<RelPath, ContentHash>,
    package_json: Option<String>,
}

impl Guard {
    fn read(root: &Path, index: &Index, framework: Framework) -> Self {
        let mut files: BTreeMap<RelPath, ContentHash> = index
            .iter()
            .filter(|(path, _)| needs_deploy(path, framework).is_some())
            .map(|(path, entry)| (path.clone(), entry.hash))
            .collect();
        // Files with secrets are ignored by Git, so the index does not have them.
        for entry in fs::read_dir(root).into_iter().flatten().flatten() {
            let name = entry.file_name();
            if let Some(path) = name.to_str().and_then(|name| RelPath::new(name).ok())
                && matches!(needs_deploy(&path, framework), Some(Reason::Environment(_)))
                && let Ok(hash) = ContentHash::of_file(&entry.path())
            {
                files.insert(path, hash);
            }
        }
        Self {
            files,
            package_json: fs::read_to_string(root.join("package.json")).ok(),
        }
    }

    /// Why the project can no longer be shipped live, compared with the start.
    fn reasons(&self, now: &Self, framework: Framework) -> BTreeSet<Reason> {
        let mut reasons: BTreeSet<Reason> = self
            .files
            .keys()
            .chain(now.files.keys())
            .filter(|path| self.files.get(*path) != now.files.get(*path))
            .filter_map(|path| needs_deploy(path, framework))
            .collect();
        if let (Some(old), Some(new)) = (&self.package_json, &now.package_json)
            && let Some(names) = changed_packages(old, new).filter(|names| !names.is_empty())
        {
            reasons.insert(Reason::Packages(names));
        }
        reasons
    }
}

/// Files that keep their name are answered by the host before PatchShip runs.
fn fixed_addresses(overlay: &Overlay, base: &Tree) -> impl Iterator<Item = Reason> {
    overlay
        .files
        .keys()
        .chain(&overlay.removed)
        .filter(|path| path.extension() != "html" && base.0.contains_key(*path))
        // A removed file with a hashed name is simply not used any more.
        .filter(|path| overlay.files.contains_key(*path))
        .map(|path| Reason::FixedAddress(path.clone()))
}

/// Reads a finished build. Returns its files and where each one is on disk.
fn read_build(
    folders: &[PathBuf],
    handlers: BTreeMap<RelPath, PathBuf>,
) -> Result<(Tree, BTreeMap<RelPath, PathBuf>)> {
    fn walk(root: &Path, folder: &Path, found: &mut BTreeMap<RelPath, PathBuf>) -> Result<()> {
        for entry in fs::read_dir(folder)? {
            let path = entry?.path();
            if path.is_dir() {
                walk(root, &path, found)?;
            } else {
                let rel = RelPath::from_root(root, &path).with_context(|| {
                    format!("{} has a name that cannot be shipped.", path.display())
                })?;
                found.insert(rel, path);
            }
        }
        Ok(())
    }
    let mut places = handlers;
    for folder in folders.iter().filter(|folder| folder.is_dir()) {
        walk(folder, folder, &mut places)?;
    }
    let paths: Vec<PathBuf> = places.values().cloned().collect();
    let mut tree = Tree::default();
    for ((rel, path), hash) in places.iter().zip(hash_files(&paths)) {
        let size = fs::metadata(path)?.len();
        tree.0.insert(rel.clone(), FileInfo { hash: hash?, size });
    }
    Ok((tree, places))
}

impl Shipper {
    pub fn start(
        root: &Path,
        config: Config,
        api: Api,
        index: &Index,
        preview: bool,
    ) -> Result<Self> {
        check_host(index, config.host())?;
        let status = api.status()?;
        let Some(base) = status.base else {
            bail!(
                "The live site was built without the PatchShip plugin. Deploy once: {}",
                config.host().deploy_command()
            );
        };
        let worker = Worker::start(root, config.framework())?;
        let missing: Vec<&str> = base
            .env
            .iter()
            .filter(|name| !worker.env.contains(name))
            .map(String::as_str)
            .collect();
        if !missing.is_empty() {
            bail!(
                "The live site uses variables that are missing on this computer: {}.\n\
                 A build from here would break the site. Add them to .env.production.local.",
                missing.join(", ")
            );
        }
        let guard = Guard::read(root, index, config.framework());
        Ok(Self {
            root: root.to_path_buf(),
            api,
            worker,
            handlers: Handlers::new(root),
            base_id: base.id,
            base: base.tree(),
            new_sources: base.next,
            seen: status
                .versions
                .iter()
                .map(|version| version.id.clone())
                .collect(),
            live: status.live,
            stored: status.stored,
            guard,
            preview,
            last: None,
            config,
        })
    }

    /// Builds once without shipping, so the first save is as fast as the rest.
    pub fn warm_up(&mut self, index: &Index) -> Result<()> {
        if let (Built::Files(folders), handlers) = self.build(index)? {
            self.last = Some(read_build(&folders, handlers)?.0);
        }
        Ok(())
    }

    /// Builds the site and the handlers at the same time.
    fn build(&mut self, index: &Index) -> Result<(Built, BTreeMap<RelPath, PathBuf>)> {
        let (handlers, limits) = (&self.handlers, &self.config.handlers);
        let (worker, sources) = (&mut self.worker, self.new_sources.as_ref());
        let (built, handlers) = std::thread::scope(|scope| {
            let handlers = scope.spawn(|| handlers.build(index, limits));
            let built = worker.build(sources);
            let stopped = || Err(anyhow::anyhow!("The handler build stopped unexpectedly."));
            (built, handlers.join().unwrap_or_else(|_| stopped()))
        });
        let built = built?;
        self.new_sources = None;
        Ok((built, handlers?))
    }

    pub fn ship(
        &mut self,
        index: &Index,
        sources: Vec<RelPath>,
        started: Instant,
    ) -> Result<Outcome> {
        let framework = self.config.framework();
        let reasons = self
            .guard
            .reasons(&Guard::read(&self.root, index, framework), framework);
        if !reasons.is_empty() {
            return Ok(Outcome::NeedsDeploy(reasons));
        }

        let (built, handlers) = self.build(index)?;
        let folders = match built {
            Built::Files(folders) => folders,
            Built::NeedsDeploy(texts) => {
                let reasons = texts.into_iter().map(Reason::Other).collect();
                return Ok(Outcome::NeedsDeploy(reasons));
            }
        };
        let (tree, places) = read_build(&folders, handlers)?;
        if self.last.as_ref() == Some(&tree) {
            return Ok(Outcome::NoChange);
        }
        let overlay = tree.overlay_on(&self.base);
        if self.live.is_none() && !self.preview && overlay == Overlay::default() {
            self.last = Some(tree);
            return Ok(Outcome::NoChange);
        }
        let fixed: BTreeSet<Reason> = fixed_addresses(&overlay, &self.base).collect();
        if !fixed.is_empty() {
            return Ok(Outcome::NeedsDeploy(fixed));
        }

        let files = overlay.files.len();
        let result = self.upload(&overlay, &places, &sources);
        let (changed, bytes) = match result {
            Err(error) if is_refused(&error, "missing-file") => {
                // The site cleaned up an old file. Ask what it has and resend.
                self.refresh()?;
                self.upload(&overlay, &places, &sources)?
            }
            Err(error) if is_refused(&error, "conflict") => {
                self.refresh()?;
                let undone = self
                    .live
                    .as_ref()
                    .is_none_or(|live| self.seen.contains(live));
                if !undone {
                    // Somebody else saved. The next save builds on theirs.
                    return Err(error);
                }
                self.upload(&overlay, &places, &sources)?
            }
            Err(error) => {
                if is_refused(&error, "base-changed") {
                    self.refresh()?;
                }
                return Err(error);
            }
            Ok(done) => done,
        };
        self.stored
            .extend(overlay.files.values().map(|file| file.hash));
        self.last = Some(tree);
        if !self.preview {
            self.live.clone_from(&changed.live);
        }
        self.seen.extend(changed.live.clone());
        Ok(Outcome::Live(Shipped {
            version: changed.live.unwrap_or_default(),
            preview: self.preview,
            files,
            bytes,
            took: started.elapsed(),
            fresh: changed.fresh,
            usage: changed.usage,
        }))
    }

    fn upload(
        &self,
        overlay: &Overlay,
        places: &BTreeMap<RelPath, PathBuf>,
        sources: &[RelPath],
    ) -> Result<(crate::api::Changed, usize)> {
        let header = PushHeader {
            protocol: PROTOCOL,
            base: self.base_id,
            parent: self.live.clone(),
            preview: self.preview,
            overlay: overlay.clone(),
            sources: sources.to_vec(),
            bodies: Vec::new(),
        };
        let pack = encode_pack(header, &self.stored, |path| {
            fs::read(places.get(path)?).ok()
        })?;
        self.api.push(&pack)
    }

    fn refresh(&mut self) -> Result<()> {
        let status = self.api.status()?;
        if let Some(base) = status.base {
            if self.base_id != base.id {
                self.new_sources.clone_from(&base.next);
            }
            self.base_id = base.id;
            self.base = base.tree();
        }
        self.live = status.live;
        self.stored = status.stored;
        Ok(())
    }
}

fn is_refused(error: &anyhow::Error, code: &str) -> bool {
    error
        .downcast_ref::<Refused>()
        .is_some_and(|refused| refused.code == code)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(files: &[(&str, &str)]) -> (tempfile::TempDir, Index) {
        let dir = tempfile::tempdir().unwrap();
        for (path, text) in files {
            let path = dir.path().join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
        let mut index = Index::default();
        index.refresh(dir.path());
        (dir, index)
    }

    #[test]
    fn a_changed_config_blocks_shipping_until_it_is_changed_back() {
        let (dir, mut index) = project(&[
            (".gitignore", ".env*"),
            (".env.production", "VITE_A=1"),
            ("vite.config.ts", "export default {}"),
            ("package.json", r#"{"dependencies":{"react":"19.0.0"}}"#),
            ("src/App.tsx", "1"),
        ]);
        let root = dir.path();
        let start = Guard::read(root, &index, Framework::Vite);
        let mut check = |path: &str, text: &str| {
            fs::write(root.join(path), text).unwrap();
            index.refresh(root);
            start.reasons(&Guard::read(root, &index, Framework::Vite), Framework::Vite)
        };
        assert!(check("src/App.tsx", "2").is_empty());
        assert!(matches!(
            check(".env.production", "VITE_A=2").first(),
            Some(Reason::Environment(_))
        ));
        assert!(check(".env.production", "VITE_A=1").is_empty());
        assert_eq!(check("vite.config.ts", "export default { a: 1 }").len(), 1);
        assert_eq!(
            check("package.json", r#"{"dependencies":{"react":"19.1.0"}}"#).len(),
            2
        );
    }

    #[test]
    fn only_files_that_keep_their_address_need_a_deploy() {
        let info = |text: &str| FileInfo::of(text.as_bytes());
        let tree = |files: &[(&str, &str)]| {
            Tree(
                files
                    .iter()
                    .map(|(path, text)| (RelPath::new(*path).unwrap(), info(text)))
                    .collect(),
            )
        };
        let base = tree(&[
            ("index.html", "1"),
            ("logo.svg", "1"),
            ("assets/a-1.js", "1"),
        ]);
        let moved = tree(&[
            ("index.html", "2"),
            ("logo.svg", "1"),
            ("assets/a-2.js", "2"),
        ]);
        assert_eq!(fixed_addresses(&moved.overlay_on(&base), &base).count(), 0);
        let logo = tree(&[
            ("index.html", "1"),
            ("logo.svg", "2"),
            ("assets/a-1.js", "1"),
        ]);
        let reasons: Vec<Reason> = fixed_addresses(&logo.overlay_on(&base), &base).collect();
        assert_eq!(
            reasons,
            [Reason::FixedAddress(RelPath::new("logo.svg").unwrap())]
        );
    }

    #[test]
    fn a_build_is_read_from_the_output_and_the_public_folder() {
        let (dir, _) = project(&[
            ("out/index.html", "x"),
            ("out/assets/a.js", "y"),
            ("public/logo.svg", "z"),
        ]);
        let folders = [
            dir.path().join("out"),
            dir.path().join("public"),
            dir.path().join("missing"),
        ];
        let (tree, places) = read_build(&folders, BTreeMap::new()).unwrap();
        let names: Vec<&str> = tree.0.keys().map(RelPath::as_str).collect();
        assert_eq!(names, ["assets/a.js", "index.html", "logo.svg"]);
        assert_eq!(places.len(), 3);
    }
}
