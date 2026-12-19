package daemon

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/proto/waSyncAction"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

func TestQuickReplyLoadOncePerDevice(t *testing.T) {
	var loader quickReplyLoader
	ctx := context.Background()
	now := time.Now()
	var loads atomic.Int32
	load := func() error { loads.Add(1); return nil }
	var requests sync.WaitGroup
	for range 5 {
		requests.Go(func() {
			if err := loader.loadOnce(ctx, "first", now, load); err != nil {
				t.Error(err)
			}
		})
	}
	requests.Wait()
	if err := loader.loadOnce(ctx, "first", now.Add(time.Hour), load); err != nil || loads.Load() != 1 {
		t.Fatalf("successful load repeated: loads=%d, err=%v", loads.Load(), err)
	}
	if err := loader.loadOnce(ctx, "second", now, load); err != nil || loads.Load() != 2 {
		t.Fatalf("second device did not load: loads=%d, err=%v", loads.Load(), err)
	}
}

func TestQuickReplyLoadFailureBacksOff(t *testing.T) {
	var loader quickReplyLoader
	ctx := context.Background()
	now := time.Now()
	loadErr := errors.New("fixture sync failure")
	if err := loader.loadOnce(ctx, "device", now, func() error { return loadErr }); !errors.Is(err, loadErr) {
		t.Fatalf("initial load error = %v", err)
	}
	loads := 0
	load := func() error { loads++; return nil }
	if err := loader.loadOnce(ctx, "device", now.Add(time.Second), load); err != nil || loads != 0 {
		t.Fatalf("load repeated during cooldown: loads=%d, err=%v", loads, err)
	}
	if err := loader.loadOnce(ctx, "device", now.Add(appStateRecoveryMinInterval), load); err != nil || loads != 1 {
		t.Fatalf("load did not retry after cooldown: loads=%d, err=%v", loads, err)
	}
}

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
