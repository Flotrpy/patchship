//! Everything the user reads. Short, plain, and never more than is true.

use std::fmt::Write;
use std::time::Duration;

use patchship_core::change::Host;
use patchship_core::path::RelPath;

use crate::api::{Status, Usage};
use crate::config::Config;
use crate::ship::Outcome;

/// Store writes included each month on the host's free plan. Checked 23 Dec 2026.
fn free_writes(host: Host) -> Option<u64> {
    match host {
        Host::Vercel => Some(2_000),
        Host::Netlify | Host::Cloudflare => None,
    }
}

pub fn outcome(outcome: &Outcome, sources: &[RelPath], config: &Config) {
    match outcome {
        Outcome::NoChange => println!("no change   the site would look the same, nothing was sent"),
        Outcome::Live(shipped) => {
            println!(
                "{} {:<6} {}, {} sent, {}  {}",
                if shipped.preview { "preview" } else { "live" },
                shipped.version,
                count(shipped.files, "file"),
                bytes(shipped.bytes as u64),
                seconds(shipped.took),
                names(sources)
            );
            freshness(shipped.fresh);
            if let Some(warning) = usage_warning(&shipped.usage, config.host()) {
                println!("{warning}");
            }
        }
        Outcome::NeedsDeploy(reasons) => {
            println!("not live    this change needs a normal deploy:");
            for reason in reasons {
                println!("  - {reason}");
            }
            println!("  Run: {}", config.host().deploy_command());
        }
    }
}

/// Next.js compiles shared packages into the site, which PatchShip cannot do yet.
pub fn shared_code(path: &RelPath, config: &Config) {
    println!("not live    {} needs a normal deploy:", config.url);
    println!("  - {path} is outside of the Next.js app");
    println!("  Run: {}", config.host().deploy_command());
}

pub fn freshness(fresh: bool) {
    if !fresh {
        println!(
            "The version is stored, but the host's cache could not be updated. \
             Some visitors may see the old version. Save again to retry."
        );
    }
}

fn usage_warning(usage: &Usage, host: Host) -> Option<String> {
    let free = free_writes(host)?;
    let percent = usage.writes * 100 / free;
    (percent >= 80).then(|| {
        format!(
            "warning: about {percent}% of this month's {free} free store writes are used. \
             Above 100% the host can block the store for up to 30 days."
        )
    })
}

pub fn status(status: &Status, config: &Config, now_ms: u64) -> String {
    let mut text = format!("site      {}\n", config.url);
    let live = status.live.as_ref().and_then(|live| {
        let version = status.versions.iter().find(|version| version.id == *live)?;
        Some(format!(
            "{live}, {}  {}",
            ago(version.at, now_ms),
            names(&version.sources)
        ))
    });
    let _ = writeln!(
        text,
        "live      {}",
        live.as_deref().unwrap_or("the last full deploy")
    );
    let usage = &status.usage;
    let _ = writeln!(
        text,
        "saves     {} this month, each without a deploy",
        usage.saves
    );
    if let Some(free) = free_writes(config.host()) {
        let _ = writeln!(
            text,
            "writes    about {} of {free} free store writes this month",
            usage.writes
        );
    }
    if let Some(warning) = usage_warning(usage, config.host()) {
        let _ = writeln!(text, "{warning}");
    }
    text
}

pub fn history(status: &Status, now_ms: u64) -> String {
    if status.versions.is_empty() {
        return "No versions yet. The site shows the last full deploy.\n".into();
    }
    let mut text = String::new();
    for version in status.versions.iter().rev().take(30) {
        let mark = if status.live.as_ref() == Some(&version.id) {
            "live"
        } else {
            ""
        };
        let older = if version.deployment == status.deployment {
            ""
        } else {
            " (before the last deploy)"
        };
        let _ = writeln!(
            text,
            "{:<5} {:<6} {:<12} {:<9} {}{older}",
            mark,
            version.id,
            ago(version.at, now_ms),
            count(version.changed as usize, "file"),
            names(&version.sources)
        );
    }
    text
}

fn count(number: usize, thing: &str) -> String {
    format!("{number} {thing}{}", if number == 1 { "" } else { "s" })
}

fn names(paths: &[RelPath]) -> String {
    match paths {
        // `patchship push` ships whatever changed, without watching a save.
        [] => "(patchship push)".into(),
        [first] => first.to_string(),
        [first, rest @ ..] => format!("{first} and {} more", rest.len()),
    }
}

fn bytes(number: u64) -> String {
    match number {
        0..1_000 => format!("{number} B"),
        1_000..1_000_000 => format!("{:.0} KB", number as f64 / 1e3),
        _ => format!("{:.1} MB", number as f64 / 1e6),
    }
}

fn seconds(time: Duration) -> String {
    format!("{:.2} s", time.as_secs_f64())
}

fn ago(then_ms: u64, now_ms: u64) -> String {
    let seconds = now_ms.saturating_sub(then_ms) / 1000;
    match seconds {
        0..60 => "just now".into(),
        60..3600 => format!("{} min ago", seconds / 60),
        3600..86_400 => format!("{} h ago", seconds / 3600),
        _ => format!("{} d ago", seconds / 86_400),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_are_easy_to_read() {
        assert_eq!(
            (count(1, "file"), count(2, "file")),
            ("1 file".into(), "2 files".into())
        );
        assert_eq!(
            (bytes(12), bytes(221_400), bytes(1_250_000)),
            ("12 B".into(), "221 KB".into(), "1.2 MB".into())
        );
        assert_eq!(seconds(Duration::from_millis(642)), "0.64 s");
        assert_eq!(ago(0, 59_000), "just now");
        assert_eq!(ago(0, 7_300_000), "2 h ago");
        let paths = ["a", "b", "c"].map(|path| RelPath::new(path).unwrap());
        assert_eq!(names(&paths), "a and 2 more");
    }

    #[test]
    fn problem_7_warns_at_80_percent_of_the_free_writes() {
        let usage = |writes| Usage { saves: 1, writes };
        assert_eq!(usage_warning(&usage(1_599), Host::Vercel), None);
        assert!(
            usage_warning(&usage(1_600), Host::Vercel)
                .unwrap()
                .contains("about 80%")
        );
    }
}
