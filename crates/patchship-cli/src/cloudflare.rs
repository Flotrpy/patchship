//! Cloudflare Workers, through its own command line tool, Wrangler.

use std::cell::RefCell;
use std::path::Path;

use anyhow::{Context, Result};
use serde_json::Value;

use crate::host::HostTool;
use crate::tool::Tool;

pub struct Cloudflare {
    tool: Tool,
    /// The address that the last deploy printed.
    url: RefCell<Option<String>>,
}

/// Only what is needed. By default, Wrangler also asks for billing, email and more.
const SCOPES: &[&str] = &[
    "account:read",
    "user:read",
    "workers:write",
    "workers_scripts:write",
    "workers_routes:write",
];

impl Cloudflare {
    pub fn find(root: &Path) -> Result<Self> {
        let tool = Tool::find(root, "wrangler", "wrangler")?;
        Ok(Self {
            tool,
            url: RefCell::new(None),
        })
    }
}

/// The first public address in what `wrangler deploy` printed. The user's own
/// domain wins over the one from Cloudflare.
fn deployed_url(printed: &str) -> Option<String> {
    let mut found: Vec<String> = printed
        .lines()
        .skip_while(|line| !line.starts_with("Deployed "))
        .filter_map(|line| {
            let line = line.trim();
            if let Some(domain) = line.strip_suffix(" (custom domain)") {
                return Some(format!("https://{domain}"));
            }
            line.starts_with("https://")
                .then(|| line.trim_end_matches('/').to_owned())
        })
        .collect();
    found.sort_by_key(|url| url.ends_with(".workers.dev"));
    found.into_iter().next()
}

impl HostTool for Cloudflare {
    fn label(&self) -> &'static str {
        "Cloudflare"
    }

    fn log_in(&self) -> Result<()> {
        // `whoami` also succeeds when nobody is logged in.
        let who = self.tool.quiet(&["whoami"], None).unwrap_or_default();
        if who.contains("Account ID") {
            return Ok(());
        }
        println!("Log in to Cloudflare. Your browser will open.");
        self.tool
            .interactive(&[&["login", "--scopes"], SCOPES].concat())
    }

    /// The name in the Wrangler config says which Worker it is.
    fn project(&self) -> Option<String> {
        let text = std::fs::read_to_string(self.tool.root().join("wrangler.jsonc"))
            .or_else(|_| std::fs::read_to_string(self.tool.root().join("wrangler.json")))
            .ok()?;
        let config: Value = serde_json::from_str(&text).ok()?;
        config["name"]
            .as_str()
            .map(|name| format!("cloudflare-{name}"))
    }

    fn choose_project(&self) -> Result<()> {
        anyhow::bail!(
            "Cloudflare finds your site by the `name` in wrangler.jsonc, and there is none. \
             Create the file with the name of your Worker, then run this again."
        )
    }

    fn site_url(&self) -> Result<Option<String>> {
        Ok(self.url.borrow().clone())
    }

    fn variables(&self) -> Result<Vec<String>> {
        // This fails for a Worker that was never deployed, which has no secrets.
        let list = self
            .tool
            .json(&["secret", "list", "--format", "json"])
            .unwrap_or_default();
        let names = list.as_array().into_iter().flatten();
        Ok(names
            .filter_map(|item| item["name"].as_str().map(str::to_owned))
            .collect())
    }

    /// The store is part of the Worker and comes with the deploy.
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
        self.tool
            .quiet(&["secret", "put", name], Some(value))
            .map(drop)
    }

    fn remove_secret(&self, name: &str) -> Result<()> {
        self.tool.interactive(&["secret", "delete", name])
    }

    fn deploy(&self) -> Result<()> {
        println!("Building and deploying.");
        // Wrangler uploads the finished files, so they are built first.
        self.tool.run_npx(&["vite", "build"])?;
        let printed = self.tool.quiet(&["deploy"], None)?;
        let url = deployed_url(&printed).context("Cloudflare did not say where the site is.")?;
        println!("Deployed {url}");
        self.url.replace(Some(url));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_address_of_a_deploy() {
        let printed = "Uploaded shop (3.50 sec)\n  https://not-this.example\nDeployed shop triggers (0.63 sec)\n  https://shop.me.workers.dev\nCurrent Version ID: x\n";
        assert_eq!(
            deployed_url(printed).as_deref(),
            Some("https://shop.me.workers.dev")
        );
        let own = printed.replace("Current", "  shop.example (custom domain)\nCurrent");
        assert_eq!(deployed_url(&own).as_deref(), Some("https://shop.example"));
        assert_eq!(deployed_url("nothing"), None);
    }
}
