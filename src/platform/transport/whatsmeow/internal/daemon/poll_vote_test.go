package daemon

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"time"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"testing"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
)

func TestNativePrivateVoteUsesOriginalPollAndAuthenticatedVoter(t *testing.T) {
	issuer := types.NewJID("100", types.HiddenUserServer)
	voter := types.NewJID("200", types.HiddenUserServer)
	phone := types.NewJID("300", types.DefaultUserServer)
	id := "false_100@lid_TESTSTANZA"
	target, err := parseSerializedMessageID(id)
	if err != nil {
		t.Fatal(err)
	}
	creation := pollCreationRecord{ChatID: issuer.String(), CreatorWID: issuer.String(), StanzaID: "TESTSTANZA"}
	info, err := originalPollInfo(creation, target)
	if err != nil || info.Chat != issuer || info.Sender != issuer || info.IsFromMe || info.IsGroup {
		t.Fatalf("poll info: %#v, %v", info, err)
	}
	client := whatsmeow.NewClient(&store.Device{ID: &phone, LID: voter, MsgSecrets: historyPollMessageSecretStore{
		secret: bytes.Repeat([]byte{1}, 32), sender: issuer,
	}}, waLog.Noop)
	vote, err := client.BuildPollVote(context.Background(), &info, []string{"First"})
	if err != nil {
		t.Fatal(err)
	}
	key := vote.GetPollUpdateMessage().GetPollCreationMessageKey()
	if key.GetID() != "TESTSTANZA" || key.GetRemoteJID() != issuer.String() || key.GetFromMe() {
		t.Fatalf("poll key: %v", key)
	}
	recipient := whatsmeow.NewClient(&store.Device{ID: &phone, LID: issuer, MsgSecrets: client.Store.MsgSecrets}, waLog.Noop)
	decrypted, err := recipient.DecryptPollVote(context.Background(), &events.Message{
		Info: types.MessageInfo{MessageSource: types.MessageSource{Chat: voter, Sender: voter}}, Message: vote,
	})
	if err != nil || len(decrypted.GetSelectedOptions()) != 1 ||
		!bytes.Equal(decrypted.GetSelectedOptions()[0], whatsmeow.HashPollOptions([]string{"First"})[0]) {
		t.Fatalf("decrypted choice: %v, %v", decrypted, err)
	}
	creation.ChatID = "999@lid"
	if _, err = originalPollInfo(creation, target); err == nil {
		t.Fatal("accepted a different conversation")
	}
}

func TestNativePollVoteValidatesDistinctOfferedOptions(t *testing.T) {
	offered := []pollOptionRecord{{Name: "First"}, {Name: "Second"}}
	for _, test := range []struct {
		choices []string
		maximum int
		valid   bool
	}{
		{[]string{"Second"}, 1, true}, {[]string{"First", "Second"}, 0, true},
		{[]string{"First", "Second"}, 1, false}, {[]string{"First", "First"}, 0, false},
		{[]string{"Missing"}, 1, false}, {nil, 1, false}, {[]string{}, 1, true},
	} {
		err := validatePollVoteOptions(offered, pollVoteRequest{Options: test.choices, MaximumSelections: &test.maximum})
		if (err == nil) != test.valid {
			t.Errorf("choices %v maximum %d: %v", test.choices, test.maximum, err)
		}
	}
}

func TestVoteRouteSendsAndRecordsSelectionsAndClears(t *testing.T) {
	ownPN := types.NewJID("200", types.DefaultUserServer)
	ownLID := types.NewJID("201", types.HiddenUserServer)
	peerPN := types.NewJID("100", types.DefaultUserServer)
	peerLID := types.NewJID("101", types.HiddenUserServer)
	group := types.NewJID("123", types.GroupServer)
	for _, test := range []struct {
		name    string
		chat    types.JID
		request types.JID
		creator types.JID
		fromMe  bool
	}{
		{"received group", group, group, peerLID, false},
		{"own group", group, group, ownLID, true},
		{"received phone group", group, group, peerPN, false},
		{"own phone group", group, group, ownPN, true},
		{"received phone", peerPN, peerPN, peerPN, false},
		{"own phone", peerPN, peerPN, ownPN, true},
		{"received LID from phone alias", peerLID, peerPN, peerLID, false},
		{"own LID from phone alias", peerLID, peerPN, ownLID, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx := context.Background()
			now := time.Now().UTC()
			creationID := serializeMessageID(test.fromMe, test.chat.String(), "POLL", test.creator.String())
			optionID := hex.EncodeToString(whatsmeow.HashPollOptions([]string{"First"})[0])
			registry := newMemoryPollRegistry()
			if err := registry.RegisterCreation(ctx, pollCreationRecord{AccountID: "account", CanonicalMessageID: creationID,
				StanzaID: "POLL", ChatID: test.chat.String(), CreatorWID: test.creator.String(), CreatedAt: now,
				Options: []pollOptionRecord{{ID: optionID, Name: "First", Number: 1}}}); err != nil {
				t.Fatal(err)
			}
			client := whatsmeow.NewClient(&store.Device{ID: &ownPN, LID: ownLID,
				LIDs:       fakeLIDStore{lidByPN: map[types.JID]types.JID{peerPN: peerLID}},
				MsgSecrets: historyPollMessageSecretStore{secret: bytes.Repeat([]byte{1}, 32), sender: test.creator},
			}, waLog.Noop)
			server := NewServer(Config{})
			server.client, server.polls, server.pollAccountID = client, registry, "account"
			var nextID types.MessageID
			var sent *waE2E.Message
			sender := ownLID
			destination := test.chat
			if test.chat == group && test.creator.Server == types.DefaultUserServer {
				sender = ownPN
			} else if test.chat != group {
				destination = peerLID
			}
			server.textSendMutation = func(_ context.Context, _ *whatsmeow.Client, chat types.JID, message *waE2E.Message, _ whatsmeow.SendRequestExtra) (whatsmeow.SendResponse, error) {
				key := message.GetPollUpdateMessage().GetPollCreationMessageKey()
				if chat != destination || key.GetID() != "POLL" || key.GetFromMe() != test.fromMe ||
					(test.chat == group && key.GetParticipant() != test.creator.String()) {
					t.Fatalf("destination %s and poll key %v", chat, key)
				}
				sent = message
				return whatsmeow.SendResponse{ID: nextID, Timestamp: time.Now().UTC(), Sender: sender}, nil
			}
			for i, choices := range [][]string{{"First"}, {}} {
				nextID = []types.MessageID{"VOTE", "CLEAR"}[i]
				one := 1
				requestID := serializeMessageID(test.fromMe, test.request.String(), "POLL", test.creator.String())
				body, err := json.Marshal(pollVoteRequest{ChatID: test.request.String(), MessageID: requestID, Options: choices, MaximumSelections: &one})
				if err != nil {
					t.Fatal(err)
				}
				response := httptest.NewRecorder()
				server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/v1/polls/vote", bytes.NewReader(body)))
				if response.Code != http.StatusOK || response.Body.String() != "{\"completed\":true}\n" {
					t.Fatalf("vote response: %d %s", response.Code, response.Body)
				}
				recipient := whatsmeow.NewClient(&store.Device{ID: &peerPN, LID: peerLID, MsgSecrets: client.Store.MsgSecrets}, waLog.Noop)
				sourceChat := group
				if test.chat != group {
					sourceChat = sender
				}
				decoded, err := recipient.DecryptPollVote(ctx, &events.Message{
					Info: types.MessageInfo{MessageSource: types.MessageSource{Chat: sourceChat, Sender: sender}}, Message: sent,
				})
				if err != nil || len(decoded.GetSelectedOptions()) != len(choices) {
					t.Fatalf("recipient did not read the selection %v: %v, %v", choices, decoded, err)
				}
				_, votes, _, _, err := registry.ReadVotes(ctx, "account", creationID, nil)
				if err != nil || len(votes) != 1 || len(votes[0].SelectedOptionNames) != len(choices) ||
					(votes[0].FromMe == nil || !*votes[0].FromMe) {
					t.Fatalf("expected one accepted revision with %v: %+v %v", choices, votes, err)
				}
			}
		})
	}
}
