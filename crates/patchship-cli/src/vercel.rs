//! Vercel, through its own command line tool.

use std::fs;
use std::path::Path;

use anyhow::{Context, Result};
use serde::Deserialize;
use serde_json::Value;

use crate::host::HostTool;
use crate::tool::Tool;

pub struct Vercel(Tool);

/// Written by `vercel link`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Link {
    project_id: String,
    org_id: String,
}

impl Vercel {
    pub fn find(root: &Path) -> Result<Self> {
        Tool::find(root, "vercel", "vercel").map(Self)
    }

    fn link(&self) -> Option<Link> {
        let text = fs::read(self.0.root().join(".vercel/project.json")).ok()?;
        serde_json::from_slice(&text).ok()
    }

    fn project_api(&self, what: &str) -> Result<Value> {
        let link = self
            .link()
            .context("This folder is not linked to a Vercel site.")?;
        let path = format!(
            "/v9/projects/{}/{what}?teamId={}",
            link.project_id, link.org_id
        );
        self.0.json(&["api", &path])
    }
}

impl HostTool for Vercel {
    fn label(&self) -> &'static str {
        "Vercel"
    }

    fn log_in(&self) -> Result<()> {
        if self.0.quiet(&["whoami"], None).is_ok() {
            return Ok(());
        }
        println!("Log in to Vercel. Your browser will open.");
        self.0.interactive(&["login"])
    }

    fn project(&self) -> Option<String> {
        self.link().map(|link| link.project_id)
    }

    fn choose_project(&self) -> Result<()> {
        // `--yes` is never used here: it can connect a Git repository that
        // happens to be in a folder above this one.
        self.0.interactive(&["link"])
    }

    /// The address that visitors use: the user's own domain if there is one.
    fn site_url(&self) -> Result<Option<String>> {
        Ok(choose_domain(&self.project_api("domains")?).map(|name| format!("https://{name}")))
    }

    fn variables(&self) -> Result<Vec<String>> {
        let json = self.project_api("env")?;
        let list = json["envs"].as_array().cloned().unwrap_or_default();
        let is_production = |item: &Value| match &item["target"] {
            Value::Array(targets) => targets.iter().any(|target| target == "production"),
            target => target == "production",
        };
        Ok(list
            .iter()
            .filter(|item| is_production(item))
            .filter_map(|item| item["key"].as_str().map(str::to_owned))
            .collect())
    }

    fn store_to_create(&self, variables: &[String]) -> Option<&'static str> {
        let exists = variables.iter().any(|name| name.starts_with("BLOB_"));
        (!exists).then_some("a private Blob store that keeps your saves")
    }

    fn create_store(&self, name: &str) -> Result<Option<String>> {
        let args = [
            "blob",
            "create-store",
            name,
            "--access",
            "private",
            "--yes",
            "--environment",
            "production",
        ];
        Ok(store_id(&self.0.quiet(&args, None)?))
    }

    /// Vercel asks for confirmation itself, because this cannot be undone.
    fn delete_store(&self, id: &str) -> Result<()> {
        self.0.interactive(&["blob", "delete-store", id])
    }

    fn delete_store_command(&self, id: &str) -> String {
        format!("vercel blob delete-store {id}")
    }

    fn save_secret(&self, name: &str, value: &str) -> Result<()> {
        let args = ["env", "add", name, "production", "--sensitive", "--force"];
        self.0.quiet(&args, Some(value)).map(drop)
    }

    /// Vercel asks for confirmation itself. That question is for a person, so it
    /// is passed on and never answered here.
    fn remove_secret(&self, name: &str) -> Result<()> {
        self.0.interactive(&["env", "rm", name, "production"])
    }

    fn deploy(&self) -> Result<()> {
        self.0.interactive(&["deploy", "--prod"])
    }
}

fn store_id(printed: &str) -> Option<String> {
    let start = printed.find("store_")?;
    let id: String = printed[start..]
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    Some(id)
}

fn choose_domain(json: &Value) -> Option<String> {
    let mut names: Vec<&str> = json["domains"]
        .as_array()?
        .iter()
        // Domains that redirect or belong to a branch do not show the live site.
        .filter(|item| {
            item["verified"] == true && item["redirect"].is_null() && item["gitBranch"].is_null()
        })
        .filter_map(|item| item["name"].as_str())
        .collect();
    names.sort_by_key(|name| (name.ends_with(".vercel.app"), name.len()));
    names.first().map(|name| (*name).to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn prefers_the_users_own_domain() {
        let domain = |name: &str| json!({ "name": name, "verified": true, "redirect": null, "gitBranch": null });
        let mut www = domain("www.shop.example");
        www["redirect"] = json!("shop.example");
        let mut beta = domain("b.example");
        beta["gitBranch"] = json!("beta");
        let all =
            json!({ "domains": [domain("shop.vercel.app"), www, beta, domain("shop.example")] });
        assert_eq!(choose_domain(&all).as_deref(), Some("shop.example"));
        let only =
            json!({ "domains": [domain("shop-git-main.vercel.app"), domain("shop.vercel.app")] });
        assert_eq!(choose_domain(&only).as_deref(), Some("shop.vercel.app"));
        assert_eq!(choose_domain(&json!({ "domains": [] })), None);
    }

    #[test]
    fn reads_the_id_of_a_new_store() {
        let printed = "> Success! Blob store created: shop (store_qqYM0QgTtg) in iad1\n";
        assert_eq!(store_id(printed).as_deref(), Some("store_qqYM0QgTtg"));
        assert_eq!(store_id("nothing"), None);
    }
}
