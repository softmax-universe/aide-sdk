//! `softmax-sign-in`: RFC 8628 Device Code sign-in as a program, for one that
//! cannot host it itself, such as a Nim or Qt program. When interactive sign-in
//! is required, it prints the verification URL as its first line and
//! `Code: <user_code>` as its second line, saves the credential where every
//! Softmax client reads it, and exits 0. The npm package installs a program of
//! the same name that behaves the same.

use std::io::Write;
use std::process::{Command, ExitCode, Stdio};

use softmax_aide::sign_in::SignInOptions;
use softmax_aide::{Endpoints, credentials, sign_in};

const USAGE: &str = "Usage: softmax-sign-in [--no-browser] [--sign-out] [--refresh] [--force]

Signs in to Softmax using RFC 8628 Device Code authorization and saves the credential for every Softmax client on
this machine. When interactive sign-in is required, the first line printed is the verification URL and the second
line is \"Code: <user_code>\".

  --no-browser  Print the verification URL and code without opening a browser.
  --sign-out    Remove the saved credential instead.
  --refresh     Refresh an expired saved credential without prompting (exits 1 if sign-in is required).
  --force       Start a fresh device sign-in even if an expired refreshable session exists.

SOFTMAX_API_URL names the API server (https://softmax.com/api unless set).
SOFTMAX_IDENTITY_ISSUER names the identity issuer (https://identity.softmax.com unless set).";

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
    let known = ["--no-browser", "--sign-out", "--refresh", "--force"];
    if let Some(unknown) = args.iter().find(|arg| !known.contains(&arg.as_str())) {
        if unknown == "--help" || unknown == "-h" {
            println!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    }

    let wants_sign_out = args.iter().any(|arg| arg == "--sign-out");
    let wants_refresh = args.iter().any(|arg| arg == "--refresh");
    if wants_sign_out && wants_refresh {
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    }

    let endpoints = Endpoints::default();
    let http = reqwest::Client::new();
    let done = if wants_sign_out {
        credentials::forget(&endpoints).map(|()| "Signed out of Softmax.")
    } else if wants_refresh {
        match sign_in::refresh_credential(&http, &endpoints).await {
            Ok(Some(_)) => Ok("Signed in to Softmax."),
            Ok(None) => Err(softmax_aide::Error::SignedOut),
            Err(e) => Err(e),
        }
    } else {
        let browser = !args.iter().any(|arg| arg == "--no-browser");
        let options = SignInOptions {
            force: args.iter().any(|arg| arg == "--force"),
            ..SignInOptions::default()
        };
        sign_in::sign_in_with_options(&http, &endpoints, &options, |info| {
            let url = info.verification_url();
            println!("{url}");
            println!("Code: {}", info.user_code);
            let _ = std::io::stdout().flush();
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
