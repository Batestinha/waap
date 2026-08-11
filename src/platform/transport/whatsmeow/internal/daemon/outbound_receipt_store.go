package daemon

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/lib/pq"
)

// The HTTP poll-send boundary is capped at 30 seconds. A deterministic stanza
// may be reclaimed after that boundary so even the shortest supported Poll
// Assistant window can recover an unresolved send without changing identity.
const outboundPollSendLease = 30 * time.Second

var errOutboundPollHistoryOwnerFenced = errors.New("outbound poll history owner is fenced")
var errOutboundPollReceiptReleased = errors.New("outbound poll receipt was durably released")

// Mutations that need more than one fence acquire them in this order:
// history owner, provider message, poll vote history, then receipt rows. The
// unlocked receipt lookups below only discover immutable provider message IDs.

func lockOutboundPollHistoryOwner(
	ctx context.Context,
	executor sqlContextExecutor,
	accountID string,
	historyHoldOwner string,
) error {
	lockKey := postgresAdvisoryLockKey(
		"outbound-poll-history-owner",
		strings.TrimSpace(accountID),
		strings.TrimSpace(historyHoldOwner),
	)
	if _, err := executor.ExecContext(
		ctx,
		`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
		lockKey,
	); err != nil {
		return fmt.Errorf("lock outbound poll history owner: %w", err)
	}
	return nil
}

func lockOutboundPollProviderMessage(
	ctx context.Context,
	executor sqlContextExecutor,
	accountID string,
	providerMessageID string,
) error {
	lockKey := postgresAdvisoryLockKey(
		"outbound-poll-provider-message",
		strings.TrimSpace(accountID),
		strings.TrimSpace(providerMessageID),
	)
	if _, err := executor.ExecContext(
		ctx,
		`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
		lockKey,
	); err != nil {
		return fmt.Errorf("lock outbound poll provider message: %w", err)
	}
	return nil
}

func lockOutboundPollVoteHistories(
	ctx context.Context,
	tx *sql.Tx,
	accountID string,
	providerMessageIDs []string,
) error {
	if len(providerMessageIDs) == 0 {
		return nil
	}
	rows, err := tx.QueryContext(ctx, `
		SELECT DISTINCT canonical_message_id
		FROM wabp_poll_creations
		WHERE account_id = $1
			AND (
				stanza_id = ANY($2)
				OR canonical_message_id = ANY($2)
			)
		ORDER BY canonical_message_id
	`, strings.TrimSpace(accountID), pq.Array(providerMessageIDs))
	if err != nil {
		return fmt.Errorf("read outbound poll histories for release lock: %w", err)
	}
	canonicalMessageIDs := make([]string, 0)
	for rows.Next() {
		var canonicalMessageID string
		if err := rows.Scan(&canonicalMessageID); err != nil {
			_ = rows.Close()
			return fmt.Errorf("scan outbound poll history release lock: %w", err)
		}
		canonicalMessageIDs = append(canonicalMessageIDs, canonicalMessageID)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return fmt.Errorf("iterate outbound poll history release locks: %w", err)
	}
	if err := rows.Close(); err != nil {
		return fmt.Errorf("close outbound poll history release locks: %w", err)
	}
	for _, canonicalMessageID := range canonicalMessageIDs {
		if err := lockPollReceiptHistory(ctx, tx, accountID, canonicalMessageID); err != nil {
			return err
		}
	}
	return nil
}

func (s *sqlPollRegistry) ClaimOutboundPollSend(
	ctx context.Context,
	accountID string,
	chatID string,
	idempotencyKey string,
	payloadSHA256 string,
	providerMessageID string,
	historyHoldOwner string,
	claimToken string,
) (outboundPollSendAttempt, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return outboundPollSendAttempt{}, fmt.Errorf("begin outbound poll send claim: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	accountID = strings.TrimSpace(accountID)
	chatID = strings.TrimSpace(chatID)
	idempotencyKey = strings.TrimSpace(idempotencyKey)
	historyHoldOwner = strings.TrimSpace(historyHoldOwner)
	claimToken = strings.TrimSpace(claimToken)
	var persistedHistoryHoldOwner any
	if historyHoldOwner != "" {
		if err := lockOutboundPollHistoryOwner(ctx, tx, accountID, historyHoldOwner); err != nil {
			return outboundPollSendAttempt{}, err
		}
		var fenced bool
		if err := tx.QueryRowContext(ctx, `
			SELECT EXISTS (
				SELECT 1
				FROM wabp_outbound_poll_history_owner_fences
				WHERE account_id = $1 AND history_hold_owner = $2
			)
		`, accountID, historyHoldOwner).Scan(&fenced); err != nil {
			return outboundPollSendAttempt{}, fmt.Errorf("read outbound poll history owner fence: %w", err)
		}
		if fenced {
			return outboundPollSendAttempt{}, fmt.Errorf(
				"%w: %s", errOutboundPollHistoryOwnerFenced, historyHoldOwner,
			)
		}
		persistedHistoryHoldOwner = historyHoldOwner
	}
	if err := lockOutboundPollProviderMessage(ctx, tx, accountID, providerMessageID); err != nil {
		return outboundPollSendAttempt{}, err
	}
	var released bool
	if err := tx.QueryRowContext(ctx, `
		SELECT EXISTS (
			SELECT 1
			FROM wabp_outbound_poll_sends
			WHERE account_id = $1 AND provider_message_id = $2 AND released_at IS NOT NULL
		)
	`, accountID, providerMessageID).Scan(&released); err != nil {
		return outboundPollSendAttempt{}, fmt.Errorf("read outbound poll receipt tombstone: %w", err)
	}
	if released {
		return outboundPollSendAttempt{}, fmt.Errorf(
			"%w: %s", errOutboundPollReceiptReleased, providerMessageID,
		)
	}
	inserted, err := tx.ExecContext(ctx, `
		INSERT INTO wabp_outbound_poll_sends (
			account_id, chat_id, idempotency_key, payload_sha256, provider_message_id,
			history_hold_owner, status, claim_token, lease_expires_at
		) VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, clock_timestamp() + $8::interval)
		ON CONFLICT (account_id, chat_id, idempotency_key) DO NOTHING
	`, accountID, chatID, idempotencyKey, payloadSHA256, providerMessageID,
		persistedHistoryHoldOwner, claimToken,
		fmt.Sprintf("%d milliseconds", outboundPollSendLease.Milliseconds()))
	if err != nil {
		return outboundPollSendAttempt{}, fmt.Errorf("persist outbound poll send attempt: %w", err)
	}
	insertedCount, err := inserted.RowsAffected()
	if err != nil {
		return outboundPollSendAttempt{}, fmt.Errorf("inspect outbound poll send claim: %w", err)
	}
	record, found, err := readOutboundPollSendRow(ctx, tx, accountID, chatID, idempotencyKey, true)
	if err != nil || !found {
		if err == nil {
			err = errors.New("persisted outbound poll send attempt disappeared")
		}
		return outboundPollSendAttempt{}, err
	}
	record.NewlyInserted = insertedCount == 1
	if record.ReleasedAt != nil {
		return outboundPollSendAttempt{}, fmt.Errorf(
			"%w: %s", errOutboundPollReceiptReleased, providerMessageID,
		)
	}
	if record.ProviderMessageID != providerMessageID || record.PayloadSHA256 != payloadSHA256 ||
		record.HistoryHoldOwner != historyHoldOwner {
		return outboundPollSendAttempt{}, errors.New(
			"idempotency key was already used for different poll content or history hold ownership",
		)
	}
	if record.Status == "pending" && insertedCount == 0 {
		claimed, claimErr := tx.ExecContext(ctx, `
			UPDATE wabp_outbound_poll_sends
			SET claim_token = $4, lease_expires_at = clock_timestamp() + $5::interval,
				updated_at = clock_timestamp()
			WHERE account_id = $1 AND chat_id = $2 AND idempotency_key = $3
				AND status = 'pending' AND lease_expires_at <= clock_timestamp()
				AND released_at IS NULL
		`, accountID, chatID, idempotencyKey, claimToken,
			fmt.Sprintf("%d milliseconds", outboundPollSendLease.Milliseconds()))
		if claimErr != nil {
			return outboundPollSendAttempt{}, fmt.Errorf("reclaim outbound poll send attempt: %w", claimErr)
		}
		if count, countErr := claimed.RowsAffected(); countErr != nil {
			return outboundPollSendAttempt{}, fmt.Errorf("inspect reclaimed outbound poll send attempt: %w", countErr)
		} else if count == 1 {
			record.ClaimToken = claimToken
		} else {
			record.ClaimToken = ""
		}
	}
	if err := tx.Commit(); err != nil {
		return outboundPollSendAttempt{}, fmt.Errorf("commit outbound poll send claim: %w", err)
	}
	return record, nil
}

func (s *sqlPollRegistry) AcceptOutboundPollSend(
	ctx context.Context,
	accountID string,
	chatID string,
	idempotencyKey string,
	claimToken string,
	messageID string,
	remoteChatID string,
	acceptedAt time.Time,
) (outboundPollSendAttempt, error) {
	result, err := s.db.ExecContext(ctx, `
		UPDATE wabp_outbound_poll_sends
		SET status = 'accepted', claim_token = NULL, lease_expires_at = NULL,
			message_id = $5, remote_chat_id = $6, accepted_at = $7, updated_at = clock_timestamp()
		WHERE account_id = $1 AND chat_id = $2 AND idempotency_key = $3
			AND status = 'pending' AND claim_token = $4 AND released_at IS NULL
	`, strings.TrimSpace(accountID), strings.TrimSpace(chatID), strings.TrimSpace(idempotencyKey),
		strings.TrimSpace(claimToken), strings.TrimSpace(messageID), strings.TrimSpace(remoteChatID), acceptedAt.UTC())
	if err != nil {
		return outboundPollSendAttempt{}, fmt.Errorf("persist outbound poll acceptance: %w", err)
	}
	if count, countErr := result.RowsAffected(); countErr != nil {
		return outboundPollSendAttempt{}, fmt.Errorf("inspect outbound poll acceptance: %w", countErr)
	} else if count != 1 {
		return outboundPollSendAttempt{}, errors.New("outbound poll send claim was lost before acceptance")
	}
	record, found, err := s.ReadOutboundPollSend(ctx, accountID, chatID, idempotencyKey)
	if err != nil || !found {
		if err == nil {
			err = errors.New("accepted outbound poll receipt disappeared")
		}
		return outboundPollSendAttempt{}, err
	}
	return record, nil
}

func (s *sqlPollRegistry) ReleaseOutboundPollSendClaim(
	ctx context.Context,
	accountID string,
	chatID string,
	idempotencyKey string,
	claimToken string,
) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin definitely-unsent outbound poll release: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	accountID = strings.TrimSpace(accountID)
	chatID = strings.TrimSpace(chatID)
	idempotencyKey = strings.TrimSpace(idempotencyKey)
	claimToken = strings.TrimSpace(claimToken)
	var providerMessageID string
	err = tx.QueryRowContext(ctx, `
		SELECT provider_message_id
		FROM wabp_outbound_poll_sends
		WHERE account_id = $1 AND chat_id = $2 AND idempotency_key = $3
			AND status = 'pending' AND claim_token = $4 AND released_at IS NULL
	`, accountID, chatID, idempotencyKey, claimToken).Scan(&providerMessageID)
	if errors.Is(err, sql.ErrNoRows) {
		if commitErr := tx.Commit(); commitErr != nil {
			return fmt.Errorf("commit absent definitely-unsent outbound poll release: %w", commitErr)
		}
		return nil
	}
	if err != nil {
		return fmt.Errorf("read definitely-unsent outbound poll claim: %w", err)
	}
	if err := lockOutboundPollProviderMessage(ctx, tx, accountID, providerMessageID); err != nil {
		return err
	}
	if err := lockOutboundPollVoteHistories(
		ctx, tx, accountID, []string{providerMessageID},
	); err != nil {
		return err
	}
	var deletedProviderMessageID string
	err = tx.QueryRowContext(ctx, `
		DELETE FROM wabp_outbound_poll_sends
		WHERE account_id = $1 AND chat_id = $2 AND idempotency_key = $3
			AND status = 'pending' AND claim_token = $4 AND released_at IS NULL
		RETURNING provider_message_id
	`, accountID, chatID, idempotencyKey, claimToken).Scan(&deletedProviderMessageID)
	if errors.Is(err, sql.ErrNoRows) {
		if commitErr := tx.Commit(); commitErr != nil {
			return fmt.Errorf("commit concurrently changed definitely-unsent poll release: %w", commitErr)
		}
		return nil
	}
	if err != nil {
		return fmt.Errorf("release definitely-unsent outbound poll claim: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM wabp_object_state_events AS event
		WHERE event.account_id = $1 AND event.event_kind = 'poll_vote'
			AND EXISTS (
				SELECT 1
				FROM wabp_poll_creations AS creation
				WHERE creation.account_id = event.account_id
					AND creation.outbound_state = 'pending'
					AND (creation.stanza_id = $2 OR creation.canonical_message_id = $2)
					AND (
						event.target_wa_msg_id = creation.stanza_id
						OR event.target_wa_msg_id = creation.canonical_message_id
					)
			)
	`, accountID, providerMessageID); err != nil {
		return fmt.Errorf("delete definitely-unsent outbound poll state shadows: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM wabp_poll_creations
		WHERE account_id = $1 AND outbound_state = 'pending'
			AND (stanza_id = $2 OR canonical_message_id = $2)
	`, accountID, providerMessageID); err != nil {
		return fmt.Errorf("delete definitely-unsent pending outbound poll creation: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit definitely-unsent outbound poll release: %w", err)
	}
	return nil
}

func (s *sqlPollRegistry) ReleaseOutboundPollSendReceipt(
	ctx context.Context,
	accountID string,
	chatID string,
	idempotencyKey string,
	historyHoldOwner string,
) (bool, error) {
	accountID = strings.TrimSpace(accountID)
	chatID = strings.TrimSpace(chatID)
	idempotencyKey = strings.TrimSpace(idempotencyKey)
	historyHoldOwner = strings.TrimSpace(historyHoldOwner)
	if historyHoldOwner == "" {
		return false, errors.New("history hold owner is required to release an outbound poll receipt")
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return false, fmt.Errorf("begin outbound poll receipt release: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	if err := lockOutboundPollHistoryOwner(ctx, tx, accountID, historyHoldOwner); err != nil {
		return false, err
	}
	var providerMessageID string
	err = tx.QueryRowContext(ctx, `
		SELECT provider_message_id
		FROM wabp_outbound_poll_sends
		WHERE account_id = $1 AND chat_id = $2 AND idempotency_key = $3
			AND history_hold_owner = $4 AND released_at IS NULL
	`, accountID, chatID, idempotencyKey, historyHoldOwner).Scan(&providerMessageID)
	if errors.Is(err, sql.ErrNoRows) {
		if commitErr := tx.Commit(); commitErr != nil {
			return false, fmt.Errorf("commit absent outbound poll receipt release: %w", commitErr)
		}
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("read outbound poll receipt for release: %w", err)
	}
	if err := lockOutboundPollProviderMessage(ctx, tx, accountID, providerMessageID); err != nil {
		return false, err
	}
	if err := lockOutboundPollVoteHistories(
		ctx, tx, accountID, []string{providerMessageID},
	); err != nil {
		return false, err
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE wabp_outbound_poll_sends
		SET released_at = clock_timestamp(), claim_token = NULL, lease_expires_at = NULL,
			updated_at = clock_timestamp()
		WHERE account_id = $1 AND chat_id = $2 AND idempotency_key = $3
			AND history_hold_owner = $4 AND released_at IS NULL
	`, accountID, chatID, idempotencyKey, historyHoldOwner); err != nil {
		return false, fmt.Errorf("tombstone outbound poll receipt: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM wabp_object_state_events AS event
		WHERE event.account_id = $1
			AND event.event_kind = 'poll_vote'
			AND EXISTS (
				SELECT 1
				FROM wabp_poll_creations AS creation
				WHERE creation.account_id = event.account_id
					AND (
						creation.stanza_id = $2
						OR creation.canonical_message_id = $2
					)
					AND (
						event.target_wa_msg_id = creation.stanza_id
						OR event.target_wa_msg_id = creation.canonical_message_id
					)
					AND NOT EXISTS (
						SELECT 1
						FROM wabp_outbound_poll_sends AS hold
						WHERE hold.account_id = creation.account_id
							AND hold.history_hold_owner IS NOT NULL
							AND hold.released_at IS NULL
							AND (
								hold.provider_message_id = creation.stanza_id
								OR hold.provider_message_id = creation.canonical_message_id
							)
					)
			)
	`, accountID, providerMessageID); err != nil {
		return false, fmt.Errorf("delete released outbound poll state shadows: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM wabp_poll_creations AS creation
		WHERE creation.account_id = $1
			AND (
				creation.stanza_id = $2
				OR creation.canonical_message_id = $2
			)
			AND NOT EXISTS (
				SELECT 1
				FROM wabp_outbound_poll_sends AS hold
				WHERE hold.account_id = creation.account_id
					AND hold.history_hold_owner IS NOT NULL
					AND hold.released_at IS NULL
					AND (
						hold.provider_message_id = creation.stanza_id
						OR hold.provider_message_id = creation.canonical_message_id
					)
			)
	`, accountID, providerMessageID); err != nil {
		return false, fmt.Errorf("delete released outbound poll history: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return false, fmt.Errorf("commit outbound poll receipt release: %w", err)
	}
	return true, nil
}

func (s *sqlPollRegistry) ReleaseOutboundPollSendReceiptsByOwner(
	ctx context.Context,
	accountID string,
	historyHoldOwner string,
) (int64, error) {
	accountID = strings.TrimSpace(accountID)
	historyHoldOwner = strings.TrimSpace(historyHoldOwner)
	if historyHoldOwner == "" {
		return 0, errors.New("history hold owner is required to release outbound poll receipts")
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, fmt.Errorf("begin owner-wide outbound poll receipt release: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	if err := lockOutboundPollHistoryOwner(ctx, tx, accountID, historyHoldOwner); err != nil {
		return 0, err
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO wabp_outbound_poll_history_owner_fences (
			account_id, history_hold_owner
		) VALUES ($1, $2)
		ON CONFLICT (account_id, history_hold_owner) DO NOTHING
	`, accountID, historyHoldOwner); err != nil {
		return 0, fmt.Errorf("fence outbound poll history owner: %w", err)
	}
	rows, err := tx.QueryContext(ctx, `
		SELECT provider_message_id
		FROM wabp_outbound_poll_sends
		WHERE account_id = $1 AND history_hold_owner = $2 AND released_at IS NULL
		ORDER BY provider_message_id
	`, accountID, historyHoldOwner)
	if err != nil {
		return 0, fmt.Errorf("read owner-wide outbound poll receipts for release: %w", err)
	}
	providerMessageIDs := make([]string, 0)
	seenProviderMessageIDs := map[string]struct{}{}
	var released int64
	for rows.Next() {
		var providerMessageID string
		if err := rows.Scan(&providerMessageID); err != nil {
			_ = rows.Close()
			return 0, fmt.Errorf("scan released outbound poll receipt: %w", err)
		}
		released++
		if _, seen := seenProviderMessageIDs[providerMessageID]; !seen {
			seenProviderMessageIDs[providerMessageID] = struct{}{}
			providerMessageIDs = append(providerMessageIDs, providerMessageID)
		}
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return 0, fmt.Errorf("iterate released outbound poll receipts: %w", err)
	}
	if err := rows.Close(); err != nil {
		return 0, fmt.Errorf("close released outbound poll receipt rows: %w", err)
	}
	if released == 0 {
		if err := tx.Commit(); err != nil {
			return 0, fmt.Errorf("commit empty owner-wide outbound poll receipt release: %w", err)
		}
		return 0, nil
	}
	for _, providerMessageID := range providerMessageIDs {
		if err := lockOutboundPollProviderMessage(ctx, tx, accountID, providerMessageID); err != nil {
			return 0, err
		}
	}
	if err := lockOutboundPollVoteHistories(ctx, tx, accountID, providerMessageIDs); err != nil {
		return 0, err
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE wabp_outbound_poll_sends
		SET released_at = clock_timestamp(), claim_token = NULL, lease_expires_at = NULL,
			updated_at = clock_timestamp()
		WHERE account_id = $1 AND history_hold_owner = $2 AND released_at IS NULL
	`, accountID, historyHoldOwner); err != nil {
		return 0, fmt.Errorf("tombstone owner-wide outbound poll receipts: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM wabp_object_state_events AS event
		WHERE event.account_id = $1
			AND event.event_kind = 'poll_vote'
			AND EXISTS (
				SELECT 1
				FROM wabp_poll_creations AS creation
				WHERE creation.account_id = event.account_id
					AND (
						creation.stanza_id = ANY($2)
						OR creation.canonical_message_id = ANY($2)
					)
					AND (
						event.target_wa_msg_id = creation.stanza_id
						OR event.target_wa_msg_id = creation.canonical_message_id
					)
					AND NOT EXISTS (
						SELECT 1
						FROM wabp_outbound_poll_sends AS hold
						WHERE hold.account_id = creation.account_id
							AND hold.history_hold_owner IS NOT NULL
							AND hold.released_at IS NULL
							AND (
								hold.provider_message_id = creation.stanza_id
								OR hold.provider_message_id = creation.canonical_message_id
							)
					)
			)
	`, accountID, pq.Array(providerMessageIDs)); err != nil {
		return 0, fmt.Errorf("delete owner-wide outbound poll state shadows: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM wabp_poll_creations AS creation
		WHERE creation.account_id = $1
			AND (
				creation.stanza_id = ANY($2)
				OR creation.canonical_message_id = ANY($2)
			)
			AND NOT EXISTS (
				SELECT 1
				FROM wabp_outbound_poll_sends AS hold
				WHERE hold.account_id = creation.account_id
					AND hold.history_hold_owner IS NOT NULL
					AND hold.released_at IS NULL
					AND (
						hold.provider_message_id = creation.stanza_id
						OR hold.provider_message_id = creation.canonical_message_id
					)
			)
	`, accountID, pq.Array(providerMessageIDs)); err != nil {
		return 0, fmt.Errorf("delete owner-wide outbound poll history: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("commit owner-wide outbound poll receipt release: %w", err)
	}
	return released, nil
}

func (s *sqlPollRegistry) ReactivateOutboundPollSendHistoryOwner(
	ctx context.Context,
	accountID string,
	historyHoldOwner string,
) (bool, error) {
	accountID = strings.TrimSpace(accountID)
	historyHoldOwner = strings.TrimSpace(historyHoldOwner)
	if historyHoldOwner == "" {
		return false, errors.New("history hold owner is required for reactivation")
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return false, fmt.Errorf("begin outbound poll history owner reactivation: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	if err := lockOutboundPollHistoryOwner(ctx, tx, accountID, historyHoldOwner); err != nil {
		return false, err
	}
	result, err := tx.ExecContext(ctx, `
		DELETE FROM wabp_outbound_poll_history_owner_fences
		WHERE account_id = $1 AND history_hold_owner = $2
	`, accountID, historyHoldOwner)
	if err != nil {
		return false, fmt.Errorf("reactivate outbound poll history owner: %w", err)
	}
	deleted, err := result.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("inspect outbound poll history owner reactivation: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return false, fmt.Errorf("commit outbound poll history owner reactivation: %w", err)
	}
	return deleted == 1, nil
}

func (s *sqlPollRegistry) WithOutboundPollSendHistoryOwner(
	ctx context.Context,
	accountID string,
	chatID string,
	idempotencyKey string,
	historyHoldOwner string,
	claimToken string,
	operation func() error,
) error {
	accountID = strings.TrimSpace(accountID)
	chatID = strings.TrimSpace(chatID)
	idempotencyKey = strings.TrimSpace(idempotencyKey)
	historyHoldOwner = strings.TrimSpace(historyHoldOwner)
	claimToken = strings.TrimSpace(claimToken)
	if historyHoldOwner == "" {
		return operation()
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin outbound poll history owner guard: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	if err := lockOutboundPollHistoryOwner(ctx, tx, accountID, historyHoldOwner); err != nil {
		return err
	}
	var fenced bool
	if err := tx.QueryRowContext(ctx, `
		SELECT EXISTS (
			SELECT 1
			FROM wabp_outbound_poll_history_owner_fences
			WHERE account_id = $1 AND history_hold_owner = $2
		)
	`, accountID, historyHoldOwner).Scan(&fenced); err != nil {
		return fmt.Errorf("read guarded outbound poll history owner fence: %w", err)
	}
	if fenced {
		return fmt.Errorf("%w: %s", errOutboundPollHistoryOwnerFenced, historyHoldOwner)
	}
	var claimed bool
	if err := tx.QueryRowContext(ctx, `
		SELECT EXISTS (
			SELECT 1
			FROM wabp_outbound_poll_sends
			WHERE account_id = $1 AND chat_id = $2 AND idempotency_key = $3
				AND history_hold_owner = $4 AND status = 'pending' AND claim_token = $5
				AND released_at IS NULL
		)
	`, accountID, chatID, idempotencyKey, historyHoldOwner, claimToken).Scan(&claimed); err != nil {
		return fmt.Errorf("read guarded outbound poll send claim: %w", err)
	}
	if !claimed {
		return errors.New("outbound poll send claim disappeared before provider delivery")
	}
	if err := operation(); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit outbound poll history owner guard: %w", err)
	}
	return nil
}

func (s *sqlPollRegistry) ReadOutboundPollSend(
	ctx context.Context,
	accountID string,
	chatID string,
	idempotencyKey string,
) (outboundPollSendAttempt, bool, error) {
	return readOutboundPollSendRow(
		ctx,
		s.db,
		strings.TrimSpace(accountID),
		strings.TrimSpace(chatID),
		strings.TrimSpace(idempotencyKey),
		false,
	)
}

func readOutboundPollSendRow(
	ctx context.Context,
	queryer sqlPollQueryer,
	accountID string,
	chatID string,
	idempotencyKey string,
	forUpdate bool,
) (outboundPollSendAttempt, bool, error) {
	query := `
		SELECT status, COALESCE(claim_token, ''), payload_sha256, provider_message_id,
			COALESCE(history_hold_owner, ''),
			COALESCE(message_id, ''), COALESCE(remote_chat_id, ''), accepted_at, released_at
		FROM wabp_outbound_poll_sends
		WHERE account_id = $1 AND chat_id = $2 AND idempotency_key = $3
	`
	if forUpdate {
		query += ` FOR UPDATE`
	}
	var record outboundPollSendAttempt
	var acceptedAt sql.NullTime
	var releasedAt sql.NullTime
	if err := queryer.QueryRowContext(ctx, query, accountID, chatID, idempotencyKey).Scan(
		&record.Status,
		&record.ClaimToken,
		&record.PayloadSHA256,
		&record.ProviderMessageID,
		&record.HistoryHoldOwner,
		&record.MessageID,
		&record.RemoteChatID,
		&acceptedAt,
		&releasedAt,
	); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return outboundPollSendAttempt{}, false, nil
		}
		return outboundPollSendAttempt{}, false, fmt.Errorf("read outbound poll receipt: %w", err)
	}
	if acceptedAt.Valid {
		value := acceptedAt.Time.UTC()
		record.AcceptedAt = &value
	}
	if releasedAt.Valid {
		value := releasedAt.Time.UTC()
		record.ReleasedAt = &value
	}
	return record, true, nil
}
