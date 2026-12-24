//! Runs a host's own command line tool. PatchShip never sees the login token. It
//! stays with the official tool.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{Context, Result, bail};
use serde_json::Value;

pub struct Tool {
    root: PathBuf,
    name: &'static str,
    program: Vec<String>,
}

/// npm installs scripts, which need their ending on Windows.
fn script(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.cmd")
    } else {
        name.to_owned()
    }
}

impl Tool {
    /// Uses the installed tool, or lets npx fetch it.
    pub fn find(root: &Path, name: &'static str, package: &str) -> Result<Self> {
        let installed = vec![script(name)];
        let fetched = vec![
            script("npx"),
            "--yes".into(),
            format!("--package={package}@latest"),
            "--".into(),
            name.into(),
        ];
        for program in [installed, fetched] {
            let works = Command::new(&program[0])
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
                    name,
                    program,
                });
            }
        }
        bail!("Node.js is needed. Install it from https://nodejs.org, then run this again.")
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(&self.program[0]);
        command
            .args(&self.program[1..])
            .args(args)
            .current_dir(&self.root);
        command
    }

    /// Runs a step the user takes part in, such as the login.
    pub fn interactive(&self, args: &[&str]) -> Result<()> {
        let status = self.command(args).status()?;
        if !status.success() {
            bail!(
                "`{} {}` did not finish. Run the same command again to continue.",
                self.name,
                args.join(" ")
            );
        }
        Ok(())
    }

    /// Runs a step in the background and returns what it printed.
    pub fn quiet(&self, args: &[&str], input: Option<&str>) -> Result<String> {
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
                "`{} {}` failed: {}",
                self.name,
                args[..args.len().min(2)].join(" "),
                last.join("\n")
            );
        }
        Ok(printed + &String::from_utf8_lossy(&output.stderr))
    }

    /// Runs a program of the project itself, such as its build.
    pub fn run_npx(&self, args: &[&str]) -> Result<()> {
        let status = Command::new(script("npx"))
            .args(args)
            .current_dir(&self.root)
            .status()?;
        if !status.success() {
            bail!("`npx {}` failed. Its message is above.", args.join(" "));
        }
        Ok(())
    }

    /// Runs a step that prints JSON.
    pub fn json(&self, args: &[&str]) -> Result<Value> {
        let text = self.quiet(args, None)?;
        let start = text
            .find(['{', '['])
            .with_context(|| format!("{} gave an unexpected answer.", self.name))?;
        let mut values = serde_json::Deserializer::from_str(&text[start..]).into_iter::<Value>();
        values
            .next()
            .and_then(Result::ok)
            .with_context(|| format!("{} gave an unexpected answer.", self.name))
    }
}
