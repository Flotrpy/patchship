//! Core library for PatchShip: hashing, imports, the dependency graph,
//! change rules, manifests, signing, storage and file watching.

pub mod change;
pub mod edit;
pub mod graph;
pub mod hash;
pub mod imports;
pub mod index;
pub mod manifest;
pub mod path;
pub mod project;
pub mod sign;
pub mod store;
pub mod watch;
