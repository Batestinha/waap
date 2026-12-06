package daemon

import (
	"context"
	"database/sql"
	"errors"
	"strings"
)

// SaveSentEvent keeps the latest details of an event this account sent or edited.
func (s *sqlPollRegistry) SaveSentEvent(ctx context.Context, accountID, chatID, stanzaID string, event []byte) error {
	if strings.TrimSpace(accountID) == "" || strings.TrimSpace(stanzaID) == "" || len(event) == 0 {
		return errors.New("sent event identity is incomplete")
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO wabp_sent_events (account_id, stanza_id, chat_id, event_proto)
		VALUES ($1, $2, $3, $4)
		ON CONFLICT (account_id, stanza_id) DO UPDATE SET
			chat_id = EXCLUDED.chat_id, event_proto = EXCLUDED.event_proto, updated_at = clock_timestamp()`,
		accountID, stanzaID, chatID, event)
	return err
}

// ReadSentEvent returns the latest details of an event this account sent.
func (s *sqlPollRegistry) ReadSentEvent(ctx context.Context, accountID, stanzaID string) ([]byte, bool, error) {
	var event []byte
	err := s.db.QueryRowContext(ctx, `SELECT event_proto FROM wabp_sent_events WHERE account_id = $1 AND stanza_id = $2`,
		accountID, stanzaID).Scan(&event)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, false, nil
	}
	return event, err == nil, err
}
