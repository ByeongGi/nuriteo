//! A WASI preview 1 command for the wasm runner's tests: each subcommand exercises one part of
//! the system interface and prints what it saw, so a test compares the output with the native
//! build of this same file.

use std::io::{Read, Write};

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
                println!("{name}={}", std::env::var(name).unwrap_or_default());
            }
            0
        }
        Some("upper") => {
            let mut text = String::new();
            std::io::stdin().read_to_string(&mut text).expect("read stdin");
            print!("{}", text.to_uppercase());
            0
        }
        Some("cat") => cat(&args[2..]),
        Some("write") => {
            std::fs::write(&args[2], args[3].as_bytes()).expect("write file");
            0
        }
        Some("ls") => {
            let mut names: Vec<String> = std::fs::read_dir(&args[2])
                .expect("read dir")
                .map(|entry| entry.expect("entry").file_name().to_string_lossy().into_owned())
                .collect();
            names.sort();
            for name in names {
                println!("{name}");
            }
            0
        }
        Some("exit") => args[2].parse().expect("exit code"),
        Some("panic") => panic!("probe panicked"),
        Some("spin") => {
            println!("spinning");
            loop {
                std::hint::spin_loop();
            }
        }
        _ => {
            eprintln!("usage: probe args|env|upper|cat|write|ls|exit|panic|spin");
            2
        }
    };
    std::io::stdout().flush().expect("flush");
    std::process::exit(code);
}

fn cat(paths: &[String]) -> i32 {
    let mut code = 0;
    for path in paths {
        match std::fs::read(path) {
            Ok(bytes) => std::io::stdout().write_all(&bytes).expect("write stdout"),
            Err(error) => {
                eprintln!("probe: {path}: {:?}", error.kind());
                code = 1;
            }
        }
    }
    code
}
