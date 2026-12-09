package daemon

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"go.mau.fi/util/jsontime"
	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/types/events"
)

func TestReachoutTimelockSendErrorHasItsOwnCode(t *testing.T) {
	for _, write := range []func(http.ResponseWriter, error){writeSendError, writeProviderError} {
		recorder := httptest.NewRecorder()
		write(recorder, fmt.Errorf("failed to send message: %w", fmt.Errorf("%w %d", whatsmeow.ErrServerReturnedError, 463)))
		if recorder.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403", recorder.Code)
		}
		var body struct {
			Code string `json:"code"`
		}
		if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil || body.Code != "reachout_timelock" {
			t.Fatalf("body = %s (%v), want code reachout_timelock", recorder.Body.String(), err)
		}
	}
}

func TestOtherServerErrorsAreNotTimelocks(t *testing.T) {
	for _, err := range []error{
		fmt.Errorf("%w %d", whatsmeow.ErrServerReturnedError, 4630),
		fmt.Errorf("%w %d", whatsmeow.ErrServerReturnedError, 479),
		errors.New("server returned error 463 but not wrapped"),
		nil,
	} {
		if isReachoutTimelockError(err) {
			t.Fatalf("%v matched as a time-lock", err)
		}
	}
}

func TestReachoutTimelockNoticeCarriesItsEnd(t *testing.T) {
	ends := time.Date(2026, 12, 10, 6, 0, 0, 0, time.UTC)
	lock := reachoutTimelockEvent(&events.NotifyAccountReachoutTimelock{IsActive: true, EnforcementType: "DEFAULT", TimeEnforcementEnds: jsontime.UnixString{Time: ends}})
	if !lock.Active || lock.EndsAt != "2026-12-10T06:00:00Z" || lock.EnforcementType != "DEFAULT" {
		t.Fatalf("lock = %+v", lock)
	}
	released := reachoutTimelockEvent(&events.NotifyAccountReachoutTimelock{IsActive: false})
	if released.Active || released.EndsAt != "" {
		t.Fatalf("released = %+v", released)
	}
}
