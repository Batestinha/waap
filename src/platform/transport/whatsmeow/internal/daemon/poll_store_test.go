package daemon

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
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
	creations map[string]pollCreationRecord
	votes     map[string]map[string]rpc.PollVoteUpdate
}

func newMemoryPollRegistry() *memoryPollRegistry {
	return &memoryPollRegistry{
		creations: map[string]pollCreationRecord{},
		votes:     map[string]map[string]rpc.PollVoteUpdate{},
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

func (m *memoryPollRegistry) UpsertVote(_ context.Context, accountID string, vote rpc.PollVoteUpdate) error {
	key := accountID + "|" + vote.PollWaMsgID
	if m.votes[key] == nil {
		m.votes[key] = map[string]rpc.PollVoteUpdate{}
	}
	m.votes[key][vote.VoterWid] = vote
	return nil
}

func (m *memoryPollRegistry) ReadVotes(
	ctx context.Context,
	accountID string,
	messageID string,
) (pollCreationRecord, []rpc.PollVoteUpdate, bool, error) {
	creation, found, err := m.ResolveCreation(ctx, accountID, messageID)
	if err != nil || !found {
		return creation, nil, found, err
	}
	rows := m.votes[accountID+"|"+creation.CanonicalMessageID]
	votes := make([]rpc.PollVoteUpdate, 0, len(rows))
	for _, vote := range rows {
		votes = append(votes, vote)
	}
	return creation, votes, true, nil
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
	if err := registry.UpsertVote(context.Background(), creation.AccountID, vote); err != nil {
		t.Fatalf("UpsertVote() error = %v", err)
	}
	_, votes, found, err := registry.ReadVotes(context.Background(), creation.AccountID, creation.CanonicalMessageID)
	if err != nil || !found || len(votes) != 1 {
		t.Fatalf("ReadVotes() = %#v, found %t, error %v", votes, found, err)
	}
	if votes[0].SourceWaMsgID != vote.SourceWaMsgID {
		t.Fatalf("SourceWaMsgID = %q, want %q", votes[0].SourceWaMsgID, vote.SourceWaMsgID)
	}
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
