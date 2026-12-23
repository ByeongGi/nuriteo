//! A Rust program for the WALI host's tests: each subcommand uses one part of the standard
//! library and prints what it saw. Built for `wasm32-wali-linux-musl` and for this machine, so a
//! test compares the two outputs. Nothing here may print what differs between machines.

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let code = match args.get(1).map(String::as_str) {
        Some("args") => {
            for arg in &args[2..] {
                println!("{arg}");
            }
            0
        }
        Some("env") => {
            for name in &args[2..] {
                println!("{name}={:?}", std::env::var(name).ok());
            }
            0
        }
        Some("upper") => {
            let mut text = String::new();
            std::io::stdin().read_to_string(&mut text).expect("read stdin");
            print!("{}", text.to_uppercase());
            0
        }
        Some("files") => files(),
        Some("collections") => collections(),
        Some("threads") => threads(),
        Some("spawn") => spawn(&args[2]),
        Some("exit") => args[2].parse().expect("an exit code"),
        Some("panic") => panic!("on purpose"),
        _ => {
            println!("usage: rust-probe <command>");
            2
        }
    };
    std::io::stdout().flush().expect("flush");
    std::process::exit(code);
}

fn files() -> i32 {
    std::fs::create_dir_all("r/deep").expect("create_dir_all");
    std::fs::write("r/deep/a.txt", "written by rust\n").expect("write");
    std::fs::rename("r/deep/a.txt", "r/b.txt").expect("rename");
    let meta = std::fs::metadata("r/b.txt").expect("metadata");
    println!("file {} len {}", meta.is_file(), meta.len());
    let mut names: Vec<String> = std::fs::read_dir("r")
        .expect("read_dir")
        .map(|entry| entry.expect("entry").file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    println!("{names:?}");
    print!("{}", std::fs::read_to_string("r/b.txt").expect("read"));
    println!("missing: {:?}", std::fs::read("r/none").map_err(|error| error.kind()));
    std::fs::remove_dir_all("r").expect("remove_dir_all");
    println!("gone {}", !std::path::Path::new("r").exists());
    0
}

fn collections() -> i32 {
    let mut counts = BTreeMap::new();
    for word in "the quick brown fox jumps over the lazy dog the end".split(' ') {
        *counts.entry(word).or_insert(0) += 1;
    }
    println!("{counts:?}");
    let mut numbers: Vec<u64> = (0..200_000).map(|n| (n * 2_654_435_761u64) % 1_000_003).collect();
    numbers.sort_unstable();
    println!("sorted {} numbers, median {}, sum {}", numbers.len(), numbers[100_000], numbers.iter().sum::<u64>());
    println!("{:.6} {:e} {}", std::f64::consts::PI.sqrt(), 12345.678f64, i64::MAX);
    0
}

fn threads() -> i32 {
    let total = Arc::new(Mutex::new(0u64));
    let workers: Vec<_> = (1..=4u64)
        .map(|id| {
            let total = Arc::clone(&total);
            std::thread::spawn(move || {
                for _ in 0..10_000 {
                    *total.lock().expect("lock") += id;
                }
                id * 10
            })
        })
        .collect();
    let returned: Vec<u64> = workers.into_iter().map(|worker| worker.join().expect("join")).collect();
    println!("returned {returned:?}, total {}", total.lock().expect("lock"));
    let (send, receive) = mpsc::channel();
    let producer = std::thread::spawn(move || {
        for n in 0..5 {
            send.send(n * n).expect("send");
        }
    });
    let received: Vec<i32> = receive.iter().collect();
    producer.join().expect("join");
    println!("received {received:?}");
    0
}

/// Starts this program, at `this`, as a child: with captured output, with piped input, and
/// for its exit status.
fn spawn(this: &str) -> i32 {
    let output = Command::new(this).args(["args", "from", "a child"]).output().expect("spawn");
    println!("output {:?} {:?}", String::from_utf8_lossy(&output.stdout), output.status.code());
    let mut child = Command::new(this)
        .arg("upper")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("spawn");
    child.stdin.take().expect("stdin").write_all(b"through pipes\n").expect("write");
    let mut text = String::new();
    child.stdout.take().expect("stdout").read_to_string(&mut text).expect("read");
    println!("piped {text:?} {:?}", child.wait().expect("wait").code());
    let status = Command::new(this).args(["exit", "7"]).env("ONLY", "this").status().expect("spawn");
    println!("status {:?}", status.code());
    let env = Command::new(this).args(["env", "ONLY", "HOME"]).env_clear().env("ONLY", "this").output().expect("spawn");
    print!("{}", String::from_utf8_lossy(&env.stdout));
    println!("missing {:?}", Command::new("./no-such-program").status().map_err(|error| error.kind()));
    0
}
