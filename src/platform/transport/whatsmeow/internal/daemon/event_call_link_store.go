package daemon

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

var errEventCallLinkUnresolved = errors.New("A previous attempt to create the event call link is unresolved.")

type eventCallLinkKey struct {
	accountID string
	stanzaID  string
}

type eventCallLinkStore interface {
	claimEventCallLink(context.Context, eventCallLinkKey, string, int64) (bool, error)
	readEventCallLink(context.Context, eventCallLinkKey, string, int64) (string, error)
	saveEventCallLink(context.Context, eventCallLinkKey, string) error
}

func (s *Server) createEventCallLinkOnce(ctx context.Context, key eventCallLinkKey, media string, start int64, create func(context.Context) (string, error)) (string, error) {
	registry, accountID, err := s.pollRegistryAndAccount()
	if err != nil {
		return "", err
	}
	store, ok := registry.(eventCallLinkStore)
	if !ok {
		return "", errors.New("The durable event call link store is unavailable.")
	}
	key.accountID = accountID
	return resolveEventCallLink(ctx, store, key, media, start, create)
}

func resolveEventCallLink(ctx context.Context, store eventCallLinkStore, key eventCallLinkKey, media string, start int64, create func(context.Context) (string, error)) (string, error) {
	claimed, err := store.claimEventCallLink(ctx, key, media, start)
	if err != nil {
		return "", err
	}
	if !claimed {
		return store.readEventCallLink(ctx, key, media, start)
	}

	// Once claimed, an interrupted request stays unresolved. WhatsApp has no request key for link creation.
	// Keep the first attempt alive briefly so a disconnected RPC caller can still retry with the saved link.
	attempt, cancel := context.WithTimeout(context.WithoutCancel(ctx), 35*time.Second)
	defer cancel()
	link, err := create(attempt)
	if err != nil {
		return "", err
	}
	save, cancelSave := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancelSave()
	if err := store.saveEventCallLink(save, key, link); err != nil {
		return "", err
	}
	return link, nil
}

func (s *sqlPollRegistry) claimEventCallLink(ctx context.Context, key eventCallLinkKey, media string, start int64) (bool, error) {
	result, err := s.db.ExecContext(ctx, `INSERT INTO wabp_event_call_links (account_id, stanza_id, media, start_time)
		VALUES ($1, $2, $3, $4) ON CONFLICT (account_id, stanza_id) DO NOTHING`, key.accountID, key.stanzaID, media, start)
	if err != nil {
		return false, err
	}
	count, err := result.RowsAffected()
	return count == 1, err
}

func (s *sqlPollRegistry) readEventCallLink(ctx context.Context, key eventCallLinkKey, media string, start int64) (string, error) {
	var savedMedia string
	var savedStart int64
	var link sql.NullString
	err := s.db.QueryRowContext(ctx, `SELECT media, start_time, link FROM wabp_event_call_links WHERE account_id = $1 AND stanza_id = $2`,
		key.accountID, key.stanzaID).Scan(&savedMedia, &savedStart, &link)
	if err != nil {
		return "", err
	}
	if savedMedia != media || savedStart != start {
		return "", invalidEvent("this event request already has different call details")
	}
	if !link.Valid {
		return "", errEventCallLinkUnresolved
	}
	return link.String, nil
}

func (s *sqlPollRegistry) saveEventCallLink(ctx context.Context, key eventCallLinkKey, link string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE wabp_event_call_links SET link = $3 WHERE account_id = $1 AND stanza_id = $2`,
		key.accountID, key.stanzaID, link)
	return err
}
