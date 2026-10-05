package daemon

import (
	"errors"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/types"
)

func TestContactProfileLookupUsesNamesNegativeCacheAndRateLimit(t *testing.T) {
	s := &Server{}
	now := time.Unix(1000, 0)
	known := types.NewJID("123", types.DefaultUserServer)
	missing := types.NewJID("456", types.DefaultUserServer)
	hasName := func(jid types.JID) bool { return jid == known }
	first := s.profileLookupCandidates(now, []types.JID{known, missing, missing}, hasName)
	if len(first) != 1 || first[0] != missing {
		t.Fatalf("unexpected lookup: %v", first)
	}
	if len(s.profileLookupCandidates(now.Add(time.Minute), []types.JID{missing}, hasName)) != 0 {
		t.Fatal("repeated negative lookup")
	}
	s.profileRateLimitUntil = now.Add(30 * time.Minute)
	if len(s.profileLookupCandidates(now.Add(16*time.Minute), []types.JID{missing}, hasName)) != 0 {
		t.Fatal("ignored 429 cooldown")
	}
	if len(s.profileLookupCandidates(now.Add(31*time.Minute), []types.JID{missing}, hasName)) != 1 {
		t.Fatal("lookup did not resume")
	}
}

func TestContactSaveRecovery(t *testing.T) {
	for _, tc := range []struct {
		name                     string
		firstErr                 error
		refreshErr               error
		appliedOnRefresh         bool
		readback                 bool
		wantSends, wantRefreshes int
		wantError                bool
	}{
		{"confirmed", nil, nil, false, true, 1, 0, false},
		{"unconfirmed", nil, nil, false, false, 1, 0, true},
		{"409", errors.New("409 conflict"), nil, false, true, 2, 1, false},
		{"LTHash", errors.New("mismatching LTHash"), nil, false, true, 2, 1, false},
		{"already applied", errors.New("failed to fetch app state after sending update"), nil, true, true, 1, 1, false},
		{"invalid snapshot", errors.New("409"), errors.New("invalid MAC"), false, false, 1, 1, true},
		{"unrelated", errors.New("disconnected"), nil, false, false, 1, 0, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sends, refreshes := 0, 0
			err := saveContactWithRecovery(func() error {
				sends++
				if sends == 1 {
					return tc.firstErr
				}
				return nil
			},
				func() error { refreshes++; return tc.refreshErr },
				func() bool {
					if refreshes > 0 && sends == 1 {
						return tc.appliedOnRefresh
					}
					return tc.readback
				})
			if (err != nil) != tc.wantError || sends != tc.wantSends || refreshes != tc.wantRefreshes {
				t.Fatalf("err=%v sends=%d refreshes=%d", err, sends, refreshes)
			}
		})
	}
}
