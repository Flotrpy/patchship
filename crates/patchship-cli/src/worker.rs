//! Starts the build worker once and asks it for builds.

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use anyhow::{Context, Result, bail};
use patchship_core::change::Framework;
use serde::Deserialize;
use serde_json::{Value, json};

pub struct Worker {
    child: Child,
    input: Option<ChildStdin>,
    output: BufReader<ChildStdout>,
    next_id: u64,
    /// Names of the public variables this computer uses for builds.
    pub env: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct Ready {
    ready: bool,
    #[serde(default)]
    env: Vec<String>,
    message: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Answer {
    id: u64,
    ok: bool,
    #[serde(default)]
    reasons: Vec<String>,
    out_dir: Option<PathBuf>,
    public_dir: Option<PathBuf>,
    message: Option<String>,
    file: Option<String>,
    line: Option<u32>,
    column: Option<u32>,
    frame: Option<String>,
}

pub enum Built {
    /// Folders that together hold the finished build.
    Files(Vec<PathBuf>),
    NeedsDeploy(Vec<String>),
}

/// What broke in the user's code, and where.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
#[error("{}{message}{}", self.place(), self.code())]
pub struct BuildFailed {
    message: String,
    file: Option<String>,
    line: Option<u32>,
    column: Option<u32>,
    frame: Option<String>,
}

impl BuildFailed {
    fn place(&self) -> String {
        match (&self.file, self.line, self.column) {
            (Some(file), Some(line), Some(column)) => format!("{file}:{line}:{column}  "),
            (Some(file), ..) => format!("{file}  "),
            _ => String::new(),
        }
    }

    fn code(&self) -> String {
        self.frame
            .as_ref()
            .map_or_else(String::new, |frame| format!("\n{frame}"))
    }
}

/// The package may be installed in the project or in a workspace above it.
fn find_worker(root: &Path, framework: Framework) -> Result<PathBuf> {
    let package = match framework {
        Framework::Next => "@patchship/next",
        Framework::Vite | Framework::Static => "@patchship/vite",
    };
    root.ancestors()
        .map(|folder| {
            folder
                .join("node_modules")
                .join(package)
                .join("dist/worker.js")
        })
        .find(|path| path.is_file())
        .with_context(|| {
            format!("{package} is not installed. Run your package manager's install command.")
        })
}

impl Worker {
    pub fn start(root: &Path, framework: Framework) -> Result<Self> {
        let script = find_worker(root, framework)?;
        let mut child = Command::new("node")
            .arg(script)
            .arg(root)
            .current_dir(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .context("Node.js could not be started. Install it from https://nodejs.org.")?;
        let input = child.stdin.take();
        let output = BufReader::new(
            child
                .stdout
                .take()
                .context("The build worker has no output.")?,
        );
        let mut worker = Self {
            child,
            input,
            output,
            next_id: 0,
            env: Vec::new(),
        };
        let ready: Ready = worker.read()?;
        if !ready.ready {
            bail!(
                "Your project could not be loaded: {}",
                ready.message.unwrap_or_else(|| "unknown error".into())
            );
        }
        worker.env = ready.env;
        Ok(worker)
    }

    /// Builds the project. `base` tells the worker what the live deployment was
    /// built from. It is only needed once, and again after a new deployment.
    pub fn build(&mut self, base: Option<&Value>) -> Result<Built> {
        self.next_id += 1;
        let mut request = json!({ "id": self.next_id });
        if let Some(base) = base {
            request["base"] = base.clone();
        }
        let input = self
            .input
            .as_mut()
            .context("The build worker has stopped.")?;
        writeln!(input, "{request}").context("The build worker has stopped.")?;
        let answer: Answer = self.read()?;
        if answer.id != self.next_id {
            bail!("The build worker answered out of order. Restart patchship.");
        }
        if !answer.reasons.is_empty() {
            return Ok(Built::NeedsDeploy(answer.reasons));
        }
        match answer.out_dir {
            Some(out_dir) if answer.ok => Ok(Built::Files(
                [Some(out_dir), answer.public_dir]
                    .into_iter()
                    .flatten()
                    .collect(),
            )),
            _ => Err(BuildFailed {
                message: answer.message.unwrap_or_else(|| "The build failed.".into()),
                file: answer.file,
                line: answer.line,
                column: answer.column,
                frame: answer.frame,
            }
            .into()),
        }
    }

    fn read<T: for<'de> Deserialize<'de>>(&mut self) -> Result<T> {
        let mut line = String::new();
        if self.output.read_line(&mut line)? == 0 {
            bail!("The build worker stopped unexpectedly. Its last message is above.");
        }
        serde_json::from_str(&line).context("The build worker sent an unexpected answer.")
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        // Closing its input lets the worker finish by itself.
        drop(self.input.take());
        let _ = self.child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_errors_say_where_and_what() {
        let mut error = BuildFailed {
            message: "Expected a closing tag.".into(),
            file: Some("src/App.tsx".into()),
            line: Some(3),
            column: Some(7),
            frame: None,
        };
        assert_eq!(
            error.to_string(),
            "src/App.tsx:3:7  Expected a closing tag."
        );
        error.frame = Some("3 | </buton>".into());
        assert!(error.to_string().ends_with("tag.\n3 | </buton>"));
        error.file = None;
        assert!(error.to_string().starts_with("Expected"));
    }
}
