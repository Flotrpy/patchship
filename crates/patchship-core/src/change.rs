//! Decides whether a change can go live or needs a normal deploy.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use serde_json::Value;

use crate::path::RelPath;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Host {
    Vercel,
    Netlify,
    Cloudflare,
}

impl Host {
    /// The exact command to run when a change cannot be shipped live.
    pub fn deploy_command(self) -> &'static str {
        match self {
            Self::Vercel => "vercel deploy --prod",
            Self::Netlify => "netlify deploy --prod",
            Self::Cloudflare => "npx vite build; npx wrangler deploy",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Framework {
    Vite,
    Next,
    Static,
}

/// Why a change needs a normal deploy.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Reason {
    Packages(BTreeSet<String>),
    Lockfile(RelPath),
    Environment(RelPath),
    FrameworkConfig(RelPath),
    HostConfig(RelPath),
    ServerCode(RelPath),
    FixedAddress(RelPath),
    /// Written by the framework's worker.
    Other(String),
}

impl fmt::Display for Reason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Packages(names) => {
                let names: Vec<&str> = names.iter().map(String::as_str).collect();
                write!(f, "npm packages changed: {}", names.join(", "))
            }
            Self::Lockfile(path) => write!(f, "installed package versions changed in {path}"),
            Self::Environment(path) => write!(f, "environment variables changed in {path}"),
            Self::FrameworkConfig(path) => write!(f, "framework config changed in {path}"),
            Self::HostConfig(path) => write!(f, "host config changed in {path}"),
            Self::ServerCode(path) => write!(f, "{path} runs on the server"),
            Self::Other(text) => f.write_str(text),
            Self::FixedAddress(path) => {
                write!(
                    f,
                    "/{path} keeps the same address, and the host serves it by itself"
                )
            }
        }
    }
}

const LOCKFILES: [&str; 6] = [
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
    "npm-shrinkwrap.json",
];

const HOST_CONFIG: [&str; 7] = [
    "vercel.json",
    "vercel.ts",
    "netlify.toml",
    "wrangler.toml",
    "wrangler.json",
    "wrangler.jsonc",
    "_headers",
];

/// Checks one changed file by its path. `package.json` needs its content, so
/// it is handled by [`changed_packages`].
pub fn needs_deploy(path: &RelPath, framework: Framework) -> Option<Reason> {
    let name = path.file_name();
    let stem = name.split('.').next().unwrap_or(name);
    if LOCKFILES.contains(&name) {
        return Some(Reason::Lockfile(path.clone()));
    }
    if HOST_CONFIG.contains(&name) {
        return Some(Reason::HostConfig(path.clone()));
    }
    if name == ".env" || (name.starts_with(".env.") && name != ".env.example") {
        return Some(Reason::Environment(path.clone()));
    }
    if name.starts_with("vite.config.") || name.starts_with("next.config.") {
        return Some(Reason::FrameworkConfig(path.clone()));
    }
    if framework == Framework::Next {
        let is_script = matches!(
            path.extension().as_str(),
            "ts" | "tsx" | "js" | "jsx" | "mjs"
        );
        let folder = path
            .as_str()
            .rsplit_once('/')
            .map_or("", |(folder, _)| folder);
        let at_app_root = matches!(folder, "" | "src");
        let in_app = path.starts_with_dir("app") || path.starts_with_dir("src/app");
        let is_api = path.starts_with_dir("pages/api") || path.starts_with_dir("src/pages/api");
        let runs_first = at_app_root && matches!(stem, "middleware" | "proxy" | "instrumentation");
        if is_script && (runs_first || is_api || (in_app && stem == "route")) {
            return Some(Reason::ServerCode(path.clone()));
        }
    }
    None
}

/// Names of packages that were added, removed or moved to another version.
/// Returns `None` when a file is not valid JSON, for example mid-edit.
pub fn changed_packages(old: &str, new: &str) -> Option<BTreeSet<String>> {
    fn versions(text: &str) -> Option<BTreeMap<String, String>> {
        let json: Value = serde_json::from_str(text).ok()?;
        let mut found = BTreeMap::new();
        for section in [
            "dependencies",
            "devDependencies",
            "optionalDependencies",
            "peerDependencies",
        ] {
            for (name, version) in json
                .get(section)
                .and_then(Value::as_object)
                .into_iter()
                .flatten()
            {
                found.insert(name.clone(), format!("{section} {version}"));
            }
        }
        Some(found)
    }
    let (old, new) = (versions(old)?, versions(new)?);
    let names = old.keys().chain(new.keys());
    Some(
        names
            .filter(|name| old.get(*name) != new.get(*name))
            .cloned()
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(path: &str, framework: Framework) -> Option<Reason> {
        needs_deploy(&RelPath::new(path).unwrap(), framework)
    }

    #[test]
    fn ordinary_source_files_can_go_live() {
        for path in [
            "src/App.tsx",
            "src/app.css",
            "index.html",
            "public/logo.svg",
            "content/post.md",
            ".env.example",
            "src/environment.ts",
            "app/page.tsx",
            "src/proxy/client.ts",
            "tailwind.config.js",
        ] {
            assert_eq!(check(path, Framework::Vite), None, "{path}");
            assert_eq!(check(path, Framework::Next), None, "{path}");
        }
    }

    #[test]
    fn config_secrets_and_lockfiles_need_a_deploy() {
        assert!(matches!(
            check(".env.production", Framework::Vite),
            Some(Reason::Environment(_))
        ));
        assert!(matches!(
            check("vite.config.ts", Framework::Vite),
            Some(Reason::FrameworkConfig(_))
        ));
        assert!(matches!(
            check("next.config.mjs", Framework::Next),
            Some(Reason::FrameworkConfig(_))
        ));
        assert!(matches!(
            check("vercel.json", Framework::Vite),
            Some(Reason::HostConfig(_))
        ));
        assert!(matches!(
            check("apps/web/pnpm-lock.yaml", Framework::Vite),
            Some(Reason::Lockfile(_))
        ));
    }

    #[test]
    fn next_server_entry_points_need_a_deploy() {
        for path in [
            "proxy.ts",
            "src/middleware.ts",
            "instrumentation.ts",
            "app/api/hello/route.ts",
            "src/app/feed/route.tsx",
            "pages/api/user.ts",
        ] {
            assert!(
                matches!(check(path, Framework::Next), Some(Reason::ServerCode(_))),
                "{path}"
            );
            assert_eq!(check(path, Framework::Vite), None, "{path}");
        }
    }

    #[test]
    fn package_changes_are_named_and_script_edits_are_not() {
        let old = r#"{"scripts":{"dev":"vite"},"dependencies":{"react":"19.0.0","zod":"4.0.0"}}"#;
        let scripts = old.replace("\"vite\"", "\"vite --host\"");
        assert_eq!(changed_packages(old, &scripts), Some(BTreeSet::new()));
        let new = r#"{"dependencies":{"react":"19.1.0","clsx":"2.0.0"}}"#;
        let expected = ["clsx", "react", "zod"].map(str::to_owned);
        assert_eq!(changed_packages(old, new), Some(BTreeSet::from(expected)));
        assert_eq!(changed_packages(old, "{ not json"), None);
    }

    #[test]
    fn reasons_are_written_for_people() {
        let reason = check("next.config.ts", Framework::Next).unwrap();
        assert_eq!(
            reason.to_string(),
            "framework config changed in next.config.ts"
        );
        assert_eq!(Host::Vercel.deploy_command(), "vercel deploy --prod");
    }
}
