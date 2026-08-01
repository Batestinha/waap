package daemon

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

type pollCreationRecord struct {
	AccountID          string
	CanonicalMessageID string
	StanzaID           string
	ChatID             string
	CreatorWID         string
	Options            []pollOptionRecord
	CreatedAt          time.Time
}

type pollOptionRecord struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Number int    `json:"number,omitempty"`
}

type pollRegistry interface {
	RegisterCreation(context.Context, pollCreationRecord) error
	ResolveCreation(context.Context, string, string) (pollCreationRecord, bool, error)
	UpsertVote(context.Context, string, rpc.PollVoteUpdate) error
	ReadVotes(context.Context, string, string) (pollCreationRecord, []rpc.PollVoteUpdate, bool, error)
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
			account_id, canonical_message_id, stanza_id, chat_id, creator_wid, options_json, created_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7)
		ON CONFLICT (account_id, stanza_id) DO UPDATE SET
			chat_id = EXCLUDED.chat_id,
			creator_wid = EXCLUDED.creator_wid,
			options_json = EXCLUDED.options_json
	`, creation.AccountID, creation.CanonicalMessageID, creation.StanzaID, creation.ChatID,
		creation.CreatorWID, optionsJSON, creation.CreatedAt)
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
		SELECT account_id, canonical_message_id, stanza_id, chat_id, creator_wid, options_json, created_at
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

func (s *sqlPollRegistry) UpsertVote(ctx context.Context, accountID string, vote rpc.PollVoteUpdate) error {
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
	_, err = s.db.ExecContext(ctx, `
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
	`, strings.TrimSpace(accountID), vote.PollWaMsgID, vote.SourceWaMsgID, vote.VoterWid, vote.PollChatID, vote.FromMe,
		optionsJSON, optionIDsJSON, optionNamesJSON, optionNumbersJSON, interactedAt)
	if err != nil {
		return fmt.Errorf("persist poll vote for %q: %w", vote.PollWaMsgID, err)
	}
	return nil
}

func (s *sqlPollRegistry) ReadVotes(
	ctx context.Context,
	accountID string,
	messageID string,
) (pollCreationRecord, []rpc.PollVoteUpdate, bool, error) {
	creation, found, err := s.ResolveCreation(ctx, accountID, messageID)
	if err != nil || !found {
		return creation, nil, found, err
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT source_wa_msg_id, voter_wid, poll_chat_id, from_me, selected_options_json,
			selected_option_ids_json, selected_option_names_json,
			selected_option_numbers_json, interacted_at
		FROM wabp_poll_votes
		WHERE account_id = $1 AND canonical_message_id = $2
		ORDER BY interacted_at, voter_wid
	`, strings.TrimSpace(accountID), creation.CanonicalMessageID)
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

func pollStanzaID(messageID string) string {
	parsed, err := parseSerializedMessageID(messageID)
	if err == nil {
		return parsed.stanzaID
	}
	return strings.TrimSpace(messageID)
}
