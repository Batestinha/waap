package daemon

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"time"

	"github.com/lib/pq"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

const maxArchiveShadowMutationBatch = 1000
const maxObjectStateEventReadback = 5000

type pollCreationRecord struct {
	AccountID                   string
	CanonicalMessageID          string
	StanzaID                    string
	ChatID                      string
	CreatorWID                  string
	Options                     []pollOptionRecord
	CreatedAt                   time.Time
	VoteHistoryStartedAt        *time.Time
	VoteReceiptHistoryStartedAt *time.Time
	OutboundState               string
}

const (
	outboundPollCreationPending  = "pending"
	outboundPollCreationAccepted = "accepted"
)

type pollOptionRecord struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Number int    `json:"number,omitempty"`
}

type archiveShadowMutation struct {
	PollCreations     int64
	ObjectStateEvents int64
}

type outboundPollSendAttempt struct {
	Status            string
	NewlyInserted     bool
	ClaimToken        string
	PayloadSHA256     string
	ProviderMessageID string
	HistoryHoldOwner  string
	MessageID         string
	RemoteChatID      string
	AcceptedAt        *time.Time
	ReleasedAt        *time.Time
}

type requiredCreatorAddReceipt struct {
	State               string
	ExecutionAuthorized bool
	ChildChatID         string
	CreatorIdentityID   string
	ProviderWID         string
	PayloadSHA256       string
	ClaimTokenSHA256    string
	Outcome             string
	Response            rpc.RequiredGroupCreatorAddResult
}

type requiredCreatorReceiptRegistry interface {
	ClaimRequiredCreatorAdd(context.Context, string, string, rpc.RequiredGroupCreatorAddClaimMode, string, string, string, string, string) (requiredCreatorAddReceipt, error)
	BeginRequiredCreatorAdd(context.Context, string, string, string, string, string, string, string) error
	CompleteRequiredCreatorAdd(context.Context, string, string, string, string, string, string, rpc.RequiredGroupCreatorAddResult) (requiredCreatorAddReceipt, error)
}

func (result archiveShadowMutation) Deleted() int64 {
	return result.PollCreations + result.ObjectStateEvents
}

type pollRegistry interface {
	RegisterCreation(context.Context, pollCreationRecord) error
	RegisterPendingOutboundCreation(context.Context, pollCreationRecord) error
	PromotePendingOutboundCreation(context.Context, string, string, time.Time) error
	ResolveCreation(context.Context, string, string) (pollCreationRecord, bool, error)
	StorePollVote(context.Context, string, *rpc.PollVoteUpdate) error
	ReadVotes(context.Context, string, string, *time.Time) (pollCreationRecord, []rpc.PollVoteUpdate, time.Time, bool, error)
	ClaimOutboundPollSend(context.Context, string, string, string, string, string, string, string) (outboundPollSendAttempt, error)
	AcceptOutboundPollSend(context.Context, string, string, string, string, string, string, time.Time) (outboundPollSendAttempt, error)
	ReleaseOutboundPollSendClaim(context.Context, string, string, string, string) error
	ReleaseOutboundPollSendReceipt(context.Context, string, string, string, string) (bool, error)
	ReleaseOutboundPollSendReceiptsByOwner(context.Context, string, string) (int64, error)
	ReactivateOutboundPollSendHistoryOwner(context.Context, string, string) (bool, error)
	WithOutboundPollSendHistoryOwner(context.Context, string, string, string, string, string, func() error) error
	ReadOutboundPollSend(context.Context, string, string, string) (outboundPollSendAttempt, bool, error)
	StoreObjectStateEvent(context.Context, string, rpc.ObjectStateUpdate) error
	ReadObjectStateEvents(context.Context, string, string, int) ([]rpc.PollVoteUpdate, []rpc.ObjectStateUpdate, error)
	AcknowledgeObjectStateEvents(context.Context, string, []string) (int64, error)
	DeleteArchiveShadows(context.Context, string, []string, []string) (archiveShadowMutation, error)
	PruneArchiveShadows(context.Context, string, time.Time, int) (archiveShadowMutation, error)
}

type sqlContextExecutor interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

type sqlPollQueryer interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

type sqlPollRegistry struct {
	db                      *sql.DB
	quickReplyWriteFailures atomic.Uint64
}

func openSQLPollRegistry(ctx context.Context, dialect string, dsn string) (*sqlPollRegistry, error) {
	if dialect != "postgres" {
		return nil, fmt.Errorf("durable poll registry requires postgres, got %q", dialect)
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		return nil, fmt.Errorf("open durable poll registry: %w", err)
	}
	registry := &sqlPollRegistry{db: db}
	if err := registry.migrate(ctx); err != nil {
		_ = db.Close()
		return nil, err
	}
	if err := registry.migrateInbound(ctx); err != nil {
		_ = db.Close()
		return nil, err
	}
	if err := registry.migrateCommunityMutationLedger(ctx); err != nil {
		_ = db.Close()
		return nil, err
	}
	return registry, nil
}

func (s *sqlPollRegistry) migrate(ctx context.Context) error {
	statements := []string{
		`CREATE TABLE IF NOT EXISTS wabp_sensitive_message_provenance (
   account_id TEXT NOT NULL,
   provider_message_id TEXT NOT NULL,
   created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
   PRIMARY KEY (account_id,provider_message_id)
  )`,
		`CREATE TABLE IF NOT EXISTS wabp_poll_creations (
			account_id TEXT NOT NULL,
			canonical_message_id TEXT NOT NULL,
			stanza_id TEXT NOT NULL,
			chat_id TEXT NOT NULL,
			creator_wid TEXT NOT NULL,
			options_json JSONB NOT NULL,
			created_at TIMESTAMPTZ NOT NULL,
			outbound_state TEXT CHECK (outbound_state IN ('pending', 'accepted')),
			PRIMARY KEY (account_id, canonical_message_id),
			UNIQUE (account_id, stanza_id)
		)`,
		`ALTER TABLE wabp_poll_creations
			ADD COLUMN IF NOT EXISTS vote_history_started_at TIMESTAMPTZ`,
		`ALTER TABLE wabp_poll_creations
			ADD COLUMN IF NOT EXISTS vote_receipt_history_started_at TIMESTAMPTZ`,
		`ALTER TABLE wabp_poll_creations
			ADD COLUMN IF NOT EXISTS outbound_state TEXT`,
		`DO $$
		BEGIN
			IF NOT EXISTS (
				SELECT 1 FROM pg_constraint
				WHERE conname = 'wabp_poll_creations_outbound_state_check'
					AND conrelid = 'wabp_poll_creations'::regclass
			) THEN
				ALTER TABLE wabp_poll_creations
					ADD CONSTRAINT wabp_poll_creations_outbound_state_check
					CHECK (outbound_state IN ('pending', 'accepted'));
			END IF;
		END $$`,
		`CREATE TABLE IF NOT EXISTS wabp_poll_votes (
			account_id TEXT NOT NULL,
			canonical_message_id TEXT NOT NULL,
			source_wa_msg_id TEXT NOT NULL DEFAULT '',
			voter_wid TEXT NOT NULL,
			poll_chat_id TEXT NOT NULL,
			from_me BOOLEAN,
			selected_options_json JSONB NOT NULL,
			selected_option_ids_json JSONB NOT NULL,
			selected_option_names_json JSONB NOT NULL,
			selected_option_numbers_json JSONB NOT NULL,
			interacted_at TIMESTAMPTZ NOT NULL,
			PRIMARY KEY (account_id, canonical_message_id, voter_wid),
			FOREIGN KEY (account_id, canonical_message_id)
				REFERENCES wabp_poll_creations(account_id, canonical_message_id)
				ON DELETE CASCADE
		)`,
		`ALTER TABLE wabp_poll_votes
			ADD COLUMN IF NOT EXISTS source_wa_msg_id TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE wabp_poll_votes
			ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ`,
		`ALTER TABLE wabp_poll_votes
			ADD COLUMN IF NOT EXISTS payload_completeness INTEGER NOT NULL DEFAULT 0`,
		`CREATE INDEX IF NOT EXISTS wabp_poll_votes_poll_idx
			ON wabp_poll_votes(account_id, canonical_message_id, interacted_at)`,
		`CREATE TABLE IF NOT EXISTS wabp_poll_vote_history (
			revision_id BIGSERIAL NOT NULL,
			account_id TEXT NOT NULL,
			canonical_message_id TEXT NOT NULL,
			source_wa_msg_id TEXT NOT NULL,
			voter_wid TEXT NOT NULL,
			poll_chat_id TEXT NOT NULL,
			from_me BOOLEAN,
			selected_options_json JSONB NOT NULL,
			selected_option_ids_json JSONB NOT NULL,
			selected_option_names_json JSONB NOT NULL,
			selected_option_numbers_json JSONB NOT NULL,
			interacted_at TIMESTAMPTZ NOT NULL,
			received_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
			payload_completeness INTEGER NOT NULL DEFAULT 0,
			FOREIGN KEY (account_id, canonical_message_id)
				REFERENCES wabp_poll_creations(account_id, canonical_message_id)
				ON DELETE CASCADE
		)`,
		`ALTER TABLE wabp_poll_vote_history
			ADD COLUMN IF NOT EXISTS revision_id BIGSERIAL`,
		`ALTER TABLE wabp_poll_vote_history
			DROP CONSTRAINT IF EXISTS wabp_poll_vote_history_pkey`,
		`CREATE UNIQUE INDEX IF NOT EXISTS wabp_poll_vote_history_revision_idx
			ON wabp_poll_vote_history(
				account_id, canonical_message_id, voter_wid, source_wa_msg_id, revision_id
			)`,
		`ALTER TABLE wabp_poll_vote_history
			ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ`,
		`ALTER TABLE wabp_poll_vote_history
			ALTER COLUMN received_at SET DEFAULT clock_timestamp()`,
		`UPDATE wabp_poll_vote_history
			SET received_at = clock_timestamp()
			WHERE received_at IS NULL`,
		`ALTER TABLE wabp_poll_vote_history
			ALTER COLUMN received_at SET NOT NULL`,
		`CREATE INDEX IF NOT EXISTS wabp_poll_vote_history_receipt_idx
			ON wabp_poll_vote_history(
				account_id, canonical_message_id, received_at, voter_wid,
				interacted_at DESC, source_wa_msg_id DESC, revision_id DESC
			)`,
		`WITH source_order AS (
			SELECT account_id, canonical_message_id, voter_wid, source_wa_msg_id,
				(array_agg(interacted_at ORDER BY received_at, revision_id))[1] AS interacted_at,
				MIN(received_at) AS received_at
			FROM wabp_poll_vote_history
			GROUP BY account_id, canonical_message_id, voter_wid, source_wa_msg_id
		), source_payload AS (
			SELECT DISTINCT ON (
				history.account_id, history.canonical_message_id,
				history.voter_wid, history.source_wa_msg_id
			)
				history.account_id, history.canonical_message_id,
				history.source_wa_msg_id, history.voter_wid, history.poll_chat_id,
				history.from_me, history.selected_options_json,
				history.selected_option_ids_json, history.selected_option_names_json,
				history.selected_option_numbers_json, source_order.interacted_at,
				source_order.received_at, history.payload_completeness
			FROM wabp_poll_vote_history AS history
			JOIN source_order
				ON source_order.account_id = history.account_id
				AND source_order.canonical_message_id = history.canonical_message_id
				AND source_order.voter_wid = history.voter_wid
				AND source_order.source_wa_msg_id = history.source_wa_msg_id
			ORDER BY history.account_id, history.canonical_message_id,
				history.voter_wid, history.source_wa_msg_id,
				history.payload_completeness DESC, history.received_at DESC,
				history.revision_id DESC
		), latest_votes AS (
			SELECT DISTINCT ON (account_id, canonical_message_id, voter_wid)
				account_id, canonical_message_id, source_wa_msg_id, voter_wid,
				poll_chat_id, from_me, selected_options_json,
				selected_option_ids_json, selected_option_names_json,
				selected_option_numbers_json, interacted_at, received_at,
				payload_completeness
			FROM source_payload
			ORDER BY account_id, canonical_message_id, voter_wid,
				interacted_at DESC, received_at DESC, source_wa_msg_id DESC
		)
		INSERT INTO wabp_poll_votes (
			account_id, canonical_message_id, source_wa_msg_id, voter_wid,
			poll_chat_id, from_me, selected_options_json, selected_option_ids_json,
			selected_option_names_json, selected_option_numbers_json, interacted_at,
			received_at, payload_completeness
		)
		SELECT account_id, canonical_message_id, source_wa_msg_id, voter_wid,
			poll_chat_id, from_me, selected_options_json, selected_option_ids_json,
			selected_option_names_json, selected_option_numbers_json, interacted_at,
			received_at, payload_completeness
		FROM latest_votes
		ON CONFLICT (account_id, canonical_message_id, voter_wid)
		DO UPDATE SET
			source_wa_msg_id = EXCLUDED.source_wa_msg_id,
			poll_chat_id = EXCLUDED.poll_chat_id,
			from_me = EXCLUDED.from_me,
			selected_options_json = EXCLUDED.selected_options_json,
			selected_option_ids_json = EXCLUDED.selected_option_ids_json,
			selected_option_names_json = EXCLUDED.selected_option_names_json,
			selected_option_numbers_json = EXCLUDED.selected_option_numbers_json,
			interacted_at = EXCLUDED.interacted_at,
			received_at = EXCLUDED.received_at,
			payload_completeness = EXCLUDED.payload_completeness`,
		`CREATE TABLE IF NOT EXISTS wabp_poll_vote_ordering_review (
			account_id TEXT NOT NULL,
			canonical_message_id TEXT NOT NULL,
			voter_wid TEXT NOT NULL,
			interaction_second TIMESTAMPTZ NOT NULL,
			source_wa_msg_ids_json JSONB NOT NULL,
			reason TEXT NOT NULL,
			detected_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
			resolved_at TIMESTAMPTZ,
			PRIMARY KEY (account_id, canonical_message_id, voter_wid, interaction_second)
		)`,
		`INSERT INTO wabp_poll_vote_ordering_review (
			account_id, canonical_message_id, voter_wid, interaction_second,
			source_wa_msg_ids_json, reason
		)
		SELECT history.account_id, history.canonical_message_id, history.voter_wid,
			date_trunc('second', history.interacted_at),
			to_jsonb(array_agg(DISTINCT history.source_wa_msg_id ORDER BY history.source_wa_msg_id)),
			'legacy_same_second_receipt_order_unrecoverable'
		FROM wabp_poll_vote_history AS history
		JOIN wabp_poll_creations AS creation
			ON creation.account_id = history.account_id
			AND creation.canonical_message_id = history.canonical_message_id
		WHERE creation.vote_receipt_history_started_at IS NULL
		GROUP BY history.account_id, history.canonical_message_id, history.voter_wid,
			date_trunc('second', history.interacted_at)
		HAVING COUNT(DISTINCT history.source_wa_msg_id) > 1
		ON CONFLICT (account_id, canonical_message_id, voter_wid, interaction_second)
		DO UPDATE SET
			source_wa_msg_ids_json = EXCLUDED.source_wa_msg_ids_json,
			reason = EXCLUDED.reason`,
		`CREATE TABLE IF NOT EXISTS wabp_outbound_poll_sends (
			account_id TEXT NOT NULL,
			chat_id TEXT NOT NULL,
			idempotency_key TEXT NOT NULL,
			payload_sha256 TEXT NOT NULL,
			provider_message_id TEXT NOT NULL,
			history_hold_owner TEXT,
			status TEXT NOT NULL CHECK (status IN ('pending', 'accepted')),
			claim_token TEXT,
			lease_expires_at TIMESTAMPTZ,
			message_id TEXT,
			remote_chat_id TEXT,
			accepted_at TIMESTAMPTZ,
			released_at TIMESTAMPTZ,
			created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
			updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
			PRIMARY KEY (account_id, chat_id, idempotency_key),
			CHECK (
				(status = 'accepted' AND message_id IS NOT NULL AND remote_chat_id IS NOT NULL
					AND accepted_at IS NOT NULL AND claim_token IS NULL AND lease_expires_at IS NULL)
				OR status = 'pending'
			)
		)`,
		`ALTER TABLE wabp_outbound_poll_sends
			ADD COLUMN IF NOT EXISTS history_hold_owner TEXT`,
		`ALTER TABLE wabp_outbound_poll_sends
			ADD COLUMN IF NOT EXISTS released_at TIMESTAMPTZ`,
		`CREATE INDEX IF NOT EXISTS wabp_outbound_poll_sends_active_history_hold_idx
			ON wabp_outbound_poll_sends(account_id, provider_message_id)
			WHERE history_hold_owner IS NOT NULL AND released_at IS NULL`,
		`CREATE UNIQUE INDEX IF NOT EXISTS wabp_outbound_poll_sends_released_tombstone_idx
			ON wabp_outbound_poll_sends(account_id, provider_message_id, history_hold_owner)
			WHERE history_hold_owner IS NOT NULL AND released_at IS NOT NULL`,
		`CREATE TABLE IF NOT EXISTS wabp_outbound_poll_history_owner_fences (
			account_id TEXT NOT NULL,
			history_hold_owner TEXT NOT NULL,
			fenced_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
			PRIMARY KEY (account_id, history_hold_owner)
		)`,
		`CREATE TABLE IF NOT EXISTS wabp_required_creator_add_receipts (
			account_id TEXT NOT NULL,
			idempotency_key TEXT NOT NULL,
			child_chat_id TEXT NOT NULL,
			creator_identity_id TEXT,
			provider_wid TEXT NOT NULL,
			payload_sha256 TEXT NOT NULL,
			state TEXT NOT NULL CHECK (state IN ('claimed', 'executing', 'completed')),
			claim_token_sha256 TEXT,
			outcome TEXT CHECK (outcome IN ('added', 'invited', 'action_required')),
			response_json JSONB,
			created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
			updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
			PRIMARY KEY (account_id, idempotency_key),
			CHECK (
				(state = 'claimed' AND claim_token_sha256 IS NOT NULL AND outcome IS NULL AND response_json IS NULL)
				OR (state = 'executing' AND claim_token_sha256 IS NULL AND outcome IS NULL AND response_json IS NULL)
				OR (state = 'completed' AND claim_token_sha256 IS NULL AND outcome IS NOT NULL AND response_json IS NOT NULL)
			)
		)`,
		`DO $$
		BEGIN
			IF EXISTS (
				SELECT 1 FROM information_schema.columns
				WHERE table_schema = current_schema()
					AND table_name = 'wabp_required_creator_add_receipts'
					AND column_name = 'creator_wid'
			) AND NOT EXISTS (
				SELECT 1 FROM information_schema.columns
				WHERE table_schema = current_schema()
					AND table_name = 'wabp_required_creator_add_receipts'
					AND column_name = 'provider_wid'
			) THEN
				ALTER TABLE wabp_required_creator_add_receipts
					RENAME COLUMN creator_wid TO provider_wid;
			END IF;
		END $$`,
		`ALTER TABLE wabp_required_creator_add_receipts
			ADD COLUMN IF NOT EXISTS creator_identity_id TEXT`,
		`CREATE INDEX IF NOT EXISTS wabp_required_creator_add_receipts_child_idx
			ON wabp_required_creator_add_receipts(account_id, child_chat_id, provider_wid)`,
		`CREATE INDEX IF NOT EXISTS wabp_required_creator_add_receipts_identity_idx
			ON wabp_required_creator_add_receipts(account_id, child_chat_id, creator_identity_id)`,
		`CREATE TABLE IF NOT EXISTS wabp_object_state_events (
			account_id TEXT NOT NULL,
			source_wa_msg_id TEXT NOT NULL,
			target_wa_msg_id TEXT NOT NULL,
			chat_id TEXT NOT NULL,
			event_kind TEXT NOT NULL,
			payload_json JSONB NOT NULL,
			payload_completeness INTEGER NOT NULL DEFAULT 0,
			occurred_at TIMESTAMPTZ NOT NULL,
			PRIMARY KEY (account_id, source_wa_msg_id)
		)`,
		`ALTER TABLE wabp_object_state_events
			ADD COLUMN IF NOT EXISTS payload_completeness INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE wabp_object_state_events
			ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ`,
		`CREATE INDEX IF NOT EXISTS wabp_object_state_events_chat_idx
			ON wabp_object_state_events(account_id, chat_id, occurred_at, source_wa_msg_id)`,
		`CREATE INDEX IF NOT EXISTS wabp_object_state_events_target_idx
			ON wabp_object_state_events(account_id, target_wa_msg_id)`,
		`CREATE TABLE IF NOT EXISTS wabp_sent_events (
			account_id TEXT NOT NULL,
			stanza_id TEXT NOT NULL,
			chat_id TEXT NOT NULL,
			event_proto BYTEA NOT NULL,
			updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
			PRIMARY KEY (account_id, stanza_id)
		)`,
		`CREATE TABLE IF NOT EXISTS wabp_quick_replies (
			device_id TEXT NOT NULL,
			reply_id TEXT NOT NULL,
			shortcut TEXT NOT NULL,
			message TEXT NOT NULL,
			PRIMARY KEY (device_id, reply_id)
		)`,
		`CREATE TABLE IF NOT EXISTS wabp_event_call_links (
			account_id TEXT NOT NULL,
			stanza_id TEXT NOT NULL,
			media TEXT NOT NULL,
			start_time BIGINT NOT NULL,
			link TEXT,
			PRIMARY KEY (account_id, stanza_id)
		)`,
		`CREATE TABLE IF NOT EXISTS wabp_sent_images (
			account_id TEXT NOT NULL,
			stanza_id TEXT NOT NULL,
			chat_id TEXT NOT NULL,
			image_proto BYTEA NOT NULL,
			sent_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
			PRIMARY KEY (account_id, stanza_id)
		)`,
		`CREATE INDEX IF NOT EXISTS wabp_sent_images_age_idx ON wabp_sent_images(account_id, sent_at)`,
	}
	for _, statement := range statements {
		if _, err := s.db.ExecContext(ctx, statement); err != nil {
			return fmt.Errorf("migrate durable poll registry: %w", err)
		}
	}
	return nil
}

func (s *sqlPollRegistry) RegisterCreation(ctx context.Context, creation pollCreationRecord) error {
	optionsJSON, err := json.Marshal(creation.Options)
	if err != nil {
		return fmt.Errorf("encode poll options: %w", err)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin poll creation registration: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	if err := lockOutboundPollProviderMessage(ctx, tx, creation.AccountID, creation.StanzaID); err != nil {
		return err
	}
	released, err := outboundPollProviderMessageReleased(
		ctx, tx, creation.AccountID, creation.StanzaID,
	)
	if err != nil {
		return err
	}
	if released {
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("commit suppressed released poll creation registration: %w", err)
		}
		return nil
	}
	_, err = tx.ExecContext(ctx, `
		INSERT INTO wabp_poll_creations (
			account_id, canonical_message_id, stanza_id, chat_id, creator_wid, options_json,
			created_at, vote_history_started_at, vote_receipt_history_started_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
		ON CONFLICT (account_id, stanza_id) DO UPDATE SET
			chat_id = CASE
				WHEN wabp_poll_creations.outbound_state IS NULL THEN EXCLUDED.chat_id
				ELSE wabp_poll_creations.chat_id
			END,
			creator_wid = CASE
				WHEN wabp_poll_creations.outbound_state IS NULL THEN EXCLUDED.creator_wid
				ELSE wabp_poll_creations.creator_wid
			END,
			options_json = CASE
				WHEN wabp_poll_creations.outbound_state IS NULL THEN EXCLUDED.options_json
				ELSE wabp_poll_creations.options_json
			END
	`, creation.AccountID, creation.CanonicalMessageID, creation.StanzaID, creation.ChatID,
		creation.CreatorWID, optionsJSON, creation.CreatedAt, creation.VoteHistoryStartedAt,
		creation.VoteReceiptHistoryStartedAt)
	if err != nil {
		return fmt.Errorf("register poll creation %q: %w", creation.CanonicalMessageID, err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit poll creation registration %q: %w", creation.CanonicalMessageID, err)
	}
	return nil
}

func (s *sqlPollRegistry) RegisterPendingOutboundCreation(
	ctx context.Context,
	creation pollCreationRecord,
) error {
	if creation.VoteHistoryStartedAt == nil || creation.VoteReceiptHistoryStartedAt == nil {
		return errors.New("pending outbound poll creation requires authoritative vote history start markers")
	}
	optionsJSON, err := json.Marshal(creation.Options)
	if err != nil {
		return fmt.Errorf("encode pending outbound poll options: %w", err)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin pending outbound poll creation registration: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	if err := lockOutboundPollProviderMessage(ctx, tx, creation.AccountID, creation.StanzaID); err != nil {
		return err
	}
	released, err := outboundPollProviderMessageReleased(
		ctx, tx, creation.AccountID, creation.StanzaID,
	)
	if err != nil {
		return err
	}
	if released {
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("commit suppressed released pending poll creation: %w", err)
		}
		return nil
	}
	result, err := tx.ExecContext(ctx, `
		INSERT INTO wabp_poll_creations (
			account_id, canonical_message_id, stanza_id, chat_id, creator_wid, options_json,
			created_at, vote_history_started_at, vote_receipt_history_started_at, outbound_state
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending')
		ON CONFLICT (account_id, stanza_id) DO NOTHING
	`, creation.AccountID, creation.CanonicalMessageID, creation.StanzaID, creation.ChatID,
		creation.CreatorWID, optionsJSON, creation.CreatedAt, creation.VoteHistoryStartedAt,
		creation.VoteReceiptHistoryStartedAt)
	if err != nil {
		return fmt.Errorf("register pending outbound poll creation %q: %w", creation.CanonicalMessageID, err)
	}
	inserted, err := result.RowsAffected()
	if err != nil {
		return fmt.Errorf("inspect pending outbound poll creation registration: %w", err)
	}
	if inserted == 1 {
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("commit pending outbound poll creation registration: %w", err)
		}
		return nil
	}
	existing, found, err := resolvePollCreation(ctx, tx, creation.AccountID, creation.StanzaID)
	if err != nil {
		return err
	}
	if !found || (existing.OutboundState != outboundPollCreationPending &&
		existing.OutboundState != outboundPollCreationAccepted) ||
		existing.ChatID != creation.ChatID || !pollOptionsEqual(existing.Options, creation.Options) {
		return errors.New("deterministic poll message id is already registered with incompatible content")
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit pending outbound poll creation registration: %w", err)
	}
	return nil
}

func outboundPollProviderMessageReleased(
	ctx context.Context,
	queryer sqlPollQueryer,
	accountID string,
	providerMessageID string,
) (bool, error) {
	var released bool
	if err := queryer.QueryRowContext(ctx, `
		SELECT EXISTS (
			SELECT 1
			FROM wabp_outbound_poll_sends
			WHERE account_id = $1 AND provider_message_id = $2 AND released_at IS NOT NULL
		)
	`, strings.TrimSpace(accountID), pollStanzaID(providerMessageID)).Scan(&released); err != nil {
		return false, fmt.Errorf("read outbound poll receipt tombstone: %w", err)
	}
	return released, nil
}

func (s *sqlPollRegistry) PromotePendingOutboundCreation(
	ctx context.Context,
	accountID string,
	messageID string,
	acceptedAt time.Time,
) error {
	stanzaID := pollStanzaID(messageID)
	result, err := s.db.ExecContext(ctx, `
		UPDATE wabp_poll_creations
		SET outbound_state = 'accepted', created_at = $3
		WHERE account_id = $1 AND (canonical_message_id = $2 OR stanza_id = $4)
			AND outbound_state = 'pending'
			AND vote_history_started_at IS NOT NULL
			AND vote_receipt_history_started_at IS NOT NULL
	`, strings.TrimSpace(accountID), strings.TrimSpace(messageID), acceptedAt.UTC(), stanzaID)
	if err != nil {
		return fmt.Errorf("promote pending outbound poll creation %q: %w", messageID, err)
	}
	updated, err := result.RowsAffected()
	if err != nil {
		return fmt.Errorf("inspect pending outbound poll promotion: %w", err)
	}
	if updated == 1 {
		return nil
	}
	existing, found, err := s.ResolveCreation(ctx, accountID, messageID)
	if err != nil {
		return err
	}
	if found && existing.OutboundState == outboundPollCreationAccepted {
		return nil
	}
	return fmt.Errorf("pending outbound poll creation %q is unavailable for promotion", messageID)
}

func pollOptionsEqual(left []pollOptionRecord, right []pollOptionRecord) bool {
	if len(left) != len(right) {
		return false
	}
	for index := range left {
		if left[index] != right[index] {
			return false
		}
	}
	return true
}

func (s *sqlPollRegistry) ResolveCreation(
	ctx context.Context,
	accountID string,
	messageID string,
) (pollCreationRecord, bool, error) {
	return resolvePollCreation(ctx, s.db, accountID, messageID)
}

func resolvePollCreation(
	ctx context.Context,
	queryer sqlPollQueryer,
	accountID string,
	messageID string,
) (pollCreationRecord, bool, error) {
	stanzaID := pollStanzaID(messageID)
	row := queryer.QueryRowContext(ctx, `
		SELECT account_id, canonical_message_id, stanza_id, chat_id, creator_wid, options_json,
			created_at, vote_history_started_at, vote_receipt_history_started_at,
			COALESCE(outbound_state, '')
		FROM wabp_poll_creations
		WHERE account_id = $1
			AND (canonical_message_id = $2 OR stanza_id = $3)
		ORDER BY CASE WHEN canonical_message_id = $2 THEN 0 ELSE 1 END
		LIMIT 1
	`, strings.TrimSpace(accountID), strings.TrimSpace(messageID), stanzaID)
	var creation pollCreationRecord
	var optionsJSON []byte
	if err := row.Scan(
		&creation.AccountID,
		&creation.CanonicalMessageID,
		&creation.StanzaID,
		&creation.ChatID,
		&creation.CreatorWID,
		&optionsJSON,
		&creation.CreatedAt,
		&creation.VoteHistoryStartedAt,
		&creation.VoteReceiptHistoryStartedAt,
		&creation.OutboundState,
	); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return pollCreationRecord{}, false, nil
		}
		return pollCreationRecord{}, false, fmt.Errorf("resolve poll creation %q: %w", messageID, err)
	}
	if err := json.Unmarshal(optionsJSON, &creation.Options); err != nil {
		return pollCreationRecord{}, false, fmt.Errorf("decode poll options for %q: %w", creation.CanonicalMessageID, err)
	}
	return creation, true, nil
}

func storeCurrentPollVote(
	ctx context.Context,
	executor sqlContextExecutor,
	accountID string,
	vote rpc.PollVoteUpdate,
) error {
	optionsJSON, err := json.Marshal(vote.SelectedOptions)
	if err != nil {
		return fmt.Errorf("encode selected poll options: %w", err)
	}
	optionIDsJSON, err := json.Marshal(vote.SelectedOptionIDs)
	if err != nil {
		return fmt.Errorf("encode selected poll option ids: %w", err)
	}
	optionNamesJSON, err := json.Marshal(vote.SelectedOptionNames)
	if err != nil {
		return fmt.Errorf("encode selected poll option names: %w", err)
	}
	optionNumbersJSON, err := json.Marshal(vote.SelectedOptionNumbers)
	if err != nil {
		return fmt.Errorf("encode selected poll option numbers: %w", err)
	}
	interactedAt, err := time.Parse(time.RFC3339Nano, vote.InteractedAt)
	if err != nil {
		return fmt.Errorf("parse poll vote interaction time: %w", err)
	}
	receivedAt, err := time.Parse(time.RFC3339Nano, vote.ReceivedAt)
	if err != nil {
		return fmt.Errorf("parse poll vote receipt time: %w", err)
	}
	payloadCompleteness := pollVoteEventCompleteness(vote)
	_, err = executor.ExecContext(ctx, `
		INSERT INTO wabp_poll_votes (
			account_id, canonical_message_id, source_wa_msg_id, voter_wid, poll_chat_id, from_me,
			selected_options_json, selected_option_ids_json, selected_option_names_json,
			selected_option_numbers_json, interacted_at, received_at, payload_completeness
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
		ON CONFLICT (account_id, canonical_message_id, voter_wid) DO UPDATE SET
			source_wa_msg_id = EXCLUDED.source_wa_msg_id,
			poll_chat_id = EXCLUDED.poll_chat_id,
			from_me = EXCLUDED.from_me,
			selected_options_json = EXCLUDED.selected_options_json,
			selected_option_ids_json = EXCLUDED.selected_option_ids_json,
			selected_option_names_json = EXCLUDED.selected_option_names_json,
			selected_option_numbers_json = EXCLUDED.selected_option_numbers_json,
			interacted_at = CASE
				WHEN EXCLUDED.source_wa_msg_id = wabp_poll_votes.source_wa_msg_id
					THEN wabp_poll_votes.interacted_at
				ELSE EXCLUDED.interacted_at
			END,
			received_at = CASE
				WHEN EXCLUDED.source_wa_msg_id = wabp_poll_votes.source_wa_msg_id
					THEN COALESCE(wabp_poll_votes.received_at, EXCLUDED.received_at)
				ELSE EXCLUDED.received_at
			END,
			payload_completeness = EXCLUDED.payload_completeness
		WHERE (
				EXCLUDED.source_wa_msg_id = wabp_poll_votes.source_wa_msg_id
				AND EXCLUDED.payload_completeness > wabp_poll_votes.payload_completeness
			)
			OR (
				EXCLUDED.source_wa_msg_id <> wabp_poll_votes.source_wa_msg_id
				AND (
					EXCLUDED.interacted_at > wabp_poll_votes.interacted_at
					OR (
						EXCLUDED.interacted_at = wabp_poll_votes.interacted_at
						AND (
							wabp_poll_votes.received_at IS NULL
							OR EXCLUDED.received_at > wabp_poll_votes.received_at
							OR (
								EXCLUDED.received_at = wabp_poll_votes.received_at
								AND EXCLUDED.source_wa_msg_id > wabp_poll_votes.source_wa_msg_id
							)
						)
					)
				)
			)
	`, strings.TrimSpace(accountID), vote.PollWaMsgID, vote.SourceWaMsgID, vote.VoterWid, vote.PollChatID, vote.FromMe,
		optionsJSON, optionIDsJSON, optionNamesJSON, optionNumbersJSON, interactedAt, receivedAt,
		payloadCompleteness)
	if err != nil {
		return fmt.Errorf("persist poll vote for %q: %w", vote.PollWaMsgID, err)
	}
	return nil
}

func storeHistoricalPollVote(
	ctx context.Context,
	executor sqlContextExecutor,
	accountID string,
	vote rpc.PollVoteUpdate,
) error {
	optionsJSON, err := json.Marshal(vote.SelectedOptions)
	if err != nil {
		return fmt.Errorf("encode historical selected poll options: %w", err)
	}
	optionIDsJSON, err := json.Marshal(vote.SelectedOptionIDs)
	if err != nil {
		return fmt.Errorf("encode historical selected poll option ids: %w", err)
	}
	optionNamesJSON, err := json.Marshal(vote.SelectedOptionNames)
	if err != nil {
		return fmt.Errorf("encode historical selected poll option names: %w", err)
	}
	optionNumbersJSON, err := json.Marshal(vote.SelectedOptionNumbers)
	if err != nil {
		return fmt.Errorf("encode historical selected poll option numbers: %w", err)
	}
	interactedAt, err := time.Parse(time.RFC3339Nano, vote.InteractedAt)
	if err != nil {
		return fmt.Errorf("parse historical poll vote interaction time: %w", err)
	}
	receivedAt, err := time.Parse(time.RFC3339Nano, vote.ReceivedAt)
	if err != nil {
		return fmt.Errorf("parse historical poll vote receipt time: %w", err)
	}
	_, err = executor.ExecContext(ctx, `
		INSERT INTO wabp_poll_vote_history (
			account_id, canonical_message_id, source_wa_msg_id, voter_wid, poll_chat_id, from_me,
			selected_options_json, selected_option_ids_json, selected_option_names_json,
			selected_option_numbers_json, interacted_at, received_at, payload_completeness
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
	`, strings.TrimSpace(accountID), vote.PollWaMsgID, vote.SourceWaMsgID, vote.VoterWid, vote.PollChatID,
		vote.FromMe, optionsJSON, optionIDsJSON, optionNamesJSON, optionNumbersJSON, interactedAt, receivedAt,
		pollVoteEventCompleteness(vote))
	if err != nil {
		return fmt.Errorf("persist historical poll vote for %q: %w", vote.PollWaMsgID, err)
	}
	return nil
}

func (s *sqlPollRegistry) ReadVotes(
	ctx context.Context,
	accountID string,
	messageID string,
	asOf *time.Time,
) (pollCreationRecord, []rpc.PollVoteUpdate, time.Time, bool, error) {
	creation, found, err := s.ResolveCreation(ctx, accountID, messageID)
	if err != nil || !found {
		return creation, nil, time.Time{}, found, err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return pollCreationRecord{}, nil, time.Time{}, false, fmt.Errorf("begin durable poll vote read transaction: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	if err := lockPollReceiptHistory(ctx, tx, accountID, creation.CanonicalMessageID); err != nil {
		return pollCreationRecord{}, nil, time.Time{}, false, err
	}
	creation, found, err = resolvePollCreation(ctx, tx, accountID, creation.CanonicalMessageID)
	if err != nil || !found {
		return creation, nil, time.Time{}, found, err
	}
	var completeThrough time.Time
	if err := tx.QueryRowContext(ctx, `SELECT clock_timestamp()`).Scan(&completeThrough); err != nil {
		return pollCreationRecord{}, nil, time.Time{}, false, fmt.Errorf("read poll vote receipt watermark: %w", err)
	}
	completeThrough = completeThrough.UTC()
	if asOf != nil && (creation.VoteHistoryStartedAt == nil || creation.VoteReceiptHistoryStartedAt == nil ||
		asOf.Before(*creation.VoteHistoryStartedAt) || asOf.Before(*creation.VoteReceiptHistoryStartedAt)) {
		if err := tx.Commit(); err != nil {
			return pollCreationRecord{}, nil, completeThrough, false, fmt.Errorf("commit durable poll vote read transaction: %w", err)
		}
		return creation, []rpc.PollVoteUpdate{}, completeThrough, true, nil
	}
	query := `
		SELECT source_wa_msg_id, voter_wid, poll_chat_id, from_me, selected_options_json,
			selected_option_ids_json, selected_option_names_json,
			selected_option_numbers_json, interacted_at, received_at
		FROM wabp_poll_votes
		WHERE account_id = $1 AND canonical_message_id = $2
		ORDER BY interacted_at, received_at NULLS FIRST, voter_wid
	`
	args := []any{strings.TrimSpace(accountID), creation.CanonicalMessageID}
	if asOf != nil {
		query = `
			WITH source_order AS (
				SELECT voter_wid, source_wa_msg_id,
					(array_agg(interacted_at ORDER BY received_at, revision_id))[1] AS interacted_at,
					MIN(received_at) AS received_at
				FROM wabp_poll_vote_history
				WHERE account_id = $1 AND canonical_message_id = $2
				GROUP BY voter_wid, source_wa_msg_id
			), source_payload AS (
				SELECT DISTINCT ON (history.voter_wid, history.source_wa_msg_id)
					history.source_wa_msg_id, history.voter_wid, history.poll_chat_id,
					history.from_me, history.selected_options_json,
					history.selected_option_ids_json, history.selected_option_names_json,
					history.selected_option_numbers_json, source_order.interacted_at,
					source_order.received_at
				FROM wabp_poll_vote_history AS history
				JOIN source_order
					ON source_order.voter_wid = history.voter_wid
					AND source_order.source_wa_msg_id = history.source_wa_msg_id
				WHERE history.account_id = $1 AND history.canonical_message_id = $2
				ORDER BY history.voter_wid, history.source_wa_msg_id,
					history.payload_completeness DESC, history.received_at DESC,
					history.revision_id DESC
			), latest_votes AS (
				SELECT DISTINCT ON (voter_wid)
					source_wa_msg_id, voter_wid, poll_chat_id, from_me,
					selected_options_json, selected_option_ids_json,
					selected_option_names_json, selected_option_numbers_json,
					interacted_at, received_at
				FROM source_payload
				WHERE interacted_at <= $3 AND received_at <= $3
				ORDER BY voter_wid, interacted_at DESC, received_at DESC,
					source_wa_msg_id DESC
			)
			SELECT source_wa_msg_id, voter_wid, poll_chat_id, from_me, selected_options_json,
				selected_option_ids_json, selected_option_names_json,
				selected_option_numbers_json, interacted_at, received_at
			FROM latest_votes
			ORDER BY interacted_at, received_at, voter_wid
		`
		args = append(args, asOf.UTC())
	}
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return pollCreationRecord{}, nil, completeThrough, false, fmt.Errorf("read poll votes for %q: %w", creation.CanonicalMessageID, err)
	}
	defer rows.Close()
	votes := make([]rpc.PollVoteUpdate, 0)
	for rows.Next() {
		vote := rpc.PollVoteUpdate{
			PollWaMsgID: creation.CanonicalMessageID,
			PollChatID:  creation.ChatID,
		}
		var fromMe sql.NullBool
		var optionsJSON, optionIDsJSON, optionNamesJSON, optionNumbersJSON []byte
		var interactedAt time.Time
		var receivedAt sql.NullTime
		if err := rows.Scan(
			&vote.SourceWaMsgID,
			&vote.VoterWid,
			&vote.PollChatID,
			&fromMe,
			&optionsJSON,
			&optionIDsJSON,
			&optionNamesJSON,
			&optionNumbersJSON,
			&interactedAt,
			&receivedAt,
		); err != nil {
			return pollCreationRecord{}, nil, completeThrough, false, fmt.Errorf("scan poll vote for %q: %w", creation.CanonicalMessageID, err)
		}
		if fromMe.Valid {
			value := fromMe.Bool
			vote.FromMe = &value
		}
		if err := json.Unmarshal(optionsJSON, &vote.SelectedOptions); err != nil {
			return pollCreationRecord{}, nil, completeThrough, false, fmt.Errorf("decode selected poll options: %w", err)
		}
		if err := json.Unmarshal(optionIDsJSON, &vote.SelectedOptionIDs); err != nil {
			return pollCreationRecord{}, nil, completeThrough, false, fmt.Errorf("decode selected poll option ids: %w", err)
		}
		if err := json.Unmarshal(optionNamesJSON, &vote.SelectedOptionNames); err != nil {
			return pollCreationRecord{}, nil, completeThrough, false, fmt.Errorf("decode selected poll option names: %w", err)
		}
		if err := json.Unmarshal(optionNumbersJSON, &vote.SelectedOptionNumbers); err != nil {
			return pollCreationRecord{}, nil, completeThrough, false, fmt.Errorf("decode selected poll option numbers: %w", err)
		}
		vote.InteractedAt = interactedAt.UTC().Format(time.RFC3339Nano)
		if receivedAt.Valid {
			vote.ReceivedAt = receivedAt.Time.UTC().Format(time.RFC3339Nano)
		}
		votes = append(votes, vote)
	}
	if err := rows.Err(); err != nil {
		return pollCreationRecord{}, nil, completeThrough, false, fmt.Errorf("iterate poll votes for %q: %w", creation.CanonicalMessageID, err)
	}
	if err := rows.Close(); err != nil {
		return pollCreationRecord{}, nil, completeThrough, false, fmt.Errorf("close poll vote read for %q: %w", creation.CanonicalMessageID, err)
	}
	if err := tx.Commit(); err != nil {
		return pollCreationRecord{}, nil, completeThrough, false, fmt.Errorf("commit durable poll vote read transaction: %w", err)
	}
	return creation, votes, completeThrough, true, nil
}

func lockPollReceiptHistory(
	ctx context.Context,
	executor sqlContextExecutor,
	accountID string,
	canonicalMessageID string,
) error {
	lockKey := postgresAdvisoryLockKey(
		"poll-receipt-history",
		strings.TrimSpace(accountID),
		strings.TrimSpace(canonicalMessageID),
	)
	if _, err := executor.ExecContext(
		ctx,
		`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
		lockKey,
	); err != nil {
		return fmt.Errorf("lock durable poll vote receipt history: %w", err)
	}
	return nil
}

func pollShadowDeletionKeys(messageIDs []string) ([]string, []string, error) {
	if len(messageIDs) > maxArchiveShadowMutationBatch {
		return nil, nil, fmt.Errorf("poll shadow delete batch exceeds %d messages", maxArchiveShadowMutationBatch)
	}
	canonicalIDs := make([]string, 0, len(messageIDs))
	stanzaIDs := make([]string, 0, len(messageIDs))
	seenCanonical := make(map[string]struct{}, len(messageIDs))
	seenStanza := make(map[string]struct{}, len(messageIDs))
	for _, raw := range messageIDs {
		messageID := strings.TrimSpace(raw)
		if messageID == "" {
			continue
		}
		if len(messageID) > 1024 {
			return nil, nil, errors.New("poll shadow message id is too long")
		}
		if _, exists := seenCanonical[messageID]; !exists {
			seenCanonical[messageID] = struct{}{}
			canonicalIDs = append(canonicalIDs, messageID)
		}
		stanzaID := pollStanzaID(messageID)
		if _, exists := seenStanza[stanzaID]; !exists {
			seenStanza[stanzaID] = struct{}{}
			stanzaIDs = append(stanzaIDs, stanzaID)
		}
	}
	return canonicalIDs, stanzaIDs, nil
}

func (s *sqlPollRegistry) StorePollVote(
	ctx context.Context,
	accountID string,
	vote *rpc.PollVoteUpdate,
) error {
	if vote == nil {
		return errors.New("poll vote state event is unavailable")
	}
	if strings.TrimSpace(vote.SourceWaMsgID) == "" || strings.TrimSpace(vote.PollWaMsgID) == "" ||
		strings.TrimSpace(vote.PollChatID) == "" || strings.TrimSpace(vote.VoterWid) == "" {
		return errors.New("poll vote state event identity is incomplete")
	}
	creation, found, err := s.ResolveCreation(ctx, accountID, vote.PollWaMsgID)
	if err != nil {
		return err
	}
	if !found {
		return fmt.Errorf("poll creation %q is not registered", vote.PollWaMsgID)
	}
	vote.PollWaMsgID = creation.CanonicalMessageID
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin durable poll vote transaction: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	if err := lockPollReceiptHistory(ctx, tx, accountID, vote.PollWaMsgID); err != nil {
		return err
	}
	if err := canonicalizePollVoteSourceOrder(ctx, tx, accountID, vote); err != nil {
		return err
	}
	occurredAt, err := time.Parse(time.RFC3339Nano, vote.InteractedAt)
	if err != nil {
		return fmt.Errorf("parse poll vote state event time: %w", err)
	}
	receivedAt, err := time.Parse(time.RFC3339Nano, vote.ReceivedAt)
	if err != nil {
		return fmt.Errorf("parse poll vote state receipt time: %w", err)
	}
	payloadJSON, err := json.Marshal(vote)
	if err != nil {
		return fmt.Errorf("encode poll vote state event: %w", err)
	}
	if err := flagAmbiguousCurrentPollVote(ctx, tx, accountID, *vote, occurredAt); err != nil {
		return err
	}
	if err := storeCurrentPollVote(ctx, tx, accountID, *vote); err != nil {
		return err
	}
	if err := storeHistoricalPollVote(ctx, tx, accountID, *vote); err != nil {
		return err
	}
	if err := storeObjectStateEvent(
		ctx,
		tx,
		accountID,
		vote.SourceWaMsgID,
		vote.PollWaMsgID,
		vote.PollChatID,
		"poll_vote",
		payloadJSON,
		pollVoteEventCompleteness(*vote),
		occurredAt,
		&receivedAt,
	); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit durable poll vote transaction: %w", err)
	}
	return nil
}

func canonicalizePollVoteSourceOrder(
	ctx context.Context,
	queryer sqlPollQueryer,
	accountID string,
	vote *rpc.PollVoteUpdate,
) error {
	var interactedAt, receivedAt time.Time
	interactionUsesReceiptFallback := vote.InteractedAt != "" && vote.InteractedAt == vote.ReceivedAt
	err := queryer.QueryRowContext(ctx, `
		SELECT interacted_at, received_at
		FROM wabp_poll_vote_history
		WHERE account_id = $1 AND canonical_message_id = $2
			AND voter_wid = $3 AND source_wa_msg_id = $4
		ORDER BY received_at, revision_id
		LIMIT 1
	`, strings.TrimSpace(accountID), vote.PollWaMsgID, vote.VoterWid, vote.SourceWaMsgID).Scan(
		&interactedAt,
		&receivedAt,
	)
	if err == nil {
		vote.InteractedAt = interactedAt.UTC().Format(time.RFC3339Nano)
		vote.ReceivedAt = receivedAt.UTC().Format(time.RFC3339Nano)
		return nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("read first durable poll vote receipt: %w", err)
	}
	if err := queryer.QueryRowContext(ctx, `SELECT clock_timestamp()`).Scan(&receivedAt); err != nil {
		return fmt.Errorf("capture first durable poll vote receipt: %w", err)
	}
	vote.ReceivedAt = receivedAt.UTC().Format(time.RFC3339Nano)
	if interactionUsesReceiptFallback {
		vote.InteractedAt = vote.ReceivedAt
	}
	return nil
}

func flagAmbiguousCurrentPollVote(
	ctx context.Context,
	executor sqlContextExecutor,
	accountID string,
	vote rpc.PollVoteUpdate,
	interactedAt time.Time,
) error {
	_, err := executor.ExecContext(ctx, `
		INSERT INTO wabp_poll_vote_ordering_review (
			account_id, canonical_message_id, voter_wid, interaction_second,
			source_wa_msg_ids_json, reason
		)
		SELECT $1, $2, $3, date_trunc('second', $5::timestamptz),
			to_jsonb(ARRAY[
				LEAST(source_wa_msg_id, $4),
				GREATEST(source_wa_msg_id, $4)
			]),
			'legacy_current_row_receipt_order_unrecoverable'
		FROM wabp_poll_votes
		WHERE account_id = $1 AND canonical_message_id = $2 AND voter_wid = $3
			AND source_wa_msg_id <> $4
			AND interacted_at = $5
			AND received_at IS NULL
		ON CONFLICT (account_id, canonical_message_id, voter_wid, interaction_second)
		DO UPDATE SET
			source_wa_msg_ids_json = EXCLUDED.source_wa_msg_ids_json,
			reason = EXCLUDED.reason
	`, strings.TrimSpace(accountID), vote.PollWaMsgID, vote.VoterWid, vote.SourceWaMsgID,
		interactedAt.UTC())
	if err != nil {
		return fmt.Errorf("flag ambiguous legacy poll vote ordering: %w", err)
	}
	return nil
}

func (s *sqlPollRegistry) StoreObjectStateEvent(
	ctx context.Context,
	accountID string,
	update rpc.ObjectStateUpdate,
) error {
	if strings.TrimSpace(update.SourceWaMsgID) == "" || strings.TrimSpace(update.TargetWaMsgID) == "" || strings.TrimSpace(update.ChatID) == "" {
		return errors.New("object state event identity is incomplete")
	}
	if update.Payload.Kind != "event_response" && update.Payload.Kind != "live_location" {
		return fmt.Errorf("unsupported object state event kind %q", update.Payload.Kind)
	}
	occurredAt, err := time.Parse(time.RFC3339Nano, update.OccurredAt)
	if err != nil {
		return fmt.Errorf("parse object state event time: %w", err)
	}
	payloadJSON, err := json.Marshal(update)
	if err != nil {
		return fmt.Errorf("encode object state event: %w", err)
	}
	return s.storeObjectStateEvent(
		ctx,
		accountID,
		update.SourceWaMsgID,
		update.TargetWaMsgID,
		update.ChatID,
		update.Payload.Kind,
		payloadJSON,
		objectStateEventCompleteness(update),
		occurredAt,
		nil,
	)
}

func (s *sqlPollRegistry) storeObjectStateEvent(
	ctx context.Context,
	accountID string,
	sourceWaMsgID string,
	targetWaMsgID string,
	chatID string,
	eventKind string,
	payloadJSON []byte,
	payloadCompleteness int,
	occurredAt time.Time,
	receivedAt *time.Time,
) error {
	return storeObjectStateEvent(
		ctx,
		s.db,
		accountID,
		sourceWaMsgID,
		targetWaMsgID,
		chatID,
		eventKind,
		payloadJSON,
		payloadCompleteness,
		occurredAt,
		receivedAt,
	)
}

func storeObjectStateEvent(
	ctx context.Context,
	executor sqlContextExecutor,
	accountID string,
	sourceWaMsgID string,
	targetWaMsgID string,
	chatID string,
	eventKind string,
	payloadJSON []byte,
	payloadCompleteness int,
	occurredAt time.Time,
	receivedAt *time.Time,
) error {
	var receivedAtValue any
	if receivedAt != nil {
		receivedAtValue = receivedAt.UTC()
	}
	_, err := executor.ExecContext(ctx, `
		INSERT INTO wabp_object_state_events (
			account_id, source_wa_msg_id, target_wa_msg_id, chat_id,
			event_kind, payload_json, payload_completeness, occurred_at, received_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
		ON CONFLICT (account_id, source_wa_msg_id) DO UPDATE SET
			payload_json = EXCLUDED.payload_json,
			payload_completeness = EXCLUDED.payload_completeness,
			occurred_at = CASE
				WHEN EXCLUDED.event_kind = 'poll_vote' THEN wabp_object_state_events.occurred_at
				ELSE LEAST(wabp_object_state_events.occurred_at, EXCLUDED.occurred_at)
			END,
			received_at = COALESCE(wabp_object_state_events.received_at, EXCLUDED.received_at)
		WHERE wabp_object_state_events.target_wa_msg_id = EXCLUDED.target_wa_msg_id
			AND wabp_object_state_events.chat_id = EXCLUDED.chat_id
			AND wabp_object_state_events.event_kind = EXCLUDED.event_kind
			AND EXCLUDED.payload_completeness > wabp_object_state_events.payload_completeness
	`, strings.TrimSpace(accountID), strings.TrimSpace(sourceWaMsgID), strings.TrimSpace(targetWaMsgID),
		strings.TrimSpace(chatID), eventKind, payloadJSON, payloadCompleteness, occurredAt.UTC(), receivedAtValue)
	if err != nil {
		return fmt.Errorf("persist %s state event %q: %w", eventKind, sourceWaMsgID, err)
	}
	return nil
}

func pollVoteEventCompleteness(vote rpc.PollVoteUpdate) int {
	score := 4
	if strings.TrimSpace(vote.VoterWid) != "" {
		score++
	}
	if vote.FromMe != nil {
		score++
	}
	for _, option := range vote.SelectedOptions {
		score++
		if strings.TrimSpace(option.ID) != "" {
			score += 2
		}
		if strings.TrimSpace(option.Name) != "" {
			score += 2
		}
		if option.Number > 0 {
			score++
		}
	}
	return score
}

func comparePollVoteOrder(left rpc.PollVoteUpdate, right rpc.PollVoteUpdate) int {
	leftInteraction := pollVoteOrderTime(left.InteractedAt)
	rightInteraction := pollVoteOrderTime(right.InteractedAt)
	if !leftInteraction.Equal(rightInteraction) {
		if leftInteraction.Before(rightInteraction) {
			return -1
		}
		return 1
	}
	leftReceipt := pollVoteOrderTime(left.ReceivedAt)
	rightReceipt := pollVoteOrderTime(right.ReceivedAt)
	if !leftReceipt.Equal(rightReceipt) {
		if leftReceipt.Before(rightReceipt) {
			return -1
		}
		return 1
	}
	return strings.Compare(left.SourceWaMsgID, right.SourceWaMsgID)
}

func pollVoteOrderTime(value string) time.Time {
	parsed, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return time.Time{}
	}
	return parsed.UTC()
}

func objectStateEventCompleteness(update rpc.ObjectStateUpdate) int {
	score := 5
	if strings.TrimSpace(update.ActorWid) != "" {
		score++
	}
	if update.Payload.GuestCount != nil {
		score++
	}
	if location := update.Payload.Location; location != nil {
		score += 3
		if location.AccuracyMeters != nil {
			score++
		}
		if location.SpeedMetersPerSecond != nil {
			score++
		}
		if location.HeadingDegrees != nil {
			score++
		}
		if location.SequenceNumber != nil {
			score++
		}
	}
	return score
}

func (s *sqlPollRegistry) ReadObjectStateEvents(
	ctx context.Context,
	accountID string,
	chatID string,
	limit int,
) ([]rpc.PollVoteUpdate, []rpc.ObjectStateUpdate, error) {
	if limit <= 0 || limit > maxObjectStateEventReadback {
		return nil, nil, fmt.Errorf("object state readback limit must be between 1 and %d", maxObjectStateEventReadback)
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT source_wa_msg_id, event_kind, payload_json, received_at
		FROM wabp_object_state_events
		WHERE account_id = $1 AND ($2 = '' OR chat_id = $2)
		ORDER BY occurred_at, received_at NULLS FIRST, source_wa_msg_id
		LIMIT $3
	`, strings.TrimSpace(accountID), strings.TrimSpace(chatID), limit)
	if err != nil {
		return nil, nil, fmt.Errorf("read archived object state events for %q: %w", chatID, err)
	}
	defer rows.Close()
	pollVotes := make([]rpc.PollVoteUpdate, 0)
	objectStateUpdates := make([]rpc.ObjectStateUpdate, 0)
	for rows.Next() {
		var sourceWaMsgID, eventKind string
		var payloadJSON []byte
		var receivedAt sql.NullTime
		if err := rows.Scan(&sourceWaMsgID, &eventKind, &payloadJSON, &receivedAt); err != nil {
			return nil, nil, fmt.Errorf("scan archived object state event: %w", err)
		}
		switch eventKind {
		case "poll_vote":
			var vote rpc.PollVoteUpdate
			if err := json.Unmarshal(payloadJSON, &vote); err != nil {
				return nil, nil, fmt.Errorf("decode poll vote state event %q: %w", sourceWaMsgID, err)
			}
			if vote.SourceWaMsgID != sourceWaMsgID {
				return nil, nil, fmt.Errorf("poll vote state event %q has mismatched payload identity", sourceWaMsgID)
			}
			if receivedAt.Valid {
				vote.ReceivedAt = receivedAt.Time.UTC().Format(time.RFC3339Nano)
			}
			pollVotes = append(pollVotes, vote)
		case "event_response", "live_location":
			var update rpc.ObjectStateUpdate
			if err := json.Unmarshal(payloadJSON, &update); err != nil {
				return nil, nil, fmt.Errorf("decode object state event %q: %w", sourceWaMsgID, err)
			}
			if update.SourceWaMsgID != sourceWaMsgID || update.Payload.Kind != eventKind {
				return nil, nil, fmt.Errorf("object state event %q has mismatched payload identity", sourceWaMsgID)
			}
			objectStateUpdates = append(objectStateUpdates, update)
		default:
			return nil, nil, fmt.Errorf("object state event %q has unsupported kind %q", sourceWaMsgID, eventKind)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, nil, fmt.Errorf("iterate archived object state events: %w", err)
	}
	return pollVotes, objectStateUpdates, nil
}

func (s *sqlPollRegistry) AcknowledgeObjectStateEvents(
	ctx context.Context,
	accountID string,
	sourceWaMsgIDs []string,
) (int64, error) {
	if len(sourceWaMsgIDs) > maxArchiveShadowMutationBatch {
		return 0, fmt.Errorf("object state acknowledgement batch exceeds %d messages", maxArchiveShadowMutationBatch)
	}
	sourceWaMsgIDs = normalizedShadowSelectors(sourceWaMsgIDs)
	if len(sourceWaMsgIDs) == 0 {
		return 0, nil
	}
	result, err := s.db.ExecContext(ctx, `
		DELETE FROM wabp_object_state_events
		WHERE account_id = $1 AND source_wa_msg_id = ANY($2)
	`, strings.TrimSpace(accountID), pq.Array(sourceWaMsgIDs))
	if err != nil {
		return 0, fmt.Errorf("acknowledge archived object state events: %w", err)
	}
	deleted, err := result.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("read acknowledged object state event count: %w", err)
	}
	return deleted, nil
}

func normalizedShadowSelectors(values []string) []string {
	normalized := make([]string, 0, len(values))
	seen := make(map[string]struct{}, len(values))
	for _, raw := range values {
		value := strings.TrimSpace(raw)
		if value == "" {
			continue
		}
		if _, exists := seen[value]; exists {
			continue
		}
		seen[value] = struct{}{}
		normalized = append(normalized, value)
	}
	return normalized
}

func (s *sqlPollRegistry) DeleteArchiveShadows(
	ctx context.Context,
	accountID string,
	messageIDs []string,
	chatIDs []string,
) (archiveShadowMutation, error) {
	canonicalIDs, stanzaIDs, normalizedChatIDs, err := archiveShadowDeletionKeys(messageIDs, chatIDs)
	if err != nil {
		return archiveShadowMutation{}, err
	}
	if len(canonicalIDs) == 0 && len(normalizedChatIDs) == 0 {
		return archiveShadowMutation{}, nil
	}
	var result archiveShadowMutation
	err = s.db.QueryRowContext(ctx, `
		WITH deleted_events AS (
			DELETE FROM wabp_object_state_events
			WHERE account_id = $1
				AND (
					source_wa_msg_id = ANY($2)
					OR target_wa_msg_id = ANY($2)
					OR chat_id = ANY($4)
				)
			RETURNING 1
		), deleted_polls AS (
			DELETE FROM wabp_poll_creations AS creation
			WHERE creation.account_id = $1
				AND (
					creation.canonical_message_id = ANY($2)
					OR creation.stanza_id = ANY($3)
					OR creation.chat_id = ANY($4)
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
			RETURNING 1
		)
		SELECT
			(SELECT COUNT(*) FROM deleted_polls),
			(SELECT COUNT(*) FROM deleted_events)
	`, strings.TrimSpace(accountID), pq.Array(canonicalIDs), pq.Array(stanzaIDs), pq.Array(normalizedChatIDs)).Scan(
		&result.PollCreations,
		&result.ObjectStateEvents,
	)
	if err != nil {
		return archiveShadowMutation{}, fmt.Errorf("delete archive shadows: %w", err)
	}
	return result, nil
}

func (s *sqlPollRegistry) PruneArchiveShadows(
	ctx context.Context,
	accountID string,
	before time.Time,
	limit int,
) (archiveShadowMutation, error) {
	if limit <= 0 || limit > maxArchiveShadowMutationBatch {
		return archiveShadowMutation{}, fmt.Errorf(
			"archive shadow prune limit must be between 1 and %d",
			maxArchiveShadowMutationBatch,
		)
	}
	var result archiveShadowMutation
	err := s.db.QueryRowContext(ctx, `
		WITH candidates AS MATERIALIZED (
			SELECT 'poll' AS entry_kind, creation.canonical_message_id AS entry_id,
				creation.created_at AS occurred_at
			FROM wabp_poll_creations AS creation
			WHERE creation.account_id = $1 AND creation.created_at <= $2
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
			UNION ALL
			SELECT 'event' AS entry_kind, source_wa_msg_id AS entry_id, occurred_at
			FROM wabp_object_state_events
			WHERE account_id = $1 AND occurred_at <= $2
			ORDER BY occurred_at, entry_kind, entry_id
			LIMIT $3
		), deleted_events AS (
			DELETE FROM wabp_object_state_events AS event
			WHERE event.account_id = $1
				AND (
					event.source_wa_msg_id IN (
						SELECT entry_id FROM candidates WHERE entry_kind = 'event'
					)
					OR event.target_wa_msg_id IN (
						SELECT entry_id FROM candidates WHERE entry_kind = 'poll'
					)
				)
			RETURNING 1
		), deleted_polls AS (
			DELETE FROM wabp_poll_creations AS creation
			WHERE creation.account_id = $1
				AND creation.canonical_message_id IN (
					SELECT entry_id FROM candidates WHERE entry_kind = 'poll'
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
			RETURNING 1
		)
		SELECT
			(SELECT COUNT(*) FROM deleted_polls),
			(SELECT COUNT(*) FROM deleted_events)
	`, strings.TrimSpace(accountID), before.UTC(), limit).Scan(
		&result.PollCreations,
		&result.ObjectStateEvents,
	)
	if err != nil {
		return archiveShadowMutation{}, fmt.Errorf("prune archive shadows: %w", err)
	}
	return result, nil
}

func archiveShadowDeletionKeys(
	messageIDs []string,
	chatIDs []string,
) ([]string, []string, []string, error) {
	if len(messageIDs)+len(chatIDs) > maxArchiveShadowMutationBatch {
		return nil, nil, nil, fmt.Errorf(
			"archive shadow delete batch exceeds %d selectors",
			maxArchiveShadowMutationBatch,
		)
	}
	canonicalIDs, stanzaIDs, err := pollShadowDeletionKeys(messageIDs)
	if err != nil {
		return nil, nil, nil, err
	}
	normalizedChatIDs := normalizedShadowSelectors(chatIDs)
	for _, chatID := range normalizedChatIDs {
		if len(chatID) > 1024 {
			return nil, nil, nil, errors.New("archive shadow chat id is too long")
		}
	}
	return canonicalIDs, stanzaIDs, normalizedChatIDs, nil
}

func pollStanzaID(messageID string) string {
	parsed, err := parseSerializedMessageID(messageID)
	if err == nil {
		return parsed.stanzaID
	}
	return strings.TrimSpace(messageID)
}
