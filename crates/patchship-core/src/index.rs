//! The file index: which files exist, their hashes and their raw imports.
//!
//! The index is saved between runs. A file is read again only when its size or
//! modification time changed.

use std::collections::BTreeMap;
use std::fs::{self, Metadata};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use ignore::{WalkBuilder, WalkState};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use crate::hash::ContentHash;
use crate::imports::{self, Imports};
use crate::path::RelPath;

/// Bump this when `Entry` or import extraction changes, so old caches are dropped.
const FORMAT: u32 = 1;

/// Files changed this close to the last save are always read again, because a
/// second write could have kept the same size and timestamp.
const RACY_WINDOW: Duration = Duration::from_secs(2);

/// Folders that never hold source files, even without a `.gitignore`.
const SKIPPED_DIRS: [&str; 13] = [
    ".git",
    "node_modules",
    ".patchship",
    ".next",
    ".vercel",
    ".netlify",
    ".wrangler",
    ".open-next",
    ".turbo",
    "dist",
    "out",
    "target",
    "coverage",
];

pub fn is_skipped_dir(name: &str) -> bool {
    SKIPPED_DIRS.contains(&name)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Entry {
    pub hash: ContentHash,
    pub size: u64,
    modified_ns: u64,
    pub imports: Imports,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Index {
    format: u32,
    saved_ns: u64,
    files: BTreeMap<RelPath, Entry>,
}

/// What differs between two looks at the project.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Delta {
    pub added: Vec<RelPath>,
    pub changed: Vec<RelPath>,
    pub removed: Vec<RelPath>,
}

impl Delta {
    pub fn is_empty(&self) -> bool {
        self.added.is_empty() && self.changed.is_empty() && self.removed.is_empty()
    }

    pub fn paths(&self) -> impl Iterator<Item = &RelPath> {
        self.added.iter().chain(&self.changed).chain(&self.removed)
    }
}

fn nanos(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_nanos() as u64)
}

fn modified_ns(meta: &Metadata) -> u64 {
    meta.modified().map_or(0, nanos)
}

/// Editors on Windows can hold a file open for a moment while saving.
fn read_with_retry(path: &Path) -> io::Result<Vec<u8>> {
    for wait_ms in [2, 8, 25] {
        match fs::read(path) {
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                std::thread::sleep(Duration::from_millis(wait_ms));
            }
            result => return result,
        }
    }
    fs::read(path)
}

fn read_entry(root: &Path, path: &RelPath) -> io::Result<Entry> {
    let abs = path.to_abs(root);
    // The time is taken before reading. If the file changes in between, the
    // next refresh sees a newer time and reads it again.
    let meta = fs::metadata(&abs)?;
    let bytes = read_with_retry(&abs)?;
    Ok(Entry {
        hash: ContentHash::of(&bytes),
        size: meta.len(),
        modified_ns: modified_ns(&meta),
        imports: imports::extract(path, &bytes),
    })
}

/// Lists the project's files, skipping build output and ignored files.
pub fn list_files(root: &Path) -> Vec<(RelPath, Metadata)> {
    let found = Mutex::new(Vec::new());
    WalkBuilder::new(root)
        .hidden(false)
        .require_git(false)
        .follow_links(false)
        .filter_entry(|entry| {
            entry.depth() == 0
                || !entry.file_type().is_some_and(|kind| kind.is_dir())
                || !entry.file_name().to_str().is_some_and(is_skipped_dir)
        })
        .build_parallel()
        .run(|| {
            Box::new(|entry| {
                if let Ok(entry) = entry
                    && entry.file_type().is_some_and(|kind| kind.is_file())
                    && let Some(path) = RelPath::from_root(root, entry.path())
                    && let Ok(meta) = entry.metadata()
                    && let Ok(mut found) = found.lock()
                {
                    found.push((path, meta));
                }
                WalkState::Continue
            })
        });
    let mut found = found.into_inner().unwrap_or_default();
    found.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    found
}

impl Index {
    pub fn cache_path(root: &Path) -> PathBuf {
        root.join(".patchship").join("cache").join("index.json")
    }

    /// Loads the saved index. A missing, old or damaged cache gives an empty one.
    pub fn load(root: &Path) -> Self {
        fs::read(Self::cache_path(root))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Self>(&bytes).ok())
            .filter(|index| index.format == FORMAT)
            .unwrap_or_default()
    }

    pub fn save(&mut self, root: &Path) -> io::Result<()> {
        self.format = FORMAT;
        self.saved_ns = nanos(SystemTime::now());
        let path = Self::cache_path(root);
        fs::create_dir_all(path.parent().unwrap_or(root))?;
        let partial = path.with_extension("tmp");
        fs::write(&partial, serde_json::to_vec(self)?)?;
        fs::rename(partial, path)
    }

    pub fn get(&self, path: &RelPath) -> Option<&Entry> {
        self.files.get(path)
    }

    pub fn iter(&self) -> impl Iterator<Item = (&RelPath, &Entry)> {
        self.files.iter()
    }

    /// The part of the index below one folder, with paths relative to it. Used
    /// for one app of a monorepo.
    pub fn below(&self, folder: &str) -> Self {
        let inside = |(path, entry): (&RelPath, &Entry)| {
            let rest = path.as_str().strip_prefix(folder)?.strip_prefix('/')?;
            Some((RelPath::new(rest).ok()?, entry.clone()))
        };
        Self {
            files: self.files.iter().filter_map(inside).collect(),
            ..Self::default()
        }
    }

    pub fn len(&self) -> usize {
        self.files.len()
    }

    pub fn is_empty(&self) -> bool {
        self.files.is_empty()
    }

    /// Looks at the whole project and reads every file that may have changed.
    pub fn refresh(&mut self, root: &Path) -> Delta {
        let listed = list_files(root);
        let racy_after = self.saved_ns.saturating_sub(RACY_WINDOW.as_nanos() as u64);
        let stale: Vec<&RelPath> = listed
            .iter()
            .filter(|(path, meta)| {
                self.files.get(path).is_none_or(|entry| {
                    entry.size != meta.len()
                        || entry.modified_ns != modified_ns(meta)
                        || entry.modified_ns >= racy_after
                })
            })
            .map(|(path, _)| path)
            .collect();
        let read: Vec<_> = stale
            .par_iter()
            .filter_map(|path| Some(((*path).clone(), read_entry(root, path).ok()?)))
            .collect();

        let mut delta = Delta::default();
        let removed: Vec<RelPath> = self
            .files
            .keys()
            .filter(|path| {
                listed
                    .binary_search_by(|(other, _)| other.cmp(path))
                    .is_err()
            })
            .cloned()
            .collect();
        for path in removed {
            self.files.remove(&path);
            delta.removed.push(path);
        }
        for (path, entry) in read {
            self.put(path, entry, &mut delta);
        }
        delta
    }

    /// Looks only at the given paths. Used after a file watcher event.
    pub fn refresh_paths(&mut self, root: &Path, paths: &[RelPath]) -> Delta {
        let mut delta = Delta::default();
        for path in paths {
            match read_entry(root, path) {
                Ok(entry) => self.put(path.clone(), entry, &mut delta),
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    if self.files.remove(path).is_some() {
                        delta.removed.push(path.clone());
                    }
                }
                // Folders and files that are still locked are picked up later.
                Err(_) => {}
            }
        }
        delta
    }

    fn put(&mut self, path: RelPath, entry: Entry, delta: &mut Delta) {
        let hash = entry.hash;
        match self.files.insert(path.clone(), entry) {
            None => delta.added.push(path),
            Some(old) if old.hash != hash => delta.changed.push(path),
            Some(_) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, path: &str, text: &str) -> RelPath {
        let path = RelPath::new(path).unwrap();
        let abs = path.to_abs(root);
        fs::create_dir_all(abs.parent().unwrap()).unwrap();
        fs::write(abs, text).unwrap();
        path
    }

    #[test]
    fn lists_sources_and_skips_output_and_ignored_files() {
        let dir = tempfile::tempdir().unwrap();
        for path in [
            "src/App.tsx",
            ".env.example",
            "node_modules/react/index.js",
            "dist/index.html",
            "secret.txt",
            "packages/a/node_modules/b.js",
            ".patchship/cache/index.json",
        ] {
            write(dir.path(), path, "x");
        }
        write(dir.path(), ".gitignore", "secret.txt\n");
        let listed: Vec<String> = list_files(dir.path())
            .into_iter()
            .map(|(path, _)| path.to_string())
            .collect();
        assert_eq!(listed, [".env.example", ".gitignore", "src/App.tsx"]);
    }

    #[test]
    fn refresh_reports_added_changed_and_removed_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let kept = write(root, "kept.ts", "1");
        let edited = write(root, "edited.ts", "1");
        let gone = write(root, "gone.ts", "1");
        let mut index = Index::default();
        assert_eq!(index.refresh(root).added.len(), 3);
        assert!(index.refresh(root).is_empty());

        write(root, "edited.ts", "2");
        fs::remove_file(gone.to_abs(root)).unwrap();
        let new = write(root, "new.ts", "1");
        let delta = index.refresh(root);
        assert_eq!(
            (delta.added, delta.changed, delta.removed),
            (vec![new], vec![edited], vec![gone])
        );
        assert!(index.get(&kept).is_some());
    }

    #[test]
    fn a_save_without_a_content_change_is_not_a_change() {
        let dir = tempfile::tempdir().unwrap();
        let path = write(dir.path(), "a.ts", "same");
        let mut index = Index::default();
        index.refresh(dir.path());
        write(dir.path(), "a.ts", "same");
        assert!(index.refresh_paths(dir.path(), &[path]).is_empty());
    }

    #[test]
    fn a_same_size_edit_right_after_saving_the_cache_is_still_seen() {
        let dir = tempfile::tempdir().unwrap();
        let path = write(dir.path(), "a.ts", "left");
        let mut index = Index::default();
        index.refresh(dir.path());
        index.save(dir.path()).unwrap();

        let time = fs::metadata(path.to_abs(dir.path()))
            .unwrap()
            .modified()
            .unwrap();
        write(dir.path(), "a.ts", "mid!");
        let file = fs::File::options()
            .write(true)
            .open(path.to_abs(dir.path()))
            .unwrap();
        file.set_modified(time).unwrap();
        drop(file);

        let mut loaded = Index::load(dir.path());
        assert_eq!(loaded.refresh(dir.path()).changed, [path]);
    }

    #[test]
    fn a_damaged_or_old_cache_is_ignored() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "a.ts", "1");
        let mut index = Index::default();
        index.refresh(dir.path());
        index.save(dir.path()).unwrap();
        assert_eq!(Index::load(dir.path()).len(), 1);

        let cache = Index::cache_path(dir.path());
        let text = fs::read_to_string(&cache).unwrap();
        fs::write(&cache, text.replace("\"format\":1", "\"format\":0")).unwrap();
        assert!(Index::load(dir.path()).is_empty());
        fs::write(&cache, &text[..text.len() / 2]).unwrap();
        assert!(Index::load(dir.path()).is_empty());
    }
}
