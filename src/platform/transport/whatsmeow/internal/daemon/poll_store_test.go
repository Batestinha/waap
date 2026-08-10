package daemon

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

type memoryPollRegistry struct {
	creations    map[string]pollCreationRecord
	votes        map[string]map[string]rpc.PollVoteUpdate
	voteHistory  map[string]map[string]rpc.PollVoteUpdate
	pollEvents   map[string]rpc.PollVoteUpdate
	objectEvents map[string]rpc.ObjectStateUpdate
}

func newMemoryPollRegistry() *memoryPollRegistry {
	return &memoryPollRegistry{
		creations:    map[string]pollCreationRecord{},
		votes:        map[string]map[string]rpc.PollVoteUpdate{},
		voteHistory:  map[string]map[string]rpc.PollVoteUpdate{},
		pollEvents:   map[string]rpc.PollVoteUpdate{},
		objectEvents: map[string]rpc.ObjectStateUpdate{},
	}
}

func (m *memoryPollRegistry) RegisterCreation(_ context.Context, creation pollCreationRecord) error {
	m.creations[creation.AccountID+"|"+creation.CanonicalMessageID] = creation
	return nil
}

func (m *memoryPollRegistry) ResolveCreation(
	_ context.Context,
	accountID string,
	messageID string,
) (pollCreationRecord, bool, error) {
	for _, creation := range m.creations {
		if creation.AccountID != accountID {
			continue
		}
		if creation.CanonicalMessageID == messageID || creation.StanzaID == pollStanzaID(messageID) {
			return creation, true, nil
		}
	}
	return pollCreationRecord{}, false, nil
}

func (m *memoryPollRegistry) StorePollVote(_ context.Context, accountID string, vote rpc.PollVoteUpdate) error {
	key := accountID + "|" + vote.PollWaMsgID
	if m.votes[key] == nil {
		m.votes[key] = map[string]rpc.PollVoteUpdate{}
	}
	existing, found := m.votes[key][vote.VoterWid]
	voteAt, voteTimeErr := time.Parse(time.RFC3339Nano, vote.InteractedAt)
	existingAt, existingTimeErr := time.Parse(time.RFC3339Nano, existing.InteractedAt)
	newer := voteTimeErr == nil && (voteAt.After(existingAt) ||
		(voteAt.Equal(existingAt) && vote.SourceWaMsgID >= existing.SourceWaMsgID))
	if !found || existingTimeErr != nil || newer {
		m.votes[key][vote.VoterWid] = vote
	}
	if m.voteHistory[key] == nil {
		m.voteHistory[key] = map[string]rpc.PollVoteUpdate{}
	}
	historyKey := vote.VoterWid + "|" + vote.SourceWaMsgID
	if existingHistory, exists := m.voteHistory[key][historyKey]; !exists || pollVoteEventCompleteness(vote) > pollVoteEventCompleteness(existingHistory) {
		m.voteHistory[key][historyKey] = vote
	}
	eventKey := accountID + "|" + vote.SourceWaMsgID
	if existingEvent, exists := m.pollEvents[eventKey]; !exists || pollVoteEventCompleteness(vote) > pollVoteEventCompleteness(existingEvent) {
		m.pollEvents[eventKey] = vote
	}
	return nil
}

func (m *memoryPollRegistry) ReadVotes(
	ctx context.Context,
	accountID string,
	messageID string,
	asOf *time.Time,
) (pollCreationRecord, []rpc.PollVoteUpdate, bool, error) {
	creation, found, err := m.ResolveCreation(ctx, accountID, messageID)
	if err != nil || !found {
		return creation, nil, found, err
	}
	key := accountID + "|" + creation.CanonicalMessageID
	rows := m.votes[key]
	if asOf != nil {
		rows = map[string]rpc.PollVoteUpdate{}
		for _, vote := range m.voteHistory[key] {
			interactedAt, parseErr := time.Parse(time.RFC3339Nano, vote.InteractedAt)
			if parseErr != nil || interactedAt.After(*asOf) {
				continue
			}
			existing, exists := rows[vote.VoterWid]
			existingAt, existingParseErr := time.Parse(time.RFC3339Nano, existing.InteractedAt)
			if !exists || existingParseErr != nil || interactedAt.After(existingAt) ||
				(interactedAt.Equal(existingAt) && vote.SourceWaMsgID > existing.SourceWaMsgID) {
				rows[vote.VoterWid] = vote
			}
		}
	}
	votes := make([]rpc.PollVoteUpdate, 0, len(rows))
	for _, vote := range rows {
		votes = append(votes, vote)
	}
	return creation, votes, true, nil
}

func (m *memoryPollRegistry) StoreObjectStateEvent(_ context.Context, accountID string, update rpc.ObjectStateUpdate) error {
	key := accountID + "|" + update.SourceWaMsgID
	if existing, exists := m.objectEvents[key]; !exists || objectStateEventCompleteness(update) > objectStateEventCompleteness(existing) {
		m.objectEvents[key] = update
	}
	return nil
}

func (m *memoryPollRegistry) ReadObjectStateEvents(
	_ context.Context,
	accountID string,
	chatID string,
	limit int,
) ([]rpc.PollVoteUpdate, []rpc.ObjectStateUpdate, error) {
	type pendingStateEvent struct {
		sourceWaMsgID string
		occurredAt    time.Time
		pollVote      *rpc.PollVoteUpdate
		objectUpdate  *rpc.ObjectStateUpdate
	}
	pending := make([]pendingStateEvent, 0)
	prefix := accountID + "|"
	for key, vote := range m.pollEvents {
		if strings.HasPrefix(key, prefix) && (chatID == "" || vote.PollChatID == chatID) {
			occurredAt, _ := time.Parse(time.RFC3339Nano, vote.InteractedAt)
			voteCopy := vote
			pending = append(pending, pendingStateEvent{
				sourceWaMsgID: vote.SourceWaMsgID,
				occurredAt:    occurredAt,
				pollVote:      &voteCopy,
			})
		}
	}
	for key, update := range m.objectEvents {
		if strings.HasPrefix(key, prefix) && (chatID == "" || update.ChatID == chatID) {
			occurredAt, _ := time.Parse(time.RFC3339Nano, update.OccurredAt)
			updateCopy := update
			pending = append(pending, pendingStateEvent{
				sourceWaMsgID: update.SourceWaMsgID,
				occurredAt:    occurredAt,
				objectUpdate:  &updateCopy,
			})
		}
	}
	sort.Slice(pending, func(left, right int) bool {
		if pending[left].occurredAt.Equal(pending[right].occurredAt) {
			return pending[left].sourceWaMsgID < pending[right].sourceWaMsgID
		}
		return pending[left].occurredAt.Before(pending[right].occurredAt)
	})
	if len(pending) > limit {
		pending = pending[:limit]
	}
	pollVotes := make([]rpc.PollVoteUpdate, 0, len(pending))
	objectStateUpdates := make([]rpc.ObjectStateUpdate, 0, len(pending))
	for _, event := range pending {
		if event.pollVote != nil {
			pollVotes = append(pollVotes, *event.pollVote)
		}
		if event.objectUpdate != nil {
			objectStateUpdates = append(objectStateUpdates, *event.objectUpdate)
		}
	}
	return pollVotes, objectStateUpdates, nil
}

func (m *memoryPollRegistry) AcknowledgeObjectStateEvents(
	_ context.Context,
	accountID string,
	sourceWaMsgIDs []string,
) (int64, error) {
	if len(sourceWaMsgIDs) > maxArchiveShadowMutationBatch {
		return 0, errors.New("memory object state acknowledgement exceeds limit")
	}
	sourceSet := stringSet(sourceWaMsgIDs)
	prefix := accountID + "|"
	var deleted int64
	for key, vote := range m.pollEvents {
		if strings.HasPrefix(key, prefix) {
			if _, exists := sourceSet[vote.SourceWaMsgID]; exists {
				delete(m.pollEvents, key)
				deleted++
			}
		}
	}
	for key, update := range m.objectEvents {
		if strings.HasPrefix(key, prefix) {
			if _, exists := sourceSet[update.SourceWaMsgID]; exists {
				delete(m.objectEvents, key)
				deleted++
			}
		}
	}
	return deleted, nil
}

func (m *memoryPollRegistry) DeleteArchiveShadows(
	_ context.Context,
	accountID string,
	messageIDs []string,
	chatIDs []string,
) (archiveShadowMutation, error) {
	canonicalIDs, stanzaIDs, normalizedChatIDs, err := archiveShadowDeletionKeys(messageIDs, chatIDs)
	if err != nil {
		return archiveShadowMutation{}, err
	}
	messageSet := stringSet(canonicalIDs)
	stanzaSet := stringSet(stanzaIDs)
	chatSet := stringSet(normalizedChatIDs)
	prefix := accountID + "|"
	result := archiveShadowMutation{}
	for key, vote := range m.pollEvents {
		if !strings.HasPrefix(key, prefix) {
			continue
		}
		_, sourceMatch := messageSet[vote.SourceWaMsgID]
		_, targetMatch := messageSet[vote.PollWaMsgID]
		_, chatMatch := chatSet[vote.PollChatID]
		if sourceMatch || targetMatch || chatMatch {
			delete(m.pollEvents, key)
			result.ObjectStateEvents++
		}
	}
	for key, update := range m.objectEvents {
		if !strings.HasPrefix(key, prefix) {
			continue
		}
		_, sourceMatch := messageSet[update.SourceWaMsgID]
		_, targetMatch := messageSet[update.TargetWaMsgID]
		_, chatMatch := chatSet[update.ChatID]
		if sourceMatch || targetMatch || chatMatch {
			delete(m.objectEvents, key)
			result.ObjectStateEvents++
		}
	}
	for key, creation := range m.creations {
		if creation.AccountID != accountID {
			continue
		}
		_, canonicalMatch := messageSet[creation.CanonicalMessageID]
		_, stanzaMatch := stanzaSet[creation.StanzaID]
		_, chatMatch := chatSet[creation.ChatID]
		if canonicalMatch || stanzaMatch || chatMatch {
			delete(m.creations, key)
			delete(m.votes, accountID+"|"+creation.CanonicalMessageID)
			delete(m.voteHistory, accountID+"|"+creation.CanonicalMessageID)
			result.PollCreations++
		}
	}
	return result, nil
}

func (m *memoryPollRegistry) PruneArchiveShadows(
	ctx context.Context,
	accountID string,
	before time.Time,
	limit int,
) (archiveShadowMutation, error) {
	if limit <= 0 || limit > maxArchiveShadowMutationBatch {
		return archiveShadowMutation{}, errors.New("invalid memory archive shadow prune limit")
	}
	type candidate struct {
		kind string
		id   string
		at   time.Time
	}
	candidates := make([]candidate, 0)
	for _, creation := range m.creations {
		if creation.AccountID == accountID && !creation.CreatedAt.After(before) {
			candidates = append(candidates, candidate{kind: "poll", id: creation.CanonicalMessageID, at: creation.CreatedAt})
		}
	}
	prefix := accountID + "|"
	for key, vote := range m.pollEvents {
		at, err := time.Parse(time.RFC3339Nano, vote.InteractedAt)
		if strings.HasPrefix(key, prefix) && err == nil && !at.After(before) {
			candidates = append(candidates, candidate{kind: "event", id: vote.SourceWaMsgID, at: at})
		}
	}
	for key, update := range m.objectEvents {
		at, err := time.Parse(time.RFC3339Nano, update.OccurredAt)
		if strings.HasPrefix(key, prefix) && err == nil && !at.After(before) {
			candidates = append(candidates, candidate{kind: "event", id: update.SourceWaMsgID, at: at})
		}
	}
	sort.Slice(candidates, func(left, right int) bool {
		if candidates[left].at.Equal(candidates[right].at) {
			if candidates[left].kind == candidates[right].kind {
				return candidates[left].id < candidates[right].id
			}
			return candidates[left].kind < candidates[right].kind
		}
		return candidates[left].at.Before(candidates[right].at)
	})
	if len(candidates) > limit {
		candidates = candidates[:limit]
	}
	messageIDs := make([]string, 0, len(candidates))
	for _, candidate := range candidates {
		messageIDs = append(messageIDs, candidate.id)
	}
	return m.DeleteArchiveShadows(ctx, accountID, messageIDs, nil)
}

func stringSet(values []string) map[string]struct{} {
	result := make(map[string]struct{}, len(values))
	for _, value := range values {
		result[value] = struct{}{}
	}
	return result
}

func TestRegisterPollCreationResolvesGroupAndPrivateVoteAliases(t *testing.T) {
	registry := newMemoryPollRegistry()
	server := NewServer(Config{})
	server.polls = registry
	server.pollAccountID = "351920121402@c.us"
	raw := pollCreationMessage("1) Going", "2) Not going")

	for _, test := range []struct {
		name      string
		canonical string
		alias     string
		chatID    string
	}{
		{
			name:      "group",
			canonical: "true_120363429396203662@g.us_3EB01DD143994E069007E2_219606660714619:42@lid",
			alias:     "false_120363429396203662@g.us_3EB01DD143994E069007E2_219606660714619@lid",
			chatID:    "120363429396203662@g.us",
		},
		{
			name:      "private",
			canonical: "true_118000720031768@lid_3EB0845184D79C1D68DDB2",
			alias:     "false_219606660714619@lid_3EB0845184D79C1D68DDB2",
			chatID:    "118000720031768@lid",
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			normalized := rpc.NormalizedMessage{
				ID:        test.canonical,
				ChatID:    test.chatID,
				AuthorWID: "351920121402@c.us",
				SenderWID: "351920121402@c.us",
				FromMe:    true,
				Timestamp: "2026-07-26T00:00:00Z",
			}
			if err := server.registerPollCreation(context.Background(), normalized, nil, raw); err != nil {
				t.Fatalf("registerPollCreation() error = %v", err)
			}
			got, found, err := registry.ResolveCreation(context.Background(), server.pollAccountID, test.alias)
			if err != nil {
				t.Fatalf("ResolveCreation() error = %v", err)
			}
			if !found {
				t.Fatal("ResolveCreation() found = false, want true")
			}
			if got.CanonicalMessageID != test.canonical {
				t.Fatalf("CanonicalMessageID = %q, want %q", got.CanonicalMessageID, test.canonical)
			}
			if len(got.Options) != 2 || got.Options[1].Name != "2) Not going" || got.Options[1].Number != 2 {
				t.Fatalf("Options = %#v, want numbered poll options", got.Options)
			}
		})
	}
}

func TestBuildPollVoteUpdateUsesCanonicalIdentityAndOptionMetadata(t *testing.T) {
	hashes := whatsmeow.HashPollOptions([]string{"1) Going", "2) Not going"})
	creation := pollCreationRecord{
		CanonicalMessageID: "true_120363429396203662@g.us_poll-1_219606660714619:42@lid",
		ChatID:             "120363429396203662@g.us",
		Options: []pollOptionRecord{
			{ID: hex.EncodeToString(hashes[0]), Name: "1) Going", Number: 1},
			{ID: hex.EncodeToString(hashes[1]), Name: "2) Not going", Number: 2},
		},
	}
	voter := platformUserWid(types.JID{
		User:   "118000720031768",
		Device: 11,
		Server: types.HiddenUserServer,
	})
	got := buildPollVoteUpdate(
		creation,
		"false_120363429396203662@g.us_vote-1_118000720031768:11@lid",
		voter,
		false,
		[][]byte{hashes[1]},
		time.Date(2026, 7, 26, 0, 0, 0, 0, time.UTC),
	)
	if got.PollWaMsgID != creation.CanonicalMessageID {
		t.Fatalf("PollWaMsgID = %q, want canonical %q", got.PollWaMsgID, creation.CanonicalMessageID)
	}
	if got.SourceWaMsgID != "false_120363429396203662@g.us_vote-1_118000720031768:11@lid" {
		t.Fatalf("SourceWaMsgID = %q, want canonical update message id", got.SourceWaMsgID)
	}
	if got.VoterWid != "118000720031768@lid" {
		t.Fatalf("VoterWid = %q, want device-free LID", got.VoterWid)
	}
	if len(got.SelectedOptionNames) != 1 || got.SelectedOptionNames[0] != "2) Not going" {
		t.Fatalf("SelectedOptionNames = %#v", got.SelectedOptionNames)
	}
	if len(got.SelectedOptionNumbers) != 1 || got.SelectedOptionNumbers[0] != 2 {
		t.Fatalf("SelectedOptionNumbers = %#v", got.SelectedOptionNumbers)
	}
}

func TestPollVoteSourceMessageIDUsesActualUpdateMessageKey(t *testing.T) {
	event := &events.Message{Info: types.MessageInfo{
		MessageSource: types.MessageSource{
			Chat:    types.NewJID("120363429396203662", types.GroupServer),
			Sender:  types.NewJID("118000720031768", types.HiddenUserServer),
			IsGroup: true,
		},
		ID: "vote-update-1",
	}}

	got := pollVoteSourceMessageID(event, "351920121402@c.us")
	if got != "false_120363429396203662@g.us_vote-update-1_118000720031768@lid" {
		t.Fatalf("pollVoteSourceMessageID() = %q", got)
	}

	event.Info.IsFromMe = true
	event.Info.Sender = types.EmptyJID
	got = pollVoteSourceMessageID(event, "351920121402@c.us")
	if got != "true_120363429396203662@g.us_vote-update-1_351920121402@c.us" {
		t.Fatalf("pollVoteSourceMessageID() from me = %q", got)
	}
}

func TestPollVotesEndpointDistinguishesCompleteEmptyFromUnknown(t *testing.T) {
	registry := newMemoryPollRegistry()
	server := NewServer(Config{})
	server.polls = registry
	server.pollAccountID = "351920121402@c.us"
	creation := pollCreationRecord{
		AccountID:          server.pollAccountID,
		CanonicalMessageID: "true_118000720031768@lid_poll-1",
		StanzaID:           "poll-1",
		ChatID:             "118000720031768@lid",
		CreatorWID:         server.pollAccountID,
		Options:            []pollOptionRecord{},
		CreatedAt:          time.Now(),
	}
	if err := registry.RegisterCreation(context.Background(), creation); err != nil {
		t.Fatalf("RegisterCreation() error = %v", err)
	}

	for _, test := range []struct {
		messageID string
		coverage  string
		reason    string
	}{
		{messageID: "false_219606660714619@lid_poll-1", coverage: "complete"},
		{messageID: "false_219606660714619@lid_missing", coverage: "incomplete", reason: "poll_not_registered"},
	} {
		request := httptest.NewRequest(http.MethodGet, "/v1/polls/"+test.messageID+"/votes", nil)
		request.SetPathValue("messageId", test.messageID)
		response := httptest.NewRecorder()
		server.handlePollVotes(response, request)
		if response.Code != http.StatusOK {
			t.Fatalf("status = %d, body = %s", response.Code, response.Body.String())
		}
		var readback rpc.PollVoteReadback
		if err := json.NewDecoder(response.Body).Decode(&readback); err != nil {
			t.Fatalf("decode response: %v", err)
		}
		if readback.Coverage != test.coverage || readback.Reason != test.reason {
			t.Fatalf("readback = %#v, want coverage %q reason %q", readback, test.coverage, test.reason)
		}
		if readback.Votes == nil || len(readback.Votes) != 0 {
			t.Fatalf("Votes = %#v, want non-nil empty slice", readback.Votes)
		}
	}
}

func TestPollVotesEndpointReadsLatestBallotAtExactCutoff(t *testing.T) {
	registry := newMemoryPollRegistry()
	server := NewServer(Config{})
	server.polls = registry
	server.pollAccountID = "account@c.us"
	base := time.Date(2026, 8, 1, 12, 0, 0, 0, time.UTC)
	creation := pollCreationRecord{
		AccountID:            server.pollAccountID,
		CanonicalMessageID:   "true_group@g.us_poll-1_account@c.us",
		StanzaID:             "poll-1",
		ChatID:               "group@g.us",
		CreatorWID:           server.pollAccountID,
		CreatedAt:            base,
		VoteHistoryStartedAt: &base,
	}
	if err := registry.RegisterCreation(context.Background(), creation); err != nil {
		t.Fatalf("RegisterCreation() error = %v", err)
	}
	vote := func(source string, at time.Time, option string) rpc.PollVoteUpdate {
		selectedNames := []string{}
		if option != "" {
			selectedNames = []string{option}
		}
		return rpc.PollVoteUpdate{
			SourceWaMsgID:       source,
			PollWaMsgID:         creation.CanonicalMessageID,
			PollChatID:          creation.ChatID,
			VoterWid:            "member@lid",
			SelectedOptionNames: selectedNames,
			InteractedAt:        at.Format(time.RFC3339Nano),
		}
	}
	updates := []rpc.PollVoteUpdate{
		vote("vote-z", base.Add(2*time.Minute), "Beta"),
		vote("vote-a", base.Add(2*time.Minute), "Alpha at same timestamp"),
		vote("vote-first", base.Add(time.Minute), "Alpha"),
		vote("vote-clear", base.Add(3*time.Minute), ""),
	}
	for _, update := range updates {
		if err := registry.StorePollVote(context.Background(), creation.AccountID, update); err != nil {
			t.Fatalf("StorePollVote(%q) error = %v", update.SourceWaMsgID, err)
		}
	}

	readAt := func(at time.Time) rpc.PollVoteReadback {
		t.Helper()
		request := httptest.NewRequest(
			http.MethodGet,
			"/v1/polls/poll-1/votes?asOf="+at.Format(time.RFC3339Nano),
			nil,
		)
		request.SetPathValue("messageId", "poll-1")
		response := httptest.NewRecorder()
		server.handlePollVotes(response, request)
		if response.Code != http.StatusOK {
			t.Fatalf("status = %d, body = %s", response.Code, response.Body.String())
		}
		var readback rpc.PollVoteReadback
		if err := json.NewDecoder(response.Body).Decode(&readback); err != nil {
			t.Fatalf("decode response: %v", err)
		}
		return readback
	}

	first := readAt(base.Add(time.Minute))
	if first.Coverage != "complete" || len(first.Votes) != 1 || first.Votes[0].SelectedOptionNames[0] != "Alpha" {
		t.Fatalf("first cutoff readback = %#v", first)
	}
	tied := readAt(base.Add(2 * time.Minute))
	if tied.Coverage != "complete" || len(tied.Votes) != 1 || tied.Votes[0].SourceWaMsgID != "vote-z" {
		t.Fatalf("same-time cutoff readback = %#v, want lexical source tie-break", tied)
	}
	cleared := readAt(base.Add(3 * time.Minute))
	if cleared.Coverage != "complete" || len(cleared.Votes) != 1 || len(cleared.Votes[0].SelectedOptionNames) != 0 {
		t.Fatalf("clear cutoff readback = %#v", cleared)
	}

	if _, err := registry.AcknowledgeObjectStateEvents(
		context.Background(),
		creation.AccountID,
		[]string{"vote-first", "vote-a", "vote-z", "vote-clear"},
	); err != nil {
		t.Fatalf("AcknowledgeObjectStateEvents() error = %v", err)
	}
	retained := readAt(base.Add(2 * time.Minute))
	if retained.Coverage != "complete" || len(retained.Votes) != 1 || retained.Votes[0].SourceWaMsgID != "vote-z" {
		t.Fatalf("history after archive acknowledgement = %#v", retained)
	}

	predates := readAt(base.Add(-time.Nanosecond))
	if predates.Coverage != "incomplete" || predates.Reason != "as_of_predates_poll_vote_history" || len(predates.Votes) != 0 {
		t.Fatalf("pre-history cutoff readback = %#v", predates)
	}
}

func TestPollVotesEndpointRejectsInvalidFutureAndUnavailableCutoffs(t *testing.T) {
	registry := newMemoryPollRegistry()
	server := NewServer(Config{})
	server.polls = registry
	server.pollAccountID = "account@c.us"
	now := time.Now().UTC()
	creation := pollCreationRecord{
		AccountID:          server.pollAccountID,
		CanonicalMessageID: "poll-1",
		StanzaID:           "poll-1",
		ChatID:             "group@g.us",
		CreatedAt:          now.Add(-time.Hour),
	}
	if err := registry.RegisterCreation(context.Background(), creation); err != nil {
		t.Fatalf("RegisterCreation() error = %v", err)
	}

	invalid := httptest.NewRequest(http.MethodGet, "/v1/polls/poll-1/votes?asOf=tomorrow", nil)
	invalid.SetPathValue("messageId", "poll-1")
	invalidResponse := httptest.NewRecorder()
	server.handlePollVotes(invalidResponse, invalid)
	if invalidResponse.Code != http.StatusBadRequest {
		t.Fatalf("invalid asOf status = %d, body = %s", invalidResponse.Code, invalidResponse.Body.String())
	}

	unavailable := httptest.NewRequest(
		http.MethodGet,
		"/v1/polls/poll-1/votes?asOf="+now.Add(-30*time.Minute).Format(time.RFC3339Nano),
		nil,
	)
	unavailable.SetPathValue("messageId", "poll-1")
	unavailableResponse := httptest.NewRecorder()
	server.handlePollVotes(unavailableResponse, unavailable)
	var unavailableReadback rpc.PollVoteReadback
	if err := json.NewDecoder(unavailableResponse.Body).Decode(&unavailableReadback); err != nil {
		t.Fatalf("decode unavailable response: %v", err)
	}
	if unavailableResponse.Code != http.StatusOK || unavailableReadback.Coverage != "incomplete" ||
		unavailableReadback.Reason != "poll_vote_history_unavailable" {
		t.Fatalf("unavailable asOf response = %d %#v", unavailableResponse.Code, unavailableReadback)
	}

	future := httptest.NewRequest(
		http.MethodGet,
		"/v1/polls/poll-1/votes?asOf="+now.Add(time.Hour).Format(time.RFC3339Nano),
		nil,
	)
	future.SetPathValue("messageId", "poll-1")
	futureResponse := httptest.NewRecorder()
	server.handlePollVotes(futureResponse, future)
	var readback rpc.PollVoteReadback
	if err := json.NewDecoder(futureResponse.Body).Decode(&readback); err != nil {
		t.Fatalf("decode future response: %v", err)
	}
	if futureResponse.Code != http.StatusOK || readback.Coverage != "incomplete" || readback.Reason != "as_of_in_future" {
		t.Fatalf("future asOf response = %d %#v", futureResponse.Code, readback)
	}
}

func TestPollVoteRegistryReadbackRetainsSourceUpdateMessageID(t *testing.T) {
	registry := newMemoryPollRegistry()
	creation := pollCreationRecord{
		AccountID:          "351920121402@c.us",
		CanonicalMessageID: "true_120363429396203662@g.us_poll-1_351920121402@c.us",
		StanzaID:           "poll-1",
		ChatID:             "120363429396203662@g.us",
		CreatorWID:         "351920121402@c.us",
		CreatedAt:          time.Now(),
	}
	if err := registry.RegisterCreation(context.Background(), creation); err != nil {
		t.Fatalf("RegisterCreation() error = %v", err)
	}
	vote := rpc.PollVoteUpdate{
		SourceWaMsgID: "false_120363429396203662@g.us_vote-1_member@lid",
		PollWaMsgID:   creation.CanonicalMessageID,
		PollChatID:    creation.ChatID,
		VoterWid:      "member@lid",
		InteractedAt:  time.Now().UTC().Format(time.RFC3339Nano),
	}
	if err := registry.StorePollVote(context.Background(), creation.AccountID, vote); err != nil {
		t.Fatalf("StorePollVote() error = %v", err)
	}
	_, votes, found, err := registry.ReadVotes(context.Background(), creation.AccountID, creation.CanonicalMessageID, nil)
	if err != nil || !found || len(votes) != 1 {
		t.Fatalf("ReadVotes() = %#v, found %t, error %v", votes, found, err)
	}
	if votes[0].SourceWaMsgID != vote.SourceWaMsgID {
		t.Fatalf("SourceWaMsgID = %q, want %q", votes[0].SourceWaMsgID, vote.SourceWaMsgID)
	}
}

func TestPendingObjectStateEndpointSurvivesServerRestartAndAcknowledgesExactSources(t *testing.T) {
	registry := newMemoryPollRegistry()
	accountID := "account-a@c.us"
	when := time.Date(2026, 8, 4, 12, 0, 0, 0, time.UTC).Format(time.RFC3339Nano)
	vote := rpc.PollVoteUpdate{
		SourceWaMsgID: "vote-update-1",
		PollWaMsgID:   "poll-origin-1",
		PollChatID:    "group@g.us",
		VoterWid:      "member@lid",
		InteractedAt:  when,
	}
	location := rpc.ObjectStateUpdate{
		SourceWaMsgID: "location-update-1",
		TargetWaMsgID: vote.SourceWaMsgID,
		ChatID:        "group@g.us",
		ActorWid:      "member@lid",
		OccurredAt:    when,
		Payload: rpc.ObjectStateUpdatePayload{
			Version:  1,
			Kind:     "live_location",
			Location: &rpc.ObjectStateLiveLocation{Latitude: 38.7223, Longitude: -9.1393},
		},
	}
	if err := registry.StorePollVote(context.Background(), accountID, vote); err != nil {
		t.Fatalf("StorePollVote() error = %v", err)
	}
	if err := registry.StoreObjectStateEvent(context.Background(), accountID, location); err != nil {
		t.Fatalf("StoreObjectStateEvent() error = %v", err)
	}
	if err := registry.StorePollVote(context.Background(), "account-b@c.us", vote); err != nil {
		t.Fatalf("StorePollVote(account B) error = %v", err)
	}

	// A new server instance shares the durable registry used by the previous
	// daemon lifecycle and can recover the staged events.
	restarted := NewServer(Config{})
	restarted.polls = registry
	restarted.pollAccountID = accountID
	readResponse := httptest.NewRecorder()
	restarted.Handler().ServeHTTP(readResponse, httptest.NewRequest(http.MethodGet, "/v1/object-state/pending?limit=10", nil))
	if readResponse.Code != http.StatusOK {
		t.Fatalf("pending response = %d %s", readResponse.Code, readResponse.Body.String())
	}
	var readback rpc.ObjectStateEventsResponse
	if err := json.NewDecoder(readResponse.Body).Decode(&readback); err != nil {
		t.Fatalf("decode pending response: %v", err)
	}
	if len(readback.PollVotes) != 1 || len(readback.ObjectStateUpdates) != 1 {
		t.Fatalf("pending readback = %#v", readback)
	}

	ackBody, err := json.Marshal(rpc.AcknowledgeObjectStateEventsRequest{SourceWaMsgIDs: []string{vote.SourceWaMsgID}})
	if err != nil {
		t.Fatalf("marshal acknowledgement: %v", err)
	}
	ackResponse := httptest.NewRecorder()
	restarted.Handler().ServeHTTP(ackResponse, httptest.NewRequest(http.MethodPost, "/v1/object-state/ack", bytes.NewReader(ackBody)))
	if ackResponse.Code != http.StatusOK || ackResponse.Body.String() != "{\"deleted\":1}\n" {
		t.Fatalf("ack response = %d %s", ackResponse.Code, ackResponse.Body.String())
	}
	remainingVotes, remainingUpdates, err := registry.ReadObjectStateEvents(context.Background(), accountID, "", 10)
	if err != nil {
		t.Fatalf("ReadObjectStateEvents() error = %v", err)
	}
	if len(remainingVotes) != 0 || len(remainingUpdates) != 1 || remainingUpdates[0].SourceWaMsgID != location.SourceWaMsgID {
		t.Fatalf("exact-source acknowledgement left votes %#v updates %#v", remainingVotes, remainingUpdates)
	}
	otherVotes, _, err := registry.ReadObjectStateEvents(context.Background(), "account-b@c.us", "", 10)
	if err != nil || len(otherVotes) != 1 {
		t.Fatalf("account B pending events = %#v, error %v", otherVotes, err)
	}
}

func TestPendingObjectStateReadbackReturnsOldestRowsSoTerminalHeadCannotStarveQueue(t *testing.T) {
	registry := newMemoryPollRegistry()
	accountID := "account-a@c.us"
	chatID := "group@g.us"
	base := time.Date(2026, 8, 4, 12, 0, 0, 0, time.UTC)
	for index, sourceWaMsgID := range []string{
		"false_group@g.us_vote-update-oldest_member@lid",
		"false_group@g.us_vote-update-middle_member@lid",
		"false_group@g.us_vote-update-newest_member@lid",
	} {
		if err := registry.StorePollVote(context.Background(), accountID, rpc.PollVoteUpdate{
			SourceWaMsgID: sourceWaMsgID,
			PollWaMsgID:   "false_group@g.us_poll-origin_owner@lid",
			PollChatID:    chatID,
			VoterWid:      "member@lid",
			InteractedAt:  base.Add(time.Duration(index) * time.Minute).Format(time.RFC3339Nano),
		}); err != nil {
			t.Fatalf("StorePollVote(%q) error = %v", sourceWaMsgID, err)
		}
	}

	oldest, _, err := registry.ReadObjectStateEvents(context.Background(), accountID, chatID, 1)
	if err != nil || len(oldest) != 1 || oldest[0].SourceWaMsgID != "false_group@g.us_vote-update-oldest_member@lid" {
		t.Fatalf("first bounded readback = %#v, error %v", oldest, err)
	}
	if _, err := registry.AcknowledgeObjectStateEvents(
		context.Background(),
		accountID,
		[]string{oldest[0].SourceWaMsgID},
	); err != nil {
		t.Fatalf("AcknowledgeObjectStateEvents() error = %v", err)
	}

	next, _, err := registry.ReadObjectStateEvents(context.Background(), accountID, chatID, 1)
	if err != nil || len(next) != 1 || next[0].SourceWaMsgID != "false_group@g.us_vote-update-middle_member@lid" {
		t.Fatalf("second bounded readback = %#v, error %v", next, err)
	}
}

func TestObjectStateStagingEnrichesButNeverDowngradesSameSource(t *testing.T) {
	registry := newMemoryPollRegistry()
	guestCount := int32(2)
	sparse := rpc.ObjectStateUpdate{
		SourceWaMsgID: "response-update-1",
		TargetWaMsgID: "event-origin-1",
		ChatID:        "group@g.us",
		ActorWid:      "member@lid",
		OccurredAt:    time.Date(2026, 8, 4, 12, 0, 0, 0, time.UTC).Format(time.RFC3339Nano),
		Payload: rpc.ObjectStateUpdatePayload{
			Version:  1,
			Kind:     "event_response",
			Response: "going",
		},
	}
	rich := sparse
	rich.Payload.GuestCount = &guestCount
	if err := registry.StoreObjectStateEvent(context.Background(), "account@c.us", sparse); err != nil {
		t.Fatalf("store sparse event: %v", err)
	}
	if err := registry.StoreObjectStateEvent(context.Background(), "account@c.us", rich); err != nil {
		t.Fatalf("store rich event: %v", err)
	}
	if err := registry.StoreObjectStateEvent(context.Background(), "account@c.us", sparse); err != nil {
		t.Fatalf("restore sparse event: %v", err)
	}
	_, updates, err := registry.ReadObjectStateEvents(context.Background(), "account@c.us", "", 10)
	if err != nil || len(updates) != 1 || updates[0].Payload.GuestCount == nil || *updates[0].Payload.GuestCount != guestCount {
		t.Fatalf("monotonic staged update = %#v, error %v", updates, err)
	}
}

func TestArchiveShadowMutationEndpointsAreAccountScopedGenericAndBounded(t *testing.T) {
	registry := newMemoryPollRegistry()
	server := NewServer(Config{})
	server.polls = registry
	server.pollAccountID = "account-a@c.us"
	now := time.Now().UTC()
	oldPollID := "true_group@g.us_old-1_account-a@c.us"
	for _, creation := range []pollCreationRecord{
		{
			AccountID:          server.pollAccountID,
			CanonicalMessageID: oldPollID,
			StanzaID:           "old-1",
			ChatID:             "group@g.us",
			CreatedAt:          now.Add(-72 * time.Hour),
		},
		{
			AccountID:          server.pollAccountID,
			CanonicalMessageID: "true_group@g.us_old-2_account-a@c.us",
			StanzaID:           "old-2",
			ChatID:             "group@g.us",
			CreatedAt:          now.Add(-48 * time.Hour),
		},
		{
			AccountID:          server.pollAccountID,
			CanonicalMessageID: "true_group@g.us_current_account-a@c.us",
			StanzaID:           "current",
			ChatID:             "current@g.us",
			CreatedAt:          now,
		},
		{
			AccountID:          "account-b@c.us",
			CanonicalMessageID: oldPollID,
			StanzaID:           "old-1",
			ChatID:             "group@g.us",
			CreatedAt:          now.Add(-96 * time.Hour),
		},
	} {
		if err := registry.RegisterCreation(context.Background(), creation); err != nil {
			t.Fatalf("RegisterCreation() error = %v", err)
		}
	}
	oldEventTime := now.Add(-60 * time.Hour).Format(time.RFC3339Nano)
	for _, accountID := range []string{server.pollAccountID, "account-b@c.us"} {
		if err := registry.StorePollVote(context.Background(), accountID, rpc.PollVoteUpdate{
			SourceWaMsgID: "vote-update-1",
			PollWaMsgID:   oldPollID,
			PollChatID:    "group@g.us",
			VoterWid:      "member@lid",
			InteractedAt:  oldEventTime,
		}); err != nil {
			t.Fatalf("StorePollVote(%s) error = %v", accountID, err)
		}
	}
	if err := registry.StoreObjectStateEvent(context.Background(), server.pollAccountID, rpc.ObjectStateUpdate{
		SourceWaMsgID: "event-response-1",
		TargetWaMsgID: oldPollID,
		ChatID:        "group@g.us",
		ActorWid:      "member@lid",
		OccurredAt:    oldEventTime,
		Payload: rpc.ObjectStateUpdatePayload{
			Version:  1,
			Kind:     "event_response",
			Response: "going",
		},
	}); err != nil {
		t.Fatalf("StoreObjectStateEvent() error = %v", err)
	}

	deleteResponse := performArchiveShadowMutationRequest(t, server, "/v1/archive-shadows/delete", map[string]any{
		"messageIds": []string{oldPollID},
	})
	if deleteResponse.Code != http.StatusOK || deleteResponse.Body.String() != "{\"deleted\":3,\"pollCreations\":1,\"objectStateEvents\":2}\n" {
		t.Fatalf("delete response = %d %s", deleteResponse.Code, deleteResponse.Body.String())
	}
	if _, found, _ := registry.ResolveCreation(context.Background(), server.pollAccountID, "old-1"); found {
		t.Fatal("account A poll shadow still exists after exact deletion")
	}
	if _, found, _ := registry.ResolveCreation(context.Background(), "account-b@c.us", "old-1"); !found {
		t.Fatal("account B poll shadow was deleted by account A request")
	}
	accountAVotes, accountAUpdates, err := registry.ReadObjectStateEvents(context.Background(), server.pollAccountID, "", 10)
	if err != nil || len(accountAVotes) != 0 || len(accountAUpdates) != 0 {
		t.Fatalf("account A staged state after exact delete = votes %#v updates %#v, error %v", accountAVotes, accountAUpdates, err)
	}
	accountBVotes, _, err := registry.ReadObjectStateEvents(context.Background(), "account-b@c.us", "", 10)
	if err != nil || len(accountBVotes) != 1 {
		t.Fatalf("account B staged state after account A delete = %#v, error %v", accountBVotes, err)
	}

	pruneResponse := performArchiveShadowMutationRequest(t, server, "/v1/archive-shadows/prune", map[string]any{
		"before": now.Add(-24 * time.Hour).Format(time.RFC3339Nano),
		"limit":  1,
	})
	if pruneResponse.Code != http.StatusOK || pruneResponse.Body.String() != "{\"deleted\":1,\"pollCreations\":1,\"objectStateEvents\":0}\n" {
		t.Fatalf("prune response = %d %s", pruneResponse.Code, pruneResponse.Body.String())
	}
	if _, found, _ := registry.ResolveCreation(context.Background(), server.pollAccountID, "old-2"); found {
		t.Fatal("old account A poll shadow still exists after prune")
	}
	if _, found, _ := registry.ResolveCreation(context.Background(), server.pollAccountID, "current"); !found {
		t.Fatal("current account A poll shadow was pruned")
	}
	chatDeleteResponse := performArchiveShadowMutationRequest(t, server, "/v1/archive-shadows/delete", map[string]any{
		"chatIds": []string{"current@g.us"},
	})
	if chatDeleteResponse.Code != http.StatusOK || chatDeleteResponse.Body.String() != "{\"deleted\":1,\"pollCreations\":1,\"objectStateEvents\":0}\n" {
		t.Fatalf("chat delete response = %d %s", chatDeleteResponse.Code, chatDeleteResponse.Body.String())
	}
	if _, found, _ := registry.ResolveCreation(context.Background(), server.pollAccountID, "current"); found {
		t.Fatal("chat-selected poll shadow still exists after exact deletion")
	}

	oversized := performArchiveShadowMutationRequest(t, server, "/v1/archive-shadows/prune", map[string]any{
		"before": now.Format(time.RFC3339Nano),
		"limit":  maxArchiveShadowMutationBatch + 1,
	})
	if oversized.Code != http.StatusBadRequest {
		t.Fatalf("oversized prune status = %d, want %d", oversized.Code, http.StatusBadRequest)
	}
	future := performArchiveShadowMutationRequest(t, server, "/v1/archive-shadows/prune", map[string]any{
		"before": now.Add(2 * time.Hour).Format(time.RFC3339Nano),
		"limit":  1,
	})
	if future.Code != http.StatusBadRequest {
		t.Fatalf("future prune status = %d, want %d", future.Code, http.StatusBadRequest)
	}
}

func performArchiveShadowMutationRequest(
	t *testing.T,
	server *Server,
	path string,
	body any,
) *httptest.ResponseRecorder {
	t.Helper()
	encoded, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("encode request: %v", err)
	}
	request := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(encoded))
	request.Header.Set("Content-Type", "application/json")
	response := httptest.NewRecorder()
	server.Handler().ServeHTTP(response, request)
	return response
}

func pollCreationMessage(options ...string) *waE2E.Message {
	rows := make([]*waE2E.PollCreationMessage_Option, 0, len(options))
	for _, option := range options {
		rows = append(rows, &waE2E.PollCreationMessage_Option{OptionName: proto.String(option)})
	}
	return &waE2E.Message{PollCreationMessage: &waE2E.PollCreationMessage{
		Name:    proto.String("Attendance"),
		Options: rows,
	}}
}
