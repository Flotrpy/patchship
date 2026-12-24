//! What `connect` needs from every host.

use std::path::Path;

use anyhow::Result;

use crate::cloudflare::Cloudflare;
use crate::config::HostName;
use crate::netlify::Netlify;
use crate::vercel::Vercel;

pub trait HostTool {
    fn label(&self) -> &'static str;
    fn log_in(&self) -> Result<()>;
    /// The host's id of the site that this folder is linked to.
    fn project(&self) -> Option<String>;
    /// The host asks the user which site it is.
    fn choose_project(&self) -> Result<()>;
    fn site_url(&self) -> Result<Option<String>>;
    /// Names of the variables that production has. Values are not read.
    fn variables(&self) -> Result<Vec<String>>;
    /// Describes the store that has to be created, or `None` if there is one.
    fn store_to_create(&self, variables: &[String]) -> Option<&'static str>;
    /// Returns the id of the new store.
    fn create_store(&self, name: &str) -> Result<Option<String>>;
    fn delete_store(&self, id: &str) -> Result<()>;
    fn delete_store_command(&self, id: &str) -> String;
    fn save_secret(&self, name: &str, value: &str) -> Result<()>;
    fn remove_secret(&self, name: &str) -> Result<()>;
    fn deploy(&self) -> Result<()>;
    /// What a deploy costs, if that is worth knowing before saying yes.
    fn deploy_cost(&self) -> Option<&'static str> {
        None
    }
}

pub fn open(host: HostName, root: &Path) -> Result<Box<dyn HostTool>> {
    match host {
        HostName::Vercel => Ok(Box::new(Vercel::find(root)?)),
        HostName::Netlify => Ok(Box::new(Netlify::find(root)?)),
        HostName::Cloudflare => Ok(Box::new(Cloudflare::find(root)?)),
    }
}
