//! `patchship doctor` and `patchship status --check`.

use std::path::Path;
use std::process::Command;
use std::time::Duration;

use anyhow::{Result, bail};
use patchship_core::change::Framework;
use patchship_core::graph::Graph;
use patchship_core::index::Index;

use crate::api::{Api, Status, Visit};
use crate::config::{Config, load_key};
use crate::plan;

struct Finding {
    problem: String,
    fix: String,
}

pub fn doctor(root: &Path) -> Result<()> {
    let mut findings = Vec::new();
    let mut good = Vec::new();
    let mut note = |name: &str, result: Vec<Finding>| {
        if result.is_empty() {
            good.push(name.to_owned());
        }
        findings.extend(result);
    };
    note("Node.js version", node_version(root));
    note("file name case", file_names(root));
    note("PatchShip packages", installed(root));
    note("connection and variables", connection(root));

    for name in good {
        println!("ok       {name}");
    }
    for Finding { problem, fix } in &findings {
        println!("problem  {problem}\n         Fix: {fix}");
    }
    match findings.len() {
        0 => {
            println!("\nNo problems found.");
            Ok(())
        }
        1 => bail!("1 problem found."),
        count => bail!("{count} problems found."),
    }
}

fn finding(problem: impl Into<String>, fix: impl Into<String>) -> Vec<Finding> {
    vec![Finding {
        problem: problem.into(),
        fix: fix.into(),
    }]
}

/// Reads the leading number of `22`, `v22.1`, `>=20.9 <25` or `^22`.
fn major(text: &str) -> Option<u32> {
    let start = text.find(|c: char| c.is_ascii_digit())?;
    let digits: String = text[start..]
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    digits.parse().ok()
}

/// Whether a version fits what the project asks for. Only the common forms are
/// judged. Anything else counts as fitting, so that nobody is sent on a wrong path.
fn node_fits(installed: u32, wanted: &str) -> bool {
    let wanted = wanted.trim();
    let Some(number) = major(wanted) else {
        return true;
    };
    if wanted.contains("||") || wanted.contains(" - ") || wanted.starts_with('<') {
        true
    } else if wanted.starts_with('>') {
        installed >= number
    } else {
        installed == number
    }
}

fn node_version(root: &Path) -> Vec<Finding> {
    let Ok(output) = Command::new("node").arg("--version").output() else {
        return finding(
            "Node.js is not installed.",
            "Install it from https://nodejs.org.",
        );
    };
    let version = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    let Some(installed) = major(&version) else {
        return Vec::new();
    };
    if installed < 20 {
        return finding(
            format!("Node.js {version} is too old for PatchShip."),
            "Install Node.js 22 or newer.",
        );
    }
    let package = plan::package_json(root).unwrap_or_default();
    let asked = [
        (
            "package.json",
            package["engines"]["node"].as_str().map(str::to_owned),
        ),
        (".nvmrc", std::fs::read_to_string(root.join(".nvmrc")).ok()),
    ];
    for (file, wanted) in asked {
        if let Some(wanted) = wanted.filter(|wanted| !node_fits(installed, wanted)) {
            return finding(
                format!(
                    "This computer has Node.js {version}, but {file} asks for {}.",
                    wanted.trim()
                ),
                "Install that version. The host uses it, so a build here can differ from the real one.",
            );
        }
    }
    Vec::new()
}

fn file_names(root: &Path) -> Vec<Finding> {
    let mut index = Index::load(root);
    index.refresh(root);
    let graph = Graph::build(root, &index);
    graph
        .wrong_case(&index)
        .into_iter()
        .map(|(user, written, real)| Finding {
            problem: format!("{user} imports `{written}`, but the file is named {real}."),
            fix: "Write the name exactly like the file. Hosts use Linux, where case matters."
                .into(),
        })
        .collect()
}

fn installed(root: &Path) -> Vec<Finding> {
    let Ok(package) = plan::package_json(root) else {
        return finding(
            "There is no package.json here.",
            "Open a terminal in your project's folder.",
        );
    };
    let Ok(framework) = plan::detect_framework(&package) else {
        return finding(
            "This is neither a Vite nor a Next.js project.",
            "Run PatchShip in the site's own folder.",
        );
    };
    let is_there = |name: &str| {
        root.ancestors()
            .any(|folder| folder.join("node_modules").join(name).is_dir())
    };
    plan::packages(framework)
        .iter()
        .filter(|name| !is_there(name))
        .map(|name| Finding {
            problem: format!("{name} is not installed."),
            fix: "Run your package manager's install command, or `patchship connect`.".into(),
        })
        .collect()
}

fn connection(root: &Path) -> Vec<Finding> {
    let connect = "Run `patchship connect`.";
    let config = match Config::load(root) {
        Ok(config) => config,
        Err(error) => return finding(format!("{error:#}"), connect),
    };
    let key = match load_key(&config) {
        Ok(key) => key,
        Err(error) => return finding(format!("{error:#}"), connect),
    };
    let status = match Api::new(&config.url, key).status() {
        Ok(status) => status,
        Err(error) => return finding(format!("{error:#}"), connect),
    };
    let Some(base) = status.base else {
        return finding(
            "The live site was built without the PatchShip plugin.",
            format!("Deploy once: {}", config.host().deploy_command()),
        );
    };
    let available = variables(root, config.framework());
    let missing: Vec<String> = base
        .env
        .into_iter()
        .filter(|name| !available.contains(name))
        .collect();
    if missing.is_empty() {
        return Vec::new();
    }
    finding(
        format!(
            "The site uses variables that are missing on this computer: {}.",
            missing.join(", ")
        ),
        "Add them to .env.production.local. The names are in your host's settings.",
    )
}

/// Names of the variables that a production build on this computer would see.
fn variables(root: &Path, framework: Framework) -> Vec<String> {
    let prefix = if framework == Framework::Next {
        "NEXT_PUBLIC_"
    } else {
        ""
    };
    let files = [
        ".env",
        ".env.local",
        ".env.production",
        ".env.production.local",
    ];
    let from_files = files
        .iter()
        .filter_map(|file| std::fs::read_to_string(root.join(file)).ok())
        .flat_map(|text| {
            let names = text.lines().filter_map(|line| {
                let line = line.trim().strip_prefix("export ").unwrap_or(line.trim());
                line.split_once('=').map(|(name, _)| name.trim().to_owned())
            });
            names.collect::<Vec<_>>()
        });
    from_files
        .chain(std::env::vars().map(|(name, _)| name))
        .filter(|name| name.starts_with(prefix) && !name.starts_with('#'))
        .collect()
}

/// Loads the site like a visitor and says whether it shows the live version.
pub fn compare_live(api: &Api, status: &Status, config: &Config) -> Result<()> {
    let mut visit = Visit::default();
    // Visitors can be a moment behind after a save, so it gets a few tries.
    for wait in [0, 1, 2, 3] {
        std::thread::sleep(Duration::from_secs(wait));
        visit = api.visit("/")?;
        if shows_live(&visit, status, config.framework()) {
            // A right page with a missing script is still a broken site.
            for path in scripts(&visit.text) {
                let script = api.visit(&path)?;
                if script.status != 200 || !script.content_type.contains("javascript") {
                    bail!(
                        "The page is right, but its script {path} does not load (status {}, type {}). \
                         Visitors see a broken page. Run `patchship undo`, then `patchship doctor`.",
                        script.status,
                        script.content_type
                    );
                }
            }
            println!("check     visitors get what should be live");
            return Ok(());
        }
    }
    let worker = ["/sw.js", "/service-worker.js", "/registerSW.js"]
        .into_iter()
        .find(|path| {
            api.visit(path)
                .is_ok_and(|found| found.status == 200 && found.content_type.contains("javascript"))
        });
    bail!("{}", explain(&visit, worker))
}

/// Addresses of the page's own scripts.
fn scripts(html: &str) -> Vec<String> {
    html.split("<script")
        .skip(1)
        .filter_map(|part| {
            part.split('>')
                .next()?
                .split("src=\"")
                .nth(1)?
                .split('"')
                .next()
        })
        .filter(|path| path.starts_with('/') && !path.starts_with("//"))
        .map(|path| path.replace("&amp;", "&"))
        .collect()
}

fn shows_live(visit: &Visit, status: &Status, framework: Framework) -> bool {
    if visit.status != 200 {
        return false;
    }
    match framework {
        Framework::Next => {
            let mut files = status
                .expected
                .iter()
                .filter(|(path, _)| path.extension() == "js");
            match files.next() {
                Some((_, hash)) => visit.text.contains(&hash.to_string()),
                None => !visit.text.contains("/_patchship/file/"),
            }
        }
        Framework::Vite | Framework::Static => {
            // Without a changed page, the deployment's own page is the right one.
            let has_page = status
                .expected
                .keys()
                .any(|path| path.as_str() == "index.html");
            visit.version.is_none() != has_page && (!has_page || visit.version == status.live)
        }
    }
}

/// The most likely reason, from what the answer looks like.
fn explain(visit: &Visit, service_worker: Option<&str>) -> String {
    let server = visit.server.to_lowercase();
    let known = ["vercel", "netlify", "cloudflare"]
        .iter()
        .any(|host| server.contains(host));
    if visit.status != 200 {
        format!(
            "The site answers with status {}. Look at the host's logs.",
            visit.status
        )
    } else if server.contains("cloudflare") && visit.age > 0 {
        "Visitors still get an old page. A proxy in front of the site (Cloudflare) keeps copies of \
         pages. Turn off its caching for pages."
            .into()
    } else if !known || visit.age > 0 {
        format!(
            "Visitors still get an old page. Something in front of the site (`{}`) seems to keep \
             copies. Turn off its caching for pages.",
            visit.server
        )
    } else if let Some(path) = service_worker {
        format!(
            "Visitors still get an old page. The site has a service worker ({path}), which can keep \
             old pages in browsers. Let it load pages from the network first."
        )
    } else {
        "Visitors still get an old page. Save again. If that does not help, run `patchship doctor`."
            .into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use patchship_core::hash::ContentHash;
    use patchship_core::path::RelPath;

    fn status(live: Option<&str>, files: &[&str]) -> Status {
        Status {
            live: live.map(str::to_owned),
            deployment: "d".into(),
            base: None,
            usage: crate::api::Usage::default(),
            stored: Default::default(),
            versions: vec![],
            expected: files
                .iter()
                .map(|path| {
                    (
                        RelPath::new(*path).unwrap(),
                        ContentHash::of(path.as_bytes()),
                    )
                })
                .collect(),
        }
    }

    fn page(version: Option<&str>, text: &str) -> Visit {
        Visit {
            status: 200,
            version: version.map(str::to_owned),
            server: "Vercel".into(),
            text: text.into(),
            ..Visit::default()
        }
    }

    #[test]
    fn problem_4_compares_what_visitors_get_with_what_is_live() {
        let vite = |visit: &Visit, status: &Status| shows_live(visit, status, Framework::Vite);
        let v2 = status(Some("v2"), &["index.html"]);
        assert!(vite(&page(Some("v2"), ""), &v2));
        assert!(!vite(&page(Some("v1"), ""), &v2));
        assert!(!vite(&page(None, ""), &v2));
        assert!(vite(&page(None, ""), &status(None, &[])));
        assert!(!vite(&page(Some("v1"), ""), &status(None, &[])));

        let next =
            |text: &str, status: &Status| shows_live(&page(None, text), status, Framework::Next);
        let patch = status(Some("v2"), &["patch-1.js", "next.json"]);
        let hash = ContentHash::of(b"patch-1.js");
        assert!(next(&format!("/_patchship/file/{hash}/patch-1.js"), &patch));
        assert!(!next("/_patchship/file/old/patch-0.js", &patch));
        assert!(next("<p>Hi</p>", &status(None, &[])));
        assert!(!next("/_patchship/file/old/patch-0.js", &status(None, &[])));
    }

    #[test]
    fn finds_the_scripts_that_a_page_needs() {
        let html = r#"<script type="module" src="/assets/a.js"></script><script>x</script>
            <script async src="https://cdn.example/b.js"></script><script src="/c.js?a=1&amp;b=2" async=""></script>"#;
        assert_eq!(scripts(html), ["/assets/a.js", "/c.js?a=1&b=2"]);
    }

    #[test]
    fn problem_4_names_the_likely_cause_of_an_old_page() {
        let mut visit = page(Some("v1"), "");
        assert!(explain(&visit, Some("/sw.js")).contains("service worker (/sw.js)"));
        assert!(explain(&visit, None).contains("Save again"));
        visit.age = 90;
        assert!(explain(&visit, None).contains("seems to keep"));
        visit.server = "cloudflare".into();
        assert!(explain(&visit, None).contains("Cloudflare"));
        visit.status = 500;
        assert!(explain(&visit, None).contains("status 500"));
    }

    #[test]
    fn problem_5_judges_only_clear_node_versions() {
        for (wanted, fits) in [
            ("22", false),
            ("24.x", true),
            ("v24.1.0", true),
            (">=20.9", true),
            (">=26", false),
            ("^22", false),
            ("20 || 24", true),
            ("lts/*", true),
            ("18 - 24", true),
            ("", true),
        ] {
            assert_eq!(node_fits(24, wanted), fits, "{wanted}");
        }
    }

    #[test]
    fn problem_5_reads_names_of_variables_and_never_shows_values() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join(".env.production"),
            "# note\nVITE_A=secret\nexport VITE_B = 2\n",
        )
        .unwrap();
        let found = variables(dir.path(), Framework::Vite);
        assert!(found.contains(&"VITE_A".to_owned()) && found.contains(&"VITE_B".to_owned()));
        assert!(!found.iter().any(|name| name.contains("secret")));
    }
}
