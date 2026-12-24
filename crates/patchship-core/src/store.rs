//! A store on disk, for tests, offline work and remembering build output.

use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::hash::ContentHash;

pub struct LocalStore {
    root: PathBuf,
}

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("the live version changed while this save was being shipped")]
    Conflict,
    #[error("stored file {0} is damaged")]
    Damaged(ContentHash),
    #[error(transparent)]
    Io(#[from] io::Error),
}

static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);

/// Writes next to the target and renames, so readers never see half a file.
fn write_whole(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let number = NEXT_TEMP.fetch_add(1, Ordering::Relaxed);
    let partial = path.with_extension(format!("{}-{number}.tmp", std::process::id()));
    fs::write(&partial, bytes)?;
    fs::rename(&partial, path).inspect_err(|_| {
        let _ = fs::remove_file(&partial);
    })
}

fn found<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

impl LocalStore {
    pub fn open(root: impl Into<PathBuf>) -> io::Result<Self> {
        let root = root.into();
        fs::create_dir_all(root.join("objects"))?;
        Ok(Self { root })
    }

    fn object_path(&self, hash: &ContentHash) -> PathBuf {
        let name = hash.to_string();
        self.root.join("objects").join(&name[..2]).join(&name[2..])
    }

    pub fn has(&self, hash: &ContentHash) -> bool {
        self.object_path(hash).is_file()
    }

    pub fn put(&self, bytes: &[u8]) -> io::Result<ContentHash> {
        let hash = ContentHash::of(bytes);
        let path = self.object_path(&hash);
        if !path.is_file() {
            fs::create_dir_all(path.parent().unwrap_or(&self.root))?;
            write_whole(&path, bytes)?;
        }
        Ok(hash)
    }

    /// Reads a file and checks it against its hash.
    pub fn get(&self, hash: &ContentHash) -> Result<Option<Vec<u8>>, StoreError> {
        match found(fs::read(self.object_path(hash)))? {
            Some(bytes) if ContentHash::of(&bytes) != *hash => Err(StoreError::Damaged(*hash)),
            other => Ok(other),
        }
    }

    pub fn pointer(&self) -> io::Result<Option<Vec<u8>>> {
        found(fs::read(self.root.join("live.json")))
    }

    /// Moves the live pointer, but only if it still has the expected content.
    pub fn move_pointer(&self, expected: Option<&[u8]>, new: &[u8]) -> Result<(), StoreError> {
        let lock = File::create(self.root.join("live.lock"))?;
        lock.lock()?;
        if self.pointer()?.as_deref() != expected {
            return Err(StoreError::Conflict);
        }
        write_whole(&self.root.join("live.json"), new)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (tempfile::TempDir, LocalStore) {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalStore::open(dir.path().join("store")).unwrap();
        (dir, store)
    }

    #[test]
    fn stores_and_returns_files_by_hash() {
        let (_dir, store) = store();
        let hash = store.put(b"button").unwrap();
        assert!(store.has(&hash));
        assert_eq!(store.put(b"button").unwrap(), hash);
        assert_eq!(store.get(&hash).unwrap().unwrap(), b"button");
        assert!(store.get(&ContentHash::of(b"other")).unwrap().is_none());
    }

    #[test]
    fn a_damaged_file_is_never_returned() {
        let (_dir, store) = store();
        let hash = store.put(b"button").unwrap();
        fs::write(store.object_path(&hash), b"edited").unwrap();
        assert!(matches!(store.get(&hash), Err(StoreError::Damaged(_))));
    }

    #[test]
    fn the_pointer_moves_only_from_the_expected_version() {
        let (_dir, store) = store();
        store.move_pointer(None, b"v1").unwrap();
        assert!(matches!(
            store.move_pointer(None, b"v2"),
            Err(StoreError::Conflict)
        ));
        store.move_pointer(Some(b"v1"), b"v2").unwrap();
        assert!(matches!(
            store.move_pointer(Some(b"v1"), b"v3"),
            Err(StoreError::Conflict)
        ));
        assert_eq!(store.pointer().unwrap().unwrap(), b"v2");
    }

    #[test]
    fn of_many_saves_at_once_exactly_one_wins() {
        let (_dir, store) = store();
        store.move_pointer(None, b"start").unwrap();
        let wins: usize = std::thread::scope(|scope| {
            let saves: Vec<_> = (0..16)
                .map(|n| {
                    let store = &store;
                    scope.spawn(move || {
                        store
                            .move_pointer(Some(b"start"), format!("v{n}").as_bytes())
                            .is_ok()
                    })
                })
                .collect();
            saves
                .into_iter()
                .map(|save| usize::from(save.join().unwrap()))
                .sum()
        });
        assert_eq!(wins, 1);
    }
}
