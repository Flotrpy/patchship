//! The dependency graph: which files are affected when one changes.

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::path::{Path, PathBuf};

use oxc_resolver::{ResolveError, ResolveOptions, Resolver, TsconfigDiscovery};
use rayon::prelude::*;

use crate::index::{Delta, Index};
use crate::path::RelPath;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Node {
    /// Project files this file uses directly.
    pub files: BTreeSet<RelPath>,
    /// npm packages this file uses directly.
    pub packages: BTreeSet<String>,
    /// Local references that do not point to a file.
    pub missing: BTreeSet<String>,
    pub depends_on_all: bool,
}

pub struct Graph {
    root: PathBuf,
    resolver: Resolver,
    nodes: BTreeMap<RelPath, Node>,
    users: HashMap<RelPath, BTreeSet<RelPath>>,
}

/// `@scope/name/file` -> `@scope/name`, `react/jsx-runtime` -> `react`.
fn package_name(specifier: &str) -> Option<&str> {
    if specifier.starts_with(['.', '/', '#']) || specifier.contains(':') {
        return None;
    }
    let parts = if specifier.starts_with('@') { 2 } else { 1 };
    let end = specifier
        .match_indices('/')
        .nth(parts - 1)
        .map_or(specifier.len(), |(at, _)| at);
    Some(&specifier[..end])
}

fn resolver() -> Resolver {
    let list = |items: &[&str]| {
        items
            .iter()
            .map(|item| (*item).to_owned())
            .collect::<Vec<_>>()
    };
    Resolver::new(ResolveOptions {
        tsconfig: Some(TsconfigDiscovery::Auto),
        extensions: list(&[
            ".tsx", ".ts", ".jsx", ".js", ".mts", ".mjs", ".cts", ".cjs", ".json", ".css",
        ]),
        extension_alias: vec![
            (".js".into(), list(&[".ts", ".tsx", ".js", ".jsx"])),
            (".jsx".into(), list(&[".tsx", ".jsx"])),
            (".mjs".into(), list(&[".mts", ".mjs"])),
        ],
        condition_names: list(&["browser", "import", "module", "style", "default"]),
        main_fields: list(&["browser", "module", "style", "main"]),
        builtin_modules: true,
        ..ResolveOptions::default()
    })
}

impl Graph {
    pub fn build(root: &Path, index: &Index) -> Self {
        // Resolved files come back as real paths, so the root must be one too.
        let real_root = strip_verbatim(root.canonicalize().unwrap_or_else(|_| root.to_path_buf()));
        let mut graph = Self {
            root: real_root,
            resolver: resolver(),
            nodes: BTreeMap::new(),
            users: HashMap::new(),
        };
        let all: Vec<&RelPath> = index.iter().map(|(path, _)| path).collect();
        graph.link(&all, index);
        graph
    }

    pub fn node(&self, path: &RelPath) -> Option<&Node> {
        self.nodes.get(path)
    }

    /// Applies a change without rebuilding the rest of the graph.
    pub fn update(&mut self, index: &Index, delta: &Delta) {
        if delta.is_empty() {
            return;
        }
        for path in &delta.removed {
            self.unlink(path);
        }
        let mut relink: BTreeSet<RelPath> =
            delta.added.iter().chain(&delta.changed).cloned().collect();
        let layout_changed = !delta.added.is_empty() || !delta.removed.is_empty();
        let config_changed = delta
            .paths()
            .any(|path| path.extension() == "json" && !path.as_str().starts_with("public/"));
        if layout_changed || config_changed {
            // The resolver remembers which files exist and what tsconfig says.
            self.resolver.clear_cache();
        }
        if config_changed {
            relink.extend(self.nodes.keys().cloned());
        } else if layout_changed {
            // A new file can satisfy a missing import or shadow another file.
            relink.extend(
                self.nodes
                    .iter()
                    .filter(|(_, node)| !node.missing.is_empty())
                    .map(|(path, _)| path.clone()),
            );
            for path in delta.added.iter().chain(&delta.removed) {
                let stem = |path: &RelPath| {
                    let text = path.as_str();
                    text.rsplit_once('.')
                        .map_or(text, |(stem, _)| stem)
                        .to_owned()
                };
                let changed_stem = stem(path);
                relink.extend(
                    self.users
                        .iter()
                        .filter(|(used, _)| stem(used) == changed_stem)
                        .flat_map(|(_, users)| users.iter().cloned()),
                );
            }
        }
        for path in &relink {
            self.unlink(path);
        }
        let relink: Vec<&RelPath> = relink
            .iter()
            .filter(|path| index.get(path).is_some())
            .collect();
        self.link(&relink, index);
    }

    /// Every file whose output may change, including the changed files.
    pub fn affected<'a>(
        &self,
        changed: impl IntoIterator<Item = &'a RelPath>,
    ) -> BTreeSet<RelPath> {
        let mut found: BTreeSet<RelPath> = BTreeSet::new();
        let mut queue: VecDeque<RelPath> = changed.into_iter().cloned().collect();
        if !queue.is_empty() {
            queue.extend(
                self.nodes
                    .iter()
                    .filter(|(_, node)| node.depends_on_all)
                    .map(|(path, _)| path.clone()),
            );
        }
        while let Some(path) = queue.pop_front() {
            if found.contains(&path) {
                continue;
            }
            if let Some(users) = self.users.get(&path) {
                queue.extend(users.iter().filter(|user| !found.contains(*user)).cloned());
            }
            found.insert(path);
        }
        found
    }

    /// Every file that `entry` uses, directly or not, including itself.
    pub fn reachable(&self, entry: &RelPath) -> BTreeSet<RelPath> {
        let mut found = BTreeSet::new();
        let mut queue = vec![entry.clone()];
        while let Some(path) = queue.pop() {
            if let Some(node) = self.nodes.get(&path) {
                queue.extend(
                    node.files
                        .iter()
                        .filter(|file| !found.contains(*file))
                        .cloned(),
                );
            }
            found.insert(path);
        }
        found
    }

    /// Imports that only work where file names ignore upper and lower case, as
    /// on Windows and macOS, but fail on the Linux computers of the hosts.
    pub fn wrong_case(&self, index: &Index) -> Vec<(RelPath, String, RelPath)> {
        let names: HashMap<String, &RelPath> = index
            .iter()
            .map(|(path, _)| (path.as_str().to_lowercase(), path))
            .collect();
        let mut found = Vec::new();
        for (user, node) in &self.nodes {
            for file in &node.files {
                if index.get(file).is_none()
                    && let Some(real) = names.get(&file.as_str().to_lowercase())
                {
                    found.push((user.clone(), file.to_string(), (*real).clone()));
                }
            }
            for missing in &node.missing {
                let Some(target) = join(user, missing) else {
                    continue;
                };
                let target = target.to_lowercase();
                let real = ["", ".tsx", ".ts", ".jsx", ".js", ".css"]
                    .iter()
                    .find_map(|ending| names.get(&format!("{target}{ending}")));
                if let Some(real) = real {
                    found.push((user.clone(), missing.clone(), (*real).clone()));
                }
            }
        }
        found
    }

    /// All npm packages used anywhere in the project.
    pub fn packages(&self) -> BTreeSet<&str> {
        self.nodes
            .values()
            .flat_map(|node| node.packages.iter().map(String::as_str))
            .collect()
    }

    fn unlink(&mut self, path: &RelPath) {
        if let Some(node) = self.nodes.remove(path) {
            for file in &node.files {
                if let Some(users) = self.users.get_mut(file) {
                    users.remove(path);
                }
            }
        }
    }

    fn link(&mut self, paths: &[&RelPath], index: &Index) {
        let linked: Vec<(RelPath, Node)> = paths
            .par_iter()
            .filter_map(|path| Some(((*path).clone(), self.resolve(path, index)?)))
            .collect();
        for (path, node) in linked {
            for file in &node.files {
                self.users
                    .entry(file.clone())
                    .or_default()
                    .insert(path.clone());
            }
            self.nodes.insert(path, node);
        }
    }

    fn resolve(&self, path: &RelPath, index: &Index) -> Option<Node> {
        let imports = &index.get(path)?.imports;
        let mut node = Node {
            depends_on_all: imports.depends_on_all,
            ..Node::default()
        };
        let from = path.to_abs(&self.root);
        for raw in &imports.specifiers {
            // Vite allows `./icon.svg?react` and `./style.css#x`.
            let specifier = raw.split(['?', '#']).next().filter(|text| !text.is_empty());
            let Some(specifier) = specifier else { continue };
            if let Some(file) = self.site_file(specifier, index) {
                node.files.insert(file);
                continue;
            }
            match self.resolver.resolve_file(&from, specifier) {
                Ok(found) => match RelPath::from_root(&self.root, found.path()) {
                    Some(file) if !file.as_str().split('/').any(|part| part == "node_modules") => {
                        node.files.insert(file);
                    }
                    _ => node
                        .packages
                        .extend(package_name(specifier).map(str::to_owned)),
                },
                Err(ResolveError::Builtin { .. }) => {}
                Err(_) => match package_name(specifier) {
                    Some(package) => {
                        node.packages.insert(package.to_owned());
                    }
                    None => {
                        node.missing.insert(specifier.to_owned());
                    }
                },
            }
        }
        Some(node)
    }

    /// `/logo.svg` means `public/logo.svg`, or a file next to `index.html`.
    fn site_file(&self, specifier: &str, index: &Index) -> Option<RelPath> {
        let path = specifier.strip_prefix('/')?;
        [path.to_owned(), format!("public/{path}")]
            .into_iter()
            .filter_map(|candidate| RelPath::new(candidate).ok())
            .find(|candidate| index.get(candidate).is_some())
    }
}

/// `src/App.tsx` and `../lib/a` give `lib/a`.
fn join(user: &RelPath, specifier: &str) -> Option<String> {
    let mut parts: Vec<&str> = user.as_str().split('/').collect();
    parts.pop();
    for part in specifier.split('/') {
        match part {
            "." | "" => {}
            ".." => {
                parts.pop()?;
            }
            _ => parts.push(part),
        }
    }
    Some(parts.join("/"))
}

/// Windows returns `\\?\C:\...` from `canonicalize`, which the resolver never does.
fn strip_verbatim(path: PathBuf) -> PathBuf {
    match path.to_str().and_then(|text| text.strip_prefix(r"\\?\")) {
        Some(text) if !text.starts_with("UNC") => PathBuf::from(text),
        _ => path,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    struct Site {
        dir: tempfile::TempDir,
        index: Index,
        graph: Graph,
    }

    impl Site {
        fn new(files: &[(&str, &str)]) -> Self {
            let dir = tempfile::tempdir().unwrap();
            for (path, text) in files {
                Self::write_to(dir.path(), path, text);
            }
            let mut index = Index::default();
            index.refresh(dir.path());
            let graph = Graph::build(dir.path(), &index);
            Self { dir, index, graph }
        }

        fn write_to(root: &Path, path: &str, text: &str) {
            let abs = RelPath::new(path).unwrap().to_abs(root);
            fs::create_dir_all(abs.parent().unwrap()).unwrap();
            fs::write(abs, text).unwrap();
        }

        fn write(&mut self, path: &str, text: &str) {
            Self::write_to(self.dir.path(), path, text);
            self.sync();
        }

        fn remove(&mut self, path: &str) {
            fs::remove_file(self.dir.path().join(path)).unwrap();
            self.sync();
        }

        fn sync(&mut self) {
            let delta = self.index.refresh(self.dir.path());
            self.graph.update(&self.index, &delta);
        }

        fn affected(&self, path: &str) -> Vec<String> {
            let path = RelPath::new(path).unwrap();
            self.graph
                .affected([&path])
                .iter()
                .map(ToString::to_string)
                .collect()
        }

        fn node(&self, path: &str) -> &Node {
            self.graph.node(&RelPath::new(path).unwrap()).unwrap()
        }
    }

    const APP: &[(&str, &str)] = &[
        (
            "index.html",
            r#"<link href="/icon.svg"><script type="module" src="/src/main.tsx"></script>"#,
        ),
        ("public/icon.svg", "<svg/>"),
        (
            "src/main.tsx",
            r#"import { App } from "./App"; import "./app.css";"#,
        ),
        (
            "src/App.tsx",
            r#"import { useState } from "react"; import { Button } from "./Button.js";"#,
        ),
        ("src/Button.tsx", "export const Button = () => <button/>;"),
        ("src/Other.tsx", "export const Other = () => <p/>;"),
        ("src/app.css", ".a { color: red }"),
    ];

    #[test]
    fn a_change_reaches_only_the_files_that_use_it() {
        let site = Site::new(APP);
        assert_eq!(
            site.affected("src/Button.tsx"),
            [
                "index.html",
                "src/App.tsx",
                "src/Button.tsx",
                "src/main.tsx"
            ]
        );
        assert_eq!(site.affected("src/Other.tsx"), ["src/Other.tsx"]);
        assert_eq!(
            site.affected("public/icon.svg"),
            ["index.html", "public/icon.svg"]
        );
        assert_eq!(
            site.node("src/App.tsx").packages,
            BTreeSet::from(["react".to_owned()])
        );
    }

    #[test]
    fn tailwind_css_is_affected_by_every_source_change() {
        let mut site = Site::new(APP);
        site.write("src/app.css", "@import \"tailwindcss\";");
        let affected = site.affected("src/Other.tsx");
        assert!(affected.contains(&"src/app.css".to_owned()), "{affected:?}");
        assert!(affected.contains(&"index.html".to_owned()), "{affected:?}");
    }

    #[test]
    fn import_cycles_do_not_loop_forever() {
        let site = Site::new(&[
            ("a.ts", r#"import "./b";"#),
            ("b.ts", r#"import "./a"; import "./c";"#),
            ("c.ts", ""),
        ]);
        assert_eq!(site.affected("c.ts"), ["a.ts", "b.ts", "c.ts"]);
        assert_eq!(
            site.graph.reachable(&RelPath::new("a.ts").unwrap()).len(),
            3
        );
    }

    #[test]
    fn follows_tsconfig_path_aliases() {
        let site = Site::new(&[
            (
                "tsconfig.json",
                r#"{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }"#,
            ),
            ("src/page.tsx", r#"import { Card } from "@/ui/Card";"#),
            ("src/ui/Card.tsx", "export const Card = 1;"),
        ]);
        assert_eq!(
            site.affected("src/ui/Card.tsx"),
            ["src/page.tsx", "src/ui/Card.tsx"]
        );
    }

    #[test]
    fn a_new_file_fixes_a_missing_import() {
        let mut site = Site::new(&[("a.ts", r#"import "./later";"#)]);
        assert_eq!(
            site.node("a.ts").missing,
            BTreeSet::from(["./later".to_owned()])
        );
        site.write("later.ts", "export {};");
        assert!(site.node("a.ts").missing.is_empty());
        assert_eq!(site.affected("later.ts"), ["a.ts", "later.ts"]);
    }

    #[test]
    fn removing_a_file_or_an_import_updates_the_graph() {
        let mut site = Site::new(APP);
        site.write("src/App.tsx", "export const App = () => null;");
        assert_eq!(site.affected("src/Button.tsx"), ["src/Button.tsx"]);
        site.remove("src/app.css");
        assert_eq!(
            site.node("src/main.tsx").missing,
            BTreeSet::from(["./app.css".to_owned()])
        );
    }

    #[test]
    fn an_incremental_update_equals_a_full_rebuild() {
        let mut site = Site::new(APP);
        site.write(
            "src/App.tsx",
            r#"import { Other } from "./Other"; import "zod";"#,
        );
        site.write("src/Other/index.ts", "export const Other = 1;");
        site.remove("src/Other.tsx");
        site.write("src/Button.ts", "export const Button = 1;");
        let fresh = Graph::build(site.dir.path(), &site.index);
        assert_eq!(site.graph.nodes, fresh.nodes);
        for path in fresh.nodes.keys() {
            assert_eq!(site.affected(path.as_str()), {
                let all = fresh.affected([path]);
                all.iter().map(ToString::to_string).collect::<Vec<_>>()
            });
        }
    }

    #[test]
    fn problem_5_finds_imports_with_the_wrong_case() {
        let site = Site::new(&[
            (
                "src/App.tsx",
                r#"import "./button"; import "./Card"; import "./gone";"#,
            ),
            ("src/Button.tsx", ""),
            ("src/Card.tsx", ""),
        ]);
        // Windows and macOS find `./button`, Linux does not. Both must be reported.
        let found = site.graph.wrong_case(&site.index);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].0.as_str(), "src/App.tsx");
        assert_eq!(found[0].2.as_str(), "src/Button.tsx");
    }

    #[test]
    fn problem_6_a_change_reaches_only_the_apps_that_use_it() {
        let site = Site::new(&[
            (
                "packages/ui/package.json",
                r#"{ "name": "ui", "main": "./Button.tsx" }"#,
            ),
            ("packages/ui/Button.tsx", ""),
            (
                "apps/shop/main.tsx",
                r#"import "../../packages/ui/Button";"#,
            ),
            ("apps/blog/main.tsx", r#"import "./post";"#),
            ("apps/blog/post.tsx", ""),
        ]);
        let shared = site.affected("packages/ui/Button.tsx");
        assert!(shared.iter().any(|path| path.starts_with("apps/shop/")));
        assert!(!shared.iter().any(|path| path.starts_with("apps/blog/")));
        assert!(
            site.affected("apps/blog/post.tsx")
                .iter()
                .all(|path| path.starts_with("apps/blog/"))
        );
        let blog = site.index.below("apps/blog");
        assert_eq!(
            blog.iter()
                .map(|(path, _)| path.as_str())
                .collect::<Vec<_>>(),
            ["main.tsx", "post.tsx"]
        );
    }

    #[test]
    fn reads_package_names() {
        assert_eq!(package_name("react/jsx-runtime"), Some("react"));
        assert_eq!(package_name("@scope/ui/button"), Some("@scope/ui"));
        assert_eq!(package_name("@scope/ui"), Some("@scope/ui"));
        assert_eq!(package_name("./local"), None);
        assert_eq!(package_name("node:fs"), None);
    }
}
