//! Netlify, through its own command line tool.

use std::fs;
use std::path::Path;

use anyhow::{Context, Result};
use serde_json::{Value, json};

use crate::host::HostTool;
use crate::tool::Tool;

pub struct Netlify(Tool);

impl Netlify {
    pub fn find(root: &Path) -> Result<Self> {
        Tool::find(root, "netlify", "netlify-cli").map(Self)
    }
}

impl HostTool for Netlify {
    fn label(&self) -> &'static str {
        "Netlify"
    }

    fn log_in(&self) -> Result<()> {
        if self.0.quiet(&["api", "getCurrentUser"], None).is_ok() {
            return Ok(());
        }
        println!("Log in to Netlify. Your browser will open.");
        self.0.interactive(&["login"])
    }

    fn project(&self) -> Option<String> {
        let text = fs::read(self.0.root().join(".netlify/state.json")).ok()?;
        let state: Value = serde_json::from_slice(&text).ok()?;
        state["siteId"].as_str().map(str::to_owned)
    }

    fn choose_project(&self) -> Result<()> {
        self.0.interactive(&["link"])
    }

    fn site_url(&self) -> Result<Option<String>> {
        let id = self
            .project()
            .context("This folder is not linked to a Netlify site.")?;
        let data = json!({ "site_id": id }).to_string();
        let site = self.0.json(&["api", "getSite", "--data", &data])?;
        Ok(site["ssl_url"]
            .as_str()
            .map(|url| url.trim_end_matches('/').to_owned()))
    }

    fn variables(&self) -> Result<Vec<String>> {
        // Without `--plain` or `--json` the values would be shown. Only the
        // names are used here, and nothing of this is ever printed.
        let all = self
            .0
            .json(&["env:list", "--json", "--context", "production"])?;
        Ok(all
            .as_object()
            .into_iter()
            .flat_map(|all| all.keys().cloned())
            .collect())
    }

    /// Netlify creates the store by itself on the first save.
    fn store_to_create(&self, _: &[String]) -> Option<&'static str> {
        None
    }

    fn create_store(&self, _: &str) -> Result<Option<String>> {
        Ok(None)
    }

    fn delete_store(&self, _: &str) -> Result<()> {
        Ok(())
    }

    fn delete_store_command(&self, _: &str) -> String {
        String::new()
    }

    fn save_secret(&self, name: &str, value: &str) -> Result<()> {
        // Netlify's tool only takes the value as an argument. Other programs of
        // the same user could see it for the moment that the command runs.
        let args = [
            "env:set",
            name,
            value,
            "--context",
            "production",
            "--secret",
            "--force",
        ];
        self.0.quiet(&args, None).map(drop)
    }

    fn remove_secret(&self, name: &str) -> Result<()> {
        self.0
            .interactive(&["env:unset", name, "--context", "production"])
    }

    fn deploy(&self) -> Result<()> {
        self.0.interactive(&["deploy", "--prod"])
    }

    fn deploy_cost(&self) -> Option<&'static str> {
        Some("On Netlify's Free plan, this deploy uses 15 of your 300 credits a month.")
    }
}
