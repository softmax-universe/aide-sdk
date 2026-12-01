//! Passive workspace discovery and starting or resuming compute for an explicit user action.

use reqwest::Client;
use serde::Deserialize;
use serde_json::json;

use crate::{Endpoints, Error, id_segment};

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct Workspace {
    #[serde(rename = "provisioning_id")]
    pub id: String,
    pub player_id: String,
    pub status: String,
}

pub async fn whoami(http: &Client, endpoints: &Endpoints, token: &str) -> Result<String, Error> {
    #[derive(Deserialize)]
    struct Account {
        subject_type: String,
        user_email: String,
    }
    let response = http
        .get(endpoints.route("/whoami"))
        .bearer_auth(token)
        .send()
        .await?;
    if response.status() == reqwest::StatusCode::FORBIDDEN {
        return Err(Error::SignedOut);
    }
    let account: Account = crate::json(response).await?;
    if account.subject_type == "anonymous" {
        return Err(Error::SignedOut);
    }
    Ok(account.user_email)
}

/// Inspect the account's current workspace without waking or provisioning compute.
pub async fn current(
    http: &Client,
    endpoints: &Endpoints,
    token: &str,
) -> Result<Option<Workspace>, Error> {
    crate::json(
        http.get(endpoints.route("/v2/hermes"))
            .bearer_auth(token)
            .send()
            .await?,
    )
    .await
}

/// Resume a stopped, stopping or suspended workspace, or provision the default active player.
pub async fn ensure_running(
    http: &Client,
    endpoints: &Endpoints,
    token: &str,
) -> Result<Workspace, Error> {
    if let Some(workspace) = current(http, endpoints, token).await? {
        if !matches!(
            workspace.status.as_str(),
            "stopping" | "stopped" | "suspended"
        ) {
            return Ok(workspace);
        }
        let path = format!(
            "/v2/cogents/{}/hermes/lifecycle",
            id_segment(&workspace.player_id)?
        );
        return crate::json(
            http.put(endpoints.route(&path))
                .bearer_auth(token)
                .json(&json!({"desired_state":"running"}))
                .send()
                .await?,
        )
        .await;
    }

    #[derive(Deserialize)]
    struct Player {
        id: String,
        disabled_at: Option<String>,
        is_default: bool,
    }
    let players: Vec<Player> = crate::json(
        http.get(endpoints.route("/players"))
            .bearer_auth(token)
            .send()
            .await?,
    )
    .await?;
    let mut active = players.iter().filter(|p| p.disabled_at.is_none());
    let player = active
        .clone()
        .find(|p| p.is_default)
        .or_else(|| active.next())
        .ok_or_else(|| Error::Other("Your account has no active player.".into()))?;
    let id = id_segment(&player.id)?;
    let _: serde_json::Value = crate::json(
        http.post(endpoints.route("/v2/cogents"))
            .bearer_auth(token)
            .json(&json!({"player_id": id}))
            .send()
            .await?,
    )
    .await?;
    crate::json(
        http.put(endpoints.route(&format!("/v2/cogents/{id}/hermes")))
            .bearer_auth(token)
            .json(&json!({}))
            .send()
            .await?,
    )
    .await
}
