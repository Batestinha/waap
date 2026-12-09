package daemon

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
)

// The community mutation ledger records, per account, which community link mutations the runtime
// has already sent and how far their verification got. The runtime owns its content; the daemon
// only keeps it durable and scoped to the logged-in account.
const communityMutationLedgerMaxBytes = 1 << 20

type communityMutationLedgerRegistry interface {
	ReadCommunityMutationLedger(ctx context.Context, accountID string) (string, bool, error)
	WriteCommunityMutationLedger(ctx context.Context, accountID string, payload string) error
}

func (s *sqlPollRegistry) migrateCommunityMutationLedger(ctx context.Context) error {
	_, err := s.db.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS wabp_community_mutation_ledgers (
		account_id TEXT PRIMARY KEY,
		payload_json TEXT NOT NULL,
		updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
	)`)
	if err != nil {
		return fmt.Errorf("migrate community mutation ledger: %w", err)
	}
	return nil
}

func (s *sqlPollRegistry) ReadCommunityMutationLedger(ctx context.Context, accountID string) (string, bool, error) {
	var payload string
	err := s.db.QueryRowContext(
		ctx,
		`SELECT payload_json FROM wabp_community_mutation_ledgers WHERE account_id = $1`,
		accountID,
	).Scan(&payload)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("read community mutation ledger: %w", err)
	}
	return payload, true, nil
}

func (s *sqlPollRegistry) WriteCommunityMutationLedger(ctx context.Context, accountID string, payload string) error {
	_, err := s.db.ExecContext(
		ctx,
		`INSERT INTO wabp_community_mutation_ledgers (account_id, payload_json, updated_at)
		 VALUES ($1, $2, clock_timestamp())
		 ON CONFLICT (account_id) DO UPDATE SET payload_json = EXCLUDED.payload_json, updated_at = EXCLUDED.updated_at`,
		accountID,
		payload,
	)
	if err != nil {
		return fmt.Errorf("write community mutation ledger: %w", err)
	}
	return nil
}

type communityMutationLedgerResponse struct {
	Payload *string `json:"payload"`
}

type communityMutationLedgerWriteRequest struct {
	Payload string `json:"payload"`
}

func (s *Server) communityMutationLedgerRegistry() (communityMutationLedgerRegistry, string, error) {
	registry, accountID, err := s.pollRegistryAndAccount()
	if err != nil {
		return nil, "", err
	}
	ledger, ok := registry.(communityMutationLedgerRegistry)
	if !ok {
		return nil, "", errors.New("the durable registry does not keep a community mutation ledger")
	}
	return ledger, accountID, nil
}

func (s *Server) handleReadCommunityMutationLedger(w http.ResponseWriter, r *http.Request) {
	ledger, accountID, err := s.communityMutationLedgerRegistry()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	payload, ok, err := ledger.ReadCommunityMutationLedger(r.Context(), accountID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if !ok {
		writeJSON(w, http.StatusOK, communityMutationLedgerResponse{})
		return
	}
	writeJSON(w, http.StatusOK, communityMutationLedgerResponse{Payload: &payload})
}

func (s *Server) handleWriteCommunityMutationLedger(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(io.LimitReader(r.Body, communityMutationLedgerMaxBytes*2+1))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	var request communityMutationLedgerWriteRequest
	if err := json.Unmarshal(body, &request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid community mutation ledger request")
		return
	}
	if len(request.Payload) > communityMutationLedgerMaxBytes {
		writeError(w, http.StatusRequestEntityTooLarge, "community mutation ledger is too large")
		return
	}
	var object map[string]json.RawMessage
	if err := json.Unmarshal([]byte(request.Payload), &object); err != nil || object == nil {
		writeError(w, http.StatusBadRequest, "community mutation ledger must be a JSON object")
		return
	}
	ledger, accountID, err := s.communityMutationLedgerRegistry()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	if err := ledger.WriteCommunityMutationLedger(r.Context(), accountID, request.Payload); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}
