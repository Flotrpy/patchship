//! `patchship live` and `patchship dev`: ship each save, for one site or for
//! every connected site of a monorepo.

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Result, bail};
use patchship_core::change::Framework;
use patchship_core::index::{Delta, Index};
use patchship_core::path::RelPath;
use patchship_core::project::Project;
use patchship_core::watch::ProjectWatcher;

use crate::api::Api;
use crate::config::{CONFIG_FILE, Config, load_key};
use crate::ship::Shipper;
use crate::{ask, now_ms, output};

/// One connected site. In a monorepo there can be several.
struct App {
    /// The folder below the workspace, or an empty text for the workspace itself.
    folder: String,
    root: PathBuf,
    config: Config,
    shipper: Shipper,
}

impl App {
    fn index(&self, all: &Index) -> Index {
        if self.folder.is_empty() {
            all.clone()
        } else {
            all.below(&self.folder)
        }
    }

    fn contains(&self, path: &RelPath) -> bool {
        self.folder.is_empty() || path.starts_with_dir(&self.folder)
    }
}

/// The folder that holds all packages the project may use.
fn workspace(root: &Path) -> PathBuf {
    let is_workspace = |folder: &&Path| {
        folder.join("pnpm-workspace.yaml").is_file()
            || std::fs::read_to_string(folder.join("package.json"))
                .is_ok_and(|text| text.contains("\"workspaces\""))
    };
    root.ancestors()
        .find(is_workspace)
        .unwrap_or(root)
        .to_path_buf()
}

pub fn live(root: &Path, yes: bool, no_open: bool) -> Result<()> {
    watch(root, false, yes, no_open)
}

pub fn dev(root: &Path, no_open: bool) -> Result<()> {
    watch(root, true, true, no_open)
}

fn watch(root: &Path, preview: bool, yes: bool, no_open: bool) -> Result<()> {
    let top = workspace(root);
    let mut project = Project::open(&top);
    let folders = connected_folders(root, &top, project.index())?;
    let mut configs = Vec::new();
    for folder in folders {
        let root = if folder.is_empty() {
            top.clone()
        } else {
            top.join(&folder)
        };
        configs.push((folder, Config::load(&root)?, root));
    }
    for (_, config, _) in &configs {
        if preview {
            println!(
                "Each save goes to a private preview. Visitors of {} see nothing of it.",
                config.url
            );
        } else {
            println!("Each save will change {} for every visitor.", config.url);
        }
    }
    if !yes && !ask("Continue?")? {
        println!("Nothing was changed.");
        return Ok(());
    }

    // Started first, so that a save during the preparation is not missed.
    let mut watcher = ProjectWatcher::start(&top)?;
    let mut apps = Vec::new();
    for (folder, config, root) in configs {
        let index = if folder.is_empty() {
            project.index().clone()
        } else {
            project.index().below(&folder)
        };
        let api = Api::new(&config.url, load_key(&config)?);
        let shipper = Shipper::start(&root, config.clone(), api, &index, preview)?;
        let mut app = App {
            folder,
            root,
            config,
            shipper,
        };
        if let Err(error) = app.shipper.warm_up(&index) {
            // The project may be broken right now. The next save can fix it.
            eprintln!("{error:#}\nThe live site was not changed.");
        }
        open_site(&app, preview, no_open)?;
        apps.push(app);
    }
    let _ = project.save_cache();
    println!("Watching for saves. Press Ctrl+C to stop.");
    loop {
        let Some(batch) = watcher.next_batch(Duration::from_secs(3600)) else {
            continue;
        };
        let delta = project.apply(&batch);
        let is_secret = |path: &&RelPath| path.file_name().starts_with(".env");
        let secrets: Vec<&RelPath> = batch.paths.iter().filter(is_secret).collect();
        if delta.is_empty() && secrets.is_empty() {
            continue;
        }
        let affected = project.affected(&delta);
        let sources = saved_files(&delta);
        for app in &mut apps {
            let is_affected = affected
                .iter()
                .chain(secrets.iter().copied())
                .any(|path| app.contains(path));
            // A new file in the app may be used in a way the graph cannot see.
            if !is_affected && !delta.paths().any(|path| app.contains(path)) {
                continue;
            }
            let outside = sources.iter().find(|path| !app.contains(path));
            if let (Framework::Next, Some(path)) = (app.config.framework(), outside) {
                output::shared_code(path, &app.config);
                continue;
            }
            let index = app.index(project.index());
            match app.shipper.ship(&index, sources.clone(), batch.started) {
                Ok(outcome) => output::outcome(&outcome, &sources, &app.config),
                Err(error) => eprintln!("{error:#}\nThe live site was not changed by this save."),
            }
        }
        let _ = project.save_cache();
    }
}

/// The site in this folder, or all sites below it.
fn connected_folders(root: &Path, top: &Path, index: &Index) -> Result<Vec<String>> {
    let here = RelPath::from_root(top, root)
        .map(String::from)
        .unwrap_or_default();
    if root.join(CONFIG_FILE).is_file() {
        return Ok(vec![here]);
    }
    let found: Vec<String> = index
        .iter()
        .filter(|(path, _)| path.file_name() == CONFIG_FILE)
        .filter(|(path, _)| here.is_empty() || path.starts_with_dir(&here))
        .filter_map(|(path, _)| Some(path.as_str().rsplit_once('/')?.0.to_owned()))
        .collect();
    if found.is_empty() {
        bail!("There is no {CONFIG_FILE} here. Run `patchship connect` first.");
    }
    Ok(found)
}

fn open_site(app: &App, preview: bool, no_open: bool) -> Result<()> {
    // Vite sites answer visitors from a cache that is a moment behind, so the
    // developer's browser gets a signed link. Next.js renews its pages instead.
    let needs_link = preview || app.config.framework() != Framework::Next;
    let link = if needs_link {
        load_key(&app.config)?.developer_link(&app.config.url, now_ms() / 1000, preview)
    } else {
        app.config.url.clone()
    };
    let opened = !no_open && webbrowser::open(&link).is_ok();
    if !opened && preview {
        println!("Open this to see the preview. The link works for five minutes:\n  {link}");
    } else if !opened && needs_link {
        println!("Open this once, so that your browser shows each save at once:\n  {link}");
    }
    if preview {
        println!(
            "To see the normal site again: {}/_patchship/developer?leave",
            app.config.url
        );
    }
    debug_assert!(app.root.is_dir());
    Ok(())
}

fn saved_files(delta: &Delta) -> Vec<RelPath> {
    let mut files: Vec<RelPath> = delta.paths().cloned().collect();
    files.sort_unstable();
    files.dedup();
    files.truncate(20);
    files
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_one_site_or_every_site_of_a_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let top = dir.path();
        for path in [
            "pnpm-workspace.yaml",
            "apps/a/patchship.json",
            "apps/b/patchship.json",
            "apps/c/package.json",
        ] {
            std::fs::create_dir_all(top.join(path).parent().unwrap()).unwrap();
            std::fs::write(top.join(path), "{}").unwrap();
        }
        let app = top.join("apps/a");
        assert_eq!(workspace(&app), top);
        let mut index = Index::default();
        index.refresh(top);
        assert_eq!(
            connected_folders(top, top, &index).unwrap(),
            ["apps/a", "apps/b"]
        );
        assert_eq!(connected_folders(&app, top, &index).unwrap(), ["apps/a"]);
        assert!(connected_folders(&top.join("apps/c"), top, &index).is_err());
    }
}
