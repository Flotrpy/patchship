//! One project folder with its index and graph kept in step.

use std::collections::BTreeSet;
use std::io;
use std::path::{Path, PathBuf};

use crate::graph::Graph;
use crate::index::{Delta, Index};
use crate::path::RelPath;
use crate::watch::Batch;

pub struct Project {
    root: PathBuf,
    index: Index,
    graph: Graph,
}

impl Project {
    pub fn open(root: &Path) -> Self {
        let mut index = Index::load(root);
        index.refresh(root);
        let graph = Graph::build(root, &index);
        Self {
            root: root.to_path_buf(),
            index,
            graph,
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn index(&self) -> &Index {
        &self.index
    }

    pub fn graph(&self) -> &Graph {
        &self.graph
    }

    pub fn save_cache(&mut self) -> io::Result<()> {
        self.index.save(&self.root)
    }

    /// Applies a group of saves and returns what really changed.
    pub fn apply(&mut self, batch: &Batch) -> Delta {
        let paths: Vec<RelPath> = batch.paths.iter().cloned().collect();
        // A new path may be covered by `.gitignore`, which only a full look
        // checks. Editing known files, the common case, stays cheap.
        let has_new = paths
            .iter()
            .any(|path| self.index.get(path).is_none() && path.to_abs(&self.root).is_file());
        let delta = if batch.rescan || has_new {
            let mut delta = self.index.refresh_paths(
                &self.root,
                &paths
                    .into_iter()
                    .filter(|path| self.index.get(path).is_some())
                    .collect::<Vec<_>>(),
            );
            let rest = self.index.refresh(&self.root);
            delta.added.extend(rest.added);
            delta.changed.extend(rest.changed);
            delta.removed.extend(rest.removed);
            delta
        } else {
            self.index.refresh_paths(&self.root, &paths)
        };
        self.graph.update(&self.index, &delta);
        delta
    }

    pub fn affected(&self, delta: &Delta) -> BTreeSet<RelPath> {
        self.graph.affected(delta.paths())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::Instant;

    fn batch(paths: &[&str]) -> Batch {
        Batch {
            paths: paths
                .iter()
                .map(|path| RelPath::new(*path).unwrap())
                .collect(),
            rescan: false,
            started: Instant::now(),
        }
    }

    #[test]
    fn a_save_updates_the_index_and_the_graph_together() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join(".gitignore"), "secret.ts\n").unwrap();
        fs::write(root.join("main.ts"), r#"import "./a";"#).unwrap();
        fs::write(root.join("a.ts"), "1").unwrap();
        let mut project = Project::open(root);

        fs::write(root.join("a.ts"), "2").unwrap();
        let delta = project.apply(&batch(&["a.ts"]));
        assert_eq!(delta.changed.len(), 1);
        assert_eq!(project.affected(&delta).len(), 2);
        assert!(project.apply(&batch(&["a.ts"])).is_empty());

        fs::write(root.join("secret.ts"), "1").unwrap();
        assert!(project.apply(&batch(&["secret.ts"])).is_empty());

        fs::write(root.join("b.ts"), "1").unwrap();
        fs::write(root.join("main.ts"), r#"import "./b";"#).unwrap();
        let delta = project.apply(&batch(&["b.ts", "main.ts"]));
        assert_eq!((delta.added.len(), delta.changed.len()), (1, 1));
        let used = &project
            .graph()
            .node(&RelPath::new("main.ts").unwrap())
            .unwrap()
            .files;
        assert_eq!(
            used.iter().map(RelPath::as_str).collect::<Vec<_>>(),
            ["b.ts"]
        );
    }

    #[test]
    fn a_saved_cache_gives_the_same_project() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("main.ts"), r#"import "./a";"#).unwrap();
        fs::write(dir.path().join("a.ts"), "1").unwrap();
        Project::open(dir.path()).save_cache().unwrap();
        let project = Project::open(dir.path());
        let a = RelPath::new("a.ts").unwrap();
        assert_eq!(project.graph().affected([&a]).len(), 2);
    }
}
