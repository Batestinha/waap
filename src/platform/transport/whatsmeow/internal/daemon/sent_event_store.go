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

// sentImageRetention bounds how long a sent image can head a carousel card: WhatsApp's media links expire too.
const sentImageRetention = "30 days"

// SaveSentImage keeps the media reference of an image this account sent, so a carousel can reuse it after a restart.
// Expired rows of the account go in the same call: one image send writes at most these two statements.
func (s *sqlPollRegistry) SaveSentImage(ctx context.Context, accountID, chatID, stanzaID string, image []byte) error {
	if strings.TrimSpace(accountID) == "" || strings.TrimSpace(stanzaID) == "" || len(image) == 0 {
		return errors.New("sent image identity is incomplete")
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO wabp_sent_images (account_id, stanza_id, chat_id, image_proto)
		VALUES ($1, $2, $3, $4) ON CONFLICT (account_id, stanza_id) DO NOTHING`, accountID, stanzaID, chatID, image); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM wabp_sent_images
		WHERE account_id = $1 AND sent_at < clock_timestamp() - interval '`+sentImageRetention+`'`, accountID)
	return err
}

// ReadSentImage returns the media reference of an image this account sent within the retention window.
func (s *sqlPollRegistry) ReadSentImage(ctx context.Context, accountID, stanzaID string) ([]byte, bool, error) {
	var image []byte
	err := s.db.QueryRowContext(ctx, `SELECT image_proto FROM wabp_sent_images
		WHERE account_id = $1 AND stanza_id = $2 AND sent_at >= clock_timestamp() - interval '`+sentImageRetention+`'`,
		accountID, stanzaID).Scan(&image)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, false, nil
	}
	return image, err == nil, err
}
