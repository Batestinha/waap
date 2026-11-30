//go:build linux

package lifecyclebroker

import (
	"context"
	"errors"
	"testing"
	"time"
)

type plannedRecycleBindings struct {
	*fakeRecoveryBindings
	recycle PlannedRecycle
	found   bool
	err     error
	lookups int
}

func (p *plannedRecycleBindings) PlannedRecycle(_ context.Context, bindingID string) (PlannedRecycle, bool, error) {
	p.lookups++
	if bindingID != p.binding.ID {
		return PlannedRecycle{}, false, errors.New("wrong binding")
	}
	return p.recycle, p.found, p.err
}

// The harness clock is 10:00:00. The exited container ran from 09:00:00 to 09:59:58, and its
// process announced a recycle from revision 259 to 260 at 09:59:55, then stopped gracefully.
func plannedHarness(t *testing.T) (*RecoveryController, *plannedRecycleBindings, *fakeRecoveryObserver, *fakeRecoveryExecutor, *time.Time) {
	t.Helper()
	c, bindings, observer, executor, now := recoveryHarness(t)
	at := func(hour, minute, second int) time.Time {
		return time.Date(2026, 9, 26, hour, minute, second, 0, time.UTC)
	}
	observer.observation = RecoveryObservation{ContainerID: "old", Running: false, StartedAt: at(9, 0, 0), FinishedAt: at(9, 59, 58)}
	planned := &plannedRecycleBindings{fakeRecoveryBindings: bindings, found: true, recycle: PlannedRecycle{
		ProcessStartedAt:    at(9, 0, 5),
		RecycleFromRevision: 259,
		RecycleRevision:     260,
		RecycleRequestedAt:  at(9, 59, 55),
		StoppedAt:           at(9, 59, 57),
	}}
	c.Bindings = planned
	return c, planned, observer, executor, now
}

func tickAndState(t *testing.T, c *RecoveryController) RecoveryState {
	t.Helper()
	if err := c.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	state, err := c.State("binding-a")
	if err != nil {
		t.Fatal(err)
	}
	return state
}

func TestPlannedPluginRecycleIsLabelledAndStillRestarted(t *testing.T) {
	c, planned, _, executor, _ := plannedHarness(t)
	state := tickAndState(t, c)
	if executor.calls != 1 || state.LastReason != "plugin_revision" || state.LastOutcome != "restarted" || len(state.Attempts) != 1 {
		t.Fatalf("calls=%d state=%+v", executor.calls, state)
	}
	if planned.lookups != 1 {
		t.Fatalf("lookups = %d", planned.lookups)
	}
}

func TestExitWithoutPlannedRecycleKeepsUnexpectedExit(t *testing.T) {
	for name, change := range map[string]func(*plannedRecycleBindings, *RecoveryObservation){
		"no row": func(p *plannedRecycleBindings, _ *RecoveryObservation) { p.found = false },
		"graceful stop only": func(p *plannedRecycleBindings, _ *RecoveryObservation) {
			p.recycle.RecycleRequestedAt = time.Time{}
			p.recycle.RecycleRevision, p.recycle.RecycleFromRevision = 0, 0
		},
		"no graceful stop": func(p *plannedRecycleBindings, _ *RecoveryObservation) { p.recycle.StoppedAt = time.Time{} },
		"stale announcement": func(p *plannedRecycleBindings, _ *RecoveryObservation) {
			p.recycle.RecycleRequestedAt = p.recycle.RecycleRequestedAt.Add(-3 * time.Minute)
		},
		"announcement in future": func(p *plannedRecycleBindings, _ *RecoveryObservation) {
			p.recycle.RecycleRequestedAt = p.recycle.RecycleRequestedAt.Add(time.Minute)
		},
		"same revision":  func(p *plannedRecycleBindings, _ *RecoveryObservation) { p.recycle.RecycleRevision = 259 },
		"older revision": func(p *plannedRecycleBindings, _ *RecoveryObservation) { p.recycle.RecycleRevision = 258 },
		"stopped before announcement": func(p *plannedRecycleBindings, _ *RecoveryObservation) {
			p.recycle.StoppedAt = p.recycle.RecycleRequestedAt.Add(-time.Second)
		},
		// The replacement container crashed soon after a real recycle: the newest recorded
		// process belongs to the previous container.
		"announcement from an earlier container": func(_ *plannedRecycleBindings, o *RecoveryObservation) {
			o.StartedAt, o.FinishedAt = time.Date(2026, 9, 26, 9, 59, 59, 0, time.UTC), time.Date(2026, 9, 26, 9, 59, 59, 500, time.UTC)
		},
		// The replacement crashed before recording its own process row.
		"container started after announcement": func(_ *plannedRecycleBindings, o *RecoveryObservation) {
			o.StartedAt = time.Date(2026, 9, 26, 9, 59, 56, 0, time.UTC)
		},
		"exit before announcement": func(_ *plannedRecycleBindings, o *RecoveryObservation) {
			o.FinishedAt = time.Date(2026, 9, 26, 9, 59, 54, 0, time.UTC)
		},
		"unknown container times": func(_ *plannedRecycleBindings, o *RecoveryObservation) {
			o.StartedAt, o.FinishedAt = time.Time{}, time.Time{}
		},
	} {
		t.Run(name, func(t *testing.T) {
			c, planned, observer, executor, _ := plannedHarness(t)
			change(planned, &observer.observation)
			state := tickAndState(t, c)
			if executor.calls != 1 || state.LastReason != "unexpected_exit" || state.LastOutcome != "restarted" || len(state.Attempts) != 1 {
				t.Fatalf("calls=%d state=%+v", executor.calls, state)
			}
		})
	}
}

func TestPlannedRecycleLookupErrorKeepsUnexpectedExitAndRestart(t *testing.T) {
	c, planned, _, executor, _ := plannedHarness(t)
	planned.err = errors.New(`pq: relation "public.wabp_lifecycle_planned_recycles_v1" does not exist`)
	state := tickAndState(t, c)
	if executor.calls != 1 || state.LastReason != "unexpected_exit" || state.LastOutcome != "restarted" || len(state.Attempts) != 1 {
		t.Fatalf("calls=%d state=%+v", executor.calls, state)
	}
}

func TestPlannedRecycleLabelKeepsBackoffAndRetryLimit(t *testing.T) {
	c, planned, _, executor, now := plannedHarness(t)
	tickAndState(t, c)
	*now = now.Add(10 * time.Second) // Inside the 20 s guard: no second attempt, no lookup.
	state := tickAndState(t, c)
	if executor.calls != 1 || planned.lookups != 1 || len(state.Attempts) != 1 {
		t.Fatalf("guard: calls=%d lookups=%d state=%+v", executor.calls, planned.lookups, state)
	}
	for i := 0; i < 3; i++ {
		*now = now.Add(21 * time.Second)
		state = tickAndState(t, c)
	}
	if executor.calls != 3 || len(state.Attempts) != 3 || state.Incident != "automatic recovery retry limit reached" {
		t.Fatalf("limit: calls=%d state=%+v", executor.calls, state)
	}
}

func TestBindingsWithoutPlannedRecycleSourceKeepUnexpectedExit(t *testing.T) {
	c, _, observer, executor, _ := recoveryHarness(t)
	observer.observation.StartedAt = time.Date(2026, 9, 26, 9, 0, 0, 0, time.UTC)
	observer.observation.FinishedAt = time.Date(2026, 9, 26, 9, 59, 58, 0, time.UTC)
	state := tickAndState(t, c)
	if executor.calls != 1 || state.LastReason != "unexpected_exit" {
		t.Fatalf("calls=%d state=%+v", executor.calls, state)
	}
}

func TestDockerTimeTreatsZeroAndInvalidAsUnknown(t *testing.T) {
	if got := dockerTime("2026-11-30T04:41:49.123456789Z"); !got.Equal(time.Date(2026, 11, 30, 4, 41, 49, 123456789, time.UTC)) {
		t.Fatalf("parsed %v", got)
	}
	for _, raw := range []string{"0001-01-01T00:00:00Z", "", "yesterday"} {
		if got := dockerTime(raw); !got.IsZero() {
			t.Fatalf("%q parsed as %v", raw, got)
		}
	}
}

func TestPlannedRecycleBringsBackABotWithoutAutoRecover(t *testing.T) {
	c, planned, observer, executor, _ := plannedHarness(t)
	planned.binding.AutoRecoverEnabled = false
	state := tickAndState(t, c)
	if executor.calls != 1 || state.LastReason != "plugin_revision" || state.LastOutcome != "restarted" {
		t.Fatalf("calls=%d state=%+v", executor.calls, state)
	}
	// The same exited container is never restarted twice.
	if tickAndState(t, c); executor.calls != 1 {
		t.Fatalf("restarted the same container again: calls=%d", executor.calls)
	}
	// A crash (no planned recycle) of a bot without auto-recover is left alone.
	observer.observation.ContainerID = "new"
	planned.found = false
	if tickAndState(t, c); executor.calls != 1 {
		t.Fatalf("recovered a crash without auto-recover: calls=%d", executor.calls)
	}
}

func TestBotWithoutAutoRecoverIsNeverRecoveredWhileRunningOrUnhealthy(t *testing.T) {
	c, planned, observer, executor, _ := plannedHarness(t)
	planned.binding.AutoRecoverEnabled = false
	observer.observation.Running = true
	observer.observation.Health = false
	for i := 0; i < 4; i++ {
		tickAndState(t, c)
	}
	if executor.calls != 0 || planned.lookups != 0 {
		t.Fatalf("calls=%d lookups=%d", executor.calls, planned.lookups)
	}
}
