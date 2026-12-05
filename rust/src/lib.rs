//! The native client of AIDE 2 ([`aide`]), with browser-assisted sign-in and
//! the workspace lifecycle beside it.

pub mod aide;
#[cfg(feature = "native-auth")]
pub mod sign_in;
#[cfg(feature = "native-auth")]
pub mod workspace;

/// Where Softmax lives. Both can be pointed elsewhere for a local stack with
/// `SOFTMAX_SITE` and `SOFTMAX_API`, or by building one. [`aide::connect`]
/// uses only `api`: the socket is opened under it.
#[derive(Clone, Debug)]
pub struct Endpoints {
    /// The website, which hosts the sign-in page.
    pub site: String,
    /// The API root that the routes below hang off.
    pub api: String,
}

impl Default for Endpoints {
    fn default() -> Self {
        let site = std::env::var("SOFTMAX_SITE").unwrap_or_else(|_| "https://softmax.com".into());
        let api = std::env::var("SOFTMAX_API")
            .unwrap_or_else(|_| format!("{}/api/observatory", site.trim_end_matches('/')));
        Self { site, api }
    }
}

impl Endpoints {
    fn route(&self, path: &str) -> String {
        format!("{}{path}", self.api.trim_end_matches('/'))
    }
}

/// Why a Softmax call failed.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// Softmax rejected the stored credential: sign in again.
    #[error("Not signed in to Softmax")]
    SignedOut,
    #[error("Softmax answered {status}: {detail}")]
    Http { status: u16, detail: String },
    #[error("Couldn't reach Softmax: {0}")]
    Network(String),
    #[error("{0}")]
    Other(String),
}

#[cfg(feature = "native-auth")]
impl From<reqwest::Error> for Error {
    fn from(e: reqwest::Error) -> Self {
        Self::Network(e.without_url().to_string())
    }
}

/// A request's JSON body, or why Softmax refused it.
#[cfg(feature = "native-auth")]
async fn json<T: serde::de::DeserializeOwned>(response: reqwest::Response) -> Result<T, Error> {
    let status = response.status();
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(Error::SignedOut);
    }
    let body = response.text().await?;
    if !status.is_success() {
        return Err(Error::Http {
            status: status.as_u16(),
            detail: body.chars().take(300).collect(),
        });
    }
    serde_json::from_str(&body)
        .map_err(|e| Error::Other(format!("Softmax sent unreadable JSON: {e}")))
}

// Platform IDs are URL segments. Refuse values that would change the path.
pub(crate) fn id_segment(id: &str) -> Result<&str, Error> {
    if !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        Ok(id)
    } else {
        Err(Error::Other("Invalid Softmax identifier".into()))
    }
}
