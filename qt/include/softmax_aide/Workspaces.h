// Whose credential to use and which workspace it opens. There is no sign-in
// here: the credential is the one the `softmax login` command saved. Nothing
// here touches the network: `Aide` makes the requests these describe. They
// are HTTP requests to the Softmax API, not AIDE.

#pragma once

#include <QByteArray>
#include <QString>
#include <QUrl>

namespace softmax::aide {

// The server `softmax login` signs in to unless SOFTMAX_API_URL names another.
inline const QString DefaultServer = QStringLiteral("https://softmax.com/api");
// The API's own host, which the `softmax` command also knows. It serves the
// same routes as the server above without the `/observatory` prefix.
inline const QString DefaultApiHost = QStringLiteral("https://softmax-api.softmax.com");

struct Workspace
{
	QString id;       // The id every AIDE route is keyed by.
	QString playerId; // The cogent the workspace belongs to.
	QString status;   // `ready`, `provisioning`, `stopped`, `suspended`, ...

	bool stopped() const;
};

// What the platform's answer to a lookup or a resume means.
struct WorkspaceAnswer
{
	enum Outcome
	{
		Found,     // `workspace` is the account's workspace.
		None,      // The account has no workspace.
		SignedOut, // Softmax does not know the credential: run `softmax login` again.
		Failed     // `message` says what went wrong.
	};
	Outcome outcome = Failed;
	Workspace workspace;
	QString message;
};

// The API server the `softmax` command talks to.
QString softmaxServer();

// The account credential for `server` in the text of the `softmax` command's
// credentials file, or an empty string when it holds none.
QString savedCredential(const QString& credentials, const QString& server);

// The credential to act as the player: SOFTMAX_TOKEN when set, else the one
// `softmax login` saved for `server`. Empty when there is neither.
QString softmaxCredential(const QString& server = softmaxServer());

// Ids go into request paths. False for one that would change the path.
bool usableSegment(const QString& id);

WorkspaceAnswer workspaceOf(int status, const QByteArray& body);

// Where a GET returns the account's workspace, without waking it.
QUrl lookupUrl(const QString& server);

// Where a PUT of `ResumeBody` asks a stopped workspace to run again.
QUrl resumeUrl(const QString& server, const Workspace& workspace);

inline const QByteArray ResumeBody = QByteArrayLiteral(R"({"desired_state":"running"})");

// Where an app's socket to the workspace's relay opens. softmax.com forwards
// a WebSocket upgrade only when it carries a header or a session cookie, and
// this client's carries neither: its credential is the first frame. So for
// the default server the socket opens on the API's own host.
//
// `relay` names another relay to open it on, as `http(s)://` or `ws(s)://`
// with an optional path prefix: a local stand-in, which serves the same path
// under its own address. Empty when the id or the relay cannot make an address.
QUrl socketUrl(const QString& server, const QString& workspaceId, const QString& relay = {});

} // namespace softmax::aide
