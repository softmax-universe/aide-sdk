//! The native client of AIDE 2 ([`aide`]), with browser-assisted sign-in and
//! the workspace lifecycle beside it.

pub mod aide;
pub mod credentials;
#[cfg(feature = "native-auth")]
pub mod sign_in;
#[cfg(feature = "native-auth")]
pub mod workspace;

/// Where Softmax lives. `Endpoints::default()` is softmax.com, or the server
/// `SOFTMAX_API_URL` names, as for the `softmax` command. `SOFTMAX_SITE` and
/// `SOFTMAX_API` set either part for a local stack, as does building one.
/// [`aide::connect`] uses only `api`: the socket is opened under it.
#[derive(Clone, Debug)]
pub struct Endpoints {
    /// The website, which hosts the sign-in page.
    pub site: String,
    /// The API root that the routes below hang off.
    pub api: String,
}

impl Default for Endpoints {
    fn default() -> Self {
        let site = std::env::var("SOFTMAX_SITE").ok();
        let server = match &site {
            Some(site) => format!("{}/api", site.trim_end_matches('/')),
            None => std::env::var("SOFTMAX_API_URL")
                .unwrap_or_else(|_| "https://softmax.com/api".into()),
        };
        let mut endpoints = Self::for_server(&server);
        if let Some(site) = site {
            endpoints.site = site;
        }
        if let Ok(api) = std::env::var("SOFTMAX_API") {
            endpoints.api = api;
        }
        endpoints
    }
}

impl Endpoints {
    /// The endpoints of an API server as `softmax login --server` names it,
    /// such as `https://softmax.com/api`.
    pub fn for_server(server: &str) -> Self {
        let server = server.trim_end_matches('/');
        Self {
            site: server.strip_suffix("/api").unwrap_or(server).to_owned(),
            api: format!("{server}/observatory"),
        }
    }

    /// The API server these endpoints belong to, which is what a saved
    /// credential is filed under: `https://softmax.com/api`.
    pub fn server(&self) -> String {
        let api = self.api.trim_end_matches('/');
        api.strip_suffix("/observatory").unwrap_or(api).to_owned()
    }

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
