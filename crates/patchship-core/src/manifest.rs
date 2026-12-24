//! Build outputs, and the pack that carries changed ones to the gateway.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::hash::ContentHash;
use crate::path::RelPath;

/// Bump this when the push format changes. The gateway refuses other versions.
pub const PROTOCOL: u32 = 1;

/// The largest file that a host's function can send to a visitor.
pub const MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;

/// Handlers stay on the server, so they may be larger. Go programs often are.
pub const MAX_HANDLER_BYTES: u64 = 16 * 1024 * 1024;

fn max_bytes(path: &RelPath) -> u64 {
    if path.starts_with_dir("_handlers") {
        MAX_HANDLER_BYTES
    } else {
        MAX_FILE_BYTES
    }
}

/// The first bytes of every pack.
pub const PACK_MAGIC: &[u8; 8] = b"PSPACK1\n";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileInfo {
    pub hash: ContentHash,
    pub size: u64,
}

impl FileInfo {
    pub fn of(bytes: &[u8]) -> Self {
        Self {
            hash: ContentHash::of(bytes),
            size: bytes.len() as u64,
        }
    }
}

/// Every file of one finished build, by its public path.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Tree(pub BTreeMap<RelPath, FileInfo>);

/// How one build differs from another.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Overlay {
    pub files: BTreeMap<RelPath, FileInfo>,
    pub removed: BTreeSet<RelPath>,
}

impl Tree {
    /// The same files always give the same id, in any order and on any system.
    pub fn id(&self) -> ContentHash {
        let mut text = String::new();
        for (path, file) in &self.0 {
            text.push_str(&format!("{path}\0{}\0{}\n", file.hash, file.size));
        }
        ContentHash::of(text.as_bytes())
    }

    /// What has to change on top of `base` to get this tree.
    pub fn overlay_on(&self, base: &Self) -> Overlay {
        Overlay {
            files: self
                .0
                .iter()
                .filter(|(path, file)| base.0.get(path) != Some(file))
                .map(|(path, file)| (path.clone(), *file))
                .collect(),
            removed: base
                .0
                .keys()
                .filter(|path| !self.0.contains_key(path))
                .cloned()
                .collect(),
        }
    }
}

/// The first part of a pack: what the new version is and what is inside.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PushHeader {
    pub protocol: u32,
    /// The full deployment this version sits on top of.
    pub base: ContentHash,
    /// The version that was live when the build started. The gateway refuses
    /// the push when another save went live first.
    pub parent: Option<String>,
    /// Shown only to the developer, see `patchship dev`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub preview: bool,
    pub overlay: Overlay,
    /// Source files that were saved, shown by `patchship history`.
    pub sources: Vec<RelPath>,
    /// Hash and size of each body, in the order they follow the header.
    pub bodies: Vec<FileInfo>,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum PackError {
    #[error(
        "`{path}` is {size} bytes, more than the limit of {} bytes",
        max_bytes(path)
    )]
    TooLarge { path: RelPath, size: u64 },
    #[error("`{0}` is listed in the build but its content is missing or different")]
    WrongContent(RelPath),
    #[error("the pack is damaged: {0}")]
    Damaged(&'static str),
}

/// Joins the header and the new files into one upload, because each upload
/// counts toward the host's free limit.
///
/// `known` holds hashes the store already has. `read` returns a file's bytes.
pub fn encode_pack(
    mut header: PushHeader,
    known: &BTreeSet<ContentHash>,
    mut read: impl FnMut(&RelPath) -> Option<Vec<u8>>,
) -> Result<Vec<u8>, PackError> {
    let mut bodies = Vec::new();
    let mut included = BTreeSet::new();
    header.bodies.clear();
    for (path, file) in &header.overlay.files {
        if file.size > max_bytes(path) {
            return Err(PackError::TooLarge {
                path: path.clone(),
                size: file.size,
            });
        }
        if known.contains(&file.hash) || !included.insert(file.hash) {
            continue;
        }
        let bytes = read(path)
            .filter(|bytes| FileInfo::of(bytes) == *file)
            .ok_or_else(|| PackError::WrongContent(path.clone()))?;
        header.bodies.push(*file);
        bodies.extend_from_slice(&bytes);
    }
    let json = serde_json::to_vec(&header).map_err(|_| PackError::Damaged("header"))?;
    let length = u32::try_from(json.len()).map_err(|_| PackError::Damaged("header is too long"))?;
    let mut pack = Vec::with_capacity(PACK_MAGIC.len() + 4 + json.len() + bodies.len());
    pack.extend_from_slice(PACK_MAGIC);
    pack.extend_from_slice(&length.to_le_bytes());
    pack.extend_from_slice(&json);
    pack.extend_from_slice(&bodies);
    Ok(pack)
}

/// Reads a pack and checks every body against its hash.
pub fn decode_pack(pack: &[u8]) -> Result<(PushHeader, BTreeMap<ContentHash, &[u8]>), PackError> {
    let rest = pack
        .strip_prefix(PACK_MAGIC)
        .ok_or(PackError::Damaged("wrong file type"))?;
    let (length, rest) = rest
        .split_first_chunk::<4>()
        .ok_or(PackError::Damaged("header is cut off"))?;
    let (json, mut rest) = rest
        .split_at_checked(u32::from_le_bytes(*length) as usize)
        .ok_or(PackError::Damaged("header is cut off"))?;
    let header: PushHeader =
        serde_json::from_slice(json).map_err(|_| PackError::Damaged("header is not valid"))?;
    let mut bodies = BTreeMap::new();
    for file in &header.bodies {
        let (body, after) = usize::try_from(file.size)
            .ok()
            .and_then(|size| rest.split_at_checked(size))
            .ok_or(PackError::Damaged("a file is cut off"))?;
        if ContentHash::of(body) != file.hash {
            return Err(PackError::Damaged("a file does not match its hash"));
        }
        bodies.insert(file.hash, body);
        rest = after;
    }
    if rest.is_empty() {
        Ok((header, bodies))
    } else {
        Err(PackError::Damaged("unexpected data at the end"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn path(text: &str) -> RelPath {
        RelPath::new(text).unwrap()
    }

    fn tree(files: &[(&str, &str)]) -> Tree {
        Tree(
            files
                .iter()
                .map(|(name, text)| (path(name), FileInfo::of(text.as_bytes())))
                .collect(),
        )
    }

    fn header(overlay: Overlay) -> PushHeader {
        PushHeader {
            protocol: PROTOCOL,
            base: ContentHash::of(b"base"),
            parent: Some("v1".into()),
            preview: false,
            overlay,
            sources: vec![path("src/Button.tsx")],
            bodies: vec![],
        }
    }

    const OLD: &[(&str, &str)] = &[
        ("index.html", "old page"),
        ("assets/vendor-1.js", "react"),
        ("assets/index-1.js", "old button"),
    ];
    const NEW: &[(&str, &str)] = &[
        ("index.html", "new page"),
        ("assets/vendor-1.js", "react"),
        ("assets/index-2.js", "new button"),
    ];

    fn read_new(name: &RelPath) -> Option<Vec<u8>> {
        let found = NEW.iter().find(|(path, _)| *path == name.as_str())?;
        Some(found.1.as_bytes().to_vec())
    }

    #[test]
    fn an_overlay_holds_only_what_changed() {
        let overlay = tree(NEW).overlay_on(&tree(OLD));
        let files: Vec<&str> = overlay.files.keys().map(RelPath::as_str).collect();
        assert_eq!(files, ["assets/index-2.js", "index.html"]);
        assert_eq!(overlay.removed, BTreeSet::from([path("assets/index-1.js")]));
        assert_eq!(tree(OLD).overlay_on(&tree(OLD)), Overlay::default());
    }

    #[test]
    fn a_tree_id_depends_on_content_and_not_on_order() {
        let mut reversed = OLD.to_vec();
        reversed.reverse();
        assert_eq!(tree(OLD).id(), tree(&reversed).id());
        assert_ne!(tree(OLD).id(), tree(NEW).id());
    }

    #[test]
    fn a_pack_round_trips_and_skips_known_and_repeated_files() {
        let overlay = tree(NEW).overlay_on(&tree(OLD));
        let known = BTreeSet::from([ContentHash::of(b"new page")]);
        let pack = encode_pack(header(overlay.clone()), &known, read_new).unwrap();
        let (decoded, bodies) = decode_pack(&pack).unwrap();
        assert_eq!(decoded.overlay, overlay);
        assert_eq!(bodies.len(), 1);
        assert_eq!(bodies[&ContentHash::of(b"new button")], b"new button");

        let same = tree(&[("a.txt", "same"), ("b.txt", "same")]).overlay_on(&Tree::default());
        let pack = encode_pack(header(same), &BTreeSet::new(), |_| Some(b"same".to_vec())).unwrap();
        assert_eq!(decode_pack(&pack).unwrap().1.len(), 1);
    }

    #[test]
    fn a_file_that_changed_after_the_build_is_refused() {
        let overlay = tree(NEW).overlay_on(&tree(OLD));
        let result = encode_pack(header(overlay), &BTreeSet::new(), |_| {
            Some(b"other".to_vec())
        });
        assert_eq!(
            result,
            Err(PackError::WrongContent(path("assets/index-2.js")))
        );
    }

    #[test]
    fn files_over_the_limit_are_refused() {
        let mut overlay = Overlay::default();
        let info = FileInfo {
            hash: ContentHash::of(b"big"),
            size: MAX_FILE_BYTES + 1,
        };
        overlay.files.insert(path("big.bin"), info);
        let result = encode_pack(header(overlay), &BTreeSet::new(), |_| None);
        assert!(matches!(result, Err(PackError::TooLarge { .. })));
    }

    #[test]
    fn a_cut_off_or_edited_pack_is_always_refused() {
        let overlay = tree(NEW).overlay_on(&tree(OLD));
        let pack = encode_pack(header(overlay), &BTreeSet::new(), read_new).unwrap();
        for end in 0..pack.len() {
            assert!(decode_pack(&pack[..end]).is_err(), "cut at {end}");
        }
        let mut edited = pack.clone();
        *edited.last_mut().unwrap() ^= 1;
        assert!(decode_pack(&edited).is_err());
        let mut longer = pack;
        longer.push(0);
        assert!(decode_pack(&longer).is_err());
    }
}
