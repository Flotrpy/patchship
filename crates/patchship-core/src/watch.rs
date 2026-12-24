//! Watches the project and groups rapid saves together.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};

use crate::index::is_skipped_dir;
use crate::path::RelPath;

/// Ship once no new event arrived for this long.
pub const QUIET: Duration = Duration::from_millis(30);
/// Ship at the latest after this long, even if files keep changing.
pub const LONGEST: Duration = Duration::from_millis(400);

pub struct ProjectWatcher {
    root: PathBuf,
    events: Receiver<notify::Result<Event>>,
    watcher: RecommendedWatcher,
}

/// One group of saves.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Batch {
    pub paths: BTreeSet<RelPath>,
    /// The operating system dropped events, so the whole project must be checked.
    pub rescan: bool,
    /// When the first event of the group arrived.
    pub started: Instant,
}

/// Paths inside build output and package folders are never interesting.
fn is_watched(path: &RelPath) -> bool {
    !path.as_str().split('/').any(is_skipped_dir)
}

impl ProjectWatcher {
    pub fn start(root: &Path) -> notify::Result<Self> {
        let (sender, events) = mpsc::channel();
        let watcher = notify::recommended_watcher(move |event| {
            let _ = sender.send(event);
        })?;
        let mut this = Self {
            root: root.to_path_buf(),
            events,
            watcher,
        };
        if cfg!(target_os = "linux") {
            // inotify needs one watch per folder, so package folders are left out.
            this.watch_folders(root)?;
        } else {
            this.watcher.watch(root, RecursiveMode::Recursive)?;
        }
        Ok(this)
    }

    fn watch_folders(&mut self, folder: &Path) -> notify::Result<()> {
        self.watcher.watch(folder, RecursiveMode::NonRecursive)?;
        for entry in std::fs::read_dir(folder)?.flatten() {
            let is_dir = entry.file_type().is_ok_and(|kind| kind.is_dir());
            if is_dir && !entry.file_name().to_str().is_some_and(is_skipped_dir) {
                self.watch_folders(&entry.path())?;
            }
        }
        Ok(())
    }

    /// Waits for the next group of saves. Returns `None` after `timeout`.
    pub fn next_batch(&mut self, timeout: Duration) -> Option<Batch> {
        let deadline = Instant::now() + timeout;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let first = self.events.recv_timeout(left).ok()?;
            let mut batch = Batch {
                paths: BTreeSet::new(),
                rescan: false,
                started: Instant::now(),
            };
            self.collect(first, &mut batch);
            if batch.paths.is_empty() && !batch.rescan {
                continue;
            }
            while batch.started.elapsed() < LONGEST {
                match self.events.recv_timeout(QUIET) {
                    Ok(event) => self.collect(event, &mut batch),
                    Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => break,
                }
            }
            return Some(batch);
        }
    }

    fn collect(&mut self, event: notify::Result<Event>, batch: &mut Batch) {
        let Ok(event) = event else {
            batch.rescan = true;
            return;
        };
        batch.rescan |= event.need_rescan();
        if matches!(event.kind, EventKind::Access(_)) {
            return;
        }
        for path in &event.paths {
            let Some(rel) = RelPath::from_root(&self.root, path).filter(is_watched) else {
                continue;
            };
            if path.is_dir() {
                // A folder that was moved in or created brings files with it.
                if !matches!(event.kind, EventKind::Modify(_)) || cfg!(target_os = "linux") {
                    batch.rescan = true;
                    if cfg!(target_os = "linux") {
                        let _ = self.watch_folders(path);
                    }
                }
            } else {
                batch.paths.insert(rel);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::thread::sleep;

    const WAIT: Duration = Duration::from_secs(5);

    fn start() -> (tempfile::TempDir, PathBuf, ProjectWatcher) {
        let dir = tempfile::tempdir().unwrap();
        // macOS reports real paths, and its temp folder is a link.
        let root = dir.path().canonicalize().unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::write(root.join("src/App.tsx"), "1").unwrap();
        let watcher = ProjectWatcher::start(&root).unwrap();
        sleep(Duration::from_millis(100));
        (dir, root, watcher)
    }

    /// Collects batches until every wanted path was seen.
    fn wait_for(watcher: &mut ProjectWatcher, wanted: &[&str]) -> usize {
        let mut missing: BTreeSet<&str> = wanted.iter().copied().collect();
        let mut batches = 0;
        while !missing.is_empty() {
            let batch = watcher
                .next_batch(WAIT)
                .unwrap_or_else(|| panic!("never saw {missing:?}"));
            batches += 1;
            missing.retain(|path| !batch.paths.contains(&RelPath::new(*path).unwrap()));
        }
        batches
    }

    #[test]
    fn a_save_is_reported() {
        let (_dir, root, mut watcher) = start();
        fs::write(root.join("src/App.tsx"), "2").unwrap();
        wait_for(&mut watcher, &["src/App.tsx"]);
    }

    #[test]
    fn a_save_through_a_temporary_file_is_reported() {
        let (_dir, root, mut watcher) = start();
        fs::write(root.join("src/App.tsx.tmp"), "2").unwrap();
        fs::rename(root.join("src/App.tsx.tmp"), root.join("src/App.tsx")).unwrap();
        wait_for(&mut watcher, &["src/App.tsx"]);
    }

    #[test]
    fn package_folders_are_ignored() {
        let (_dir, root, mut watcher) = start();
        fs::write(root.join("node_modules/pkg/index.js"), "1").unwrap();
        fs::write(root.join("src/after.ts"), "1").unwrap();
        while let Some(batch) = watcher.next_batch(Duration::from_millis(500)) {
            assert!(
                batch
                    .paths
                    .iter()
                    .all(|path| !path.as_str().contains("node_modules"))
            );
        }
    }

    #[test]
    fn rapid_saves_become_few_batches() {
        let (_dir, root, mut watcher) = start();
        let names: Vec<String> = (0..20).map(|n| format!("src/file{n}.ts")).collect();
        for name in &names {
            fs::write(root.join(name), "1").unwrap();
        }
        let wanted: Vec<&str> = names.iter().map(String::as_str).collect();
        let batches = wait_for(&mut watcher, &wanted);
        assert!(batches <= 3, "20 rapid saves became {batches} batches");
    }

    #[test]
    fn files_in_a_new_folder_are_noticed() {
        let (_dir, root, mut watcher) = start();
        fs::create_dir(root.join("src/ui")).unwrap();
        sleep(Duration::from_millis(100));
        fs::write(root.join("src/ui/Card.tsx"), "1").unwrap();
        let mut seen = false;
        while let Some(batch) = watcher.next_batch(Duration::from_millis(800)) {
            seen |= batch.rescan
                || batch
                    .paths
                    .contains(&RelPath::new("src/ui/Card.tsx").unwrap());
        }
        assert!(seen);
    }
}
