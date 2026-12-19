package daemon

import (
	"context"
	"fmt"
	"time"

	"github.com/lib/pq"
	"go.mau.fi/whatsmeow/types/events"
)

// Provenance has no message/quote bytes and has no TTL: expired OTPs must stay
// absent from replay and quote-chain reads after account/process restarts.
type sensitiveMessageRegistry interface {
	RegisterSensitiveMessage(context.Context, string, string) error
	ContainsSensitiveMessage(context.Context, string, []string) (bool, error)
}

func (s *sqlPollRegistry) RegisterSensitiveMessage(ctx context.Context, account, id string) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO wabp_sensitive_message_provenance(account_id,provider_message_id) VALUES($1,$2) ON CONFLICT DO NOTHING`, account, id)
	return err
}
func (s *sqlPollRegistry) ContainsSensitiveMessage(ctx context.Context, account string, ids []string) (bool, error) {
	var exists bool
	err := s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM wabp_sensitive_message_provenance WHERE account_id=$1 AND provider_message_id=ANY($2))`, account, pq.Array(ids)).Scan(&exists)
	return exists, err
}
func (s *Server) sensitiveRegistry() (sensitiveMessageRegistry, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sensitiveMessages != nil {
		return s.sensitiveMessages, s.pollAccountID
	}
	registry, _ := s.polls.(sensitiveMessageRegistry)
	return registry, s.pollAccountID
}
func (s *Server) registerSensitiveSend(ctx context.Context, id string) error {
	registry, account := s.sensitiveRegistry()
	if registry == nil || account == "" || id == "" {
		return fmt.Errorf("sensitive provenance unavailable")
	}
	return registry.RegisterSensitiveMessage(ctx, account, id)
}
func (s *Server) sensitiveObservationExcluded(event *events.Message) bool {
	if event == nil {
		return true
	}
	registry, account := s.sensitiveRegistry()
	if registry == nil || account == "" {
		return s.config.StoreDSN != ""
	}
	ids := []string{string(event.Info.ID)}
	// WhatsApp edits/revocations use a new event ID while retaining the original
	// sensitive message ID in their protocol key, including wrapped history.
	if target := firstProtocolMessage(event).GetKey().GetID(); target != "" {
		ids = append(ids, target)
	}
	if target := firstPinInChatMessage(event).GetKey().GetID(); target != "" {
		ids = append(ids, target)
	}
	for _, candidate := range eventMessageCandidates(event) {
		target := reactionMessage(candidate).GetKey().GetID()
		if target == "" {
			target = encryptedReactionMessage(candidate).GetTargetMessageKey().GetID()
		}
		if target != "" {
			ids = append(ids, target)
		}
	}
	if quote := normalizedMessageContextInfo(event).GetStanzaID(); quote != "" {
		ids = append(ids, quote)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	excluded, err := registry.ContainsSensitiveMessage(ctx, account, ids)
	// A database outage must not turn sensitive provider history into ordinary text.
	return excluded || err != nil
}
