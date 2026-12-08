//! Browser sign-in, the same contract as `softmax login`: open
//! `<site>/cli-auth?callback=<loopback>`, take the one-time `code` Softmax
//! sends the browser back with, and exchange it for a credential.

use std::collections::HashMap;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use crate::{Endpoints, Error, credentials};

const TIMEOUT: Duration = Duration::from_secs(600);
/// How long a connection gets to send its request.
const REQUEST_WAIT: Duration = Duration::from_secs(2);

/// Signs in through the browser, saves the credential for every Softmax
/// client on this machine ([`credentials`]), and returns it. `on_url` gets the
/// sign-in page to open.
pub async fn sign_in(
    http: &reqwest::Client,
    endpoints: &Endpoints,
    on_url: impl FnOnce(&str),
) -> Result<String, Error> {
    let token = browser_sign_in(http, endpoints, on_url).await?;
    credentials::save(endpoints, &token)?;
    Ok(token)
}

/// Signs in through the browser and returns the credential without saving
/// it. `on_url` gets the sign-in page to open.
pub async fn browser_sign_in(
    http: &reqwest::Client,
    endpoints: &Endpoints,
    on_url: impl FnOnce(&str),
) -> Result<String, Error> {
    // Softmax only sends codes to loopback by address, so IPv4 alone.
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|e| Error::Other(format!("Couldn't listen for the sign-in: {e}")))?;
    let port = listener
        .local_addr()
        .map_err(|e| Error::Other(format!("Couldn't listen for the sign-in: {e}")))?
        .port();
    // Any page open in the browser can reach this port. The secret keeps one
    // from handing over a code of its own and signing the player in to the
    // wrong account.
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes)
        .map_err(|e| Error::Other(format!("Couldn't initialize sign-in: {e}")))?;
    let state = URL_SAFE_NO_PAD.encode(bytes);
    on_url(&sign_in_url(endpoints, port, &state));

    let (mut stream, code) = tokio::time::timeout(TIMEOUT, callback(&listener, &state))
        .await
        .map_err(|_| Error::Other("The sign-in timed out; try again".into()))??;
    let result = exchange_code(http, endpoints, &code).await;
    let (title, body) = match &result {
        Ok(_) => (
            "Signed in to Softmax",
            "You can close this tab and return to the app.".to_owned(),
        ),
        Err(e) => ("Sign-in failed", e.to_string()),
    };
    reply(&mut stream, "200 OK", &page(title, &body)).await;
    result
}

fn sign_in_url(endpoints: &Endpoints, port: u16, state: &str) -> String {
    let mut url = reqwest::Url::parse(&format!(
        "{}/cli-auth",
        endpoints.site.trim_end_matches('/')
    ))
    .expect("a valid site URL");
    url.query_pairs_mut().append_pair(
        "callback",
        // `delivery=redirect` has the page send the browser here, instead of
        // fetching this address from softmax.com in the background, which
        // browsers block for a page reaching into the local network.
        &format!("http://127.0.0.1:{port}/callback?state={state}&delivery=redirect"),
    );
    url.into()
}

/// The connection and code of the first request that carries this sign-in's
/// `state`. Anything else (a favicon, a spare connection, another program's
/// guess) gets a 404 and doesn't end the sign-in.
async fn callback(listener: &TcpListener, state: &str) -> Result<(TcpStream, String), Error> {
    loop {
        let (mut stream, _) = listener
            .accept()
            .await
            .map_err(|e| Error::Other(format!("Couldn't take the sign-in: {e}")))?;
        let mut buf = [0u8; 8192];
        // Browsers open spare connections they may never use; one held idle
        // mustn't keep the redirect waiting behind it.
        let Ok(Ok(n)) = tokio::time::timeout(REQUEST_WAIT, stream.read(&mut buf)).await else {
            continue;
        };
        let request = String::from_utf8_lossy(&buf[..n]);
        match code_for(&request, state) {
            Some(code) => return Ok((stream, code)),
            // A browser asking leave to reach a local address first.
            None if request.starts_with("OPTIONS ") => {
                reply(&mut stream, "204 No Content", "").await
            }
            None => reply(&mut stream, "404 Not Found", "").await,
        }
    }
}

/// The `code` of a `GET /callback` request carrying `state`.
fn code_for(request: &str, state: &str) -> Option<String> {
    let mut words = request.lines().next()?.split_whitespace();
    let (method, target) = (words.next()?, words.next()?);
    let url = reqwest::Url::parse(&format!("http://127.0.0.1{target}")).ok()?;
    if method != "GET" || url.path() != "/callback" {
        return None;
    }
    let mut params: HashMap<String, String> = url.query_pairs().into_owned().collect();
    if params.get("state").map(String::as_str) != Some(state) {
        return None;
    }
    params.remove("code").filter(|code| !code.is_empty())
}

async fn exchange_code(
    http: &reqwest::Client,
    endpoints: &Endpoints,
    code: &str,
) -> Result<String, Error> {
    let response = http
        .post(endpoints.route("/credentials/auth-codes/exchange"))
        .json(&serde_json::json!({ "code": code.trim() }))
        .send()
        .await?;
    if response.status() == reqwest::StatusCode::GONE {
        return Err(Error::Other(
            "This sign-in code was already used or has expired; sign in again".into(),
        ));
    }
    let body: serde_json::Value = crate::json(response).await?;
    body.get("token")
        .and_then(|token| token.as_str())
        .filter(|token| !token.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| Error::Other("Softmax returned no credential".into()))
}

async fn reply(stream: &mut TcpStream, head: &str, body: &str) {
    let response = format!(
        // The cross-origin headers let an older sign-in page, which fetches
        // this address instead of navigating to it, see that it worked.
        "HTTP/1.1 {head}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Private-Network: true\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
}

fn page(title: &str, body: &str) -> String {
    let escape = |text: &str| {
        text.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    format!(
        "<!doctype html><meta charset=\"utf-8\"><title>{0}</title><style>body{{font:15px system-ui,sans-serif;background:#0f1115;color:#d8dce6;display:grid;place-items:center;height:100vh;margin:0}}main{{max-width:420px;text-align:center}}h1{{font-size:20px}}</style><main><h1>{0}</h1><p>{1}</p></main>",
        escape(title),
        escape(body)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_sign_in_page_carries_the_loopback_callback() {
        let endpoints = Endpoints {
            site: "https://softmax.example/".into(),
            api: "https://softmax.example/api/observatory".into(),
        };
        assert_eq!(
            sign_in_url(&endpoints, 4321, "s3cret"),
            "https://softmax.example/cli-auth?callback=http%3A%2F%2F127.0.0.1%3A4321%2Fcallback%3Fstate%3Ds3cret%26delivery%3Dredirect"
        );
    }

    #[test]
    fn only_this_sign_ins_callback_gives_a_code() {
        let ok =
            "GET /callback?state=s&delivery=redirect&code=abc HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n";
        assert_eq!(code_for(ok, "s").as_deref(), Some("abc"));
        for refused in [
            "GET /callback?state=guess&code=abc HTTP/1.1\r\n\r\n",
            "GET /callback?state=s HTTP/1.1\r\n\r\n",
            "GET /favicon.ico HTTP/1.1\r\n\r\n",
            "POST /callback?state=s&code=abc HTTP/1.1\r\n\r\n",
            "",
        ] {
            assert_eq!(code_for(refused, "s"), None, "{refused}");
        }
    }

    #[tokio::test]
    async fn the_listener_skips_what_isnt_the_answer() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let browser = tokio::spawn(async move {
            // A spare connection held open and never used.
            let _idle = TcpStream::connect(addr).await.unwrap();
            let mut forged = TcpStream::connect(addr).await.unwrap();
            forged
                .write_all(b"GET /callback?state=guess&code=forged HTTP/1.1\r\n\r\n")
                .await
                .unwrap();
            let mut refused = String::new();
            forged.read_to_string(&mut refused).await.unwrap();
            assert!(refused.starts_with("HTTP/1.1 404"));
            let mut real = TcpStream::connect(addr).await.unwrap();
            real.write_all(b"GET /callback?state=s&code=c HTTP/1.1\r\n\r\n")
                .await
                .unwrap();
        });
        let (_, code) = callback(&listener, "s").await.unwrap();
        assert_eq!(code, "c");
        browser.await.unwrap();
    }
}
