package daemon

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

const inboundReplayAge = 15 * time.Minute

// These messages are delivered only in memory. Credentials, one-time codes,
// disappearing and view-once content must never enter the replay store.
var sensitiveMessagePattern = regexp.MustCompile(`(?i)\b(?:otp|one.time|verification|security|recovery|password|passcode|token|secret|2fa|mfa|code|pin|login|credential|authenticate)\b`)

func isSensitiveInboundMessage(message rpc.NormalizedMessage) bool {
	messageType := strings.ToLower(message.Type)
	if strings.Contains(messageType, "view_once") || strings.Contains(messageType, "ephemeral") || (message.Context == "private" && message.HasMedia) {
		return true
	}
	body := message.Body
	if sensitiveMessagePattern.MatchString(body) {
		return true
	}
	if message.Payload != nil {
		payload, err := json.Marshal(message.Payload)
		return err != nil || sensitiveMessagePattern.Match(payload)
	}
	return false
}

func (s *sqlPollRegistry) migrateInbound(ctx context.Context) error {
	statements := []string{
		`CREATE TABLE IF NOT EXISTS wabp_inbound_messages (
			arrival_order BIGSERIAL,
			account_id TEXT NOT NULL,
			delivery_id TEXT NOT NULL,
			event_json JSONB NOT NULL,
			received_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
			status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','started','completed','suppressed','review')),
			started_at TIMESTAMPTZ,
			finished_at TIMESTAMPTZ,
			review_reason TEXT,
			PRIMARY KEY (account_id, delivery_id)
		)`,
		`ALTER TABLE wabp_inbound_messages ADD COLUMN IF NOT EXISTS arrival_order BIGSERIAL`,
		`CREATE INDEX IF NOT EXISTS wabp_inbound_messages_pending_arrival_idx
			ON wabp_inbound_messages(account_id, arrival_order)
			WHERE status = 'pending'`,
		`CREATE TABLE IF NOT EXISTS wabp_stream_watchdog_incidents (
			id BIGSERIAL PRIMARY KEY,
			account_id TEXT NOT NULL,
			kind TEXT NOT NULL,
			last_heartbeat_at TIMESTAMPTZ,
			last_event_at TIMESTAMPTZ,
			last_event_id TEXT,
			active_delivery_id TEXT,
			active_stage TEXT,
			outcome TEXT NOT NULL,
			created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
		)`,
		`ALTER TABLE wabp_stream_watchdog_incidents ADD COLUMN IF NOT EXISTS last_event_id TEXT`,
	}
	for _, statement := range statements {
		if _, err := s.db.ExecContext(ctx, statement); err != nil {
			return fmt.Errorf("migrate inbound watchdog store: %w", err)
		}
	}
	return nil
}

func (s *Server) inboundRegistry() (*sqlPollRegistry, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	store, ok := s.polls.(*sqlPollRegistry)
	if !ok || store == nil || s.pollAccountID == "" {
		return nil, "", errors.New("inbound message store is not ready")
	}
	return store, s.pollAccountID, nil
}

func (s *Server) persistInbound(event rpc.Event) error {
	if s.persistInboundEvent != nil {
		return s.persistInboundEvent(event)
	}
	store, accountID, err := s.inboundRegistry()
	if err != nil {
		return err
	}
	payload, err := json.Marshal(event)
	if err != nil {
		return err
	}
	_, err = store.db.ExecContext(context.Background(), `
		INSERT INTO wabp_inbound_messages(account_id, delivery_id, event_json)
		VALUES ($1, $2, $3) ON CONFLICT (account_id, delivery_id) DO NOTHING
	`, accountID, event.DeliveryID, payload)
	return err
}

func (s *Server) handlePendingMessages(w http.ResponseWriter, r *http.Request) {
	store, accountID, err := s.inboundRegistry()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	if _, err = store.db.ExecContext(r.Context(), `
		UPDATE wabp_inbound_messages SET status = 'review', review_reason = 'older than replay window'
		WHERE account_id = $1 AND status = 'pending' AND (
			received_at < clock_timestamp() - interval '15 minutes'
			OR (event_json->'normalizedMessage'->>'timestamp')::timestamptz < clock_timestamp() - interval '15 minutes'
		)
	`, accountID); err != nil {
		writeError(w, 500, err.Error())
		return
	}
	rows, err := store.db.QueryContext(r.Context(), `
		SELECT event_json, received_at FROM wabp_inbound_messages
		WHERE account_id = $1 AND status = 'pending'
		ORDER BY arrival_order LIMIT 100
	`, accountID)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	defer rows.Close()
	response := rpc.PendingMessagesResponse{Messages: []rpc.PendingMessage{}}
	for rows.Next() {
		var payload []byte
		var receivedAt time.Time
		if err := rows.Scan(&payload, &receivedAt); err != nil {
			writeError(w, 500, err.Error())
			return
		}
		var event rpc.Event
		if err := json.Unmarshal(payload, &event); err != nil {
			writeError(w, 500, err.Error())
			return
		}
		response.Messages = append(response.Messages, rpc.PendingMessage{Event: event, ReceivedAt: receivedAt.UTC().Format(time.RFC3339Nano)})
	}
	if err := rows.Err(); err != nil {
		writeError(w, 500, err.Error())
		return
	}
	if err := store.db.QueryRowContext(r.Context(), `
		SELECT count(*) FROM wabp_inbound_messages WHERE account_id = $1 AND status = 'pending'
	`, accountID).Scan(&response.PendingCount); err != nil {
		writeError(w, 500, err.Error())
		return
	}
	if err := store.db.QueryRowContext(r.Context(), `
		SELECT count(*) FROM wabp_inbound_messages WHERE account_id = $1 AND status IN ('started','review')
	`, accountID).Scan(&response.ReviewCount); err != nil {
		writeError(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, response)
}

func (s *Server) handleInboundReceipt(w http.ResponseWriter, r *http.Request) {
	store, accountID, err := s.inboundRegistry()
	if err != nil {
		writeError(w, 503, err.Error())
		return
	}
	var request rpc.MessageReceiptRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	if request.DeliveryID == "" {
		writeError(w, 400, "deliveryId is required")
		return
	}
	var result sql.Result
	switch r.URL.Path {
	case "/v1/messages/start":
		result, err = store.db.ExecContext(r.Context(), `UPDATE wabp_inbound_messages SET status='started', started_at=clock_timestamp() WHERE account_id=$1 AND delivery_id=$2 AND status='pending'`, accountID, request.DeliveryID)
	case "/v1/messages/requeue":
		result, err = store.db.ExecContext(r.Context(), `UPDATE wabp_inbound_messages SET status='pending', started_at=NULL WHERE account_id=$1 AND delivery_id=$2 AND status='started'`, accountID, request.DeliveryID)
	case "/v1/messages/ack":
		if request.Status != "completed" && request.Status != "suppressed" {
			writeError(w, 400, "status must be completed or suppressed")
			return
		}
		result, err = store.db.ExecContext(r.Context(), `UPDATE wabp_inbound_messages SET status=$3, review_reason=$4, finished_at=clock_timestamp() WHERE account_id=$1 AND delivery_id=$2 AND status='started'`, accountID, request.DeliveryID, request.Status, request.Reason)
	case "/v1/messages/review":
		result, err = store.db.ExecContext(r.Context(), `UPDATE wabp_inbound_messages SET status='review', review_reason=$3, finished_at=clock_timestamp() WHERE account_id=$1 AND delivery_id=$2 AND status IN ('pending','started')`, accountID, request.DeliveryID, request.Reason)
	default:
		writeError(w, 404, "unknown receipt path")
		return
	}
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	count, _ := result.RowsAffected()
	writeJSON(w, 200, map[string]bool{"updated": count == 1})
}

func (s *Server) handleReviewMessages(w http.ResponseWriter, r *http.Request) {
	store, accountID, err := s.inboundRegistry()
	if err != nil {
		writeError(w, 503, err.Error())
		return
	}
	rows, err := store.db.QueryContext(r.Context(), `SELECT delivery_id, status, received_at, coalesce(review_reason, ''), event_json FROM wabp_inbound_messages WHERE account_id=$1 AND status IN ('started','review') ORDER BY arrival_order LIMIT 100`, accountID)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	defer rows.Close()
	type reviewItem struct {
		DeliveryID string    `json:"deliveryId"`
		Status     string    `json:"status"`
		ReceivedAt time.Time `json:"receivedAt"`
		Reason     string    `json:"reason"`
		Event      rpc.Event `json:"event"`
	}
	items := []reviewItem{}
	for rows.Next() {
		var item reviewItem
		var payload []byte
		if err := rows.Scan(&item.DeliveryID, &item.Status, &item.ReceivedAt, &item.Reason, &payload); err != nil {
			writeError(w, 500, err.Error())
			return
		}
		if err := json.Unmarshal(payload, &item.Event); err != nil {
			writeError(w, 500, err.Error())
			return
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		writeError(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"messages": items})
}

func (s *Server) handleWatchdogIncident(w http.ResponseWriter, r *http.Request) {
	store, accountID, err := s.inboundRegistry()
	if err != nil {
		writeError(w, 503, err.Error())
		return
	}
	var request rpc.WatchdogIncidentRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	if request.Kind == "" || request.Outcome == "" {
		writeError(w, 400, "kind and outcome are required")
		return
	}
	parseTime := func(value string) any {
		if value == "" {
			return nil
		}
		parsed, err := time.Parse(time.RFC3339Nano, value)
		if err != nil {
			return nil
		}
		return parsed
	}
	_, err = store.db.ExecContext(r.Context(), `INSERT INTO wabp_stream_watchdog_incidents(account_id,kind,last_heartbeat_at,last_event_at,last_event_id,active_delivery_id,active_stage,outcome) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, accountID, request.Kind, parseTime(request.LastHeartbeatAt), parseTime(request.LastEventAt), request.LastEventID, request.ActiveDeliveryID, request.ActiveStage, request.Outcome)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]bool{"recorded": true})
}

func (s *Server) handleWatchdogRestart(w http.ResponseWriter, r *http.Request) {
	store, accountID, err := s.inboundRegistry()
	if err != nil {
		writeError(w, 503, err.Error())
		return
	}
	var request rpc.WatchdogIncidentRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	if request.Kind == "" {
		writeError(w, 400, "kind is required")
		return
	}
	tx, err := store.db.BeginTx(r.Context(), nil)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(r.Context(), `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, "watchdog-restart:"+accountID); err != nil {
		writeError(w, 500, err.Error())
		return
	}
	var count int
	if err := tx.QueryRowContext(r.Context(), `SELECT count(*) FROM wabp_stream_watchdog_incidents WHERE account_id=$1 AND outcome='runtime_restart' AND created_at > clock_timestamp() - interval '1 hour'`, accountID).Scan(&count); err != nil {
		writeError(w, 500, err.Error())
		return
	}
	allowed := count < 3
	outcome := "restart_limit_exceeded"
	if allowed {
		outcome = "runtime_restart"
	}
	if _, err := tx.ExecContext(r.Context(), `INSERT INTO wabp_stream_watchdog_incidents(account_id,kind,last_heartbeat_at,last_event_at,last_event_id,active_delivery_id,active_stage,outcome) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, accountID, request.Kind, nullableWatchdogTime(request.LastHeartbeatAt), nullableWatchdogTime(request.LastEventAt), request.LastEventID, request.ActiveDeliveryID, request.ActiveStage, outcome); err != nil {
		writeError(w, 500, err.Error())
		return
	}
	if err := tx.Commit(); err != nil {
		writeError(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"allowed": allowed, "restartCount": count + 1})
}

func nullableWatchdogTime(value string) any {
	if value == "" {
		return nil
	}
	parsed, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return nil
	}
	return parsed
}
