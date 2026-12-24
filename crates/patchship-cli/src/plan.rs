//! Works out every file that `connect` adds or changes, before touching any.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use patchship_core::edit;
use serde_json::Value;

use crate::config::{FrameworkName, HostName};

pub const MIDDLEWARE: &str = r#"import { handlePage } from "@patchship/gateway/vercel";

// Runs for pages only. Files with an extension go straight to the host.
export const config = {
  matcher: ["/((?!_patchship/|api/|assets/|.*\\.(?!html$)[A-Za-z0-9]+$).*)"],
};

export default function middleware(request: Request) {
  return handlePage(request, { singlePage: SINGLE_PAGE });
}
"#;

pub const FUNCTION: &str = r#"import { handleApi } from "@patchship/gateway/vercel";

export default { fetch: handleApi };
"#;

pub const NETLIFY_EDGE: &str = r#"import { handlePage } from "@patchship/gateway/netlify-edge";

// Runs for pages only. Files with an extension go straight to the host.
export const config = {
  path: "/*",
  excludedPath: ["/_patchship/*", "/api/*", "/assets/*", "/.netlify/*"],
};

export default (request: Request, context: { deploy: { id: string } }) => {
  const { pathname } = new URL(request.url);
  if (/\.(?!html$)[a-z0-9]+$/i.test(pathname)) return undefined;
  return handlePage(request, context, { singlePage: SINGLE_PAGE });
};
"#;

pub const NETLIFY_FUNCTION: &str = r#"import { handleApi } from "@patchship/gateway/netlify";

// Files of the last deploy are answered first, and without this function.
export const config = {
  path: ["/_patchship/*", "/assets/*", "/api/:name"],
  preferStatic: true,
};

export default handleApi;
"#;

pub const WORKER: &str = r#"import { createWorker } from "@patchship/gateway/cloudflare";

export { PatchShipStore } from "@patchship/gateway/cloudflare";

export default createWorker({ singlePage: SINGLE_PAGE });
"#;

const WORKER_PATH: &str = "patchship-worker.ts";
const WRANGLER_CONFIGS: &[&str] = &["wrangler.jsonc", "wrangler.json"];

const EDGE_PATH: &str = "netlify/edge-functions/patchship-page.ts";
const FUNCTION_PATH: &str = "netlify/functions/patchship.ts";

pub const ROUTE: &str =
    "export { DELETE, GET, PATCH, POST, PUT } from \"@patchship/next/server\";\n";

const IGNORED: &str = ".patchship/";

#[derive(Debug)]
pub struct Change {
    pub path: String,
    pub before: Option<String>,
    /// `None` removes the file.
    pub after: Option<String>,
    pub what: &'static str,
}

fn read(root: &Path, path: &str) -> Option<String> {
    fs::read_to_string(root.join(path)).ok()
}

fn first_existing(root: &Path, paths: &[&str]) -> Option<String> {
    paths
        .iter()
        .find(|path| root.join(path).is_file())
        .map(|path| (*path).to_owned())
}

const VITE_CONFIGS: &[&str] = &[
    "vite.config.ts",
    "vite.config.js",
    "vite.config.mts",
    "vite.config.mjs",
];
const NEXT_CONFIGS: &[&str] = &["next.config.ts", "next.config.mjs", "next.config.js"];
const LAYOUTS: &[&str] = &[
    "app/layout.tsx",
    "src/app/layout.tsx",
    "app/layout.jsx",
    "src/app/layout.jsx",
    "app/layout.js",
    "src/app/layout.js",
];
const MIDDLEWARES: &[&str] = &[
    "middleware.ts",
    "middleware.js",
    "middleware.mjs",
    "proxy.ts",
    "proxy.js",
];

pub fn package_json(root: &Path) -> Result<Value> {
    let text = read(root, "package.json").context(
        "There is no package.json here. Open a terminal in your project's folder first.",
    )?;
    serde_json::from_str(&text).context("package.json is not valid JSON.")
}

pub fn has_package(package: &Value, name: &str) -> bool {
    ["dependencies", "devDependencies"]
        .iter()
        .any(|section| package[section].get(name).is_some())
}

pub fn detect_framework(package: &Value) -> Result<FrameworkName> {
    if has_package(package, "next") {
        Ok(FrameworkName::Next)
    } else if has_package(package, "vite") {
        Ok(FrameworkName::Vite)
    } else {
        bail!("PatchShip works with Vite and Next.js projects. package.json lists neither.")
    }
}

pub fn packages(framework: FrameworkName) -> &'static [&'static str] {
    match framework {
        FrameworkName::Vite => &["@patchship/vite", "@patchship/gateway"],
        FrameworkName::Next => &["@patchship/next"],
    }
}

/// Everything `connect` does to the project's files, without `patchship.json`.
pub fn connect(root: &Path, host: HostName, framework: FrameworkName) -> Result<Vec<Change>> {
    let mut changes = Vec::new();
    let mut add = |path: &str, after: String, what: &'static str| {
        let before = read(root, path);
        if before.as_ref() != Some(&after) {
            changes.push(Change {
                path: path.to_owned(),
                before,
                after: Some(after),
                what,
            });
        }
    };
    let ignored = edit::add_ignore(&read(root, ".gitignore").unwrap_or_default(), IGNORED);
    match framework {
        FrameworkName::Vite if host == HostName::Netlify => {
            let config = first_existing(root, VITE_CONFIGS)
                .context("There is no vite.config file. Create one with a `plugins` list first.")?;
            let source = read(root, &config).unwrap_or_default();
            add(
                &config,
                edit::add_vite_plugin(&config, &source)?,
                "adds the PatchShip plugin",
            );
            let edge =
                NETLIFY_EDGE.replace("SINGLE_PAGE", &netlify_answers_every_page(root).to_string());
            add(EDGE_PATH, edge, "shows visitors the live version of a page");
            add(
                FUNCTION_PATH,
                NETLIFY_FUNCTION.to_owned(),
                "receives your saves and serves new files",
            );
        }
        FrameworkName::Next if host == HostName::Netlify => {
            bail!("PatchShip does not support Next.js on Netlify yet. Vite + React works there.")
        }
        FrameworkName::Vite if host == HostName::Cloudflare => {
            let config = first_existing(root, VITE_CONFIGS)
                .context("There is no vite.config file. Create one with a `plugins` list first.")?;
            let source = read(root, &config).unwrap_or_default();
            add(
                &config,
                edit::add_vite_plugin(&config, &source)?,
                "adds the PatchShip plugin",
            );
            if root.join("wrangler.toml").is_file() {
                bail!(
                    "PatchShip needs wrangler.jsonc instead of wrangler.toml. Wrangler reads both, and Cloudflare recommends wrangler.jsonc."
                );
            }
            let wrangler = first_existing(root, WRANGLER_CONFIGS).context(
                "There is no wrangler.jsonc. Cloudflare Pages sites have to move to Workers first, \
                 which PatchShip never does by itself.",
            )?;
            let source = read(root, &wrangler).unwrap_or_default();
            let single_page = source.contains("single-page-application")
                || read(root, WORKER_PATH)
                    .is_some_and(|worker| worker.contains("singlePage: true"));
            add(
                &wrangler,
                edit::add_worker(&wrangler, &source, single_page)?,
                "puts the PatchShip Worker in front of your files",
            );
            let worker = WORKER.replace("SINGLE_PAGE", &single_page.to_string());
            add(
                WORKER_PATH,
                worker,
                "shows visitors the live version and receives your saves",
            );
        }
        FrameworkName::Next if host == HostName::Cloudflare => {
            bail!(
                "Cloudflare does not let a Worker run code that arrives later, so Next.js cannot be updated live there."
            )
        }
        FrameworkName::Vite => {
            let config = first_existing(root, VITE_CONFIGS)
                .context("There is no vite.config file. Create one with a `plugins` list first.")?;
            let source = read(root, &config).unwrap_or_default();
            add(
                &config,
                edit::add_vite_plugin(&config, &source)?,
                "adds the PatchShip plugin",
            );

            let vercel_json = read(root, "vercel.json");
            let single_page = vercel_json.as_deref().is_some_and(answers_every_page);
            if let Some(path) = first_existing(root, MIDDLEWARES) {
                let known = read(root, &path).unwrap_or_default();
                if !known.contains("@patchship/gateway") {
                    bail!(
                        "{path} already exists, and PatchShip does not change it for you.\n\
                         Call `handlePage(request, {{ singlePage: {single_page} }})` from \
                         \"@patchship/gateway/vercel\" for page requests in it, then run this again."
                    );
                }
            } else {
                let source = MIDDLEWARE.replace("SINGLE_PAGE", &single_page.to_string());
                add(
                    "middleware.ts",
                    source,
                    "shows visitors the live version of a page",
                );
            }
            add(
                "api/patchship.ts",
                FUNCTION.to_owned(),
                "receives your saves and serves new files",
            );
            let rewrites = edit::add_vercel_rewrites(vercel_json.as_deref())?;
            add(
                "vercel.json",
                rewrites,
                "sends requests for new files to PatchShip",
            );
        }
        FrameworkName::Next => {
            let layout = first_existing(root, LAYOUTS).context(
                "There is no app/layout file. PatchShip needs the App Router. The Pages Router is not supported.",
            )?;
            match first_existing(root, NEXT_CONFIGS) {
                Some(config) => {
                    let source = read(root, &config).unwrap_or_default();
                    add(
                        &config,
                        edit::wrap_next_config(&config, &source)?,
                        "wraps your config with PatchShip",
                    );
                }
                None => {
                    let source = format!(
                        "{}\n\nexport default withPatchShip({{}});\n",
                        edit::NEXT_IMPORT
                    );
                    add("next.config.mjs", source, "turns PatchShip on");
                }
            }
            let source = read(root, &layout).unwrap_or_default();
            add(
                &layout,
                edit::wrap_layout(&layout, &source)?,
                "lets every page show the live version",
            );
            let app = layout.rsplit_once('/').map_or("app", |(folder, _)| folder);
            let ending = if root.join("tsconfig.json").is_file() {
                "ts"
            } else {
                "js"
            };
            add(
                &format!("{app}/api/patchship/[...path]/route.{ending}"),
                ROUTE.to_owned(),
                "receives your saves and serves new files",
            );
        }
    }
    add(
        ".gitignore",
        ignored,
        "keeps PatchShip's local files out of Git",
    );
    Ok(changes)
}

/// Whether unknown addresses are answered by `index.html`, by either of the two
/// files that Netlify reads.
fn netlify_answers_every_page(root: &Path) -> bool {
    let redirects = ["_redirects", "public/_redirects"]
        .iter()
        .filter_map(|path| read(root, path));
    let in_redirects = redirects.into_iter().any(|text| {
        text.lines().any(|line| {
            let parts: Vec<&str> = line.split_whitespace().collect();
            matches!(parts[..], ["/*", "/index.html" | "/", status, ..] if status.starts_with("200"))
        })
    });
    let toml = read(root, "netlify.toml")
        .unwrap_or_default()
        .replace([' ', '\''], "")
        .replace('"', "");
    in_redirects || (toml.contains("from=/*") && toml.contains("to=/index.html"))
}

/// Whether unknown addresses are answered by `index.html`.
fn answers_every_page(vercel_json: &str) -> bool {
    serde_json::from_str::<Value>(vercel_json).is_ok_and(|json| {
        json["rewrites"].as_array().is_some_and(|rules| {
            rules
                .iter()
                .any(|rule| matches!(rule["destination"].as_str(), Some("/" | "/index.html")))
        })
    })
}

/// Takes back what `connect` did, and nothing else.
pub fn disconnect(root: &Path) -> Result<Vec<Change>> {
    let mut changes = Vec::new();
    let mut set = |path: &str, after: Option<String>, what: &'static str| {
        if let Some(before) = read(root, path)
            && after.as_ref() != Some(&before)
        {
            // The first version of the file is used when nothing else changed.
            let original = saved_original(root, path, &before);
            changes.push(Change {
                path: path.to_owned(),
                before: Some(before),
                after: original.unwrap_or(after),
                what,
            });
        }
    };
    if let Some(config) = first_existing(root, VITE_CONFIGS) {
        let source = read(root, &config).unwrap_or_default();
        set(
            &config,
            Some(edit::remove_vite_plugin(&source)),
            "removes the PatchShip plugin",
        );
    }
    if let Some(config) = first_existing(root, NEXT_CONFIGS) {
        let source = read(root, &config).unwrap_or_default();
        set(
            &config,
            Some(edit::unwrap_next_config(&config, &source)?),
            "removes PatchShip from your config",
        );
    }
    if let Some(layout) = first_existing(root, LAYOUTS) {
        let source = read(root, &layout).unwrap_or_default();
        set(
            &layout,
            Some(edit::unwrap_layout(&source)),
            "removes PatchShip from the layout",
        );
        let app = layout.rsplit_once('/').map_or("app", |(folder, _)| folder);
        for ending in ["ts", "js"] {
            let route = format!("{app}/api/patchship/[...path]/route.{ending}");
            if read(root, &route).as_deref() == Some(ROUTE) {
                set(&route, None, "removes the PatchShip route");
            }
        }
    }
    for value in ["true", "false"] {
        if read(root, "middleware.ts") == Some(MIDDLEWARE.replace("SINGLE_PAGE", value)) {
            set("middleware.ts", None, "removes the PatchShip middleware");
        }
    }
    for value in ["true", "false"] {
        if read(root, EDGE_PATH) == Some(NETLIFY_EDGE.replace("SINGLE_PAGE", value)) {
            set(EDGE_PATH, None, "removes the PatchShip edge function");
        }
    }
    for value in ["true", "false"] {
        if read(root, WORKER_PATH) == Some(WORKER.replace("SINGLE_PAGE", value)) {
            if let Some(config) = first_existing(root, WRANGLER_CONFIGS) {
                let source = read(root, &config).unwrap_or_default();
                let plain = edit::remove_worker(&source, value == "true");
                set(&config, Some(plain), "removes the PatchShip Worker");
            }
            set(WORKER_PATH, None, "removes the PatchShip Worker");
        }
    }
    if read(root, FUNCTION_PATH).as_deref() == Some(NETLIFY_FUNCTION) {
        set(FUNCTION_PATH, None, "removes the PatchShip function");
    }
    if read(root, "api/patchship.ts").as_deref() == Some(FUNCTION) {
        set("api/patchship.ts", None, "removes the PatchShip function");
    }
    if let Some(source) = read(root, "vercel.json") {
        set(
            "vercel.json",
            edit::remove_vercel_rewrites(&source),
            "removes the PatchShip addresses",
        );
    }
    Ok(changes)
}

fn backup_folder(root: &Path) -> PathBuf {
    root.join(".patchship/before")
}

fn backup_name(path: &str) -> String {
    path.replace('/', "__")
}

/// Finds what a file was before `connect`, if it was not edited since then.
fn saved_original(root: &Path, path: &str, now: &str) -> Option<Option<String>> {
    let folder = backup_folder(root);
    let text = fs::read_to_string(folder.join(backup_name(path))).ok()?;
    let saved: Value = serde_json::from_str(&text).ok()?;
    (saved["after"] == *now).then(|| saved["before"].as_str().map(str::to_owned))
}

/// Writes the changes. The text before each one is kept for `disconnect`.
pub fn apply(root: &Path, changes: &[Change], keep_originals: bool) -> Result<()> {
    for change in changes {
        let path = root.join(&change.path);
        if keep_originals {
            fs::create_dir_all(backup_folder(root))?;
            let saved = serde_json::json!({ "before": change.before, "after": change.after });
            fs::write(
                backup_folder(root).join(backup_name(&change.path)),
                saved.to_string(),
            )?;
        }
        match &change.after {
            Some(text) => {
                if let Some(folder) = path.parent() {
                    fs::create_dir_all(folder)?;
                }
                fs::write(&path, text)
                    .with_context(|| format!("{} could not be written.", change.path))?;
            }
            None => {
                fs::remove_file(&path)
                    .with_context(|| format!("{} could not be removed.", change.path))?;
                remove_empty_folders(root, path.parent());
            }
        }
    }
    Ok(())
}

/// Folders that only existed for the removed file go too. Others are kept,
/// because removing a folder that still has files in it fails.
fn remove_empty_folders(root: &Path, mut folder: Option<&Path>) {
    while let Some(path) = folder.filter(|path| *path != root && path.starts_with(root)) {
        if fs::remove_dir(path).is_err() {
            return;
        }
        folder = path.parent();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    const VITE: &[(&str, &str)] = &[
        (
            "package.json",
            r#"{"dependencies":{"react":"19"},"devDependencies":{"vite":"8"}}"#,
        ),
        (
            "vite.config.ts",
            "import react from \"@vitejs/plugin-react\";\n\nexport default { plugins: [react()] };\n",
        ),
        (
            "vercel.json",
            "{\n    \"rewrites\": [{ \"source\": \"/(.*)\", \"destination\": \"/index.html\" }]\n}\n",
        ),
        ("api/hello.ts", "export default {};\n"),
        (".gitignore", "node_modules\n"),
    ];
    const NEXT: &[(&str, &str)] = &[
        (
            "package.json",
            r#"{"dependencies":{"next":"16","vite":"8"}}"#,
        ),
        ("tsconfig.json", "{}"),
        ("next.config.ts", "export default {};\n"),
        (
            "src/app/layout.tsx",
            "export default ({ children }) => <html><body>{children}</body></html>;\n",
        ),
        (
            "src/app/api/user/route.ts",
            "export const GET = () => {};\n",
        ),
        ("proxy.ts", "export default () => {};\n"),
        (".gitignore", ".next\n"),
    ];

    fn project(files: &[(&str, &str)]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for (path, text) in files {
            let path = dir.path().join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
        dir
    }

    fn all_files(root: &Path) -> BTreeMap<String, String> {
        fn walk(root: &Path, folder: &Path, found: &mut BTreeMap<String, String>) {
            for entry in fs::read_dir(folder).unwrap() {
                let path = entry.unwrap().path();
                let name = path
                    .strip_prefix(root)
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .replace('\\', "/");
                if path.is_dir() {
                    found.insert(format!("{name}/"), String::new());
                    walk(root, &path, found);
                } else {
                    found.insert(name, fs::read_to_string(path).unwrap());
                }
            }
        }
        let mut found = BTreeMap::new();
        walk(root, root, &mut found);
        found.retain(|name, _| !name.starts_with(".patchship"));
        found
    }

    #[test]
    fn disconnect_leaves_the_project_as_it_was() {
        for (files, count) in [(VITE, 5), (NEXT, 4)] {
            for with_backup in [true, false] {
                let dir = project(files);
                let root = dir.path();
                let before = all_files(root);
                let framework = detect_framework(&package_json(root).unwrap()).unwrap();
                let changes = connect(root, HostName::Vercel, framework).unwrap();
                assert_eq!(changes.len(), count, "{changes:?}");
                apply(root, &changes, with_backup).unwrap();
                assert!(
                    connect(root, HostName::Vercel, framework)
                        .unwrap()
                        .is_empty(),
                    "connecting twice changes nothing"
                );

                apply(root, &disconnect(root).unwrap(), false).unwrap();
                assert!(disconnect(root).unwrap().is_empty());
                let mut after = all_files(root);
                // Ignoring our folder does no harm, so the line stays.
                after.insert(".gitignore".into(), before[".gitignore"].clone());
                if !with_backup && files[0] == VITE[0] {
                    // Without the saved original only the layout of the JSON differs.
                    let json = |text: &str| serde_json::from_str::<Value>(text).unwrap();
                    assert_eq!(json(&after["vercel.json"]), json(&before["vercel.json"]));
                    after.insert("vercel.json".into(), before["vercel.json"].clone());
                }
                assert_eq!(after, before);
            }
        }
    }

    #[test]
    fn later_edits_by_the_user_survive_disconnect() {
        let dir = project(VITE);
        let root = dir.path();
        apply(
            root,
            &connect(root, HostName::Vercel, FrameworkName::Vite).unwrap(),
            true,
        )
        .unwrap();
        let config = root.join("vite.config.ts");
        let edited = fs::read_to_string(&config)
            .unwrap()
            .replace("react()", "react({ a: 1 })");
        fs::write(&config, edited).unwrap();
        apply(root, &disconnect(root).unwrap(), false).unwrap();
        let after = fs::read_to_string(&config).unwrap();
        assert!(
            after.contains("plugins: [react({ a: 1 })]") && !after.contains("patchship"),
            "{after}"
        );
    }

    #[test]
    fn an_existing_middleware_is_never_replaced() {
        let dir = project(VITE);
        fs::write(dir.path().join("middleware.ts"), "export default () => {};").unwrap();
        let error = connect(dir.path(), HostName::Vercel, FrameworkName::Vite)
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("middleware.ts already exists") && error.contains("handlePage"),
            "{error}"
        );
    }

    #[test]
    fn knows_single_page_apps_from_sites_with_many_pages() {
        let middleware = |vercel_json: Option<&str>| {
            let dir = project(VITE);
            match vercel_json {
                Some(text) => fs::write(dir.path().join("vercel.json"), text).unwrap(),
                None => fs::remove_file(dir.path().join("vercel.json")).unwrap(),
            }
            let changes = connect(dir.path(), HostName::Vercel, FrameworkName::Vite).unwrap();
            let change = changes
                .into_iter()
                .find(|change| change.path == "middleware.ts")
                .unwrap();
            change.after.unwrap()
        };
        assert!(middleware(Some(VITE[2].1)).contains("singlePage: true"));
        assert!(middleware(Some("{ \"cleanUrls\": true }")).contains("singlePage: false"));
        assert!(middleware(None).contains("singlePage: false"));
    }

    #[test]
    fn netlify_gets_its_own_files_and_loses_them_again() {
        let dir = project(&[
            VITE[0],
            VITE[1],
            VITE[4],
            ("public/_redirects", "/* /index.html 200\n"),
        ]);
        let root = dir.path();
        let before = all_files(root);
        let changes = connect(root, HostName::Netlify, FrameworkName::Vite).unwrap();
        assert_eq!(changes.len(), 4, "{changes:?}");
        apply(root, &changes, false).unwrap();
        assert!(read(root, EDGE_PATH).unwrap().contains("singlePage: true"));
        apply(root, &disconnect(root).unwrap(), false).unwrap();
        let mut after = all_files(root);
        after.insert(".gitignore".into(), before[".gitignore"].clone());
        assert_eq!(after, before);

        fs::remove_file(root.join("public/_redirects")).unwrap();
        assert!(!netlify_answers_every_page(root));
        fs::write(
            root.join("netlify.toml"),
            "[[redirects]]\nfrom = \"/*\"\nto = \"/index.html\"\nstatus = 200\n",
        )
        .unwrap();
        assert!(netlify_answers_every_page(root));
        assert!(connect(root, HostName::Netlify, FrameworkName::Next).is_err());
    }

    #[test]
    fn explains_projects_that_are_not_supported() {
        let error = |files| {
            let dir = project(files);
            let package = package_json(dir.path());
            package
                .and_then(|package| {
                    connect(dir.path(), HostName::Vercel, detect_framework(&package)?).map(drop)
                })
                .unwrap_err()
                .to_string()
        };
        assert!(error(&[]).contains("no package.json"));
        assert!(error(&[("package.json", "{}")]).contains("Vite and Next.js"));
        let pages = &[
            ("package.json", r#"{"dependencies":{"next":"16"}}"#),
            ("pages/index.tsx", ""),
        ];
        assert!(error(pages).contains("Pages Router is not supported"));
    }
}
