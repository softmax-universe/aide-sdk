//! `softmax-sign-in`: the browser sign-in as a program, for one that cannot
//! host it itself, such as a Nim or Qt program. It prints the sign-in page's
//! address as its first line, saves the credential where every Softmax client
//! reads it, and exits 0. The npm package installs a program of the same
//! name that behaves the same.

use std::process::{Command, ExitCode, Stdio};

use softmax_aide::{Endpoints, credentials, sign_in};

const USAGE: &str = "Usage: softmax-sign-in [--no-browser] [--sign-out]

Signs in to Softmax through the browser and saves the credential for every Softmax client on this machine.
The first line printed is the sign-in page's address.

  --no-browser  Print the address without opening it.
  --sign-out    Remove the saved credential instead.

SOFTMAX_API_URL names the server (https://softmax.com/api unless set).";

fn open_in_browser(url: &str) {
    let mut command = if cfg!(target_os = "macos") {
        Command::new("open")
    } else if cfg!(windows) {
        let mut command = Command::new("rundll32");
        command.arg("url.dll,FileProtocolHandler");
        command
    } else {
        Command::new("xdg-open")
    };
    let _ = command
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Some(unknown) = args
        .iter()
        .find(|arg| !["--no-browser", "--sign-out"].contains(&arg.as_str()))
    {
        if unknown == "--help" || unknown == "-h" {
            println!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    }
    let endpoints = Endpoints::default();
    let done = if args.iter().any(|arg| arg == "--sign-out") {
        credentials::forget(&endpoints).map(|()| "Signed out of Softmax.")
    } else {
        let browser = !args.iter().any(|arg| arg == "--no-browser");
        sign_in::sign_in(&reqwest::Client::new(), &endpoints, |url| {
            println!("{url}");
            if browser {
                open_in_browser(url);
            }
        })
        .await
        .map(|_| "Signed in to Softmax.")
    };
    match done {
        Ok(said) => {
            println!("{said}");
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("{e}");
            ExitCode::FAILURE
        }
    }
}
