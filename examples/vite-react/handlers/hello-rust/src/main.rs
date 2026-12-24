use patchship_handler::{Request, Response, run};

fn main() {
    run(|request: Request| {
        let name = request.query.get("name").map_or("world", String::as_str);
        Response::json(&serde_json::json!({ "from": "Rust", "hello": name }))
    });
}
