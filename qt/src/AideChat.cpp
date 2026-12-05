// The chat verb: the person's messages out, under one id until the cogent
// has them; the thread's messages in, with the history read after every
// `hello` and whenever a `seq` is skipped.

#include <QDateTime>

#include "Aide_p.h"

namespace softmax::aide {

namespace {

// A message of the thread, when `value` is one.
bool messageOf(const QJsonValue& value, AideMessage& message)
{
	const QJsonObject json = value.toObject();
	const double seq = json.value(QLatin1String("seq")).toDouble();
	if (seq < 1 || seq != static_cast<int>(seq) || !json.value(QLatin1String("role")).isString()
		|| !json.value(QLatin1String("text")).isString())
	{
		return false;
	}
	message.seq = static_cast<int>(seq);
	message.role = json.value(QLatin1String("role")).toString();
	message.text = json.value(QLatin1String("text")).toString();
	message.at = json.value(QLatin1String("at")).toString();
	message.asks = json.value(QLatin1String("asks")).toBool();
	message.json = json;
	return true;
}

// A failure that is not a refusal of the message: it is sent again under the same id.
bool outcomeUnknown(const AideError& error)
{
	return retryable(error) || error.kind == QLatin1String("starting");
}

} // namespace

AideChat::Private::Private(AideChat* chat, Aide::Private* link) :
	q(chat),
	link(link)
{
	m_clock.start();
	m_timer.setSingleShot(true);
	QObject::connect(&m_timer, &QTimer::timeout, q, [this] { deliver(); });
}

// The cogent answered a `hello`: the thread it chose, and whatever was said while this app was away.
void AideChat::Private::greeted(const QJsonObject& chat)
{
	const QString named = chat.value(QLatin1String("thread")).toString();
	if (named != thread)
	{
		thread = named;
		messages.clear();
		m_lastSeq = 0;
		m_ahead.clear();
		emit q->changed();
	}
	setBusy(chat.value(QLatin1String("busy")));
	catchUp();
}

void AideChat::Private::notified(const QString& method, const QJsonObject& params)
{
	const QJsonValue named = params.value(QLatin1String("thread"));
	if (named.isString() && !thread.isEmpty() && named.toString() != thread) { return; }
	if (method == QLatin1String("chat.message"))
	{
		AideMessage message;
		if (!messageOf(params.value(QLatin1String("message")), message) || message.seq <= m_lastSeq) { return; }
		if (message.seq == m_lastSeq + 1)
		{
			append({message});
			drain(false);
			return;
		}
		// A `seq` was skipped: the history has what was missed.
		m_ahead.insert(message.seq, message);
		catchUp();
	}
	else if (method == QLatin1String("chat.state"))
	{
		AideChatState next;
		next.busy = params.value(QLatin1String("busy")).toBool();
		next.activity = params.value(QLatin1String("activity")).toString();
		if (params.value(QLatin1String("error")).isObject())
		{
			QJsonObject error = params.value(QLatin1String("error")).toObject();
			const QString code = error.take(QLatin1String("code")).toString();
			const QString message = error.take(QLatin1String("message")).toString();
			next.error = AideError{code, message, error};
		}
		setState(next);
	}
}

void AideChat::Private::bound()
{
	if (m_delivery == ForSocket) { deliver(); }
}

void AideChat::Private::presenceTurned()
{
	if (m_delivery != ForTurn) { return; }
	m_timer.stop();
	deliver();
}

// The connection closed: a history read on it will never be answered, and a
// message that waited for the cogent waits for the next connection.
void AideChat::Private::lost()
{
	m_reading = 0;
	if (m_delivery != ForTurn) { return; }
	m_timer.stop();
	m_delivery = ForSocket;
}

// Reads the history after the last message held, page by page.
void AideChat::Private::catchUp()
{
	const quint64 connection = link->boundConnection();
	if (!connection) { return; }
	if (m_reading == connection)
	{
		m_readAgain = true;
		return;
	}
	m_reading = connection;
	readPage(connection);
}

void AideChat::Private::readPage(quint64 connection)
{
	m_readAgain = false;
	link->request(newId(), QStringLiteral("chat.history"), {{"after_seq", m_lastSeq}},
		[this, connection](const QJsonValue& result, const AideError* error) {
			if (m_reading != connection) { return; }
			if (error)
			{
				// The next `hello`, or the next skipped `seq`, reads it again.
				m_reading = 0;
				link->noteRefusal(*error);
				return;
			}
			const QJsonObject page = result.toObject();
			QList<AideMessage> added;
			int last = m_lastSeq;
			for (const QJsonValue listed : page.value(QLatin1String("messages")).toArray())
			{
				AideMessage message;
				if (!messageOf(listed, message) || message.seq <= last) { continue; }
				added.append(message);
				last = message.seq;
			}
			const bool more = page.value(QLatin1String("more")).toBool() && !added.isEmpty();
			append(added);
			setBusy(page.value(QLatin1String("busy")));
			drain(false);
			if (m_reading != connection) { return; }
			if (more || m_readAgain)
			{
				readPage(connection);
				return;
			}
			// The history is the record: what it did not list between here and a pushed message does not exist.
			drain(true);
			m_reading = 0;
		});
}

void AideChat::Private::append(const QList<AideMessage>& added)
{
	if (added.isEmpty()) { return; }
	messages.append(added);
	m_lastSeq = added.last().seq;
	for (const AideMessage& message : added) { emit q->messageAdded(message); }
	emit q->changed();
}

// Takes pushed messages that now follow the last one; with `all`, those past a gap the history did not fill.
void AideChat::Private::drain(bool all)
{
	QList<AideMessage> added;
	int last = m_lastSeq;
	while (!m_ahead.isEmpty())
	{
		const int seq = m_ahead.firstKey();
		if (seq > last + 1 && !all) { break; }
		const AideMessage message = m_ahead.take(seq);
		if (seq <= last) { continue; }
		added.append(message);
		last = seq;
	}
	append(added);
}

void AideChat::Private::setBusy(const QJsonValue& busy)
{
	if (!busy.isBool() || busy.toBool() == state.busy) { return; }
	AideChatState next = state;
	next.busy = busy.toBool();
	// What the cogent was doing is over; how the last work ended stays until it says otherwise.
	if (!next.busy) { next.activity.clear(); }
	setState(next);
}

void AideChat::Private::setState(const AideChatState& next)
{
	const bool sameError = next.error.has_value() == state.error.has_value() && (!next.error
		|| (next.error->kind == state.error->kind && next.error->message == state.error->message
			&& next.error->data == state.error->data));
	if (next.busy == state.busy && next.activity == state.activity && sameError) { return; }
	state = next;
	emit q->stateChanged(state);
	emit q->changed();
}

int AideChat::Private::indexOf(const QString& id) const
{
	for (int index = 0; index < pending.size(); ++index)
	{
		if (pending.at(index).id == id) { return index; }
	}
	return -1;
}

void AideChat::Private::enqueue(const QString& id)
{
	m_queue.append(id);
	emit q->changed();
	deliverNext();
}

// Starts on the next message that waits, when none is on its way.
void AideChat::Private::deliverNext()
{
	if (m_delivery != Idle) { return; }
	while (!m_queue.isEmpty())
	{
		const QString id = m_queue.takeFirst();
		const int index = indexOf(id);
		// Discarded, or refused, before its turn came.
		if (index < 0 || pending.at(index).error) { continue; }
		m_current = id;
		m_attempts = 0;
		m_starting = 0;
		m_startedAt = -1;
		deliver();
		return;
	}
}

// One delivery of the current message, under its id, on the connection bound now.
void AideChat::Private::deliver()
{
	const int index = indexOf(m_current);
	if (index < 0)
	{
		m_delivery = Idle;
		m_current.clear();
		deliverNext();
		return;
	}
	if (!link->boundConnection())
	{
		m_delivery = ForSocket;
		return;
	}
	const AidePendingMessage& entry = pending.at(index);
	QJsonObject params{{"text", entry.text}};
	if (!entry.context.isEmpty()) { params.insert(QStringLiteral("context"), entry.context); }
	m_delivery = InFlight;
	// Presence can turn true while the request is in flight: the retry must not wait for the turn after it.
	m_turnsAtSend = link->turns();
	const quint64 token = ++m_token;
	link->request(m_current, QStringLiteral("chat.send"), params, [this, token](const QJsonValue& result, const AideError* error) {
		if (token == m_token) { delivered(result, error); }
	});
}

void AideChat::Private::delivered(const QJsonValue&, const AideError* error)
{
	const QString id = m_current;
	const auto finish = [this] {
		m_delivery = Idle;
		m_current.clear();
		emit q->changed();
		deliverNext();
	};
	if (!error)
	{
		// The cogent has it. It joins `messages` when the cogent pushes it, as every message does.
		pending.removeAt(indexOf(id));
		finish();
		return;
	}
	link->noteRefusal(*error);
	if (error->kind == QLatin1String("starting"))
	{
		if (m_startedAt < 0) { m_startedAt = m_clock.elapsed(); }
		const qint64 left = m_startedAt + StartingDeadlineMs - m_clock.elapsed();
		if (++m_starting < StartingAttempts && left > 0)
		{
			if (link->turns() != m_turnsAtSend)
			{
				deliver();
				return;
			}
			m_delivery = ForTurn;
			m_timer.start(static_cast<int>(qMin<qint64>(left, startingDelayMs(*error))));
			return;
		}
	}
	// The same id again is safe whatever happened: the cogent treats a repeated id as the same request.
	else if (retryable(*error) && ++m_attempts < DeliveryAttempts)
	{
		m_delivery = ForBackoff;
		m_timer.start(backoffMs(m_attempts));
		return;
	}
	// Not taken. It stays in `pending` with why, until `retry` or `discard`.
	pending[indexOf(id)].error = *error;
	finish();
}

void AideChat::Private::forget(const QString& id)
{
	const int index = indexOf(id);
	if (index < 0) { return; }
	pending.removeAt(index);
	m_queue.removeAll(id);
	if (id == m_current)
	{
		// An answer still on its way is for nobody.
		++m_token;
		m_timer.stop();
		m_delivery = Idle;
		m_current.clear();
	}
	emit q->changed();
	deliverNext();
}

AideChat::AideChat(Aide* aide) :
	QObject(aide),
	d(new Private(this, aide->d.get()))
{
}

AideChat::~AideChat() = default;

QString AideChat::thread() const { return d->thread; }
const QList<AideMessage>& AideChat::messages() const { return d->messages; }
const QList<AidePendingMessage>& AideChat::pending() const { return d->pending; }
const AideChatState& AideChat::state() const { return d->state; }

QString AideChat::send(const QString& text, const QJsonObject& context)
{
	AidePendingMessage entry;
	entry.id = newId();
	entry.text = text;
	entry.context = context;
	entry.at = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
	d->pending.append(entry);
	d->enqueue(entry.id);
	return entry.id;
}

void AideChat::cancel()
{
	Aide::Private* link = d->link;
	link->request(newId(), QStringLiteral("chat.cancel"), {}, [link](const QJsonValue&, const AideError* error) {
		// Whether there was work to stop arrives as `chat.state`, as every change of it does.
		if (error) { link->noteRefusal(*error); }
	});
}

bool AideChat::retry(const QString& id)
{
	const int index = d->indexOf(id);
	if (index < 0 || !d->pending.at(index).error) { return false; }
	AidePendingMessage& entry = d->pending[index];
	// A refused id stays refused; an id whose outcome is unknown must be kept, or the message could arrive twice.
	if (!outcomeUnknown(*entry.error)) { entry.id = newId(); }
	entry.error.reset();
	d->enqueue(entry.id);
	return true;
}

void AideChat::discard(const QString& id)
{
	d->forget(id);
}

} // namespace softmax::aide
