package daemon

import (
	"errors"
	"testing"

	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/types/events"
)

func TestParsePatchName(t *testing.T) {
	if name, ok := parsePatchName("regular_low"); !ok || name != appstate.WAPatchRegularLow {
		t.Fatalf("regular_low = %q, %v", name, ok)
	}
	if _, ok := parsePatchName("../etc"); ok {
		t.Fatal("unknown collection accepted")
	}
}

func TestRequestAppStateRecoverySpacesRequestsAndRecordsCompletion(t *testing.T) {
	s := &Server{}
	sends := 0
	send := func() (string, error) { sends++; return "msg-1", nil }
	id, err := s.requestAppStateRecovery(appstate.WAPatchRegularLow, false, send)
	if err != nil || id != "msg-1" || sends != 1 {
		t.Fatalf("first request: id=%q err=%v sends=%d", id, err, sends)
	}
	if _, err := s.requestAppStateRecovery(appstate.WAPatchRegularLow, false, send); !errors.Is(err, errAppStateRecoveryPending) || sends != 1 {
		t.Fatalf("second request should wait: err=%v sends=%d", err, sends)
	}
	if _, err := s.requestAppStateRecovery(appstate.WAPatchRegularLow, true, send); err != nil || sends != 2 {
		t.Fatalf("forced request: err=%v sends=%d", err, sends)
	}
	if _, err := s.requestAppStateRecovery(appstate.WAPatchRegularHigh, false, send); err != nil || sends != 3 {
		t.Fatalf("another collection is independent: err=%v sends=%d", err, sends)
	}
	s.noteAppStateSync(&events.AppStateSyncComplete{Name: appstate.WAPatchRegularLow, Version: 60, Recovery: true})
	s.noteAppStateSync(&events.AppStateSyncComplete{Name: appstate.WAPatchRegularHigh, Version: 9})
	if state := s.appStateRecovery["regular_low"]; state.CompletedVersion != 60 || state.CompletedAt.IsZero() {
		t.Fatalf("recovery completion not recorded: %+v", state)
	}
	if state := s.appStateRecovery["regular_high"]; !state.CompletedAt.IsZero() {
		t.Fatal("an ordinary sync must not count as a recovery")
	}
}

func TestRequestAppStateRecoveryAllowsRetryAfterSendFailure(t *testing.T) {
	s := &Server{}
	failing := func() (string, error) { return "", errors.New("offline") }
	if _, err := s.requestAppStateRecovery(appstate.WAPatchRegularLow, false, failing); err == nil {
		t.Fatal("send failure must be reported")
	}
	if s.appStateRecovery["regular_low"].LastError != "offline" {
		t.Fatalf("last error = %q", s.appStateRecovery["regular_low"].LastError)
	}
	if _, err := s.requestAppStateRecovery(appstate.WAPatchRegularLow, false, func() (string, error) { return "msg-2", nil }); err != nil {
		t.Fatalf("retry after failure: %v", err)
	}
}
