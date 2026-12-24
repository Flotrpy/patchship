//! Finds what a source file depends on.
//!
//! JavaScript and TypeScript are parsed with Oxc. CSS and HTML only need their
//! references, so a small scanner is enough and no second parser is added.

use oxc_allocator::Allocator;
use oxc_ast::ast::{Argument, CallExpression, Expression, NewExpression, Program};
use oxc_ast_visit::{Visit, walk};
use oxc_parser::{ParseOptions, Parser};
use oxc_span::SourceType;
use serde::{Deserialize, Serialize};

use crate::path::RelPath;

/// The raw references in one file, before they are resolved to paths.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Imports {
    /// Module specifiers and asset URLs, sorted and without duplicates.
    pub specifiers: Vec<String>,
    /// The output can change when any source file changes. True for Tailwind
    /// entry files and for `import.meta.glob`.
    pub depends_on_all: bool,
    /// The file starts with `"use client"`.
    pub use_client: bool,
    /// The file has a `"use server"` directive at the top.
    pub use_server: bool,
    /// The file has a syntax error, so the list may be incomplete.
    pub broken: bool,
}

pub fn extract(path: &RelPath, bytes: &[u8]) -> Imports {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return Imports::default();
    };
    let mut imports = match path.extension().as_str() {
        "js" | "jsx" | "ts" | "tsx" | "mjs" | "cjs" | "mts" | "cts" => script(path, text),
        "css" | "scss" | "sass" | "less" | "pcss" => css(text),
        "html" | "htm" => html(text),
        _ => Imports::default(),
    };
    imports.specifiers.sort_unstable();
    imports.specifiers.dedup();
    imports
}

fn script(path: &RelPath, text: &str) -> Imports {
    let allocator = Allocator::default();
    // Plain `.js` files in React projects often contain JSX.
    let source_type = SourceType::from_path(path.as_str())
        .unwrap_or_default()
        .with_jsx(!matches!(path.extension().as_str(), "ts" | "mts" | "cts"));
    let options = ParseOptions {
        build_module_record: true,
        ..ParseOptions::default()
    };
    let parsed = Parser::new(&allocator, text, source_type)
        .with_options(options)
        .parse();

    let mut found = Imports {
        broken: parsed.fatal_error || !parsed.diagnostics.is_empty(),
        ..Imports::default()
    };
    if let Some(record) = &parsed.module_record {
        for (specifier, requests) in &record.requested_modules {
            // `import type` is erased by the compiler and cannot change the output.
            if requests.iter().any(|request| !request.is_type) {
                found.specifiers.push(specifier.to_string());
            }
        }
    }
    for directive in &parsed.program.directives {
        match directive.expression.value.as_str() {
            Some("use client") => found.use_client = true,
            Some("use server") => found.use_server = true,
            _ => {}
        }
    }
    let mut visitor = ScriptVisitor { found };
    visitor.visit_program(&parsed.program);
    visitor.found
}

struct ScriptVisitor {
    found: Imports,
}

impl ScriptVisitor {
    fn add(&mut self, target: Option<&Expression<'_>>) {
        let text = match target {
            Some(Expression::StringLiteral(text)) => text.value.as_str(),
            Some(Expression::TemplateLiteral(template)) => {
                template.single_quasi().and_then(|text| text.as_str())
            }
            _ => None,
        };
        match text {
            Some(text) => self.found.specifiers.push(text.to_owned()),
            // `import(`./pages/${name}.tsx`)` can match any file.
            None => self.found.depends_on_all = true,
        }
    }
}

impl<'a> Visit<'a> for ScriptVisitor {
    fn visit_program(&mut self, program: &Program<'a>) {
        walk::walk_program(self, program);
    }

    fn visit_import_expression(&mut self, import: &oxc_ast::ast::ImportExpression<'a>) {
        self.add(Some(&import.source));
        walk::walk_import_expression(self, import);
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        match &call.callee {
            Expression::Identifier(name) if name.name == "require" => {
                self.add(call.arguments.first().and_then(Argument::as_expression));
            }
            Expression::StaticMemberExpression(member)
                if member.property.name == "glob"
                    && matches!(&member.object, Expression::ImportMeta(_)) =>
            {
                self.found.depends_on_all = true;
            }
            _ => {}
        }
        walk::walk_call_expression(self, call);
    }

    /// `new URL("./logo.png", import.meta.url)`, also used by web workers.
    fn visit_new_expression(&mut self, new: &NewExpression<'a>) {
        if matches!(&new.callee, Expression::Identifier(name) if name.name == "URL")
            && matches!(
                new.arguments.get(1),
                Some(Argument::StaticMemberExpression(member))
                    if member.property.name == "url"
                        && matches!(&member.object, Expression::ImportMeta(_))
            )
        {
            self.add(new.arguments.first().and_then(Argument::as_expression));
        }
        walk::walk_new_expression(self, new);
    }
}

/// Removes `/* ... */` so commented-out rules are not followed.
fn without_comments(text: &str, open: &str, close: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find(open) {
        out.push_str(&rest[..start]);
        match rest[start + open.len()..].find(close) {
            Some(end) => rest = &rest[start + open.len() + end + close.len()..],
            None => return out,
        }
    }
    out.push_str(rest);
    out
}

/// Reads a quoted or bare value at the start of `text`.
fn value(text: &str, end: &[char]) -> Option<String> {
    let text = text.trim_start();
    let quote = text.chars().next()?;
    let found = if quote == '"' || quote == '\'' {
        text[1..].split(quote).next()?
    } else {
        text.split(end).next()?.trim()
    };
    (!found.is_empty()).then(|| found.to_owned())
}

fn is_local(url: &str) -> bool {
    let remote = url.starts_with("//") || url.contains("://");
    !(remote || url.starts_with('#') || url.starts_with("data:") || url.starts_with("mailto:"))
}

fn css(text: &str) -> Imports {
    let text = without_comments(text, "/*", "*/");
    let mut found = Imports::default();
    for rule in [
        "@import",
        "@plugin",
        "@config",
        "@reference",
        "@use",
        "@forward",
    ] {
        for (at, _) in text.match_indices(rule) {
            let rest = text[at + rule.len()..].trim_start();
            let rest = rest.strip_prefix("url(").unwrap_or(rest);
            if let Some(target) = value(rest, &[')', ';']).filter(|url| is_local(url)) {
                if target == "tailwindcss" || target.starts_with("tailwindcss/") {
                    found.depends_on_all = true;
                }
                found.specifiers.push(target);
            }
        }
    }
    found.depends_on_all |= text.contains("@tailwind ");
    for (at, _) in text.match_indices("url(") {
        if let Some(target) = value(&text[at + 4..], &[')']).filter(|url| is_local(url)) {
            // In CSS, `logo.png` means `./logo.png`.
            found.specifiers.push(match target.as_bytes()[0] {
                b'.' | b'/' | b'@' | b'~' => target,
                _ => format!("./{target}"),
            });
        }
    }
    found
}

fn html(text: &str) -> Imports {
    let text = without_comments(text, "<!--", "-->");
    let mut found = Imports::default();
    for attribute in ["src=", "href="] {
        for (at, _) in text.match_indices(attribute) {
            let starts_word = text[..at].ends_with(|c: char| c.is_ascii_whitespace());
            if let Some(target) = value(&text[at + attribute.len()..], &[' ', '>'])
                .filter(|url| starts_word && is_local(url))
            {
                found.specifiers.push(target);
            }
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(path: &str, text: &str) -> Imports {
        extract(&RelPath::new(path).unwrap(), text.as_bytes())
    }

    #[test]
    fn finds_every_way_a_script_can_load_a_file() {
        let found = read(
            "src/App.tsx",
            r#"
            import React from "react";
            import { Button } from "./Button";
            export * from "./theme";
            import "./app.css";
            const Page = React.lazy(() => import("./Page"));
            const old = require("./legacy");
            const logo = new URL("./logo.png", import.meta.url);
            const nested = () => { if (true) { return import(`./deep`); } };
            export const App = () => <Button>Hi</Button>;
            "#,
        );
        assert_eq!(
            found.specifiers,
            [
                "./Button",
                "./Page",
                "./app.css",
                "./deep",
                "./legacy",
                "./logo.png",
                "./theme",
                "react"
            ]
        );
        assert!(!found.broken && !found.depends_on_all);
    }

    #[test]
    fn ignores_type_only_imports_and_ordinary_calls() {
        let found = read(
            "a.ts",
            r#"import type { Props } from "./types"; load("./nope"); new URL("/x", location.href);"#,
        );
        assert!(found.specifiers.is_empty(), "{found:?}");
    }

    #[test]
    fn dynamic_paths_and_globs_depend_on_everything() {
        assert!(read("a.ts", "import(`./pages/${name}.tsx`)").depends_on_all);
        assert!(read("a.ts", "import(name)").depends_on_all);
        assert!(read("a.ts", r#"import.meta.glob("./pages/*.tsx")"#).depends_on_all);
        assert!(!read("a.ts", r#"files.glob("./pages/*.tsx")"#).depends_on_all);
    }

    #[test]
    fn reads_react_directives() {
        assert!(read("a.tsx", "\"use client\";\nexport const A = 1;").use_client);
        assert!(read("a.ts", "'use server'\nexport async function save() {}").use_server);
        assert!(!read("a.tsx", "const text = 'use client';").use_client);
    }

    #[test]
    fn accepts_jsx_in_js_files_and_reports_syntax_errors() {
        assert!(!read("a.js", "export default () => <p>Hi</p>;").broken);
        assert!(read("a.tsx", "export const App = () => <p>Hi</div>;").broken);
    }

    #[test]
    fn css_references_skip_comments_and_remote_files() {
        let found = read(
            "app.css",
            r#"
            /* @import "./old.css"; */
            @import "./base.css";
            @import url('./print.css') print;
            @import url("https://fonts.example/css");
            .a { background: url(img/bg.png); mask: url("data:image/svg+xml,x"); }
            "#,
        );
        assert_eq!(
            found.specifiers,
            ["./base.css", "./img/bg.png", "./print.css"]
        );
        assert!(!found.depends_on_all);
    }

    #[test]
    fn tailwind_entry_files_depend_on_all_sources() {
        assert!(read("app.css", "@import \"tailwindcss\";").depends_on_all);
        assert!(read("app.css", "@tailwind utilities;").depends_on_all);
    }

    #[test]
    fn html_references_skip_comments_links_and_data_attributes() {
        let found = read(
            "index.html",
            r##"<!-- <script src="/old.js"></script> -->
            <link rel="icon" href="/icon.svg"><a href="#top">Top</a>
            <a href="https://example.com">x</a><img data-src="/lazy.png">
            <script type="module" src="/src/main.tsx"></script>"##,
        );
        assert_eq!(found.specifiers, ["/icon.svg", "/src/main.tsx"]);
    }

    #[test]
    fn binary_files_have_no_references() {
        let path = RelPath::new("a.ts").unwrap();
        assert_eq!(extract(&path, &[0xff, 0xfe, 0x00]), Imports::default());
    }
}
