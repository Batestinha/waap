package daemon

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/lib/pq"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

const maxArchiveShadowMutationBatch = 1000
const maxObjectStateEventReadback = 5000

type pollCreationRecord struct {
	AccountID            string
	CanonicalMessageID   string
	StanzaID             string
	ChatID               string
	CreatorWID           string
	Options              []pollOptionRecord
	CreatedAt            time.Time
	VoteHistoryStartedAt *time.Time
}

type pollOptionRecord struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Number int    `json:"number,omitempty"`
}

type archiveShadowMutation struct {
	PollCreations     int64
	ObjectStateEvents int64
}

func (result archiveShadowMutation) Deleted() int64 {
	return result.PollCreations + result.ObjectStateEvents
}

type pollRegistry interface {
	RegisterCreation(context.Context, pollCreationRecord) error
	ResolveCreation(context.Context, string, string) (pollCreationRecord, bool, error)
	StorePollVote(context.Context, string, rpc.PollVoteUpdate) error
	ReadVotes(context.Context, string, string, *time.Time) (pollCreationRecord, []rpc.PollVoteUpdate, bool, error)
	StoreObjectStateEvent(context.Context, string, rpc.ObjectStateUpdate) error
	ReadObjectStateEvents(context.Context, string, string, int) ([]rpc.PollVoteUpdate, []rpc.ObjectStateUpdate, error)
	AcknowledgeObjectStateEvents(context.Context, string, []string) (int64, error)
	DeleteArchiveShadows(context.Context, string, []string, []string) (archiveShadowMutation, error)
	PruneArchiveShadows(context.Context, string, time.Time, int) (archiveShadowMutation, error)
}

type sqlContextExecutor interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

type sqlPollRegistry struct {
	db *sql.DB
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
	return registry, nil
}

func (s *sqlPollRegistry) migrate(ctx context.Context) error {
	statements := []string{
		`CREATE TABLE IF NOT EXISTS wabp_poll_creations (
			account_id TEXT NOT NULL,
			canonical_message_id TEXT NOT NULL,
			stanza_id TEXT NOT NULL,
			chat_id TEXT NOT NULL,
			creator_wid TEXT NOT NULL,
			options_json JSONB NOT NULL,
			created_at TIMESTAMPTZ NOT NULL,
			PRIMARY KEY (account_id, canonical_message_id),
			UNIQUE (account_id, stanza_id)
		)`,
		`ALTER TABLE wabp_poll_creations
			ADD COLUMN IF NOT EXISTS vote_history_started_at TIMESTAMPTZ`,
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
		`CREATE INDEX IF NOT EXISTS wabp_poll_votes_poll_idx
			ON wabp_poll_votes(account_id, canonical_message_id, interacted_at)`,
		`CREATE TABLE IF NOT EXISTS wabp_poll_vote_history (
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
			payload_completeness INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (account_id, canonical_message_id, voter_wid, source_wa_msg_id),
			FOREIGN KEY (account_id, canonical_message_id)
				REFERENCES wabp_poll_creations(account_id, canonical_message_id)
				ON DELETE CASCADE
		)`,
		`CREATE INDEX IF NOT EXISTS wabp_poll_vote_history_poll_idx
			ON wabp_poll_vote_history(
				account_id, canonical_message_id, voter_wid, interacted_at DESC, source_wa_msg_id DESC
			)`,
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
		`CREATE INDEX IF NOT EXISTS wabp_object_state_events_chat_idx
			ON wabp_object_state_events(account_id, chat_id, occurred_at, source_wa_msg_id)`,
		`CREATE INDEX IF NOT EXISTS wabp_object_state_events_target_idx
			ON wabp_object_state_events(account_id, target_wa_msg_id)`,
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
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO wabp_poll_creations (
			account_id, canonical_message_id, stanza_id, chat_id, creator_wid, options_json,
			created_at, vote_history_started_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
		ON CONFLICT (account_id, stanza_id) DO UPDATE SET
			chat_id = EXCLUDED.chat_id,
			creator_wid = EXCLUDED.creator_wid,
			options_json = EXCLUDED.options_json
	`, creation.AccountID, creation.CanonicalMessageID, creation.StanzaID, creation.ChatID,
		creation.CreatorWID, optionsJSON, creation.CreatedAt, creation.VoteHistoryStartedAt)
	if err != nil {
		return fmt.Errorf("register poll creation %q: %w", creation.CanonicalMessageID, err)
	}
	return nil
}

func (s *sqlPollRegistry) ResolveCreation(
	ctx context.Context,
	accountID string,
	messageID string,
) (pollCreationRecord, bool, error) {
	stanzaID := pollStanzaID(messageID)
	row := s.db.QueryRowContext(ctx, `
		SELECT account_id, canonical_message_id, stanza_id, chat_id, creator_wid, options_json,
			created_at, vote_history_started_at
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
	_, err = executor.ExecContext(ctx, `
		INSERT INTO wabp_poll_votes (
			account_id, canonical_message_id, source_wa_msg_id, voter_wid, poll_chat_id, from_me,
			selected_options_json, selected_option_ids_json, selected_option_names_json,
			selected_option_numbers_json, interacted_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
		ON CONFLICT (account_id, canonical_message_id, voter_wid) DO UPDATE SET
			source_wa_msg_id = CASE
				WHEN EXCLUDED.source_wa_msg_id <> '' THEN EXCLUDED.source_wa_msg_id
				ELSE wabp_poll_votes.source_wa_msg_id
			END,
			poll_chat_id = EXCLUDED.poll_chat_id,
			from_me = EXCLUDED.from_me,
			selected_options_json = EXCLUDED.selected_options_json,
			selected_option_ids_json = EXCLUDED.selected_option_ids_json,
			selected_option_names_json = EXCLUDED.selected_option_names_json,
			selected_option_numbers_json = EXCLUDED.selected_option_numbers_json,
			interacted_at = EXCLUDED.interacted_at
		WHERE EXCLUDED.interacted_at > wabp_poll_votes.interacted_at
			OR (
				EXCLUDED.interacted_at = wabp_poll_votes.interacted_at
				AND EXCLUDED.source_wa_msg_id >= wabp_poll_votes.source_wa_msg_id
			)
	`, strings.TrimSpace(accountID), vote.PollWaMsgID, vote.SourceWaMsgID, vote.VoterWid, vote.PollChatID, vote.FromMe,
		optionsJSON, optionIDsJSON, optionNamesJSON, optionNumbersJSON, interactedAt)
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
	_, err = executor.ExecContext(ctx, `
		INSERT INTO wabp_poll_vote_history (
			account_id, canonical_message_id, source_wa_msg_id, voter_wid, poll_chat_id, from_me,
			selected_options_json, selected_option_ids_json, selected_option_names_json,
			selected_option_numbers_json, interacted_at, payload_completeness
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
		ON CONFLICT (account_id, canonical_message_id, voter_wid, source_wa_msg_id) DO UPDATE SET
			poll_chat_id = EXCLUDED.poll_chat_id,
			from_me = EXCLUDED.from_me,
			selected_options_json = EXCLUDED.selected_options_json,
			selected_option_ids_json = EXCLUDED.selected_option_ids_json,
			selected_option_names_json = EXCLUDED.selected_option_names_json,
			selected_option_numbers_json = EXCLUDED.selected_option_numbers_json,
			interacted_at = LEAST(wabp_poll_vote_history.interacted_at, EXCLUDED.interacted_at),
			payload_completeness = EXCLUDED.payload_completeness
		WHERE EXCLUDED.payload_completeness > wabp_poll_vote_history.payload_completeness
	`, strings.TrimSpace(accountID), vote.PollWaMsgID, vote.SourceWaMsgID, vote.VoterWid, vote.PollChatID,
		vote.FromMe, optionsJSON, optionIDsJSON, optionNamesJSON, optionNumbersJSON, interactedAt,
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
) (pollCreationRecord, []rpc.PollVoteUpdate, bool, error) {
	creation, found, err := s.ResolveCreation(ctx, accountID, messageID)
	if err != nil || !found {
		return creation, nil, found, err
	}
	if asOf != nil && (creation.VoteHistoryStartedAt == nil || asOf.Before(*creation.VoteHistoryStartedAt)) {
		return creation, []rpc.PollVoteUpdate{}, true, nil
	}
	query := `
		SELECT source_wa_msg_id, voter_wid, poll_chat_id, from_me, selected_options_json,
			selected_option_ids_json, selected_option_names_json,
			selected_option_numbers_json, interacted_at
		FROM wabp_poll_votes
		WHERE account_id = $1 AND canonical_message_id = $2
		ORDER BY interacted_at, voter_wid
	`
	args := []any{strings.TrimSpace(accountID), creation.CanonicalMessageID}
	if asOf != nil {
		query = `
			SELECT source_wa_msg_id, voter_wid, poll_chat_id, from_me, selected_options_json,
				selected_option_ids_json, selected_option_names_json,
				selected_option_numbers_json, interacted_at
			FROM (
				SELECT DISTINCT ON (voter_wid)
					source_wa_msg_id, voter_wid, poll_chat_id, from_me, selected_options_json,
					selected_option_ids_json, selected_option_names_json,
					selected_option_numbers_json, interacted_at
				FROM wabp_poll_vote_history
				WHERE account_id = $1 AND canonical_message_id = $2 AND interacted_at <= $3
				ORDER BY voter_wid, interacted_at DESC, source_wa_msg_id DESC
			) AS latest_votes
			ORDER BY interacted_at, voter_wid
		`
		args = append(args, asOf.UTC())
	}
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return pollCreationRecord{}, nil, false, fmt.Errorf("read poll votes for %q: %w", creation.CanonicalMessageID, err)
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
		); err != nil {
			return pollCreationRecord{}, nil, false, fmt.Errorf("scan poll vote for %q: %w", creation.CanonicalMessageID, err)
		}
		if fromMe.Valid {
			value := fromMe.Bool
			vote.FromMe = &value
		}
		if err := json.Unmarshal(optionsJSON, &vote.SelectedOptions); err != nil {
			return pollCreationRecord{}, nil, false, fmt.Errorf("decode selected poll options: %w", err)
		}
		if err := json.Unmarshal(optionIDsJSON, &vote.SelectedOptionIDs); err != nil {
			return pollCreationRecord{}, nil, false, fmt.Errorf("decode selected poll option ids: %w", err)
		}
		if err := json.Unmarshal(optionNamesJSON, &vote.SelectedOptionNames); err != nil {
			return pollCreationRecord{}, nil, false, fmt.Errorf("decode selected poll option names: %w", err)
		}
		if err := json.Unmarshal(optionNumbersJSON, &vote.SelectedOptionNumbers); err != nil {
			return pollCreationRecord{}, nil, false, fmt.Errorf("decode selected poll option numbers: %w", err)
		}
		vote.InteractedAt = interactedAt.UTC().Format(time.RFC3339Nano)
		votes = append(votes, vote)
	}
	if err := rows.Err(); err != nil {
		return pollCreationRecord{}, nil, false, fmt.Errorf("iterate poll votes for %q: %w", creation.CanonicalMessageID, err)
	}
	return creation, votes, true, nil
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
	vote rpc.PollVoteUpdate,
) error {
	if strings.TrimSpace(vote.SourceWaMsgID) == "" || strings.TrimSpace(vote.PollWaMsgID) == "" ||
		strings.TrimSpace(vote.PollChatID) == "" || strings.TrimSpace(vote.VoterWid) == "" {
		return errors.New("poll vote state event identity is incomplete")
	}
	occurredAt, err := time.Parse(time.RFC3339Nano, vote.InteractedAt)
	if err != nil {
		return fmt.Errorf("parse poll vote state event time: %w", err)
	}
	payloadJSON, err := json.Marshal(vote)
	if err != nil {
		return fmt.Errorf("encode poll vote state event: %w", err)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin durable poll vote transaction: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	if err := storeCurrentPollVote(ctx, tx, accountID, vote); err != nil {
		return err
	}
	if err := storeHistoricalPollVote(ctx, tx, accountID, vote); err != nil {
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
		pollVoteEventCompleteness(vote),
		occurredAt,
	); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit durable poll vote transaction: %w", err)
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
) error {
	_, err := executor.ExecContext(ctx, `
		INSERT INTO wabp_object_state_events (
			account_id, source_wa_msg_id, target_wa_msg_id, chat_id,
			event_kind, payload_json, payload_completeness, occurred_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
		ON CONFLICT (account_id, source_wa_msg_id) DO UPDATE SET
			payload_json = EXCLUDED.payload_json,
			payload_completeness = EXCLUDED.payload_completeness,
			occurred_at = LEAST(wabp_object_state_events.occurred_at, EXCLUDED.occurred_at)
		WHERE wabp_object_state_events.target_wa_msg_id = EXCLUDED.target_wa_msg_id
			AND wabp_object_state_events.chat_id = EXCLUDED.chat_id
			AND wabp_object_state_events.event_kind = EXCLUDED.event_kind
			AND EXCLUDED.payload_completeness > wabp_object_state_events.payload_completeness
	`, strings.TrimSpace(accountID), strings.TrimSpace(sourceWaMsgID), strings.TrimSpace(targetWaMsgID),
		strings.TrimSpace(chatID), eventKind, payloadJSON, payloadCompleteness, occurredAt.UTC())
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
		SELECT source_wa_msg_id, event_kind, payload_json
		FROM wabp_object_state_events
		WHERE account_id = $1 AND ($2 = '' OR chat_id = $2)
		ORDER BY occurred_at, source_wa_msg_id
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
		if err := rows.Scan(&sourceWaMsgID, &eventKind, &payloadJSON); err != nil {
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
			DELETE FROM wabp_poll_creations
			WHERE account_id = $1
				AND (
					canonical_message_id = ANY($2)
					OR stanza_id = ANY($3)
					OR chat_id = ANY($4)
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
			SELECT 'poll' AS entry_kind, canonical_message_id AS entry_id, created_at AS occurred_at
			FROM wabp_poll_creations
			WHERE account_id = $1 AND created_at <= $2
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
