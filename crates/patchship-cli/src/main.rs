//! The `patchship` command.

mod api;
mod check;
mod cloudflare;
mod config;
mod connect;
mod handlers;
mod host;
mod netlify;
mod output;
mod plan;
mod ship;
mod tool;
mod vercel;
mod watch;
mod worker;

use std::io::{BufRead, IsTerminal, Write};
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use patchship_core::project::Project;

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
    /// Watch files and ship each save to a private preview
    Dev {
        /// Do not open the preview in the browser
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
    Status {
        /// Also load the site like a visitor and compare
        #[arg(long)]
        check: bool,
    },
    /// Look for problems before anything ships, and explain each fix
    Doctor,
    /// Replace the upload key, for example after it leaked
    RotateKey {
        /// Do not ask before changing the key
        #[arg(long, short)]
        yes: bool,
    },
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
        Command::RotateKey { yes } => return connect::rotate_key(&root, yes),
        Command::Doctor => return check::doctor(&root),
        Command::Live { yes, no_open } => return watch::live(&root, yes, no_open),
        Command::Dev { no_open } => return watch::dev(&root, no_open),
        _ => {}
    }
    let config = Config::load(&root)?;
    let api = Api::new(&config.url, load_key(&config)?);
    let site = Site { root, config, api };
    match cli.command {
        Command::Push => push(site),
        Command::Undo => undo(&site),
        Command::History => history(&site),
        Command::Status { check } => status(&site, check),
        _ => unreachable!("handled above"),
    }
}

/// Asks once. Without a terminal there is nobody to ask, so `--yes` is needed.
pub fn ask(question: &str) -> Result<bool> {
    let answer = prompt(&format!("{question} [y/N]"))?;
    Ok(matches!(answer.to_lowercase().as_str(), "y" | "yes"))
}

pub fn prompt(question: &str) -> Result<String> {
    if !std::io::stdin().is_terminal() {
        bail!("Add --yes to run this without a terminal.");
    }
    print!("{question} ");
    std::io::stdout().flush()?;
    let mut answer = String::new();
    std::io::stdin().lock().read_line(&mut answer)?;
    Ok(answer.trim().to_owned())
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as u64)
}

fn push(site: Site) -> Result<()> {
    let Site { root, config, api } = site;
    let started = Instant::now();
    let project = Project::open(&root);
    let mut shipper = Shipper::start(&root, config.clone(), api, project.index(), false)?;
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

fn status(site: &Site, check: bool) -> Result<()> {
    let status = site.api.status()?;
    print!("{}", output::status(&status, &site.config, now_ms()));
    if check {
        check::compare_live(&site.api, &status, &site.config)?;
    }
    Ok(())
}
