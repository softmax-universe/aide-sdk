// Signing in against the stand-in Softmax every client's sign-in tests use
// (`tests/system/softmax-stand-in.mjs`): the program is run, the browser is
// sent to its page, and the credential it saves is the one this client reads.
// The real softmax.com and the real credentials file are not touched.
//
// Needs Node 24, and `npm ci` and `npm run build` at the repository root: the
// sign-in program run is the npm package's. SOFTMAX_SIGN_IN names another to
// test with, such as the Rust crate's.

#include <QDir>
#include <QFile>
#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QProcess>
#include <QTemporaryDir>
#include <QUrlQuery>

#include "softmax_aide/SignIn.h"
#include "testing.h"

using namespace softmax::aide;

namespace {

struct Ending
{
	bool ended = false;
	bool signedIn = false;
	QString error;
	QUrl url;
};

// Records what a sign-in says.
void watch(SignIn& signIn, Ending& ending)
{
	QObject::connect(&signIn, &SignIn::urlReady, [&ending](const QUrl& url) { ending.url = url; });
	QObject::connect(&signIn, &SignIn::finished, [&ending](bool signedIn, const QString& error) {
		ending.ended = true;
		ending.signedIn = signedIn;
		ending.error = error;
	});
}

} // namespace

int main(int argc, char** argv)
{
	QCoreApplication application(argc, argv);
	const QDir root(SDK_ROOT);
	QString program = qEnvironmentVariable("SOFTMAX_SIGN_IN");
	if (program.isEmpty())
	{
		program = root.filePath("dist/sign-in-cli.js");
		if (!QFile::exists(program))
		{
			std::fprintf(stderr, "The sign-in program is not built: run `npm ci && npm run build` in %s\n",
				qPrintable(root.absolutePath()));
			return 1;
		}
		// npm marks it executable when it installs the package.
		QFile::setPermissions(program, QFile::permissions(program) | QFile::ExeOwner);
	}

	QProcess standIn;
	standIn.start("node", {root.filePath("tests/system/softmax-stand-in.mjs")});
	CHECK(standIn.waitForStarted());
	settle([&standIn] { return standIn.canReadLine(); });
	const QJsonObject said = QJsonDocument::fromJson(standIn.readLine()).object();
	const QString server = said.value("server").toString();
	CHECK(server.endsWith("/api"));

	QTemporaryDir scratch;
	qunsetenv("SOFTMAX_TOKEN");
	qputenv("SOFTMAX_CONFIG_DIR", scratch.path().toUtf8());
	CHECK(softmaxCredential(server).isEmpty());
	QNetworkAccessManager browser;

	{
		SignIn signIn;
		Ending ending;
		watch(signIn, ending);
		signIn.start({server, false, program});
		CHECK(signIn.running());
		signIn.start({server, false, program}); // Ignored: one runs already.
		settle([&ending] { return ending.url.isValid() || ending.ended; }, [&ending] { return ending.error; });
		CHECK(ending.url.toString().startsWith(server.left(server.size() - 4) + "/cli-auth?"));
		// The browser: the stand-in's page redirects to the program's callback.
		QNetworkRequest request(ending.url);
		request.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::NoLessSafeRedirectPolicy);
		QNetworkReply* page = browser.get(request);
		settle([&ending] { return ending.ended; }, [&ending] { return ending.error; });
		CHECK(ending.signedIn);
		CHECK(!signIn.running());
		settle([page] { return page->isFinished(); });
		CHECK(page->readAll().contains("Signed in to Softmax"));
		page->deleteLater();
		// What it saved is what this client, and so an `Aide`, reads.
		CHECK(softmaxCredential(server) == said.value("token").toString());
		CHECK(softmaxCredential("https://softmax.com/api").isEmpty());
#ifdef Q_OS_UNIX
		CHECK(QFile::permissions(credentialsFile()) == (QFile::ReadOwner | QFile::WriteOwner | QFile::ReadUser | QFile::WriteUser));
#endif
	}

	{
		// A sign-in given up takes its callback with it, and another can follow.
		SignIn signIn;
		Ending ending;
		watch(signIn, ending);
		signIn.start({server, false, program});
		settle([&ending] { return ending.url.isValid() || ending.ended; }, [&ending] { return ending.error; });
		const QUrl callback(QUrlQuery(ending.url).queryItemValue("callback", QUrl::FullyDecoded) + "&code=late");
		signIn.cancel();
		CHECK(ending.ended && !ending.signedIn && ending.error.contains("cancelled"));
		QNetworkReply* late = browser.get(QNetworkRequest(callback));
		settle([late] { return late->isFinished(); });
		CHECK(late->error() != QNetworkReply::NoError);
		late->deleteLater();

		ending = {};
		signIn.start({server, false, program});
		settle([&ending] { return ending.url.isValid() || ending.ended; }, [&ending] { return ending.error; });
		CHECK(ending.url.isValid());
	}

	{
		SignIn signIn;
		Ending ending;
		watch(signIn, ending);
		signIn.start({server, false, scratch.filePath("nothing-here")});
		CHECK(!ending.ended);
		settle([&ending] { return ending.ended; });
		CHECK(!ending.signedIn && ending.error.contains("not found"));
	}

	standIn.kill();
	standIn.waitForFinished();
	std::printf("PASS sign-in: the program run, the page given, the credential saved and read, a sign-in given up\n");
	return 0;
}
