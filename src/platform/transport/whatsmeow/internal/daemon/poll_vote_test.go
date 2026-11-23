package daemon

import (
	"bytes"
	"context"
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
		{[]string{"Missing"}, 1, false}, {nil, 1, false},
	} {
		err := validatePollVoteOptions(offered, pollVoteRequest{Options: test.choices, MaximumSelections: &test.maximum})
		if (err == nil) != test.valid {
			t.Errorf("choices %v maximum %d: %v", test.choices, test.maximum, err)
		}
	}
}
