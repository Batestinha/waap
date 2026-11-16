package daemon

import (
	"reflect"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/appstate"
)

func TestDeleteChatPatchTargetsOnlyRequestedConversationAndCutoff(t *testing.T) {
	cutoff := time.Unix(1700000000, 0)
	for _, chatID := range []string{"fixture@g.us", "123@c.us", "123@lid"} {
		patch, err := buildDeleteChatPatch(chatID, cutoff)
		if err != nil {
			t.Fatal(err)
		}
		chat, _ := parseJID(chatID)
		if patch.Type != appstate.WAPatchRegularHigh || len(patch.Mutations) != 1 {
			t.Fatalf("unexpected delete patch: %#v", patch)
		}
		mutation := patch.Mutations[0]
		if !reflect.DeepEqual(mutation.Index, []string{appstate.IndexDeleteChat, chat.String(), "0"}) {
			t.Fatalf("delete target or media retention changed: %#v", mutation.Index)
		}
		rangeValue := mutation.Value.GetDeleteChatAction().GetMessageRange()
		if rangeValue.GetLastMessageTimestamp() != cutoff.Unix() || len(rangeValue.GetMessages()) != 0 {
			t.Fatalf("delete range must use the captured cutoff without needing a warm message cache: %#v", rangeValue)
		}
	}
}

func TestDeleteChatRejectsNonConversationTargetsAndMissingCutoff(t *testing.T) {
	for _, chatID := range []string{"", "@g.us", "status@broadcast", "123@newsletter", "123@example.invalid"} {
		if _, err := buildDeleteChatPatch(chatID, time.Now()); err == nil {
			t.Fatalf("accepted non-conversation target %q", chatID)
		}
	}
	if _, err := buildDeleteChatPatch("fixture@g.us", time.Time{}); err == nil {
		t.Fatal("accepted an unbounded deletion cutoff")
	}
}
