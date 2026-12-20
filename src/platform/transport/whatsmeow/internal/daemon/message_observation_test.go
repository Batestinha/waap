package daemon

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waWeb"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

func newMessageObservationTestServer() *Server {
	server := NewServer(Config{})
	server.persistInboundEvent = func(rpc.Event) error { return nil }
	return server
}

func TestPrimaryPhoneObservationRequiresLiveOwnPrimaryGroupEnvelope(t *testing.T) {
	event := groupObservationEvent("example", "text", &waE2E.Message{Conversation: proto.String("a joke")})
	event.Info.IsFromMe = true
	own := event.Info.Sender
	own.Device = 42
	aliases := func() []types.JID { return []types.JID{own} }
	check := func(expect bool, origin messageObservationOrigin, decode messageDecodeClass) {
		t.Helper()
		if got := primaryPhoneObservation(event, origin, decode, aliases); got != expect {
			t.Fatalf("primary phone %v; want %v", got, expect)
		}
	}
	check(true, messageObservationLive, messageDecodeComplete)
	check(false, messageObservationHistory, messageDecodeComplete)
	check(false, messageObservationOutbound, messageDecodeComplete)
	check(false, messageObservationLive, messageDecodeIncomplete)
	event.Info.Sender.Device = 42
	check(false, messageObservationLive, messageDecodeComplete)
	event.Info.Sender = types.NewJID("another", types.HiddenUserServer)
	check(false, messageObservationLive, messageDecodeComplete)
	event.Info.Sender = own.ToNonAD()
	event.Info.IsFromMe = false
	check(false, messageObservationLive, messageDecodeComplete)
	event.Info.IsFromMe = true
	event.Info.Chat = own.ToNonAD()
	check(true, messageObservationLive, messageDecodeComplete)
	check(false, messageObservationOutbound, messageDecodeComplete)
	check(false, messageObservationHistory, messageDecodeComplete)
	event.Info.Chat = types.NewJID("other", types.HiddenUserServer)
	check(false, messageObservationLive, messageDecodeComplete)
}

func TestMessageEmissionFallsBackWhenDurableInboxFails(t *testing.T) {
	server := newMessageObservationTestServer()
	subscriberID, events := server.broker.Subscribe()
	defer server.broker.Unsubscribe(subscriberID)
	event := groupObservationEvent("durable-retry", "text", &waE2E.Message{Conversation: proto.String("hello")})
	server.persistInboundEvent = func(rpc.Event) error { return errors.New("store unavailable") }
	server.handleWhatsmeowEvent(event)
	got := receiveBrokerEvent(t, events)
	if got.Type != "message" || got.DeliveryID != "" || got.FallbackDeliveryID == "" || got.NormalizedMessage == nil || got.NormalizedMessage.Body != "hello" {
		t.Fatalf("live fallback = %#v", got)
	}
	if health := server.health(context.Background()); health.IngestionHealthy || health.IngestionFailureCount != 1 || health.LastIngestionFailureAt == "" {
		t.Fatalf("ingestion health after failure = %#v", health)
	}
	server.persistInboundEvent = func(rpc.Event) error { return nil }
	server.handleWhatsmeowEvent(event)
	assertNoBrokerEvent(t, events)
}

func TestSemanticRevisionUsesPostgresSafeHex(t *testing.T) {
	// The old raw SHA-256 for this input contains invalid UTF-8 bytes.
	raw := sha256.Sum256([]byte("hello"))
	if utf8.Valid(raw[:]) {
		t.Fatal("fixture no longer reproduces invalid UTF-8")
	}
	got := stringHash([]byte("hello"))
	if got != "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824" || !utf8.ValidString(got) {
		t.Fatalf("revision = %q", got)
	}
}

func TestSensitiveMessageSkipsDurableInbox(t *testing.T) {
	server := newMessageObservationTestServer()
	writes := 0
	server.persistInboundEvent = func(rpc.Event) error { writes++; return nil }
	subscriberID, events := server.broker.Subscribe()
	defer server.broker.Unsubscribe(subscriberID)
	event := groupObservationEvent("secret-message", "text", &waE2E.Message{Conversation: proto.String("Your verification code is 123456")})
	server.handleWhatsmeowEvent(event)
	if got := receiveBrokerEvent(t, events); got.Type != "message" || got.DeliveryID != "" {
		t.Fatalf("sensitive emission = %#v", got)
	}
	if writes != 0 {
		t.Fatalf("sensitive message made %d durable writes", writes)
	}
}

func TestMessageObservationWaitsForRecoveredQuotedPinContent(t *testing.T) {
	server := newMessageObservationTestServer()
	subscriberID, eventChannel := server.broker.Subscribe()
	defer server.broker.Unsubscribe(subscriberID)

	shell := groupObservationEvent("pin-command-1", "text", &waE2E.Message{
		PlaceholderMessage: &waE2E.PlaceholderMessage{},
	})
	server.handleWhatsmeowEvent(shell)

	assertNoBrokerEvent(t, eventChannel)
	if state := server.messageObservations[sourceMessageEventID(shell, server.normalizeMessage(shell, false))]; state == nil || !state.pending || state.hasBest {
		t.Fatalf("shell observation state = %#v, want pending without decoded content", state)
	}
	if journal := server.messages[shell.Info.Chat.String()]; len(journal) != 0 {
		t.Fatalf("shell journal = %#v, want empty", journal)
	}

	recovered := groupObservationEvent("pin-command-1", "text", &waE2E.Message{
		ExtendedTextMessage: &waE2E.ExtendedTextMessage{
			Text: proto.String("/pin"),
			ContextInfo: &waE2E.ContextInfo{
				StanzaID:    proto.String("message-to-pin"),
				RemoteJID:   proto.String("120363000000000013@g.us"),
				Participant: proto.String("10000000000026@lid"),
				QuotedMessage: &waE2E.Message{
					Conversation: proto.String("important message"),
				},
			},
		},
	})
	server.handleWhatsmeowEvent(recovered)

	got := receiveBrokerEvent(t, eventChannel)
	if got.Type != "message" || got.SourceEventID != "false_120363000000000013@g.us_pin-command-1_100000000000001@lid" {
		t.Fatalf("recovered event identity = %#v", got)
	}
	if got.MessageKind != rpc.MessageKindContent {
		t.Fatalf("MessageKind = %q, want %q", got.MessageKind, rpc.MessageKindContent)
	}
	if got.NormalizedMessage == nil || got.NormalizedMessage.Body != "/pin" || got.NormalizedMessage.ReplyTo == nil {
		t.Fatalf("recovered normalized message = %#v", got.NormalizedMessage)
	}
	if got.NormalizedMessage.ReplyTo.MessageID != "false_120363000000000013@g.us_message-to-pin_10000000000026@lid" {
		t.Fatalf("ReplyTo = %#v", got.NormalizedMessage.ReplyTo)
	}
	journal := server.messages[recovered.Info.Chat.String()]
	if len(journal) != 1 || journal[0].message.Body != "/pin" || journal[0].message.ReplyTo == nil {
		t.Fatalf("recovered journal = %#v", journal)
	}

	server.handleWhatsmeowEvent(recovered)
	server.handleWhatsmeowEvent(shell)
	assertNoBrokerEvent(t, eventChannel)
	journal = server.messages[recovered.Info.Chat.String()]
	if len(journal) != 1 || journal[0].message.Body != "/pin" {
		t.Fatalf("journal after retransmit and stale shell = %#v", journal)
	}
}

func TestMessageObservationWaitsForDecodedTextWhenRawProjectionIsOpaque(t *testing.T) {
	server := newMessageObservationTestServer()
	subscriberID, eventChannel := server.broker.Subscribe()
	defer server.broker.Unsubscribe(subscriberID)

	shell := groupObservationEvent("opaque-pin-command", "text", &waE2E.Message{})
	shell.RawMessage = &waE2E.Message{
		RequestPhoneNumberMessage: &waE2E.RequestPhoneNumberMessage{},
	}
	server.handleWhatsmeowEvent(shell)

	assertNoBrokerEvent(t, eventChannel)
	if state := server.messageObservations[sourceMessageEventID(shell, server.normalizeMessage(shell, false))]; state == nil || !state.pending || state.hasBest {
		t.Fatalf("opaque text shell observation state = %#v, want pending without decoded content", state)
	}
	if journal := server.messages[shell.Info.Chat.String()]; len(journal) != 0 {
		t.Fatalf("opaque text shell journal = %#v, want empty", journal)
	}

	recovered := groupObservationEvent("opaque-pin-command", "text", &waE2E.Message{
		ExtendedTextMessage: &waE2E.ExtendedTextMessage{
			Text: proto.String("/pin"),
			ContextInfo: &waE2E.ContextInfo{
				StanzaID:    proto.String("message-to-pin"),
				RemoteJID:   proto.String("120363000000000013@g.us"),
				Participant: proto.String("10000000000026@lid"),
			},
		},
	})
	server.handleWhatsmeowEvent(recovered)

	got := receiveBrokerEvent(t, eventChannel)
	if got.MessageKind != rpc.MessageKindContent || got.NormalizedMessage == nil {
		t.Fatalf("recovered command event = %#v, want first content emission", got)
	}
	if got.NormalizedMessage.Body != "/pin" || got.NormalizedMessage.ReplyTo == nil {
		t.Fatalf("recovered command projection = %#v", got.NormalizedMessage)
	}
	if got.NormalizedMessage.ReplyTo.MessageID != "false_120363000000000013@g.us_message-to-pin_10000000000026@lid" {
		t.Fatalf("recovered command ReplyTo = %#v", got.NormalizedMessage.ReplyTo)
	}
	journal := server.messages[recovered.Info.Chat.String()]
	if len(journal) != 1 || journal[0].message.Body != "/pin" || journal[0].message.ReplyTo == nil {
		t.Fatalf("recovered command journal = %#v", journal)
	}

	server.handleWhatsmeowEvent(recovered)
	server.handleWhatsmeowEvent(shell)
	assertNoBrokerEvent(t, eventChannel)
	journal = server.messages[recovered.Info.Chat.String()]
	if len(journal) != 1 || journal[0].message.Body != "/pin" || journal[0].message.ReplyTo == nil {
		t.Fatalf("journal after retransmit and stale shell = %#v", journal)
	}
}

func TestMessageEmissionReservationCanBeReleasedAndRetried(t *testing.T) {
	server := newMessageObservationTestServer()
	event := groupObservationEvent("retry-message", "text", &waE2E.Message{Conversation: proto.String("hello")})

	first := server.ingestMessageObservation(event, messageObservationLive)
	if first.action != messageIngestEmit {
		t.Fatalf("first ingest = %#v, want reserved emission", first)
	}
	if duplicate := server.ingestMessageObservation(event, messageObservationLive); duplicate.action != messageIngestIgnore {
		t.Fatalf("concurrent duplicate = %#v, want ignored while reserved", duplicate)
	}

	server.releaseMessageEmission(first)
	retry := server.ingestMessageObservation(event, messageObservationLive)
	if retry.action != messageIngestEmit || retry.revision != first.revision {
		t.Fatalf("retry ingest = %#v, want same revision reserved again", retry)
	}
	server.acknowledgeMessageEmission(retry)
	if duplicate := server.ingestMessageObservation(event, messageObservationLive); duplicate.action != messageIngestIgnore {
		t.Fatalf("acknowledged duplicate = %#v, want ignored", duplicate)
	}
}

func TestMessageEmissionRetriesAfterPollCreationPersistenceFailure(t *testing.T) {
	server := newMessageObservationTestServer()
	registry := &flakyPollRegistry{
		pollRegistry:     newMemoryPollRegistry(),
		registerFailures: 1,
	}
	server.polls = registry
	server.pollAccountID = "351999000101@c.us"
	subscriberID, eventChannel := server.broker.Subscribe()
	defer server.broker.Unsubscribe(subscriberID)
	event := groupObservationEvent("retry-poll", "poll", pollCreationMessage("One", "Two"))

	server.handleWhatsmeowEvent(event)
	assertNoBrokerEvent(t, eventChannel)
	state := server.messageObservations[sourceMessageEventID(event, server.normalizeMessage(event, false))]
	if state == nil || len(state.inflightRevisions) != 0 || state.hasLiveEmission {
		t.Fatalf("state after failed poll persistence = %#v, want released unacknowledged reservation", state)
	}

	server.handleWhatsmeowEvent(event)
	got := receiveBrokerEvent(t, eventChannel)
	if got.Type != "message" || got.MessageKind != rpc.MessageKindContent || got.NormalizedMessage == nil {
		t.Fatalf("retried poll event = %#v", got)
	}
	if registry.registerAttempts != 2 {
		t.Fatalf("poll registration attempts = %d, want 2", registry.registerAttempts)
	}
}

func TestMessageEmissionBacklogsUntilEventSubscriberConnects(t *testing.T) {
	server := newMessageObservationTestServer()
	event := groupObservationEvent("subscriber-gap", "text", &waE2E.Message{Conversation: proto.String("hello")})

	server.handleWhatsmeowEvent(event)
	subscriberID, eventChannel := server.broker.Subscribe()
	defer server.broker.Unsubscribe(subscriberID)

	got := receiveBrokerEvent(t, eventChannel)
	if got.Type != "message" || got.NormalizedMessage == nil || got.NormalizedMessage.Body != "hello" {
		t.Fatalf("backlogged event = %#v", got)
	}
	server.handleWhatsmeowEvent(event)
	assertNoBrokerEvent(t, eventChannel)
}

func TestBrokerBacklogIsBounded(t *testing.T) {
	broker := NewBroker()
	for index := 0; index < brokerBacklogCapacity; index++ {
		if !broker.Publish(rpc.Event{Type: "message", MessageID: fmt.Sprintf("message-%d", index)}) {
			t.Fatalf("backlog rejected event %d before capacity", index)
		}
	}
	if broker.Publish(rpc.Event{Type: "message", MessageID: "overflow"}) {
		t.Fatal("backlog accepted an event beyond capacity")
	}
	if len(broker.backlog) != brokerBacklogCapacity {
		t.Fatalf("backlog length = %d, want %d", len(broker.backlog), brokerBacklogCapacity)
	}
}

func TestMessageObservationRecoversLiveContentAfterHistoryAndPlaceholder(t *testing.T) {
	server := newMessageObservationTestServer()
	recovered := groupObservationEvent("history-placeholder-live", "text", &waE2E.Message{
		ExtendedTextMessage: &waE2E.ExtendedTextMessage{
			Text: proto.String("/pin"),
			ContextInfo: &waE2E.ContextInfo{
				StanzaID:    proto.String("target-from-history"),
				RemoteJID:   proto.String("120363000000000013@g.us"),
				Participant: proto.String("10000000000026@lid"),
			},
		},
	})
	if history := server.ingestMessageObservation(recovered, messageObservationHistory); history.action != messageIngestStoreOnly {
		t.Fatalf("history ingest = %#v, want store only", history)
	}

	placeholder := groupObservationEvent("history-placeholder-live", "text", &waE2E.Message{
		PlaceholderMessage: &waE2E.PlaceholderMessage{},
	})
	if shell := server.ingestMessageObservation(placeholder, messageObservationLive); shell.action != messageIngestAwaitEnrichment {
		t.Fatalf("live placeholder after history = %#v, want enrichment wait", shell)
	}

	live := server.ingestMessageObservation(recovered, messageObservationLive)
	if live.action != messageIngestEmit || live.messageKind != rpc.MessageKindContent || live.message.IsHistoryMessage {
		t.Fatalf("recovered live ingest = %#v, want first live content", live)
	}
	server.acknowledgeMessageEmission(live)
}

func TestMessageObservationAllowsABAContentRevisions(t *testing.T) {
	server := newMessageObservationTestServer()
	subscriberID, eventChannel := server.broker.Subscribe()
	defer server.broker.Unsubscribe(subscriberID)

	for index, body := range []string{"A", "B", "A"} {
		event := groupObservationEvent("aba-message", "text", &waE2E.Message{Conversation: proto.String(body)})
		server.handleWhatsmeowEvent(event)
		got := receiveBrokerEvent(t, eventChannel)
		if got.NormalizedMessage == nil || got.NormalizedMessage.Body != body {
			t.Fatalf("revision %d event = %#v, want body %q", index, got, body)
		}
		wantKind := rpc.MessageKindUpdate
		if index == 0 {
			wantKind = rpc.MessageKindContent
		}
		if got.MessageKind != wantKind {
			t.Fatalf("revision %d kind = %q, want %q", index, got.MessageKind, wantKind)
		}
	}
}

func TestMessageObservationJournalSuppressesAcknowledgedDuplicateAfterStateEviction(t *testing.T) {
	server := newMessageObservationTestServer()
	event := groupObservationEvent("journal-dedupe", "text", &waE2E.Message{Conversation: proto.String("hello")})
	first := server.ingestMessageObservation(event, messageObservationLive)
	if first.action != messageIngestEmit {
		t.Fatalf("first ingest = %#v, want emit", first)
	}
	server.acknowledgeMessageEmission(first)
	delete(server.messageObservations, first.sourceEventID)

	if duplicate := server.ingestMessageObservation(event, messageObservationLive); duplicate.action != messageIngestIgnore {
		t.Fatalf("duplicate after state eviction = %#v, want journal-level suppression", duplicate)
	}

	enriched := groupObservationEvent("journal-dedupe", "text", &waE2E.Message{
		ExtendedTextMessage: &waE2E.ExtendedTextMessage{
			Text: proto.String("hello"),
			ContextInfo: &waE2E.ContextInfo{
				StanzaID:    proto.String("quoted-after-eviction"),
				RemoteJID:   proto.String("120363000000000013@g.us"),
				Participant: proto.String("10000000000026@lid"),
			},
		},
	})
	update := server.ingestMessageObservation(enriched, messageObservationLive)
	if update.action != messageIngestEmit || update.messageKind != rpc.MessageKindUpdate {
		t.Fatalf("enrichment after state eviction = %#v, want update emission", update)
	}
	server.acknowledgeMessageEmission(update)
}

func TestMessageObservationPreservesEverEmittedAcrossHistoryAndStateEviction(t *testing.T) {
	server := newMessageObservationTestServer()
	initial := groupObservationEvent("history-eviction", "text", &waE2E.Message{Conversation: proto.String("hello")})
	first := server.ingestMessageObservation(initial, messageObservationLive)
	if first.action != messageIngestEmit {
		t.Fatalf("first ingest = %#v, want emit", first)
	}
	server.acknowledgeMessageEmission(first)

	enriched := groupObservationEvent("history-eviction", "text", &waE2E.Message{
		ExtendedTextMessage: &waE2E.ExtendedTextMessage{
			Text: proto.String("hello"),
			ContextInfo: &waE2E.ContextInfo{
				StanzaID:    proto.String("history-quote"),
				RemoteJID:   proto.String("120363000000000013@g.us"),
				Participant: proto.String("10000000000026@lid"),
			},
		},
	})
	if history := server.ingestMessageObservation(enriched, messageObservationHistory); history.action != messageIngestStoreOnly {
		t.Fatalf("history enrichment = %#v, want store only", history)
	}
	delete(server.messageObservations, first.sourceEventID)

	live := server.ingestMessageObservation(enriched, messageObservationLive)
	if live.action != messageIngestEmit || live.messageKind != rpc.MessageKindUpdate {
		t.Fatalf("delayed live enrichment = %#v, want update", live)
	}
	server.acknowledgeMessageEmission(live)
}

func TestMessageProjectionFindsPlaceholderAcrossRootsAndWrappers(t *testing.T) {
	server := newMessageObservationTestServer()
	placeholder := func() *waE2E.Message {
		return &waE2E.Message{PlaceholderMessage: &waE2E.PlaceholderMessage{}}
	}
	tests := []struct {
		name  string
		apply func(*events.Message)
	}{
		{
			name: "decoded message",
			apply: func(event *events.Message) {
				event.Message = placeholder()
			},
		},
		{
			name: "raw message",
			apply: func(event *events.Message) {
				event.RawMessage = placeholder()
			},
		},
		{
			name: "wrapped message",
			apply: func(event *events.Message) {
				event.Message = &waE2E.Message{
					EphemeralMessage: &waE2E.FutureProofMessage{Message: placeholder()},
				}
			},
		},
		{
			name: "source web message",
			apply: func(event *events.Message) {
				event.SourceWebMsg = &waWeb.WebMessageInfo{Message: placeholder()}
			},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			event := groupObservationEvent("placeholder-"+test.name, "unknown", &waE2E.Message{})
			test.apply(event)
			if firstPlaceholderMessage(event) == nil {
				t.Fatal("placeholder was not found")
			}
			if got := server.projectMessageObservation(event, false).decodeClass; got != messageDecodeIncomplete {
				t.Fatalf("decode class = %v, want incomplete", got)
			}
		})
	}
}

func TestMessageObservationEmitsEnrichmentAsUpdate(t *testing.T) {
	server := newMessageObservationTestServer()
	subscriberID, eventChannel := server.broker.Subscribe()
	defer server.broker.Unsubscribe(subscriberID)

	initial := groupObservationEvent("message-1", "text", &waE2E.Message{Conversation: proto.String("hello")})
	server.handleWhatsmeowEvent(initial)
	if got := receiveBrokerEvent(t, eventChannel); got.MessageKind != rpc.MessageKindContent {
		t.Fatalf("initial MessageKind = %q", got.MessageKind)
	}

	enriched := groupObservationEvent("message-1", "text", &waE2E.Message{
		ExtendedTextMessage: &waE2E.ExtendedTextMessage{
			Text: proto.String("hello"),
			ContextInfo: &waE2E.ContextInfo{
				StanzaID:    proto.String("quoted-1"),
				RemoteJID:   proto.String("120363000000000013@g.us"),
				Participant: proto.String("10000000000026@lid"),
			},
		},
	})
	server.handleWhatsmeowEvent(enriched)
	if got := receiveBrokerEvent(t, eventChannel); got.MessageKind != rpc.MessageKindUpdate || got.NormalizedMessage.ReplyTo == nil {
		t.Fatalf("enrichment event = %#v", got)
	}

	server.handleWhatsmeowEvent(initial)
	assertNoBrokerEvent(t, eventChannel)
	journal := server.messages[initial.Info.Chat.String()]
	if len(journal) != 1 || journal[0].message.ReplyTo == nil {
		t.Fatalf("journal degraded after stale retransmit: %#v", journal)
	}
}

func TestMessageObservationEmitsReadableSenderNameEnrichmentAsUpdate(t *testing.T) {
	server := newMessageObservationTestServer()
	subscriberID, eventChannel := server.broker.Subscribe()
	defer server.broker.Unsubscribe(subscriberID)

	initial := groupObservationEvent("sender-name", "text", &waE2E.Message{Conversation: proto.String("hello")})
	server.handleWhatsmeowEvent(initial)
	_ = receiveBrokerEvent(t, eventChannel)

	enriched := groupObservationEvent("sender-name", "text", &waE2E.Message{Conversation: proto.String("hello")})
	enriched.Info.PushName = "Alice"
	server.handleWhatsmeowEvent(enriched)
	got := receiveBrokerEvent(t, eventChannel)
	if got.MessageKind != rpc.MessageKindUpdate || got.NormalizedMessage == nil || got.NormalizedMessage.SenderDisplayName != "Alice" {
		t.Fatalf("sender-name enrichment event = %#v", got)
	}
}

func TestMessageObservationUsesRecursiveProtocolAndAuthoritativeEditOrdering(t *testing.T) {
	server := newMessageObservationTestServer()
	subscriberID, eventChannel := server.broker.Subscribe()
	defer server.broker.Unsubscribe(subscriberID)

	original := privateObservationEvent("original-1", &waE2E.Message{Conversation: proto.String("before")}, time.Date(2026, 7, 31, 10, 0, 0, 0, time.UTC))
	server.handleWhatsmeowEvent(original)
	_ = receiveBrokerEvent(t, eventChannel)

	newerTimestamp := time.Date(2026, 7, 31, 10, 2, 0, 0, time.UTC)
	newer := privateObservationEvent(
		"edit-newer",
		&waE2E.Message{Conversation: proto.String("x")},
		time.Date(2026, 7, 31, 9, 0, 0, 0, time.UTC),
	)
	newerProtocol := &waE2E.ProtocolMessage{
		Type:        waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
		TimestampMS: proto.Int64(newerTimestamp.UnixMilli()),
		Key: &waCommon.MessageKey{
			RemoteJID: proto.String("alice@s.whatsapp.net"),
			ID:        proto.String("original-1"),
		},
		EditedMessage: &waE2E.Message{Conversation: proto.String("x")},
	}
	newer.RawMessage = &waE2E.Message{
		EditedMessage: &waE2E.FutureProofMessage{
			Message: &waE2E.Message{ProtocolMessage: newerProtocol},
		},
	}
	newer.SourceWebMsg = &waWeb.WebMessageInfo{Message: newer.RawMessage}

	server.handleWhatsmeowEvent(newer)
	got := receiveBrokerEvent(t, eventChannel)
	if got.MessageKind != rpc.MessageKindUpdate || got.SourceEventID != "false_alice@s.whatsapp.net_edit-newer" {
		t.Fatalf("edit event = %#v", got)
	}
	if got.NormalizedMessage == nil || got.NormalizedMessage.ID != "false_alice@s.whatsapp.net_original-1" || got.NormalizedMessage.Body != "x" {
		t.Fatalf("edit projection = %#v", got.NormalizedMessage)
	}
	if got.NormalizedMessage.Archive == nil || got.NormalizedMessage.Archive.Mutation == nil ||
		got.NormalizedMessage.Archive.Mutation.Kind != "edit" ||
		got.NormalizedMessage.Archive.Mutation.OccurredAt != newerTimestamp.Format(time.RFC3339Nano) {
		t.Fatalf("edit archive mutation = %#v", got.NormalizedMessage.Archive)
	}

	server.handleWhatsmeowEvent(newer)
	assertNoBrokerEvent(t, eventChannel)

	olderTimestamp := newerTimestamp.Add(-time.Minute)
	older := privateObservationEvent("edit-older", &waE2E.Message{
		ProtocolMessage: &waE2E.ProtocolMessage{
			Type:        waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
			TimestampMS: proto.Int64(olderTimestamp.UnixMilli()),
			Key: &waCommon.MessageKey{
				RemoteJID: proto.String("alice@s.whatsapp.net"),
				ID:        proto.String("original-1"),
			},
			EditedMessage: &waE2E.Message{
				ExtendedTextMessage: &waE2E.ExtendedTextMessage{
					Text: proto.String("older but richer"),
					ContextInfo: &waE2E.ContextInfo{
						StanzaID:  proto.String("quoted-message"),
						RemoteJID: proto.String("alice@s.whatsapp.net"),
					},
				},
			},
		},
	}, time.Date(2026, 7, 31, 11, 0, 0, 0, time.UTC))
	server.handleWhatsmeowEvent(older)
	assertNoBrokerEvent(t, eventChannel)

	history := privateObservationEvent("original-1", &waE2E.Message{Conversation: proto.String("before")}, original.Info.Timestamp)
	if result := server.ingestMessageObservation(history, messageObservationHistory); result.stored {
		t.Fatalf("older history result = %#v, want stale observation ignored", result)
	}
	journal := server.messages[original.Info.Chat.String()]
	if len(journal) != 1 || journal[0].message.Body != "x" || journal[0].mutation != messageMutationEdit || !journal[0].mutationAt.Equal(newerTimestamp) {
		t.Fatalf("journal after older history = %#v", journal)
	}
}

func TestMessageObservationHistoryDoesNotConsumeLiveEmission(t *testing.T) {
	server := newMessageObservationTestServer()
	event := groupObservationEvent("history-live-1", "text", &waE2E.Message{Conversation: proto.String("hello")})

	history := server.ingestMessageObservation(event, messageObservationHistory)
	if history.action != messageIngestStoreOnly || !history.stored || !history.message.IsHistoryMessage {
		t.Fatalf("history ingest = %#v", history)
	}
	live := server.ingestMessageObservation(event, messageObservationLive)
	if live.action != messageIngestEmit || live.messageKind != rpc.MessageKindContent || live.message.IsHistoryMessage {
		t.Fatalf("live ingest after history = %#v", live)
	}
	if duplicateHistory := server.ingestMessageObservation(event, messageObservationHistory); duplicateHistory.stored {
		t.Fatalf("duplicate history ingest = %#v, want exact duplicate ignored", duplicateHistory)
	}
}

func TestMessageObservationHistoryArchiveReadbackRetainsMetadata(t *testing.T) {
	server := newMessageObservationTestServer()
	event := groupObservationEvent("history-bundle-1", "media", &waE2E.Message{
		MessageHistoryBundle: &waE2E.MessageHistoryBundle{
			Mimetype: proto.String("application/octet-stream"),
		},
	})

	server.storeParsedHistoryMessages([]*events.Message{event})

	messages, err := server.chatMessages(event.Info.Chat.String(), 10, false, false)
	if err != nil {
		t.Fatalf("read archive history: %v", err)
	}
	if len(messages) != 1 {
		t.Fatalf("archive history = %#v, want one message", messages)
	}
	message := messages[0]
	if !message.IsHistoryMessage || message.Archive == nil {
		t.Fatalf("archive history message = %#v, want history metadata", message)
	}
	if message.Archive.Disposition != "technical_hidden" ||
		message.Archive.Reason != "technical_message_type:message_history_bundle" ||
		message.Archive.ProviderID != "whatsmeow" ||
		message.Archive.ObservationKind != rpc.MessageKindSystem {
		t.Fatalf("archive history metadata = %#v", message.Archive)
	}
}

func TestMessageObservationOutboundDoesNotConsumeLiveEmission(t *testing.T) {
	server := newMessageObservationTestServer()
	event := groupObservationEvent("outbound-live-1", "text", &waE2E.Message{Conversation: proto.String("sent text")})
	event.Info.IsFromMe = true
	event.Info.Sender = types.NewJID("351999000101", types.DefaultUserServer)

	outbound := server.ingestMessageObservation(event, messageObservationOutbound)
	if outbound.action != messageIngestStoreOnly || !outbound.stored {
		t.Fatalf("outbound ingest = %#v", outbound)
	}
	live := server.ingestMessageObservation(event, messageObservationLive)
	if live.action != messageIngestEmit || live.messageKind != rpc.MessageKindContent {
		t.Fatalf("live echo after outbound = %#v", live)
	}
}

func TestMessageObservationNormalizesPinActionsAsFriendlySemanticSystemMessages(t *testing.T) {
	tests := []struct {
		name     string
		action   waE2E.PinInChatMessage_Type
		wantBody string
	}{
		{name: "pin", action: waE2E.PinInChatMessage_PIN_FOR_ALL, wantBody: "Pinned a message"},
		{name: "unpin", action: waE2E.PinInChatMessage_UNPIN_FOR_ALL, wantBody: "Unpinned a message"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			server := newMessageObservationTestServer()
			event := groupObservationEvent(test.name+"-event-1", "protocol", &waE2E.Message{
				PinInChatMessage: &waE2E.PinInChatMessage{
					Key: &waCommon.MessageKey{
						RemoteJID:   proto.String("120363000000000013@g.us"),
						Participant: proto.String("10000000000026@lid"),
						ID:          proto.String("message-to-pin"),
					},
					Type:              test.action.Enum(),
					SenderTimestampMS: proto.Int64(1_754_000_000_000),
				},
				MessageContextInfo: &waE2E.MessageContextInfo{MessageAddOnDurationInSecs: proto.Uint32(86400)},
			})

			projection := server.projectMessageObservation(event, false)
			if projection.decodeClass != messageDecodeComplete || projection.messageKind != rpc.MessageKindSystem {
				t.Fatalf("pin action projection = %#v", projection)
			}
			if projection.message.Type != "pin_in_chat" || projection.message.Body != test.wantBody || projection.message.ReplyTo == nil {
				t.Fatalf("pin action normalized message = %#v", projection.message)
			}
			if projection.message.Payload != nil {
				t.Fatalf("pin action payload = %#v, want no generic protocol payload", projection.message.Payload)
			}
			if projection.message.Archive == nil || projection.message.Archive.Disposition != "semantic_system" {
				t.Fatalf("pin action archive metadata = %#v", projection.message.Archive)
			}
			wantExpiry := ""
			if test.action == waE2E.PinInChatMessage_PIN_FOR_ALL {
				wantExpiry = stateTime(event.Info.Timestamp.Add(24 * time.Hour))
			}
			if got := projection.message.Archive.PinExpiresAt; got != wantExpiry {
				t.Fatalf("pin expires at %q, want %q", got, wantExpiry)
			}

			if result := server.ingestMessageObservation(event, messageObservationLive); result.action != messageIngestEmit || result.messageKind != rpc.MessageKindSystem {
				t.Fatalf("pin action ingest = %#v", result)
			}
		})
	}
}

func TestKeepNoticesArchiveTheTargetAndAction(t *testing.T) {
	s := newMessageObservationTestServer()
	for kind, want := range map[waE2E.KeepType]string{
		waE2E.KeepType_KEEP_FOR_ALL:      "keep_in_chat",
		waE2E.KeepType_UNDO_KEEP_FOR_ALL: "unkeep_in_chat",
	} {
		event := groupObservationEvent(want, "protocol", &waE2E.Message{
			KeepInChatMessage: &waE2E.KeepInChatMessage{
				Key: &waCommon.MessageKey{
					RemoteJID:   proto.String("120363000000000013@g.us"),
					Participant: proto.String("10000000000026@lid"),
					ID:          proto.String("original"),
				},
				KeepType: kind.Enum(),
			},
		})
		got := s.projectMessageObservation(event, false)
		if got.decodeClass != messageDecodeComplete || got.messageKind != rpc.MessageKindSystem ||
			got.message.Type != want || got.message.ReplyTo == nil || !strings.Contains(got.message.ReplyTo.MessageID, "_original") {
			t.Fatalf("keep notice projection = %#v", got)
		}
	}
}

func TestMessageObservationMarksAlbumEnvelopeHiddenWithoutChangingRoutingKind(t *testing.T) {
	server := newMessageObservationTestServer()
	event := groupObservationEvent("album-envelope-1", "media", &waE2E.Message{
		AlbumMessage: &waE2E.AlbumMessage{
			ExpectedImageCount: proto.Uint32(2),
			ExpectedVideoCount: proto.Uint32(1),
		},
	})

	projection := server.projectMessageObservation(event, false)
	if projection.decodeClass != messageDecodeComplete || projection.messageKind != rpc.MessageKindContent {
		t.Fatalf("album projection = %#v, want operational content", projection)
	}
	if projection.message.Type != "album" || projection.message.Archive == nil {
		t.Fatalf("album normalized message = %#v", projection.message)
	}
	if projection.message.Archive.Disposition != "technical_hidden" ||
		projection.message.Archive.Reason != "album_envelope" ||
		projection.message.Archive.ObservationKind != rpc.MessageKindContent {
		t.Fatalf("album archive metadata = %#v", projection.message.Archive)
	}
	result := server.ingestMessageObservation(event, messageObservationLive)
	if result.action != messageIngestEmit || result.messageKind != rpc.MessageKindContent {
		t.Fatalf("album ingest = %#v, want operational content emission", result)
	}
}

func TestMessageObservationMarksOpaqueUnknownAsSafeUnsupportedDiagnostic(t *testing.T) {
	server := newMessageObservationTestServer()
	event := groupObservationEvent("opaque-request-phone-1", "unknown", &waE2E.Message{
		MessageContextInfo:        &waE2E.MessageContextInfo{},
		RequestPhoneNumberMessage: &waE2E.RequestPhoneNumberMessage{},
	})

	projection := server.projectMessageObservation(event, false)
	if projection.decodeClass != messageDecodeComplete || projection.messageKind != rpc.MessageKindContent {
		t.Fatalf("opaque projection = %#v, want operational content", projection)
	}
	metadata := projection.message.Archive
	if metadata == nil || metadata.Disposition != "unsupported_diagnostic" || metadata.Reason != "unsupported_provider_object" {
		t.Fatalf("opaque archive metadata = %#v", metadata)
	}
	if metadata.ProviderID != "whatsmeow" || metadata.ObservationKind != rpc.MessageKindContent {
		t.Fatalf("opaque archive provenance = %#v", metadata)
	}
	if len(metadata.DetectedObjectTypes) != 1 || metadata.DetectedObjectTypes[0] != "requestPhoneNumberMessage" {
		t.Fatalf("detected object types = %#v, want field name only", metadata.DetectedObjectTypes)
	}
	if projection.message.Body != "" || projection.message.Payload != nil || projection.message.HasMedia {
		t.Fatalf("opaque normalized content leaked into diagnostic: %#v", projection.message)
	}
}

func TestMessageObservationMarksTranslatedRevokeAsSemanticSystem(t *testing.T) {
	server := newMessageObservationTestServer()
	event := privateObservationEvent("revoke-event-1", &waE2E.Message{
		ProtocolMessage: &waE2E.ProtocolMessage{
			Type: waE2E.ProtocolMessage_REVOKE.Enum(),
			Key: &waCommon.MessageKey{
				RemoteJID: proto.String("alice@s.whatsapp.net"),
				ID:        proto.String("message-to-delete"),
			},
		},
	}, time.Date(2026, 8, 9, 12, 0, 0, 0, time.UTC))

	projection := server.projectMessageObservation(event, false)
	if projection.decodeClass != messageDecodeComplete || projection.messageKind != rpc.MessageKindSystem {
		t.Fatalf("revoke projection = %#v", projection)
	}
	if projection.message.Type != "message_deleted" || projection.message.Body != "Message deleted" || projection.message.ReplyTo == nil {
		t.Fatalf("translated revoke = %#v", projection.message)
	}
	if projection.message.Archive == nil ||
		projection.message.Archive.Disposition != "semantic_system" ||
		projection.message.Archive.ObservationKind != rpc.MessageKindSystem {
		t.Fatalf("revoke archive metadata = %#v", projection.message.Archive)
	}
}

func TestMessageObservationEmitsDeclaredTypeOnlySystemMessage(t *testing.T) {
	server := newMessageObservationTestServer()
	event := groupObservationEvent("e2e-system", "e2e_notification", &waE2E.Message{})
	projection := server.projectMessageObservation(event, false)

	if projection.decodeClass != messageDecodeComplete || projection.messageKind != rpc.MessageKindSystem || projection.mutation != messageMutationSystem {
		t.Fatalf("system projection = %#v", projection)
	}
	result := server.ingestMessageObservation(event, messageObservationLive)
	if result.action != messageIngestEmit || result.messageKind != rpc.MessageKindSystem {
		t.Fatalf("system ingest = %#v", result)
	}
	server.acknowledgeMessageEmission(result)
}

func TestMessageKeyTargetResolutionIsActorRelative(t *testing.T) {
	groupID := "120363000000000013@g.us"
	botWid := "351999000101@s.whatsapp.net"
	botAliases := []string{botWid, "100000000000021@lid"}
	aliceWid := "100000000000001@lid"

	tests := []struct {
		name           string
		eventFromMe    bool
		actorWid       string
		keyFromMe      bool
		participantWid string
		wantFromMe     bool
		wantSenderWid  string
	}{
		{
			name:          "incoming actor targets own message",
			actorWid:      aliceWid,
			keyFromMe:     true,
			wantFromMe:    false,
			wantSenderWid: aliceWid,
		},
		{
			name:           "incoming actor targets bot message",
			actorWid:       aliceWid,
			participantWid: "100000000000021@lid",
			wantFromMe:     true,
			wantSenderWid:  "100000000000021@lid",
		},
		{
			name:          "bot actor targets own message",
			eventFromMe:   true,
			actorWid:      botWid,
			keyFromMe:     true,
			wantFromMe:    true,
			wantSenderWid: botWid,
		},
		{
			name:           "bot actor targets incoming message",
			eventFromMe:    true,
			actorWid:       botWid,
			participantWid: aliceWid,
			wantFromMe:     false,
			wantSenderWid:  aliceWid,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			event := groupObservationEvent("pin-action", "protocol", &waE2E.Message{})
			event.Info.IsFromMe = test.eventFromMe
			event.Info.Sender, _ = parseJID(test.actorWid)
			key := &waCommon.MessageKey{
				RemoteJID: proto.String(groupID),
				ID:        proto.String("target-message"),
				FromMe:    proto.Bool(test.keyFromMe),
			}
			if test.participantWid != "" {
				key.Participant = proto.String(test.participantWid)
			}

			resolved := resolveMessageKeyTargetID(event, key, groupID, botWid, botAliases)
			parsed, err := parseSerializedMessageID(resolved)
			if err != nil {
				t.Fatalf("parse target id %q: %v", resolved, err)
			}
			if parsed.fromMe != test.wantFromMe || parsed.sender.String() != test.wantSenderWid {
				t.Fatalf("resolved target = %#v, want fromMe=%v sender=%q", parsed, test.wantFromMe, test.wantSenderWid)
			}
		})
	}
}

func TestMessageKeyTargetResolutionPrefersJournalCanonicalIdentity(t *testing.T) {
	server := newMessageObservationTestServer()
	groupID := "120363000000000013@g.us"
	canonicalID := "true_120363000000000013@g.us_target-message_100000000000021@lid"
	server.messages[groupID] = []journalMessage{{
		message: rpc.NormalizedMessage{ID: canonicalID, ChatID: groupID},
		info: types.MessageInfo{
			ID: types.MessageID("target-message"),
		},
	}}
	event := groupObservationEvent("pin-action", "protocol", &waE2E.Message{})
	key := &waCommon.MessageKey{
		RemoteJID: proto.String(groupID),
		ID:        proto.String("target-message"),
		FromMe:    proto.Bool(true),
	}

	if got := server.resolveMessageKeyTargetID(event, key, groupID); got != canonicalID {
		t.Fatalf("journal target = %q, want %q", got, canonicalID)
	}
}

func TestMessageProjectionUsesStructureInsteadOfLegacyBodySentinels(t *testing.T) {
	server := newMessageObservationTestServer()
	for _, body := range []string{"[media]", "[protocol]", "[sticker]", "[text]", "[unknown]"} {
		event := groupObservationEvent("literal-"+body, "text", &waE2E.Message{Conversation: proto.String(body)})
		if got := server.projectMessageObservation(event, false).decodeClass; got != messageDecodeComplete {
			t.Fatalf("literal body %q decode class = %v, want complete", body, got)
		}
	}
	empty := groupObservationEvent("empty-text", "text", &waE2E.Message{Conversation: proto.String("")})
	if got := server.projectMessageObservation(empty, false).decodeClass; got != messageDecodeIncomplete {
		t.Fatalf("empty text decode class = %v, want incomplete", got)
	}
	contextOnly := groupObservationEvent("context-only", "text", &waE2E.Message{
		ExtendedTextMessage: &waE2E.ExtendedTextMessage{
			ContextInfo: &waE2E.ContextInfo{StanzaID: proto.String("quoted-1")},
		},
	})
	if got := server.projectMessageObservation(contextOnly, false).decodeClass; got != messageDecodeIncomplete {
		t.Fatalf("context-only text decode class = %v, want incomplete", got)
	}
	media := groupObservationEvent("image-1", "media", &waE2E.Message{ImageMessage: &waE2E.ImageMessage{}})
	if got := server.projectMessageObservation(media, false).decodeClass; got != messageDecodeComplete {
		t.Fatalf("bodyless image decode class = %v, want complete", got)
	}
	opaque := groupObservationEvent("opaque-1", "unknown", &waE2E.Message{RequestPhoneNumberMessage: &waE2E.RequestPhoneNumberMessage{}})
	if got := server.projectMessageObservation(opaque, false).decodeClass; got != messageDecodeComplete {
		t.Fatalf("opaque populated payload decode class = %v, want complete", got)
	}
	emptyProtocol := groupObservationEvent("empty-protocol", "protocol", &waE2E.Message{
		ProtocolMessage: &waE2E.ProtocolMessage{},
	})
	if got := server.projectMessageObservation(emptyProtocol, false).decodeClass; got != messageDecodeIgnorable {
		t.Fatalf("empty protocol decode class = %v, want ignorable", got)
	}
}

func TestMessageObservationStateIsBoundedByAgeAndCapacity(t *testing.T) {
	server := newMessageObservationTestServer()
	now := time.Date(2026, 7, 31, 12, 0, 0, 0, time.UTC)
	for index := 0; index < maxMessageObservationStates; index++ {
		server.messageObservations[fmt.Sprintf("event-%d", index)] = &messageObservationState{
			lastSeenAt:        now.Add(-time.Duration(index) * time.Second),
			inflightRevisions: map[string]struct{}{},
		}
	}
	server.messageObservations["event-expired"] = &messageObservationState{
		lastSeenAt:        now.Add(-messageObservationRetention - time.Second),
		inflightRevisions: map[string]struct{}{},
	}
	server.messageObservations["event-reserved"] = &messageObservationState{
		lastSeenAt: now.Add(-messageObservationRetention - time.Hour),
		inflightRevisions: map[string]struct{}{
			"reserved-revision": {},
		},
	}

	server.pruneMessageObservationsLocked(now)

	if _, exists := server.messageObservations["event-expired"]; exists {
		t.Fatal("expired observation state was not evicted")
	}
	if _, exists := server.messageObservations["event-reserved"]; !exists {
		t.Fatal("inflight observation state was evicted")
	}
	if len(server.messageObservations) >= maxMessageObservationStates {
		t.Fatalf("observation state count = %d, want below %d before insertion", len(server.messageObservations), maxMessageObservationStates)
	}
}

func TestMessageObservationBackpressuresWhenEveryStateIsInflight(t *testing.T) {
	server := newMessageObservationTestServer()
	for index := 0; index < maxMessageObservationStates; index++ {
		server.messageObservations[fmt.Sprintf("reserved-%d", index)] = &messageObservationState{
			lastSeenAt: time.Now(),
			inflightRevisions: map[string]struct{}{
				fmt.Sprintf("revision-%d", index): {},
			},
		}
	}

	result := server.ingestMessageObservation(
		groupObservationEvent("capacity-message", "text", &waE2E.Message{Conversation: proto.String("hello")}),
		messageObservationLive,
	)

	if result.action != messageIngestIgnore {
		t.Fatalf("capacity ingest action = %v, want ignore", result.action)
	}
	if len(server.messageObservations) != maxMessageObservationStates {
		t.Fatalf("observation state count = %d, want %d", len(server.messageObservations), maxMessageObservationStates)
	}
}

func groupObservationEvent(id string, infoType string, message *waE2E.Message) *events.Message {
	return &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{
				Chat:    types.NewJID("120363000000000013", types.GroupServer),
				Sender:  types.NewJID("100000000000001", types.HiddenUserServer),
				IsGroup: true,
			},
			ID:        types.MessageID(id),
			Timestamp: time.Date(2026, 7, 31, 10, 37, 40, 0, time.UTC),
			Type:      infoType,
		},
		Message:    message,
		RawMessage: message,
	}
}

func privateObservationEvent(id string, message *waE2E.Message, timestamp time.Time) *events.Message {
	return &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{
				Chat:   types.NewJID("alice", types.DefaultUserServer),
				Sender: types.NewJID("alice", types.DefaultUserServer),
			},
			ID:        types.MessageID(id),
			Timestamp: timestamp,
			Type:      "text",
		},
		Message:    message,
		RawMessage: message,
	}
}

func receiveBrokerEvent(t *testing.T, events <-chan rpc.Event) rpc.Event {
	t.Helper()
	select {
	case event := <-events:
		return event
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for broker event")
		return rpc.Event{}
	}
}

func assertNoBrokerEvent(t *testing.T, events <-chan rpc.Event) {
	t.Helper()
	select {
	case event := <-events:
		t.Fatalf("unexpected broker event: %#v", event)
	default:
	}
}

type flakyPollRegistry struct {
	pollRegistry
	registerFailures int
	registerAttempts int
}

func (r *flakyPollRegistry) RegisterCreation(ctx context.Context, creation pollCreationRecord) error {
	r.registerAttempts++
	if r.registerFailures > 0 {
		r.registerFailures--
		return errors.New("transient poll persistence failure")
	}
	return r.pollRegistry.RegisterCreation(ctx, creation)
}

func TestAlbumObservationRetainsTheProviderAssociation(t *testing.T) {
	photo := &waE2E.Message{ImageMessage: &waE2E.ImageMessage{Caption: proto.String("Album item")}}
	association := &waE2E.MessageAssociation{
		AssociationType:  waE2E.MessageAssociation_MEDIA_ALBUM.Enum(),
		ParentMessageKey: &waCommon.MessageKey{ID: proto.String("album-parent")},
		MessageIndex:     proto.Int32(0),
	}

	for _, own := range []bool{false, true} {
		server := newMessageObservationTestServer()
		event := groupObservationEvent("album-item", "media", photo)
		event.Info.IsFromMe = own
		origin := messageObservationLive
		if own {
			origin = messageObservationAccepted
		}
		first := server.ingestMessageObservation(event, origin)
		if first.action != messageIngestEmit || first.message.AlbumAssociation != nil {
			t.Fatalf("observation without association: %#v", first)
		}
		server.acknowledgeMessageEmission(first)

		// The association can arrive in the raw envelope on a later observation.
		event.RawMessage = &waE2E.Message{MessageContextInfo: &waE2E.MessageContextInfo{MessageAssociation: association}}
		second := server.ingestMessageObservation(event, origin)
		link := second.message.AlbumAssociation
		if second.action != messageIngestEmit || link == nil || link.ParentStanzaID != "album-parent" ||
			link.ItemIndex == nil || *link.ItemIndex != 0 {
			t.Fatalf("observation with association: %#v", second)
		}
		server.acknowledgeMessageEmission(second)

		event.RawMessage = nil
		if third := server.ingestMessageObservation(event, messageObservationLive); third.action == messageIngestEmit {
			t.Fatalf("echo without association should not erase it: %#v", third)
		}
	}

	event := groupObservationEvent("album-item", "media", photo)
	event.RawMessage = &waE2E.Message{MessageContextInfo: &waE2E.MessageContextInfo{MessageAssociation: association}}
	association.ParentMessageKey.RemoteJID = proto.String("different@g.us")
	if link := normalizedAlbumAssociation(event, "image"); link != nil {
		t.Fatalf("association for a different chat: %#v", link)
	}
}
