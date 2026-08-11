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
	mode rpc.RequiredGroupCreatorAddClaimMode,
	childChatID string,
	creatorIdentityID string,
	providerWID string,
	payloadSHA256 string,
	claimToken string,
) (requiredCreatorAddReceipt, error) {
	accountID = strings.TrimSpace(accountID)
	idempotencyKey = strings.TrimSpace(idempotencyKey)
	childChatID = strings.TrimSpace(childChatID)
	creatorIdentityID = strings.TrimSpace(creatorIdentityID)
	providerWID = strings.TrimSpace(providerWID)
	payloadSHA256 = strings.TrimSpace(payloadSHA256)
	claimToken = strings.TrimSpace(claimToken)
	if mode != rpc.RequiredGroupCreatorAddCreateOrRearm &&
		mode != rpc.RequiredGroupCreatorAddRearmExistingOnly {
		return requiredCreatorAddReceipt{}, errors.New("required creator claim mode is invalid")
	}
	if accountID == "" {
		return requiredCreatorAddReceipt{}, errors.New("required creator account id is required")
	}
	if providerWID == "" {
		return requiredCreatorAddReceipt{}, errors.New("required creator provider WID is required")
	}
	if claimToken == "" {
		return requiredCreatorAddReceipt{}, errors.New("required creator claim token is required")
	}
	if err := validateRequiredCreatorAddPrincipal(
		idempotencyKey,
		childChatID,
		creatorIdentityID,
		payloadSHA256,
	); err != nil {
		return requiredCreatorAddReceipt{}, err
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return requiredCreatorAddReceipt{}, fmt.Errorf("begin required creator add claim: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	claimTokenSHA256 := requiredCreatorClaimTokenSHA256(claimToken)
	if mode == rpc.RequiredGroupCreatorAddCreateOrRearm {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO wabp_required_creator_add_receipts (
				account_id, idempotency_key, child_chat_id, creator_identity_id,
				provider_wid, payload_sha256, state, claim_token_sha256
			) VALUES ($1, $2, $3, $4, $5, $6, 'claimed', $7)
			ON CONFLICT (account_id, idempotency_key) DO NOTHING
		`, accountID, idempotencyKey, childChatID, creatorIdentityID, providerWID,
			payloadSHA256, claimTokenSHA256); err != nil {
			return requiredCreatorAddReceipt{}, fmt.Errorf("persist required creator add claim: %w", err)
		}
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
		if mode == rpc.RequiredGroupCreatorAddRearmExistingOnly {
			if err := tx.Commit(); err != nil {
				return requiredCreatorAddReceipt{}, fmt.Errorf("commit absent required creator receipt inspection: %w", err)
			}
			return requiredCreatorAddReceipt{State: "absent"}, nil
		}
		return requiredCreatorAddReceipt{}, errors.New("persisted required creator add claim disappeared")
	}
	if receipt.ChildChatID != childChatID {
		return requiredCreatorAddReceipt{}, errors.New(
			"required creator idempotency key was already used for a different child",
		)
	}
	if receipt.CreatorIdentityID != "" {
		if receipt.CreatorIdentityID != creatorIdentityID || receipt.PayloadSHA256 != payloadSHA256 {
			return requiredCreatorAddReceipt{}, errors.New(
				"required creator idempotency key was already used for a different creator identity",
			)
		}
	}

	if receipt.State == "claimed" {
		// A claimed receipt is provably before the provider execution fence. Rotate
		// its one-use token under the row lock on every recovery. This both revokes
		// any response that was lost in flight and makes exactly one later Begin
		// capable of crossing the execution fence.
		result, err := tx.ExecContext(ctx, `
			UPDATE wabp_required_creator_add_receipts
			SET creator_identity_id = COALESCE(creator_identity_id, $3),
				payload_sha256 = $4, claim_token_sha256 = $5,
				updated_at = clock_timestamp()
			WHERE account_id = $1 AND idempotency_key = $2
				AND child_chat_id = $6 AND state = 'claimed'
				AND (creator_identity_id IS NULL OR creator_identity_id = $3)
		`, accountID, idempotencyKey, creatorIdentityID, payloadSHA256,
			claimTokenSHA256, childChatID)
		if err != nil {
			return requiredCreatorAddReceipt{}, fmt.Errorf("rotate required creator add claim: %w", err)
		}
		count, err := result.RowsAffected()
		if err != nil {
			return requiredCreatorAddReceipt{}, fmt.Errorf("inspect required creator add claim rotation: %w", err)
		}
		if count != 1 {
			return requiredCreatorAddReceipt{}, errors.New("required creator add claim changed while locked")
		}
		receipt.CreatorIdentityID = creatorIdentityID
		receipt.PayloadSHA256 = payloadSHA256
		receipt.ClaimTokenSHA256 = claimTokenSHA256
		receipt.ExecutionAuthorized = true
	}

	if err := tx.Commit(); err != nil {
		return requiredCreatorAddReceipt{}, fmt.Errorf("commit required creator add claim: %w", err)
	}
	return receipt, nil
}

func (s *sqlPollRegistry) BeginRequiredCreatorAdd(
	ctx context.Context,
	accountID string,
	idempotencyKey string,
	childChatID string,
	creatorIdentityID string,
	providerWID string,
	payloadSHA256 string,
	claimToken string,
) error {
	accountID = strings.TrimSpace(accountID)
	idempotencyKey = strings.TrimSpace(idempotencyKey)
	childChatID = strings.TrimSpace(childChatID)
	creatorIdentityID = strings.TrimSpace(creatorIdentityID)
	providerWID = strings.TrimSpace(providerWID)
	payloadSHA256 = strings.TrimSpace(payloadSHA256)
	claimToken = strings.TrimSpace(claimToken)
	if accountID == "" || providerWID == "" || claimToken == "" {
		return errors.New("required creator execution principal and claim token are required")
	}
	if err := validateRequiredCreatorAddPrincipal(
		idempotencyKey,
		childChatID,
		creatorIdentityID,
		payloadSHA256,
	); err != nil {
		return err
	}
	result, err := s.db.ExecContext(ctx, `
		UPDATE wabp_required_creator_add_receipts
		SET state = 'executing', claim_token_sha256 = NULL, updated_at = clock_timestamp()
		WHERE account_id = $1 AND idempotency_key = $2
			AND child_chat_id = $3 AND creator_identity_id = $4
			AND provider_wid = $5 AND payload_sha256 = $6
			AND state = 'claimed' AND claim_token_sha256 = $7
	`, accountID, idempotencyKey, childChatID, creatorIdentityID, providerWID,
		payloadSHA256, requiredCreatorClaimTokenSHA256(claimToken))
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
	childChatID string,
	creatorIdentityID string,
	providerWID string,
	payloadSHA256 string,
	response rpc.RequiredGroupCreatorAddResult,
) (requiredCreatorAddReceipt, error) {
	accountID = strings.TrimSpace(accountID)
	idempotencyKey = strings.TrimSpace(idempotencyKey)
	childChatID = strings.TrimSpace(childChatID)
	creatorIdentityID = strings.TrimSpace(creatorIdentityID)
	providerWID = strings.TrimSpace(providerWID)
	payloadSHA256 = strings.TrimSpace(payloadSHA256)
	if err := validateRequiredCreatorAddPrincipal(
		idempotencyKey,
		childChatID,
		creatorIdentityID,
		payloadSHA256,
	); err != nil {
		return requiredCreatorAddReceipt{}, err
	}
	if providerWID == "" || strings.TrimSpace(response.CreatorIdentityID) != creatorIdentityID ||
		strings.TrimSpace(response.ProviderWID) != providerWID {
		return requiredCreatorAddReceipt{}, errors.New("required creator completion principal does not match the execution principal")
	}
	response.Replayed = false
	encoded, err := json.Marshal(response)
	if err != nil {
		return requiredCreatorAddReceipt{}, fmt.Errorf("encode required creator add result: %w", err)
	}
	result, err := s.db.ExecContext(ctx, `
		UPDATE wabp_required_creator_add_receipts
		SET state = 'completed', outcome = $7, response_json = $8,
			updated_at = clock_timestamp()
		WHERE account_id = $1 AND idempotency_key = $2
			AND child_chat_id = $3 AND creator_identity_id = $4
			AND provider_wid = $5 AND payload_sha256 = $6 AND state = 'executing'
	`, accountID, idempotencyKey, childChatID, creatorIdentityID, providerWID,
		payloadSHA256, response.Status, encoded)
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
		accountID,
		idempotencyKey,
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
		SELECT state, child_chat_id, creator_identity_id, provider_wid,
			payload_sha256, COALESCE(claim_token_sha256, ''),
			COALESCE(outcome, ''), response_json
		FROM wabp_required_creator_add_receipts
		WHERE account_id = $1 AND idempotency_key = $2
	`
	if forUpdate {
		query += " FOR UPDATE"
	}
	var receipt requiredCreatorAddReceipt
	var creatorIdentityID sql.NullString
	var responseJSON []byte
	err := queryer.QueryRowContext(
		ctx,
		query,
		strings.TrimSpace(accountID),
		strings.TrimSpace(idempotencyKey),
	).Scan(
		&receipt.State,
		&receipt.ChildChatID,
		&creatorIdentityID,
		&receipt.ProviderWID,
		&receipt.PayloadSHA256,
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
	receipt.CreatorIdentityID = strings.TrimSpace(creatorIdentityID.String)
	if len(responseJSON) > 0 {
		if err := json.Unmarshal(responseJSON, &receipt.Response); err != nil {
			return requiredCreatorAddReceipt{}, false, fmt.Errorf("decode required creator add receipt: %w", err)
		}
	}
	// The row is authoritative for the durable principal. This also translates
	// legacy completed response JSON, whose old participantWid member represented
	// the same frozen provider WID, without binding an identity to that row.
	receipt.Response.CreatorIdentityID = receipt.CreatorIdentityID
	receipt.Response.ProviderWID = receipt.ProviderWID
	return receipt, true, nil
}

func validateRequiredCreatorAddPrincipal(
	idempotencyKey string,
	childChatID string,
	creatorIdentityID string,
	payloadSHA256 string,
) error {
	childChatID = strings.TrimSpace(childChatID)
	creatorIdentityID = strings.TrimSpace(creatorIdentityID)
	if childChatID == "" || creatorIdentityID == "" {
		return errors.New("required creator child and identity id are required")
	}
	if strings.TrimSpace(idempotencyKey) != requiredCreatorAddIdempotencyKey(childChatID, creatorIdentityID) {
		return errors.New("required creator idempotency key does not match the child and creator identity")
	}
	if strings.TrimSpace(payloadSHA256) != requiredCreatorAddPayloadSHA256(childChatID, creatorIdentityID) {
		return errors.New("required creator payload does not match the child and creator identity")
	}
	return nil
}

func requiredCreatorClaimTokenSHA256(claimToken string) string {
	digest := sha256.Sum256([]byte(strings.TrimSpace(claimToken)))
	return hex.EncodeToString(digest[:])
}
