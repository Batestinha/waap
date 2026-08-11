package daemon

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

func (s *sqlPollRegistry) ClaimRequiredCreatorAdd(
	ctx context.Context,
	accountID string,
	idempotencyKey string,
	childChatID string,
	creatorWID string,
	payloadSHA256 string,
	claimToken string,
) (requiredCreatorAddReceipt, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return requiredCreatorAddReceipt{}, fmt.Errorf("begin required creator add claim: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	accountID = strings.TrimSpace(accountID)
	idempotencyKey = strings.TrimSpace(idempotencyKey)
	childChatID = strings.TrimSpace(childChatID)
	creatorWID = strings.TrimSpace(creatorWID)
	payloadSHA256 = strings.TrimSpace(payloadSHA256)
	claimToken = strings.TrimSpace(claimToken)
	claimTokenSHA256 := requiredCreatorClaimTokenSHA256(claimToken)
	inserted, err := tx.ExecContext(ctx, `
		INSERT INTO wabp_required_creator_add_receipts (
			account_id, idempotency_key, child_chat_id, creator_wid,
			payload_sha256, state, claim_token_sha256
		) VALUES ($1, $2, $3, $4, $5, 'claimed', $6)
		ON CONFLICT (account_id, idempotency_key) DO NOTHING
	`, accountID, idempotencyKey, childChatID, creatorWID, payloadSHA256, claimTokenSHA256)
	if err != nil {
		return requiredCreatorAddReceipt{}, fmt.Errorf("persist required creator add claim: %w", err)
	}
	insertedCount, err := inserted.RowsAffected()
	if err != nil {
		return requiredCreatorAddReceipt{}, fmt.Errorf("inspect required creator add claim: %w", err)
	}

	receipt, found, err := readRequiredCreatorAddReceipt(
		ctx,
		tx,
		accountID,
		idempotencyKey,
		true,
	)
	if err != nil {
		return requiredCreatorAddReceipt{}, err
	}
	if !found {
		return requiredCreatorAddReceipt{}, errors.New("persisted required creator add claim disappeared")
	}
	if receipt.PayloadSHA256 != payloadSHA256 || receipt.Response.ParticipantWID != creatorWID {
		return requiredCreatorAddReceipt{}, errors.New(
			"required creator idempotency key was already used for a different child or creator",
		)
	}
	receipt.NewlyInserted = insertedCount == 1
	if err := tx.Commit(); err != nil {
		return requiredCreatorAddReceipt{}, fmt.Errorf("commit required creator add claim: %w", err)
	}
	return receipt, nil
}

func (s *sqlPollRegistry) BeginRequiredCreatorAdd(
	ctx context.Context,
	accountID string,
	idempotencyKey string,
	payloadSHA256 string,
	claimToken string,
) error {
	result, err := s.db.ExecContext(ctx, `
		UPDATE wabp_required_creator_add_receipts
		SET state = 'executing', claim_token_sha256 = NULL, updated_at = clock_timestamp()
		WHERE account_id = $1 AND idempotency_key = $2 AND payload_sha256 = $3
			AND state = 'claimed' AND claim_token_sha256 = $4
	`, strings.TrimSpace(accountID), strings.TrimSpace(idempotencyKey),
		strings.TrimSpace(payloadSHA256), requiredCreatorClaimTokenSHA256(claimToken))
	if err != nil {
		return fmt.Errorf("begin required creator add execution: %w", err)
	}
	count, err := result.RowsAffected()
	if err != nil {
		return fmt.Errorf("inspect required creator add execution fence: %w", err)
	}
	if count != 1 {
		return errors.New("required creator add claim token is absent, stale, or already consumed")
	}
	return nil
}

func (s *sqlPollRegistry) CompleteRequiredCreatorAdd(
	ctx context.Context,
	accountID string,
	idempotencyKey string,
	payloadSHA256 string,
	response rpc.RequiredGroupCreatorAddResult,
) (requiredCreatorAddReceipt, error) {
	response.Replayed = false
	encoded, err := json.Marshal(response)
	if err != nil {
		return requiredCreatorAddReceipt{}, fmt.Errorf("encode required creator add result: %w", err)
	}
	result, err := s.db.ExecContext(ctx, `
		UPDATE wabp_required_creator_add_receipts
		SET state = 'completed', outcome = $4, response_json = $5,
			updated_at = clock_timestamp()
		WHERE account_id = $1 AND idempotency_key = $2
			AND payload_sha256 = $3 AND state = 'executing'
	`, strings.TrimSpace(accountID), strings.TrimSpace(idempotencyKey), strings.TrimSpace(payloadSHA256),
		response.Status, encoded)
	if err != nil {
		return requiredCreatorAddReceipt{}, fmt.Errorf("complete required creator add receipt: %w", err)
	}
	count, err := result.RowsAffected()
	if err != nil {
		return requiredCreatorAddReceipt{}, fmt.Errorf("inspect required creator add completion: %w", err)
	}
	if count != 1 {
		return requiredCreatorAddReceipt{}, errors.New("required creator add claim was lost before completion")
	}
	receipt, found, err := readRequiredCreatorAddReceipt(
		ctx,
		s.db,
		strings.TrimSpace(accountID),
		strings.TrimSpace(idempotencyKey),
		false,
	)
	if err != nil {
		return requiredCreatorAddReceipt{}, err
	}
	if !found {
		return requiredCreatorAddReceipt{}, errors.New("completed required creator add receipt disappeared")
	}
	return receipt, nil
}

func readRequiredCreatorAddReceipt(
	ctx context.Context,
	queryer sqlPollQueryer,
	accountID string,
	idempotencyKey string,
	forUpdate bool,
) (requiredCreatorAddReceipt, bool, error) {
	query := `
		SELECT state, payload_sha256, creator_wid, COALESCE(claim_token_sha256, ''),
			COALESCE(outcome, ''), response_json
		FROM wabp_required_creator_add_receipts
		WHERE account_id = $1 AND idempotency_key = $2
	`
	if forUpdate {
		query += " FOR UPDATE"
	}
	var receipt requiredCreatorAddReceipt
	var creatorWID string
	var responseJSON []byte
	err := queryer.QueryRowContext(
		ctx,
		query,
		strings.TrimSpace(accountID),
		strings.TrimSpace(idempotencyKey),
	).Scan(
		&receipt.State,
		&receipt.PayloadSHA256,
		&creatorWID,
		&receipt.ClaimTokenSHA256,
		&receipt.Outcome,
		&responseJSON,
	)
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return requiredCreatorAddReceipt{}, false, err
	}
	if errors.Is(err, sql.ErrNoRows) {
		return requiredCreatorAddReceipt{}, false, nil
	}
	if err != nil {
		return requiredCreatorAddReceipt{}, false, fmt.Errorf("read required creator add receipt: %w", err)
	}
	receipt.Response.ParticipantWID = creatorWID
	if len(responseJSON) > 0 {
		if err := json.Unmarshal(responseJSON, &receipt.Response); err != nil {
			return requiredCreatorAddReceipt{}, false, fmt.Errorf("decode required creator add receipt: %w", err)
		}
	}
	return receipt, true, nil
}

func requiredCreatorClaimTokenSHA256(claimToken string) string {
	digest := sha256.Sum256([]byte(strings.TrimSpace(claimToken)))
	return hex.EncodeToString(digest[:])
}
