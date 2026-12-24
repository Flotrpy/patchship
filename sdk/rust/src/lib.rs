//! Write an API handler for PatchShip in Rust.
//!
//! ```no_run
//! use patchship_handler::{Request, Response, run};
//!
//! fn main() {
//!     run(|request: Request| {
//!         let name = request.query.get("name").map_or("world", String::as_str);
//!         Response::json(&serde_json::json!({ "hello": name }))
//!     });
//! }
//! ```
//!
//! Put it in `handlers/hello` and save. It answers at `/api/hello`.

use std::collections::BTreeMap;
use std::io::{Read, Write, stdin, stdout};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, Default, Deserialize)]
pub struct Request {
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub query: BTreeMap<String, String>,
    /// Header names are lowercase.
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub body: String,
}

impl Request {
    /// Reads the body as JSON.
    pub fn json<T: DeserializeOwned>(&self) -> serde_json::Result<T> {
        serde_json::from_str(&self.body)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Response {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: Value,
}

impl Response {
    pub fn text(body: impl Into<String>) -> Self {
        Self {
            status: 200,
            headers: BTreeMap::from([("content-type".into(), "text/plain; charset=utf-8".into())]),
            body: Value::String(body.into()),
        }
    }

    pub fn json(body: &impl Serialize) -> Self {
        Self {
            status: 200,
            headers: BTreeMap::from([("content-type".into(), "application/json".into())]),
            body: match serde_json::to_string(body) {
                Ok(text) => Value::String(text),
                Err(error) => return Self::text(error.to_string()).with_status(500),
            },
        }
    }

    pub fn with_status(mut self, status: u16) -> Self {
        self.status = status;
        self
    }

    /// Use a lowercase name.
    pub fn with_header(mut self, name: &str, value: &str) -> Self {
        self.headers.insert(name.into(), value.into());
        self
    }
}

/// Reads the request, calls `handler`, and writes its answer.
///
/// Use `eprintln!` for messages. They appear in the host's logs.
pub fn run(handler: impl FnOnce(Request) -> Response) {
    let mut input = Vec::new();
    let response = match stdin().read_to_end(&mut input) {
        Ok(_) => match serde_json::from_slice(&input) {
            Ok(request) => handler(request),
            Err(error) => Response::text(format!("Bad request: {error}")).with_status(400),
        },
        Err(error) => Response::text(error.to_string()).with_status(500),
    };
    let text = serde_json::to_vec(&response).unwrap_or_default();
    let _ = stdout().write_all(&text);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_and_responses_use_the_shared_format() {
        let request: Request = serde_json::from_str(
            r#"{"method":"POST","path":"/api/a","query":{"x":"1"},"headers":{},"body":"{\"n\":2}"}"#,
        )
        .unwrap();
        assert_eq!(request.query["x"], "1");
        assert_eq!(request.json::<BTreeMap<String, u8>>().unwrap()["n"], 2);
        let response = Response::json(&[1, 2]).with_status(201).with_header("x-a", "b");
        let text = serde_json::to_string(&response).unwrap();
        assert_eq!(
            text,
            r#"{"status":201,"headers":{"content-type":"application/json","x-a":"b"},"body":"[1,2]"}"#
        );
    }
}
