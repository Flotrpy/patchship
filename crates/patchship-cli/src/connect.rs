//! `patchship connect` and `patchship disconnect`.
//!
//! Every step first looks whether it is already done, so running the command
//! again after a stop continues where it left off.

use std::collections::BTreeMap;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use patchship_core::sign::UploadKey;

use crate::api::Api;
use crate::ask;
use crate::config::{
    CONFIG_FILE, Config, FrameworkName, HostName, KEY_VARIABLE, keychain, load_key,
};
use crate::host;
use crate::plan::{self, Change};
use crate::prompt;

/// Files that show which host a project already uses.
const HOST_FILES: &[(&str, HostName)] = &[
    (".vercel", HostName::Vercel),
    ("vercel.json", HostName::Vercel),
    ("netlify.toml", HostName::Netlify),
    (".netlify", HostName::Netlify),
    ("wrangler.toml", HostName::Cloudflare),
    ("wrangler.json", HostName::Cloudflare),
    ("wrangler.jsonc", HostName::Cloudflare),
];

fn host_of(host: HostName) -> patchship_core::change::Host {
    host.into()
}

fn detect_host(root: &Path) -> Option<HostName> {
    let mut found: Vec<HostName> = Vec::new();
    for (file, host) in HOST_FILES {
        if root.join(file).exists() && !found.contains(host) {
            found.push(*host);
        }
    }
    match found[..] {
        [host] => Some(host),
        _ => None,
    }
}

pub fn connect(root: &Path, yes: bool) -> Result<()> {
    let package = plan::package_json(root)?;
    let framework = plan::detect_framework(&package)?;
    let host = match detect_host(root) {
        Some(host) => host,
        None if yes => {
            bail!("Which host is it? Link the folder first, for example with `vercel link`.")
        }
        None => {
            let answer = prompt("Which host is this site on: vercel, netlify or cloudflare?")?;
            match answer.to_lowercase().as_str() {
                "vercel" => HostName::Vercel,
                "netlify" => HostName::Netlify,
                "cloudflare" => HostName::Cloudflare,
                _ => bail!("PatchShip supports Vercel, Netlify and Cloudflare."),
            }
        }
    };
    let changes = plan::connect(root, host, framework)?;
    let missing: Vec<&str> = plan::packages(framework)
        .iter()
        .copied()
        .filter(|name| !plan::has_package(&package, name))
        .collect();

    let tool = host::open(host, root)?;
    let label = tool.label();
    tool.log_in()?;
    if tool.project().is_none() {
        if yes {
            bail!("Link this folder to its {label} site first, or leave out --yes.");
        }
        warn_about_outer_repository(root);
        tool.choose_project()?;
    }
    let project = tool
        .project()
        .context("The folder was not linked. Run `patchship connect` again.")?;

    let old = Config::load(root).ok();
    let variables = tool.variables()?;
    let new_store = tool.store_to_create(&variables);
    let has_secret = variables.iter().any(|name| name == KEY_VARIABLE);
    // Looked up by project, because the config is only written at the very end.
    let has_key = keychain(&project)?
        .get_password()
        .is_ok_and(|text| UploadKey::parse(&text).is_ok());

    let all_set =
        changes.is_empty() && missing.is_empty() && new_store.is_none() && has_secret && has_key;
    if all_set
        && let Some(config) = &old
        && is_answering(config)
    {
        println!("Already connected. Your live site: {}", config.url);
        return Ok(());
    }

    if all_set && let Some(url) = tool.site_url()? {
        // Everything but the last step was done before. Maybe that was, too.
        let known = old.as_ref().and_then(|config| config.store.clone());
        let config = new_config(host, &project, framework, url, known);
        if is_answering(&config) {
            return finish(root, &config);
        }
    }

    show_changes(&changes);
    println!("  {CONFIG_FILE:<34} says which site this project belongs to");
    if !missing.is_empty() {
        println!("  {:<34} {}", "package.json", missing.join(" and "));
    }
    println!("\nOn {label} this adds:");
    if let Some(store) = new_store {
        println!("  {store}");
    }
    if !(has_secret && has_key) {
        println!("  a secret named {KEY_VARIABLE}, also kept in this computer's keychain");
        if has_secret {
            println!("  The key that is there now stops working on other computers.");
        }
    }
    if !yes && !ask("\nMake these changes?")? {
        println!("Nothing was changed.");
        return Ok(());
    }

    plan::apply(root, &changes, true)?;
    install(root, &missing)?;
    let (mut store, handlers) = old.map_or_else(Default::default, |old| (old.store, old.handlers));
    if new_store.is_some() {
        println!("Creating the store.");
        store = tool.create_store(&store_name(root))?;
    }
    if has_secret && has_key {
        println!("The upload key is already set up.");
    } else {
        // The keychain needs the address, which a brand-new site does not have
        // yet. The secret goes to the host now, so that the deploy includes it.
        let key = UploadKey::generate()?;
        tool.save_secret(KEY_VARIABLE, &key.reveal())?;
        keychain(&project)?
            .set_password(&key.reveal())
            .context("The upload key could not be saved in the system keychain.")?;
        println!("The upload key is saved.");
    }

    println!("\nThe site needs one last normal deploy, so that it can receive saves.");
    if let Some(cost) = tool.deploy_cost() {
        println!("{cost}");
    }
    let command = host_of(host).deploy_command();
    if !yes && !ask(&format!("Run `{command}` now?"))? {
        println!("Run `patchship connect` again when you are ready.");
        return Ok(());
    }
    tool.deploy()?;
    let url = tool.site_url()?.context(
        "The host does not list an address for this site yet. Run `patchship connect` again.",
    )?;
    let mut config = new_config(host, &project, framework, url, store);
    config.handlers = handlers;
    finish(root, &config)
}

fn new_config(
    host: HostName,
    project: &str,
    framework: FrameworkName,
    url: String,
    store: Option<String>,
) -> Config {
    Config {
        schema: None,
        host,
        framework,
        url,
        project: Some(project.to_owned()),
        store,
        handlers: BTreeMap::new(),
    }
}

fn is_answering(config: &Config) -> bool {
    load_key(config)
        .and_then(|key| Api::new(&config.url, key).status())
        .is_ok_and(|status| status.base.is_some())
}

/// Saves which site this is and waits until it answers.
fn finish(root: &Path, config: &Config) -> Result<()> {
    config.save(root)?;
    let url = &config.url;
    let api = Api::new(url, load_key(config)?);
    let started = Instant::now();
    loop {
        match api.status() {
            Ok(status) if status.base.is_some() => break,
            // A new deployment can take a moment to answer everywhere.
            _ if started.elapsed() < Duration::from_secs(30) => {
                std::thread::sleep(Duration::from_secs(1));
            }
            Ok(_) => {
                bail!("{url} was deployed without the PatchShip plugin. Is this the right site?")
            }
            Err(error) => return Err(error.context(format!("{url} does not answer PatchShip yet"))),
        }
    }
    println!("\nConnected. Your live site: {url}");
    println!("Next: run `patchship live`, change something, and save.");
    Ok(())
}

pub fn disconnect(root: &Path, yes: bool) -> Result<()> {
    let config = Config::load(root)?;
    let tool = host::open(config.host, root)?;
    let label = tool.label();
    tool.log_in()?;
    tool.project()
        .context("This folder is not linked to its site any more.")?;
    let changes = plan::disconnect(root)?;
    let package = plan::package_json(root)?;
    let installed: Vec<&str> = plan::packages(config.framework)
        .iter()
        .copied()
        .filter(|name| plan::has_package(&package, name))
        .collect();

    show_changes(&changes);
    println!("  {CONFIG_FILE:<34} is removed");
    if !installed.is_empty() {
        println!(
            "  {:<34} without {}",
            "package.json",
            installed.join(" and ")
        );
    }
    println!("\nOn {label} this removes the secret {KEY_VARIABLE}.");
    println!("Changes that you saved live but did not deploy are only in your files. The site");
    println!("shows them again after the normal deploy at the end.");
    if !yes && !ask("\nDisconnect this site?")? {
        println!("Nothing was changed.");
        return Ok(());
    }

    // The secret goes first. If this stops here, the project is still whole.
    let has_secret =
        || -> Result<bool> { Ok(tool.variables()?.iter().any(|name| name == KEY_VARIABLE)) };
    if has_secret()? {
        tool.remove_secret(KEY_VARIABLE)?;
        if has_secret()? {
            bail!("The secret {KEY_VARIABLE} is still on {label}, so nothing else was changed.");
        }
    }
    plan::apply(root, &changes, false)?;
    uninstall(root, &installed)?;
    let _ = keychain(&config.key_name())?.delete_credential();
    std::fs::remove_file(root.join(CONFIG_FILE))?;

    println!("\nA normal deploy makes the site run without PatchShip.");
    if let Some(cost) = tool.deploy_cost() {
        println!("{cost}");
    }
    let command = config.host().deploy_command();
    if yes || ask(&format!("Run `{command}` now?"))? {
        tool.deploy()?;
    } else {
        println!("Until you run it, the site keeps showing the last version you saved.");
    }
    if let Some(store) = &config.store {
        println!("\nThe store with your old saves is still there. Deleting it cannot be undone.");
        if yes || !ask("Delete it too?")? {
            println!("To delete it later: {}", tool.delete_store_command(store));
        } else {
            tool.delete_store(store)?;
        }
    }
    println!("\nDisconnected.");
    Ok(())
}

/// The old key stops working as soon as the new deploy is live.
pub fn rotate_key(root: &Path, yes: bool) -> Result<()> {
    let config = Config::load(root)?;
    let tool = host::open(config.host, root)?;
    tool.log_in()?;
    tool.project()
        .context("This folder is not linked to its site any more.")?;
    println!(
        "This replaces the upload key of {} and runs one normal deploy.",
        config.url
    );
    println!("Other computers and CI need the new key afterwards.");
    if !yes && !ask("Continue?")? {
        println!("Nothing was changed.");
        return Ok(());
    }
    let key = UploadKey::generate()?;
    tool.save_secret(KEY_VARIABLE, &key.reveal())?;
    tool.deploy()?;
    keychain(&config.key_name())?
        .set_password(&key.reveal())
        .context("The new key could not be saved in the system keychain. Run this again.")?;
    println!("The key was replaced. The old one no longer works.");
    Ok(())
}

fn show_changes(changes: &[Change]) {
    println!("\nIn your project:");
    for change in changes {
        let kind = match (&change.before, &change.after) {
            (None, _) => "new, ",
            (_, None) => "deleted, ",
            _ => "",
        };
        println!("  {:<34} {kind}{}", change.path, change.what);
    }
}

/// Hosts can offer to connect a Git repository that they find in a folder above.
fn warn_about_outer_repository(root: &Path) {
    let outer = root.ancestors().find(|folder| folder.join(".git").exists());
    if let Some(folder) = outer.filter(|folder| *folder != root) {
        println!(
            "Note: this project is inside another Git repository, {}.\n\
             If you are asked to connect a repository, only say yes if it is the right one.",
            folder.display()
        );
    }
}

fn store_name(root: &Path) -> String {
    let folder = root
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("site");
    let clean: String = folder
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .take(40)
        .collect();
    format!("patchship-{}", clean.trim_matches('-'))
}

/// The user's own package manager, by its lockfile.
fn package_manager(root: &Path) -> (&'static str, &'static str, &'static str) {
    let lockfile = root.ancestors().find_map(|folder| {
        [
            ("pnpm-lock.yaml", ("pnpm", "add", "remove")),
            ("yarn.lock", ("yarn", "add", "remove")),
            ("bun.lock", ("bun", "add", "remove")),
            ("bun.lockb", ("bun", "add", "remove")),
            ("package-lock.json", ("npm", "install", "uninstall")),
        ]
        .into_iter()
        .find(|(file, _)| folder.join(file).is_file())
    });
    lockfile.map_or(("npm", "install", "uninstall"), |(_, manager)| manager)
}

fn run_manager(root: &Path, manager: &str, action: &str, names: &[&str]) -> Result<()> {
    if names.is_empty() {
        return Ok(());
    }
    // On Windows these are scripts, except for bun.
    let ending = if cfg!(windows) && manager != "bun" {
        ".cmd"
    } else {
        ""
    };
    let status = Command::new(format!("{manager}{ending}"))
        .arg(action)
        .args(names)
        .current_dir(root)
        .status()
        .with_context(|| format!("{manager} could not be started."))?;
    if !status.success() {
        bail!(
            "`{manager} {action} {}` failed. Its message is above.",
            names.join(" ")
        );
    }
    Ok(())
}

fn install(root: &Path, names: &[&str]) -> Result<()> {
    let (manager, add, _) = package_manager(root);
    run_manager(root, manager, add, names)
}

fn uninstall(root: &Path, names: &[&str]) -> Result<()> {
    let (manager, _, remove) = package_manager(root);
    run_manager(root, manager, remove, names)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_host_or_asks() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(detect_host(dir.path()), None);
        std::fs::create_dir(dir.path().join(".vercel")).unwrap();
        std::fs::write(dir.path().join("vercel.json"), "{}").unwrap();
        assert_eq!(detect_host(dir.path()), Some(HostName::Vercel));
        std::fs::write(dir.path().join("netlify.toml"), "").unwrap();
        assert_eq!(detect_host(dir.path()), None, "two hosts are not clear");
    }

    #[test]
    fn uses_the_package_manager_of_the_project_or_its_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("apps/web");
        std::fs::create_dir_all(&app).unwrap();
        std::fs::write(dir.path().join("pnpm-lock.yaml"), "").unwrap();
        assert_eq!(package_manager(&app).0, "pnpm");
        std::fs::write(app.join("package-lock.json"), "").unwrap();
        assert_eq!(package_manager(&app), ("npm", "install", "uninstall"));
    }

    #[test]
    fn store_names_are_safe() {
        assert_eq!(store_name(Path::new("/x/My Shop!")), "patchship-my-shop");
    }
}
