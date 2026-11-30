package lifecyclebroker

import (
	"context"
	"testing"
	"time"
)

type consoleFake struct {
	observation ConsoleObservation
	found       bool
	locked      bool
	started     []string
}

func (f *consoleFake) watchdog(now *time.Time) *ConsoleWatchdog {
	return &ConsoleWatchdog{
		Observe: func(context.Context) (ConsoleObservation, bool, error) { return f.observation, f.found, nil },
		Start: func(_ context.Context, id string) error {
			f.started = append(f.started, id)
			f.observation.Status = "running"
			return nil
		},
		TryLock: func(context.Context) (func(), bool, error) { return func() {}, !f.locked, nil },
		Now:     func() time.Time { return *now },
	}
}

func TestConsoleWatchdogStartsACrashedConsoleOnce(t *testing.T) {
	now := time.Date(2026, 11, 30, 22, 55, 40, 0, time.UTC)
	crash := ConsoleObservation{ContainerID: "console-a", Status: "exited", ExitCode: 134, FinishedAt: now.Add(-27 * time.Second)}
	fake := &consoleFake{observation: crash, found: true}
	watchdog := fake.watchdog(&now)
	if err := watchdog.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(fake.started) != 1 || fake.started[0] != "console-a" {
		t.Fatalf("started %v", fake.started)
	}
	// The same crash is never acted on twice.
	fake.observation = crash
	_ = watchdog.Tick(context.Background())
	if len(fake.started) != 1 {
		t.Fatalf("started twice: %v", fake.started)
	}
}

func TestConsoleWatchdogLeavesStopsAlone(t *testing.T) {
	now := time.Date(2026, 11, 30, 23, 0, 0, 0, time.UTC)
	for _, observation := range []ConsoleObservation{
		{ContainerID: "c", Status: "exited", ExitCode: 0, FinishedAt: now.Add(-time.Minute)},
		{ContainerID: "c", Status: "exited", ExitCode: 143, FinishedAt: now.Add(-time.Minute)},
		{ContainerID: "c", Status: "exited", ExitCode: 137, FinishedAt: now.Add(-time.Minute)},
		{ContainerID: "c", Status: "running"},
		{ContainerID: "c", Status: "created"},
	} {
		fake := &consoleFake{observation: observation, found: true}
		if err := fake.watchdog(&now).Tick(context.Background()); err != nil {
			t.Fatal(err)
		}
		if len(fake.started) != 0 {
			t.Fatalf("started on %+v", observation)
		}
	}
	// An OOM kill is a crash even with 137.
	fake := &consoleFake{observation: ConsoleObservation{ContainerID: "c", Status: "exited", ExitCode: 137, OOMKilled: true, FinishedAt: now.Add(-time.Minute)}, found: true}
	_ = fake.watchdog(&now).Tick(context.Background())
	if len(fake.started) != 1 {
		t.Fatal("an OOM-killed console was not started")
	}
}

func TestConsoleWatchdogWaitsForSettleAndTheLifecycleLock(t *testing.T) {
	now := time.Date(2026, 11, 30, 23, 0, 0, 0, time.UTC)
	fake := &consoleFake{observation: ConsoleObservation{ContainerID: "c", Status: "exited", ExitCode: 1, FinishedAt: now.Add(-5 * time.Second)}, found: true}
	watchdog := fake.watchdog(&now)
	_ = watchdog.Tick(context.Background())
	if len(fake.started) != 0 {
		t.Fatal("started before the crash settled")
	}
	now = now.Add(time.Minute)
	fake.locked = true
	_ = watchdog.Tick(context.Background())
	if len(fake.started) != 0 {
		t.Fatal("started while a release held the lifecycle lock")
	}
	fake.locked = false
	_ = watchdog.Tick(context.Background())
	if len(fake.started) != 1 {
		t.Fatal("not started once the lock was free")
	}
}

func TestConsoleWatchdogGivesUpOnACrashLoop(t *testing.T) {
	now := time.Date(2026, 11, 30, 23, 0, 0, 0, time.UTC)
	fake := &consoleFake{found: true}
	watchdog := fake.watchdog(&now)
	for i := 0; i < 5; i++ {
		fake.observation = ConsoleObservation{ContainerID: "c", Status: "exited", ExitCode: 1, FinishedAt: now.Add(-time.Minute)}
		_ = watchdog.Tick(context.Background())
		now = now.Add(2 * time.Minute)
	}
	if len(fake.started) != 3 {
		t.Fatalf("started %d times, want 3", len(fake.started))
	}
	now = now.Add(time.Hour)
	fake.observation = ConsoleObservation{ContainerID: "c", Status: "exited", ExitCode: 1, FinishedAt: now.Add(-time.Minute)}
	_ = watchdog.Tick(context.Background())
	if len(fake.started) != 4 {
		t.Fatal("not started again after the window")
	}
}
