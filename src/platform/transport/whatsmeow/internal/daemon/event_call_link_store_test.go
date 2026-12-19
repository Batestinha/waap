package daemon

import (
	"context"
	"errors"
	"testing"
)

type testEventCallLinks struct {
	claimed bool
	link    string
}

func (s *testEventCallLinks) claimEventCallLink(context.Context, eventCallLinkKey, string, int64) (bool, error) {
	if s.claimed {
		return false, nil
	}
	s.claimed = true
	return true, nil
}

func (s *testEventCallLinks) readEventCallLink(context.Context, eventCallLinkKey, string, int64) (string, error) {
	if s.link == "" {
		return "", errEventCallLinkUnresolved
	}
	return s.link, nil
}

func (s *testEventCallLinks) saveEventCallLink(_ context.Context, _ eventCallLinkKey, link string) error {
	s.link = link
	return nil
}

func TestEventCallLinkRetryReusesSavedLinkAndDoesNotRepeatUncertainAttempt(t *testing.T) {
	for _, test := range []struct {
		name      string
		createErr error
	}{
		{name: "accepted"},
		{name: "unknown", createErr: context.DeadlineExceeded},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			key := eventCallLinkKey{accountID: "account", stanzaID: "event"}
			store := &testEventCallLinks{}
			const link = "https://call.whatsapp.com/video/fixture"
			calls := 0
			first, err := resolveEventCallLink(ctx, store, key, "video", 100, func(attempt context.Context) (string, error) {
				calls++
				cancel()
				if attempt.Err() != nil {
					t.Fatal("cancelling the first RPC cancelled link creation")
				}
				if concurrent, err := resolveEventCallLink(context.Background(), store, key, "video", 100,
					func(context.Context) (string, error) { t.Fatal("duplicate link creation in flight"); return "", nil }); concurrent != "" || !errors.Is(err, errEventCallLinkUnresolved) {
					t.Fatalf("concurrent result = %q, %v", concurrent, err)
				}
				return link, test.createErr
			})
			if !errors.Is(err, test.createErr) || (test.createErr == nil && first != link) {
				t.Fatalf("first attempt = %q, %v", first, err)
			}
			retry, err := resolveEventCallLink(context.Background(), store, key, "video", 100,
				func(context.Context) (string, error) { calls++; return "unexpected second link", nil })
			if test.createErr == nil && (err != nil || retry != link) ||
				test.createErr != nil && (retry != "" || !errors.Is(err, errEventCallLinkUnresolved)) || calls != 1 {
				t.Fatalf("retry = %q, %v, %d creation calls", retry, err, calls)
			}
		})
	}
}
