//! The Rust half of `bench/index.mjs`. Prints one JSON line with times in ms.
//!
//! index_bench <folder> <file to edit>

use std::path::{Path, PathBuf};
use std::time::Instant;

use patchship_core::graph::Graph;
use patchship_core::index::Index;
use patchship_core::path::RelPath;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (root, file) = (
        PathBuf::from(&args[0]),
        RelPath::new(args[1].as_str()).expect("a path"),
    );
    let ms = |from: Instant| from.elapsed().as_secs_f64() * 1e3;

    let started = Instant::now();
    let mut index = Index::load(&root);
    index.refresh(&root);
    let mut graph = Graph::build(&root, &index);
    let open = ms(started);
    index.save(&root).expect("the cache can be written");

    let path = file.to_abs(Path::new(&root));
    let text = std::fs::read_to_string(&path).expect("the file exists");
    std::fs::write(&path, format!("{text}// edited\n")).expect("the file can be written");
    let started = Instant::now();
    let delta = index.refresh_paths(&root, std::slice::from_ref(&file));
    graph.update(&index, &delta);
    let affected = graph.affected(delta.paths()).len();
    let save = ms(started);
    std::fs::write(&path, text).expect("the file can be written");
    println!(
        "{{\"files\":{},\"open\":{open},\"save\":{save},\"affected\":{affected}}}",
        index.len()
    );
}
