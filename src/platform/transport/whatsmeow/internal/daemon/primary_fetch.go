package daemon

import (
	"context"
	"fmt"
	"os"
	"sync"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

// The primary device keeps the whole conversation, but this session holds only the messages it received since it
// started, and never its own sends. When an operation needs a message's content (a forward, a carousel card), the
// session asks the primary device for a copy, as WhatsApp's companions do for messages they could not decrypt.
// The copy is kept briefly for that operation only: it is never published as a new message.
const (
	primaryFetchTimeout  = 6 * time.Second
	primaryFetchMax      = 10
	primaryFetchedTTL    = 15 * time.Minute
	primaryFetchedMaxLen = 256
)

type primaryFetchedMessage struct {
	raw *waE2E.Message
	at  time.Time
}

type primaryFetchState struct {
	mu      sync.Mutex
	pending map[string]chan<- string
	fetched map[string]primaryFetchedMessage
	// send delivers the request to the primary device; nil uses the connected client.
	send func(ctx context.Context, message *waE2E.Message) error
}

// primaryFetchRequest asks the primary device to resend the listed messages.
func primaryFetchRequest(targets []parsedSerializedMessageID) *waE2E.Message {
	request := &waE2E.PeerDataOperationRequestMessage{
		PeerDataOperationRequestType: waE2E.PeerDataOperationRequestType_PLACEHOLDER_MESSAGE_RESEND.Enum(),
	}
	for _, target := range targets {
		key := &waCommon.MessageKey{
			RemoteJID: proto.String(target.chat.ToNonAD().String()),
			FromMe:    proto.Bool(target.fromMe),
			ID:        proto.String(target.stanzaID),
		}
		if !target.fromMe && target.chat.Server == types.GroupServer && !target.sender.IsEmpty() {
			key.Participant = proto.String(target.sender.ToNonAD().String())
		}
		request.PlaceholderMessageResendRequest = append(request.PlaceholderMessageResendRequest,
			&waE2E.PeerDataOperationRequestMessage_PlaceholderMessageResendRequest{MessageKey: key})
	}
	return &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
		Type:                            waE2E.ProtocolMessage_PEER_DATA_OPERATION_REQUEST_MESSAGE.Enum(),
		PeerDataOperationRequestMessage: request,
	}}
}

// fetchedMessage is a copy the primary device returned recently.
func (s *Server) fetchedMessage(stanzaID string) *waE2E.Message {
	s.primaryFetch.mu.Lock()
	defer s.primaryFetch.mu.Unlock()
	if kept, found := s.primaryFetch.fetched[stanzaID]; found && time.Since(kept.at) < primaryFetchedTTL {
		return kept.raw
	}
	return nil
}

// heldMessage is the content this session holds for a message: the journal, then a recent copy from the primary.
func (s *Server) heldMessage(target parsedSerializedMessageID) *waE2E.Message {
	if entry, found := s.journalEntry(target); found && entry.raw != nil {
		return entry.raw
	}
	return s.fetchedMessage(target.stanzaID)
}

// fetchFromPrimary asks the primary device once for the messages this session does not hold, and waits a few
// seconds for the copies. It returns how many arrived; callers read them with heldMessage.
func (s *Server) fetchFromPrimary(ctx context.Context, client *whatsmeow.Client, targets []parsedSerializedMessageID) int {
	arrived := make(chan string, primaryFetchMax)
	wanted := make([]parsedSerializedMessageID, 0, len(targets))
	s.primaryFetch.mu.Lock()
	if s.primaryFetch.pending == nil {
		s.primaryFetch.pending = map[string]chan<- string{}
	}
	for _, target := range targets {
		if len(wanted) == primaryFetchMax {
			break
		}
		if _, busy := s.primaryFetch.pending[target.stanzaID]; busy || target.stanzaID == "" {
			continue
		}
		s.primaryFetch.pending[target.stanzaID] = arrived
		wanted = append(wanted, target)
	}
	send := s.primaryFetch.send
	s.primaryFetch.mu.Unlock()
	defer func() {
		s.primaryFetch.mu.Lock()
		for _, target := range wanted {
			delete(s.primaryFetch.pending, target.stanzaID)
		}
		s.primaryFetch.mu.Unlock()
	}()
	if len(wanted) == 0 {
		return 0
	}
	if send == nil {
		if client == nil {
			return 0
		}
		send = func(ctx context.Context, message *waE2E.Message) error {
			_, err := client.SendPeerMessage(ctx, message)
			return err
		}
	}
	if err := send(ctx, primaryFetchRequest(wanted)); err != nil {
		fmt.Fprintf(os.Stderr, "ask the primary device for %d message(s): %v\n", len(wanted), err)
		return 0
	}
	timer := time.NewTimer(primaryFetchTimeout)
	defer timer.Stop()
	got := 0
	for got < len(wanted) {
		select {
		case <-arrived:
			got++
		case <-timer.C:
			return got
		case <-ctx.Done():
			return got
		}
	}
	return got
}

// takePrimaryFetch keeps a copy the primary device returned for a request of this session. It reports false for
// every other message, which then goes through the ordinary observation.
func (s *Server) takePrimaryFetch(event *events.Message) bool {
	if event == nil || event.UnavailableRequestID == "" || event.Message == nil {
		return false
	}
	id := string(event.Info.ID)
	s.primaryFetch.mu.Lock()
	defer s.primaryFetch.mu.Unlock()
	arrived, pending := s.primaryFetch.pending[id]
	if !pending {
		return false
	}
	delete(s.primaryFetch.pending, id)
	now := time.Now()
	if s.primaryFetch.fetched == nil {
		s.primaryFetch.fetched = map[string]primaryFetchedMessage{}
	}
	for key, kept := range s.primaryFetch.fetched {
		if now.Sub(kept.at) >= primaryFetchedTTL || len(s.primaryFetch.fetched) >= primaryFetchedMaxLen {
			delete(s.primaryFetch.fetched, key)
		}
	}
	s.primaryFetch.fetched[id] = primaryFetchedMessage{raw: event.Message, at: now}
	select {
	case arrived <- id:
	default:
	}
	return true
}
