//! Everything that goes through Vercel's own command line tool. PatchShip never
//! sees the login token. It stays with the official tool.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{Context, Result, bail};
use serde::Deserialize;
use serde_json::Value;

pub struct Vercel {
    root: PathBuf,
    program: &'static [&'static str],
}

/// Written by `vercel link`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    pub project_id: String,
    pub org_id: String,
}

/// npm installs scripts, which need their ending on Windows.
const INSTALLED: &[&str] = if cfg!(windows) {
    &["vercel.cmd"]
} else {
    &["vercel"]
};
const DOWNLOADED: &[&str] = if cfg!(windows) {
    &["npx.cmd", "--yes", "vercel@latest"]
} else {
    &["npx", "--yes", "vercel@latest"]
};

impl Vercel {
    pub fn find(root: &Path) -> Result<Self> {
        for program in [INSTALLED, DOWNLOADED] {
            let works = Command::new(program[0])
                .args(&program[1..])
                .arg("--version")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|status| status.success());
            if works {
                return Ok(Self {
                    root: root.to_path_buf(),
                    program,
                });
            }
        }
        bail!("Node.js is needed. Install it from https://nodejs.org, then run this again.")
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(self.program[0]);
        command
            .args(&self.program[1..])
            .args(args)
            .current_dir(&self.root);
        command
    }

    /// Runs a step the user takes part in, such as the login.
    fn interactive(&self, args: &[&str]) -> Result<()> {
        let status = self.command(args).status()?;
        if !status.success() {
            bail!(
                "`vercel {}` did not finish. Run the same command again to continue.",
                args.join(" ")
            );
        }
        Ok(())
    }

    /// Runs a step in the background and returns what it printed.
    fn quiet(&self, args: &[&str], input: Option<&str>) -> Result<String> {
        let mut child = self
            .command(args)
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        if let (Some(text), Some(mut stdin)) = (input, child.stdin.take()) {
            stdin.write_all(text.as_bytes())?;
        }
        let output = child.wait_with_output()?;
        let printed = String::from_utf8_lossy(&output.stdout).into_owned();
        if !output.status.success() {
            let error = String::from_utf8_lossy(&output.stderr);
            let last: Vec<&str> = error
                .lines()
                .filter(|line| !line.trim().is_empty())
                .collect();
            // Only the command is named. Its input can be a secret.
            bail!(
                "`vercel {}` failed: {}",
                args[..args.len().min(2)].join(" "),
                last.join("\n")
            );
        }
        Ok(printed + &String::from_utf8_lossy(&output.stderr))
    }

    fn api(&self, path: &str) -> Result<Value> {
        let text = self.quiet(&["api", path], None)?;
        let start = text
            .find('{')
            .context("Vercel gave an unexpected answer.")?;
        let mut values = serde_json::Deserializer::from_str(&text[start..]).into_iter::<Value>();
        values
            .next()
            .context("Vercel gave an empty answer.")?
            .context("Vercel gave an unexpected answer.")
    }

    pub fn log_in(&self) -> Result<()> {
        if self.quiet(&["whoami"], None).is_ok() {
            return Ok(());
        }
        println!("Log in to Vercel. Your browser will open.");
        self.interactive(&["login"])
    }

    pub fn link(&self) -> Option<Link> {
        let text = fs::read(self.root.join(".vercel/project.json")).ok()?;
        serde_json::from_slice(&text).ok()
    }

    /// Vercel asks which site this folder belongs to.
    pub fn choose_project(&self) -> Result<Link> {
        // `--yes` is never used here: it can connect a Git repository that
        // happens to be in a folder above this one.
        self.interactive(&["link"])?;
        self.link()
            .context("The folder was not linked. Run `patchship connect` again.")
    }

    /// The address that visitors use: the user's own domain if there is one.
    pub fn site_url(&self, link: &Link) -> Result<Option<String>> {
        let path = format!(
            "/v9/projects/{}/domains?teamId={}",
            link.project_id, link.org_id
        );
        Ok(choose_domain(&self.api(&path)?).map(|name| format!("https://{name}")))
    }

    /// Names of the variables that production has. Values are not read.
    pub fn variables(&self, link: &Link) -> Result<Vec<String>> {
        let path = format!(
            "/v9/projects/{}/env?teamId={}",
            link.project_id, link.org_id
        );
        let json = self.api(&path)?;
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

    /// Returns the id of the new store.
    pub fn create_store(&self, name: &str) -> Result<Option<String>> {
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
        let printed = self.quiet(&args, None)?;
        Ok(store_id(&printed))
    }

    pub fn save_secret(&self, name: &str, value: &str) -> Result<()> {
        self.quiet(
            &["env", "add", name, "production", "--sensitive", "--force"],
            Some(value),
        )
        .map(drop)
    }

    /// Vercel asks for confirmation itself. That question is for a person, so it
    /// is passed on and never answered here.
    pub fn remove_variable(&self, name: &str) -> Result<()> {
        self.interactive(&["env", "rm", name, "production"])
    }

    /// Vercel asks for confirmation itself, because this cannot be undone.
    pub fn delete_store(&self, id: &str) -> Result<()> {
        self.interactive(&["blob", "delete-store", id])
    }

    pub fn deploy(&self) -> Result<()> {
        self.interactive(&["deploy", "--prod"])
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
