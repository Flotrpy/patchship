//! The gateway is TypeScript and the command line tool is Rust. Both read this
//! fixture, so a change to the format on one side fails the other side's tests.
//!
//! After an intended change: `PATCHSHIP_UPDATE_FIXTURES=1 cargo test`

use std::collections::BTreeSet;
use std::path::PathBuf;

use patchship_core::hash::ContentHash;
use patchship_core::manifest::{FileInfo, PROTOCOL, PushHeader, Tree, encode_pack};
use patchship_core::path::RelPath;
use patchship_core::sign::{Request, UploadKey};

const KEY: &str = "psk1_00c0ffee_000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";

fn tree(files: &[(&str, &str)]) -> Tree {
    let entry =
        |(path, text): &(&str, &str)| (RelPath::new(*path).unwrap(), FileInfo::of(text.as_bytes()));
    Tree(files.iter().map(entry).collect())
}

#[test]
fn the_shared_protocol_fixture_is_current() {
    let old = [("index.html", "old"), ("assets/old-1.js", "old button")];
    let new = [
        ("index.html", "<script src=\"/assets/new-2.js\"></script>"),
        ("assets/new-2.js", "// Schaltfläche ✓"),
    ];
    let base = tree(&old);
    let header = PushHeader {
        protocol: PROTOCOL,
        base: base.id(),
        parent: None,
        preview: false,
        overlay: tree(&new).overlay_on(&base),
        sources: vec![RelPath::new("src/Button.tsx").unwrap()],
        bodies: vec![],
    };
    let pack = encode_pack(header, &BTreeSet::new(), |path| {
        let found = new.iter().find(|(name, _)| *name == path.as_str())?;
        Some(found.1.as_bytes().to_vec())
    })
    .unwrap();

    let request = Request {
        method: "POST",
        host: "site.example",
        path: "/_patchship/push",
        timestamp: 1_800_000_000,
        nonce: "0123456789abcdef0123456789abcdef",
        body: ContentHash::of(&pack),
    };
    let key = UploadKey::parse(KEY).unwrap();
    let json = serde_json::json!({
        "url": "https://site.example/_patchship/push",
        "method": "POST",
        "testKey": KEY,
        "timestamp": request.timestamp,
        "nonce": request.nonce,
        "signature": key.sign(&request),
        "base": { "id": base.id(), "files": base },
    });
    let json = serde_json::to_string_pretty(&json).unwrap() + "\n";

    let folder = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/protocol");
    if std::env::var_os("PATCHSHIP_UPDATE_FIXTURES").is_some() {
        std::fs::write(folder.join("push.pack"), &pack).unwrap();
        std::fs::write(folder.join("push.json"), &json).unwrap();
    }
    assert!(
        std::fs::read(folder.join("push.pack")).unwrap() == pack,
        "push.pack is out of date"
    );
    assert_eq!(
        std::fs::read_to_string(folder.join("push.json")).unwrap(),
        json
    );
}
