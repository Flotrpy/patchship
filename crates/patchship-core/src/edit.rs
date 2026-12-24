//! The changes that `patchship connect` makes to a project's own files.
//!
//! Three rules hold for every edit: doing it twice changes nothing, removing it
//! gives back the original text, and a file that looks unusual is left alone
//! with instructions for doing it by hand.

use oxc_allocator::Allocator;
use oxc_ast::ast::{
    ExportDefaultDeclaration, Expression, ImportDeclaration, JSXElement, JSXElementName,
    ObjectProperty,
};
use oxc_ast_visit::{Visit, walk};
use oxc_parser::Parser;
use oxc_span::{GetSpan, SourceType, Span};
use serde_json::{Map, Value, json};

/// Why a file was left alone, and what to do instead.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
#[error("{file} could not be changed safely. {how}")]
pub struct ByHand {
    pub file: String,
    pub how: String,
}

fn by_hand(file: &str, how: &str) -> ByHand {
    ByHand {
        file: file.to_owned(),
        how: how.to_owned(),
    }
}

pub const VITE_IMPORT: &str = "import patchship from \"@patchship/vite\";";
pub const NEXT_IMPORT: &str = "import { withPatchShip } from \"@patchship/next\";";
pub const ROOT_IMPORT: &str = "import { PatchShip } from \"@patchship/next/root\";";

/// Places in a source file that the edits need.
#[derive(Default)]
struct Found {
    imports: Vec<Span>,
    /// The expression after `export default`.
    default: Option<Span>,
    /// The arrays given as `plugins: [...]`, and where their last item ends.
    plugins: Vec<(Span, Option<u32>)>,
    /// Between `<body ...>` and `</body>`.
    bodies: Vec<Span>,
}

impl<'a> Visit<'a> for Found {
    fn visit_import_declaration(&mut self, import: &ImportDeclaration<'a>) {
        self.imports.push(import.span);
    }

    fn visit_export_default_declaration(&mut self, export: &ExportDefaultDeclaration<'a>) {
        if let Some(expression) = export.declaration.as_expression() {
            self.default = Some(expression.span());
        }
        walk::walk_export_default_declaration(self, export);
    }

    fn visit_object_property(&mut self, property: &ObjectProperty<'a>) {
        if property.key.is_specific_static_name("plugins")
            && let Expression::ArrayExpression(array) = &property.value
        {
            let last = array.elements.last().map(|element| element.span().end);
            self.plugins.push((array.span, last));
        }
        walk::walk_object_property(self, property);
    }

    fn visit_jsx_element(&mut self, element: &JSXElement<'a>) {
        if matches!(&element.opening_element.name, JSXElementName::Identifier(name) if name.name == "body")
            && let Some(closing) = &element.closing_element
        {
            let start = element.opening_element.span.end;
            self.bodies.push(Span::new(start, closing.span.start));
        }
        walk::walk_jsx_element(self, element);
    }
}

fn find(file: &str, source: &str) -> Option<Found> {
    let allocator = Allocator::default();
    let kind = SourceType::from_path(file)
        .ok()?
        .with_jsx(!file.ends_with("ts"));
    let parsed = Parser::new(&allocator, source, kind).parse();
    if parsed.fatal_error || !parsed.diagnostics.is_empty() {
        return None;
    }
    let mut found = Found::default();
    found.visit_program(&parsed.program);
    Some(found)
}

fn newline(source: &str) -> &'static str {
    if source.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    }
}

/// Puts text in at byte positions. Positions refer to the original text.
fn insert(source: &str, mut parts: Vec<(usize, String)>) -> String {
    parts.sort_by_key(|(at, _)| *at);
    let mut out = String::with_capacity(source.len() + 200);
    let mut from = 0;
    for (at, text) in parts {
        out.push_str(&source[from..at]);
        out.push_str(&text);
        from = at;
    }
    out.push_str(&source[from..]);
    out
}

/// A new import goes above the first one, or on top of the file.
fn import_at(found: &Found, source: &str, line: &str) -> (usize, String) {
    let at = found.imports.first().map_or(0, |span| span.start as usize);
    (at, format!("{line}{}", newline(source)))
}

fn without_import(source: &str, line: &str) -> String {
    let with_break = format!("{line}{}", newline(source));
    source.replacen(&with_break, "", 1)
}

const VITE_HOW: &str = "Add `patchship()` from \"@patchship/vite\" to the end of `plugins`.";

pub fn add_vite_plugin(file: &str, source: &str) -> Result<String, ByHand> {
    if source.contains("@patchship/vite") {
        return Ok(source.to_owned());
    }
    let found = find(file, source).ok_or_else(|| by_hand(file, VITE_HOW))?;
    let [(array, last)] = found.plugins[..] else {
        return Err(by_hand(file, VITE_HOW));
    };
    let plugin = match last {
        Some(end) => (end as usize, ", patchship()".to_owned()),
        None => (array.start as usize + 1, "patchship()".to_owned()),
    };
    Ok(insert(
        source,
        vec![import_at(&found, source, VITE_IMPORT), plugin],
    ))
}

pub fn remove_vite_plugin(source: &str) -> String {
    without_import(source, VITE_IMPORT)
        .replacen(", patchship()", "", 1)
        .replacen("patchship()", "", 1)
}

const NEXT_HOW: &str =
    "Wrap your config: `export default withPatchShip(config)`, imported from \"@patchship/next\".";

pub fn wrap_next_config(file: &str, source: &str) -> Result<String, ByHand> {
    if source.contains("@patchship/next") {
        return Ok(source.to_owned());
    }
    let found = find(file, source).ok_or_else(|| by_hand(file, NEXT_HOW))?;
    let Some(config) = found.default else {
        return Err(by_hand(file, NEXT_HOW));
    };
    let parts = vec![
        import_at(&found, source, NEXT_IMPORT),
        (config.start as usize, "withPatchShip(".to_owned()),
        (config.end as usize, ")".to_owned()),
    ];
    Ok(insert(source, parts))
}

pub fn unwrap_next_config(file: &str, source: &str) -> Result<String, ByHand> {
    if !source.contains("@patchship/next") {
        return Ok(source.to_owned());
    }
    let how = "Remove `withPatchShip(...)` and its import.";
    let found = find(file, source).ok_or_else(|| by_hand(file, how))?;
    let call = found
        .default
        .map(|span| (span.start as usize, span.end as usize))
        .filter(|(start, end)| {
            source[*start..*end].starts_with("withPatchShip(") && source[..*end].ends_with(')')
        });
    let Some((start, end)) = call else {
        return Err(by_hand(file, how));
    };
    let inner = &source[start + "withPatchShip(".len()..end - 1];
    let plain = format!("{}{inner}{}", &source[..start], &source[end..]);
    Ok(without_import(&plain, NEXT_IMPORT))
}

const LAYOUT_HOW: &str =
    "Put `<PatchShip>` from \"@patchship/next/root\" around everything inside `<body>`.";

pub fn wrap_layout(file: &str, source: &str) -> Result<String, ByHand> {
    if source.contains("@patchship/next/root") {
        return Ok(source.to_owned());
    }
    let found = find(file, source).ok_or_else(|| by_hand(file, LAYOUT_HOW))?;
    let [body] = found.bodies[..] else {
        return Err(by_hand(file, LAYOUT_HOW));
    };
    if source.trim_start().starts_with("\"use client\"") {
        return Err(by_hand(file, LAYOUT_HOW));
    }
    let parts = vec![
        import_at(&found, source, ROOT_IMPORT),
        (body.start as usize, "<PatchShip>".to_owned()),
        (body.end as usize, "</PatchShip>".to_owned()),
    ];
    Ok(insert(source, parts))
}

pub fn unwrap_layout(source: &str) -> String {
    without_import(source, ROOT_IMPORT)
        .replacen("<PatchShip>", "", 1)
        .replacen("</PatchShip>", "", 1)
}

/// The function that answers for files the deployment does not have.
const FUNCTION: &str = "/api/patchship";

fn own_rewrites() -> [Value; 3] {
    // Unnamed patterns, because named ones change the address the function sees.
    [
        json!({ "source": "/_patchship/(.*)", "destination": FUNCTION }),
        json!({ "source": "/(.*\\.[A-Za-z0-9]+)", "destination": FUNCTION }),
        // For handlers. The project's own functions are found before rewrites.
        json!({ "source": "/api/(.*)", "destination": FUNCTION }),
    ]
}

/// Adds the two addresses to `vercel.json`, before all other rewrites.
pub fn add_vercel_rewrites(source: Option<&str>) -> Result<String, ByHand> {
    let how = "Add rewrites for `/_patchship/(.*)` and `/(.*\\.[A-Za-z0-9]+)` to `/api/patchship`.";
    let mut config: Map<String, Value> = match source {
        Some(text) => serde_json::from_str(text).map_err(|_| by_hand("vercel.json", how))?,
        None => Map::from_iter([(
            "$schema".to_owned(),
            json!("https://openapi.vercel.sh/vercel.json"),
        )]),
    };
    if config.contains_key("routes") {
        // Vercel does not allow `routes` and `rewrites` together.
        return Err(by_hand("vercel.json", how));
    }
    let rewrites = config.entry("rewrites").or_insert_with(|| json!([]));
    let list = rewrites
        .as_array_mut()
        .ok_or_else(|| by_hand("vercel.json", how))?;
    if list.iter().any(|rule| rule["destination"] == FUNCTION) {
        return Ok(source.unwrap_or_default().to_owned());
    }
    list.splice(0..0, own_rewrites());
    Ok(format!("{:#}\n", Value::Object(config)))
}

/// Returns `None` when nothing but our own settings was in the file.
pub fn remove_vercel_rewrites(source: &str) -> Option<String> {
    let Ok(mut config) = serde_json::from_str::<Map<String, Value>>(source) else {
        return Some(source.to_owned());
    };
    if let Some(list) = config.get_mut("rewrites").and_then(Value::as_array_mut) {
        let count = list.len();
        list.retain(|rule| rule["destination"] != FUNCTION);
        if list.len() == count {
            // Nothing of ours is in there, so not even its spacing changes.
            return Some(source.to_owned());
        }
        if list.is_empty() {
            config.remove("rewrites");
        }
    }
    let only_schema = config.keys().all(|key| key == "$schema");
    (!only_schema).then(|| format!("{:#}\n", Value::Object(config)))
}

pub const WORKER_FILE: &str = "./patchship-worker.ts";
const STORE_CLASS: &str = "PatchShipStore";

/// Turns a Worker that only has files into one that PatchShip can update.
pub fn add_worker(file: &str, source: &str, single_page: bool) -> Result<String, ByHand> {
    let how = "PatchShip needs a wrangler.jsonc or wrangler.json without comments, with `name` and \
               `assets.directory`, and without a `main` of your own. For a Worker with its own code, \
               see docs/connect-cloudflare.md.";
    let mut config: Map<String, Value> =
        serde_json::from_str(source).map_err(|_| by_hand(file, how))?;
    if config.get("main").is_some_and(|main| main == WORKER_FILE) {
        return Ok(source.to_owned());
    }
    let has_files = config
        .get("assets")
        .is_some_and(|assets| assets["directory"].is_string());
    let others = [
        "main",
        "durable_objects",
        "migrations",
        "version_metadata",
        "pages_build_output_dir",
    ];
    if !has_files
        || !config.contains_key("name")
        || others.iter().any(|key| config.contains_key(*key))
    {
        return Err(by_hand(file, how));
    }
    config.insert("main".into(), json!(WORKER_FILE));
    config.insert(
        "durable_objects".into(),
        json!({ "bindings": [{ "name": "PATCHSHIP_STORE", "class_name": STORE_CLASS }] }),
    );
    config.insert(
        "migrations".into(),
        json!([{ "tag": "patchship-1", "new_sqlite_classes": [STORE_CLASS] }]),
    );
    config.insert(
        "version_metadata".into(),
        json!({ "binding": "PATCHSHIP_VERSION" }),
    );
    if let Some(assets) = config.get_mut("assets").and_then(Value::as_object_mut) {
        assets.insert("binding".into(), json!("ASSETS"));
        // Cloudflare would answer a request for a new script with the page.
        assets.remove("not_found_handling");
        // Whatever Cloudflare does not have goes to the Worker anyway.
        let first = if single_page {
            json!(["/", "/_patchship/*"])
        } else {
            json!(["/*"])
        };
        assets.insert("run_worker_first".into(), first);
    }
    Ok(format!("{:#}\n", Value::Object(config)))
}

/// Takes the Worker out again, for a file that was edited since.
pub fn remove_worker(source: &str, single_page: bool) -> String {
    let Ok(mut config) = serde_json::from_str::<Map<String, Value>>(source) else {
        return source.to_owned();
    };
    if config.get("main").is_none_or(|main| main != WORKER_FILE) {
        return source.to_owned();
    }
    for key in ["main", "durable_objects", "migrations", "version_metadata"] {
        config.shift_remove(key);
    }
    if let Some(assets) = config.get_mut("assets").and_then(Value::as_object_mut) {
        assets.shift_remove("binding");
        assets.shift_remove("run_worker_first");
        if single_page {
            assets.insert(
                "not_found_handling".into(),
                json!("single-page-application"),
            );
        }
    }
    format!("{:#}\n", Value::Object(config))
}

/// Adds one line to `.gitignore`.
pub fn add_ignore(source: &str, line: &str) -> String {
    if source.lines().any(|known| known.trim() == line) {
        return source.to_owned();
    }
    let gap = if source.is_empty() || source.ends_with('\n') {
        ""
    } else {
        newline(source)
    };
    format!("{source}{gap}{line}{}", newline(source))
}

#[cfg(test)]
mod tests {
    use super::*;

    const VITE: &str = r#"import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
});
"#;

    const LAYOUT: &str = r#"import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = { title: "Shop" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className={`${sans.variable} antialiased`}>
        {children}
      </body>
    </html>
  );
}
"#;

    /// Every edit must be stable, valid, and leave no trace once removed.
    fn check(
        file: &str,
        original: &str,
        add: impl Fn(&str) -> Result<String, ByHand>,
        remove: impl Fn(&str) -> String,
    ) -> String {
        for source in [original.to_owned(), original.replace('\n', "\r\n")] {
            let edited = add(&source).unwrap();
            assert_ne!(edited, source);
            assert_eq!(
                add(&edited).unwrap(),
                edited,
                "adding twice changes nothing"
            );
            assert!(find(file, &edited).is_some(), "still valid:\n{edited}");
            assert_eq!(remove(&edited), source, "removing gives back the original");
            assert_eq!(remove(&source), source, "removing nothing changes nothing");
        }
        add(original).unwrap()
    }

    #[test]
    fn adds_the_vite_plugin_last() {
        let file = "vite.config.ts";
        let edited = check(file, VITE, |s| add_vite_plugin(file, s), remove_vite_plugin);
        assert!(
            edited.contains("plugins: [react(), patchship()],"),
            "{edited}"
        );
        assert!(edited.starts_with(VITE_IMPORT));
        let empty = VITE.replace("react()", "");
        let edited = check(
            file,
            &empty,
            |s| add_vite_plugin(file, s),
            remove_vite_plugin,
        );
        assert!(edited.contains("plugins: [patchship()],"));
        let long = VITE.replace("[react()]", "[\n    react(),\n    svg({ a: [1] }),\n  ]");
        let edited = check(
            file,
            &long,
            |s| add_vite_plugin(file, s),
            remove_vite_plugin,
        );
        assert!(
            edited.contains("svg({ a: [1] }), patchship(),\n  ]"),
            "{edited}"
        );
    }

    #[test]
    fn unusual_vite_configs_are_left_to_the_user() {
        for source in [
            "export default { plugins: getPlugins() };",
            "export default {};",
            "export default { plugins: [], build: { rollupOptions: { plugins: [] } } };",
            "export default { plugins: [ };",
        ] {
            let error = add_vite_plugin("vite.config.js", source).unwrap_err();
            assert!(error.to_string().contains("patchship()"), "{error}");
        }
    }

    #[test]
    fn wraps_and_unwraps_a_next_config() {
        let file = "next.config.ts";
        let remove = |s: &str| unwrap_next_config(file, s).unwrap();
        for original in [
            "import type { NextConfig } from \"next\";\n\nconst nextConfig: NextConfig = {};\n\nexport default nextConfig;\n",
            "export default {\n  images: { unoptimized: true },\n};\n",
            "import a from \"a\";\nexport default a(b({}));\n",
        ] {
            let edited = check(file, original, |s| wrap_next_config(file, s), remove);
            assert!(edited.contains("export default withPatchShip("), "{edited}");
        }
        assert!(wrap_next_config("next.config.js", "module.exports = {};").is_err());
        assert!(wrap_next_config(file, "export default function f() {}").is_err());
    }

    #[test]
    fn wraps_the_body_of_the_root_layout() {
        let file = "app/layout.tsx";
        let edited = check(file, LAYOUT, |s| wrap_layout(file, s), unwrap_layout);
        assert!(
            edited.contains(
                "antialiased`}><PatchShip>\n        {children}\n      </PatchShip></body>"
            )
        );
        assert!(wrap_layout(file, "export default () => <html/>;").is_err());
        assert!(wrap_layout(file, &format!("\"use client\";\n{LAYOUT}")).is_err());
    }

    #[test]
    fn vercel_rewrites_go_first_and_keep_everything_else() {
        let original = "{\n  \"cleanUrls\": true,\n  \"rewrites\": [\n    {\n      \"source\": \"/(.*)\",\n      \"destination\": \"/index.html\"\n    }\n  ],\n  \"trailingSlash\": false\n}\n";
        let edited = add_vercel_rewrites(Some(original)).unwrap();
        let json: Value = serde_json::from_str(&edited).unwrap();
        let sources: Vec<&str> = json["rewrites"]
            .as_array()
            .unwrap()
            .iter()
            .map(|rule| rule["source"].as_str().unwrap())
            .collect();
        assert_eq!(
            sources,
            [
                "/_patchship/(.*)",
                "/(.*\\.[A-Za-z0-9]+)",
                "/api/(.*)",
                "/(.*)"
            ]
        );
        assert_eq!(add_vercel_rewrites(Some(&edited)).unwrap(), edited);
        assert_eq!(remove_vercel_rewrites(&edited).as_deref(), Some(original));

        let created = add_vercel_rewrites(None).unwrap();
        assert_eq!(
            remove_vercel_rewrites(&created),
            None,
            "our own file can be deleted"
        );
        let foreign = "{ \"rewrites\": [ {\"source\":\"/a\",\"destination\":\"/b\"} ] }";
        assert_eq!(remove_vercel_rewrites(foreign).as_deref(), Some(foreign));
        assert!(add_vercel_rewrites(Some("{ \"routes\": [] }")).is_err());
        assert!(add_vercel_rewrites(Some("// comment\n{}")).is_err());
    }

    #[test]
    fn a_worker_with_files_gets_the_patchship_worker_and_loses_it_again() {
        let original = "{\n  \"name\": \"shop\",\n  \"compatibility_date\": \"2026-12-01\",\n  \"assets\": {\n    \"directory\": \"./dist\",\n    \"not_found_handling\": \"single-page-application\"\n  }\n}\n";
        let edited = add_worker("wrangler.jsonc", original, true).unwrap();
        let json: Value = serde_json::from_str(&edited).unwrap();
        assert_eq!(
            json["assets"]["run_worker_first"],
            json!(["/", "/_patchship/*"])
        );
        assert!(json["assets"]["not_found_handling"].is_null());
        assert_eq!(add_worker("wrangler.jsonc", &edited, true).unwrap(), edited);
        assert_eq!(remove_worker(&edited, true), original);
        assert_eq!(remove_worker(original, true), original);
        for bad in [
            "{}",
            "// note\n{}",
            &original.replace("\"name\"", "\"main\": \"./own.ts\", \"name\""),
        ] {
            assert!(add_worker("wrangler.jsonc", bad, true).is_err(), "{bad}");
        }
    }

    #[test]
    fn ignores_a_folder_once() {
        assert_eq!(add_ignore("", ".patchship/"), ".patchship/\n");
        assert_eq!(add_ignore("dist", ".patchship/"), "dist\n.patchship/\n");
        assert_eq!(
            add_ignore("dist\r\n", ".patchship/"),
            "dist\r\n.patchship/\r\n"
        );
        assert_eq!(
            add_ignore(".patchship/\ndist\n", ".patchship/"),
            ".patchship/\ndist\n"
        );
    }
}
