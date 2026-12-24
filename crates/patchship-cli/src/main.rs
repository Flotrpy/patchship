//! The `patchship` command.

mod api;
mod config;
mod connect;
mod handlers;
mod output;
mod plan;
mod ship;
mod vercel;
mod worker;

use std::io::{BufRead, IsTerminal, Write};
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use patchship_core::change::Framework;
use patchship_core::index::Delta;
use patchship_core::path::RelPath;
use patchship_core::project::Project;
use patchship_core::watch::ProjectWatcher;

use crate::api::Api;
use crate::config::{Config, find_root, load_key};
use crate::ship::{Outcome, Shipper};

/// Save-to-live for the React and Next.js site you already have. No full redeploy.
#[derive(Parser)]
#[command(name = "patchship", version)]
struct Cli {
    /// The project folder. Defaults to the current one.
    #[arg(long, global = true)]
    dir: Option<PathBuf>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Connect this project to its site
    Connect {
        /// Do not ask. For scripts, after `vercel login` and `vercel link`
        #[arg(long, short)]
        yes: bool,
    },
    /// Remove PatchShip and leave the normal site working
    Disconnect {
        /// Do not ask before removing anything
        #[arg(long, short)]
        yes: bool,
    },
    /// Watch files and ship each save to the live site
    Live {
        /// Do not ask before changing the live site
        #[arg(long, short)]
        yes: bool,
        /// Do not open the site in the browser
        #[arg(long)]
        no_open: bool,
    },
    /// Ship the current changes once
    Push,
    /// Go back to the previous version
    Undo,
    /// List versions with their time and changed files
    History,
    /// Show what is live now
    Status,
}

struct Site {
    root: PathBuf,
    config: Config,
    api: Api,
}

fn main() -> ExitCode {
    match run(Cli::parse()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("error: {error:#}");
            ExitCode::FAILURE
        }
    }
}

fn run(cli: Cli) -> Result<()> {
    let start = match cli.dir {
        Some(dir) => dir,
        None => std::env::current_dir()?,
    };
    let start = std::path::absolute(start)?;
    let root = find_root(&start).unwrap_or(start);
    match cli.command {
        Command::Connect { yes } => return connect::connect(&root, yes),
        Command::Disconnect { yes } => return connect::disconnect(&root, yes),
        _ => {}
    }
    let config = Config::load(&root)?;
    let api = Api::new(&config.url, load_key(&config)?);
    let site = Site { root, config, api };
    match cli.command {
        Command::Live { yes, no_open } => live(site, yes, no_open),
        Command::Push => push(site),
        Command::Undo => undo(&site),
        Command::History => history(&site),
        Command::Status => status(&site),
        Command::Connect { .. } | Command::Disconnect { .. } => unreachable!("handled above"),
    }
}

/// Asks once. Without a terminal there is nobody to ask, so `--yes` is needed.
pub fn ask(question: &str) -> Result<bool> {
    if !std::io::stdin().is_terminal() {
        bail!("Add --yes to run this without a terminal.");
    }
    print!("{question} [y/N] ");
    std::io::stdout().flush()?;
    let mut answer = String::new();
    std::io::stdin().lock().read_line(&mut answer)?;
    Ok(matches!(answer.trim().to_lowercase().as_str(), "y" | "yes"))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as u64)
}

fn live(site: Site, yes: bool, no_open: bool) -> Result<()> {
    let Site { root, config, api } = site;
    println!("Each save will change {} for every visitor.", config.url);
    if !yes && !ask("Continue?")? {
        println!("Nothing was changed.");
        return Ok(());
    }
    // A Vite site answers visitors from a cache that is a moment behind, so the
    // developer's browser gets a signed link. Next.js renews its pages instead.
    let needs_link = config.framework() != Framework::Next;
    let link = if needs_link {
        load_key(&config)?.developer_link(&config.url, now_ms() / 1000)
    } else {
        config.url.clone()
    };
    let mut watcher = ProjectWatcher::start(&root)?;
    let mut project = Project::open(&root);
    let mut shipper = Shipper::start(&root, config.clone(), api, project.index())?;
    if let Err(error) = shipper.warm_up(project.index()) {
        // The project may be broken right now. The next save can fix it.
        eprintln!("{error:#}\nThe live site was not changed.");
    }
    let _ = project.save_cache();
    let opened = !no_open && webbrowser::open(&link).is_ok();
    if !opened && needs_link {
        println!("Open this once, so that your browser shows each save at once:\n  {link}");
    }
    println!("Watching for saves. Press Ctrl+C to stop.");
    loop {
        let Some(batch) = watcher.next_batch(Duration::from_secs(3600)) else {
            continue;
        };
        let delta = project.apply(&batch);
        let settings_only = delta.is_empty()
            && !batch
                .paths
                .iter()
                .any(|path| path.file_name().starts_with(".env"));
        if settings_only {
            continue;
        }
        let sources = saved_files(&delta);
        match shipper.ship(project.index(), sources.clone(), batch.started) {
            Ok(outcome) => output::outcome(&outcome, &sources, &config),
            Err(error) => eprintln!("{error:#}\nThe live site was not changed by this save."),
        }
        let _ = project.save_cache();
    }
}

fn saved_files(delta: &Delta) -> Vec<RelPath> {
    let mut files: Vec<RelPath> = delta.paths().cloned().collect();
    files.sort_unstable();
    files.dedup();
    files.truncate(20);
    files
}

fn push(site: Site) -> Result<()> {
    let Site { root, config, api } = site;
    let started = Instant::now();
    let project = Project::open(&root);
    let mut shipper = Shipper::start(&root, config.clone(), api, project.index())?;
    let outcome = shipper.ship(project.index(), Vec::new(), started)?;
    output::outcome(&outcome, &[], &config);
    match outcome {
        Outcome::NeedsDeploy(_) => bail!("Nothing went live."),
        Outcome::NoChange | Outcome::Live(_) => Ok(()),
    }
}

fn undo(site: &Site) -> Result<()> {
    let status = site.api.status()?;
    let live = status
        .live
        .context("There is nothing to undo. The site shows the last full deploy.")?;
    let changed = site.api.undo(&live)?;
    match changed.live {
        Some(version) => println!("{live} is undone. {version} is live again."),
        None => println!("{live} is undone. The last full deploy is live again."),
    }
    output::freshness(changed.fresh);
    Ok(())
}

fn history(site: &Site) -> Result<()> {
    let status = site.api.status()?;
    print!("{}", output::history(&status, now_ms()));
    Ok(())
}

fn status(site: &Site) -> Result<()> {
    let status = site.api.status()?;
    print!("{}", output::status(&status, &site.config, now_ms()));
    Ok(())
}
