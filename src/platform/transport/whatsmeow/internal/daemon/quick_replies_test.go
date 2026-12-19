package daemon

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/proto/waSyncAction"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

func TestQuickReplyMutationHandlesSetsAndBothFormsOfRemoval(t *testing.T) {
	index := []string{appstate.IndexQuickReply, "fixture"}
	action := &waSyncAction.QuickReplyAction{Shortcut: proto.String("/hours"), Message: proto.String("Mon–Fri\n9am to 5pm")}
	event := &events.AppState{Index: index, SyncActionValue: &waSyncAction.SyncActionValue{QuickReplyAction: action}}
	id, reply, remove, ok := quickReplyMutation(event)
	if id != "fixture" || reply != (quickReply{Shortcut: "hours", Text: "Mon–Fri\n9am to 5pm"}) || remove || !ok {
		t.Fatalf("set reply = %q %+v %v %v", id, reply, remove, ok)
	}
	action.Deleted = proto.Bool(true)
	for _, event := range []*events.AppState{event, {Index: index, Removed: true}} {
		id, _, remove, ok := quickReplyMutation(event)
		if id != "fixture" || !remove || !ok {
			t.Fatalf("remove reply = %q %v %v", id, remove, ok)
		}
	}
	if _, _, _, ok := quickReplyMutation(&events.AppState{Index: []string{"other", "fixture"}, Removed: true}); ok {
		t.Fatal("unrelated app state entered the quick reply store")
	}
}

func TestQuickRepliesRequireBusinessAccount(t *testing.T) {
	s := NewServer(Config{})
	jid := types.NewJID("123", types.DefaultUserServer)
	s.client = &whatsmeow.Client{Store: &store.Device{ID: &jid, Platform: "android"}}
	s.polls = &sqlPollRegistry{}
	w := httptest.NewRecorder()
	s.handleQuickReplies(w, httptest.NewRequest(http.MethodGet, "/v1/business/quick-replies", nil))
	if w.Code != http.StatusForbidden {
		t.Fatalf("personal account quick replies returned %d", w.Code)
	}
}
