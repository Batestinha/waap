package daemon

import (
	"context"
	"net/http"
	"strings"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/types/events"
)

type quickReply struct {
	Shortcut string `json:"shortcut"`
	Text     string `json:"text"`
}

func quickReplyMutation(event *events.AppState) (string, quickReply, bool, bool) {
	if len(event.Index) != 2 || event.Index[0] != appstate.IndexQuickReply || event.Index[1] == "" {
		return "", quickReply{}, false, false
	}
	id := event.Index[1]
	if event.Removed {
		return id, quickReply{}, true, true
	}
	action := event.GetQuickReplyAction()
	if action == nil {
		return "", quickReply{}, false, false
	}
	if action.GetDeleted() {
		return id, quickReply{}, true, true
	}
	shortcut := strings.TrimPrefix(strings.TrimSpace(action.GetShortcut()), "/")
	message := action.GetMessage()
	if shortcut == "" || strings.TrimSpace(message) == "" || len(shortcut) > 256 || len(message) > 65000 {
		return "", quickReply{}, false, false
	}
	return id, quickReply{Shortcut: shortcut, Text: message}, false, true
}

func (s *Server) observeQuickReply(client *whatsmeow.Client, store *sqlPollRegistry, event *events.AppState) {
	id, reply, remove, ok := quickReplyMutation(event)
	device := client.Store.ID
	if !ok || device == nil || !isBusinessAccount(client) {
		return
	}
	ctx, cancel := context.WithTimeout(s.connectionContext, 3*time.Second)
	defer cancel()
	if err := store.applyQuickReply(ctx, device.String(), id, reply, remove); err != nil {
		client.Log.Warnf("Could not cache a quick reply: %v", err)
	}
}

func (s *sqlPollRegistry) applyQuickReply(ctx context.Context, device, id string, reply quickReply, remove bool) error {
	if remove {
		_, err := s.db.ExecContext(ctx, `DELETE FROM wabp_quick_replies WHERE device_id = $1 AND reply_id = $2`, device, id)
		return err
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO wabp_quick_replies (device_id, reply_id, shortcut, message)
		VALUES ($1, $2, $3, $4) ON CONFLICT (device_id, reply_id) DO UPDATE
		SET shortcut = EXCLUDED.shortcut, message = EXCLUDED.message
		WHERE (wabp_quick_replies.shortcut, wabp_quick_replies.message) IS DISTINCT FROM (EXCLUDED.shortcut, EXCLUDED.message)`,
		device, id, reply.Shortcut, reply.Text)
	return err
}

func (s *sqlPollRegistry) quickReplies(ctx context.Context, device string) ([]quickReply, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT shortcut, message FROM wabp_quick_replies
		WHERE device_id = $1 ORDER BY lower(shortcut), reply_id LIMIT 200`, device)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	replies := make([]quickReply, 0)
	for rows.Next() {
		var reply quickReply
		if err := rows.Scan(&reply.Shortcut, &reply.Text); err != nil {
			return nil, err
		}
		replies = append(replies, reply)
	}
	return replies, rows.Err()
}

func (s *Server) handleQuickReplies(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	client, registry := s.client, s.polls
	s.mu.Unlock()
	store, ok := registry.(*sqlPollRegistry)
	if client == nil || !ok {
		writeError(w, http.StatusServiceUnavailable, "Quick replies are unavailable.")
		return
	}
	if !isBusinessAccount(client) || client.Store.ID == nil {
		writeError(w, http.StatusForbidden, "Quick replies are available only for WhatsApp Business accounts.")
		return
	}
	replies, err := store.quickReplies(r.Context(), client.Store.ID.String())
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "Quick replies are unavailable.")
		return
	}
	writeJSON(w, http.StatusOK, replies)
}
