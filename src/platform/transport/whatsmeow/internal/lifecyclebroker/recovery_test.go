//go:build linux

package lifecyclebroker

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type fakeRecoveryBindings struct {
	binding  RecoveryBinding
	eligible bool
}

func (f *fakeRecoveryBindings) ListRecoveryBindings(context.Context) ([]RecoveryBinding, error) {
	if !f.eligible {
		return nil, nil
	}
	return []RecoveryBinding{f.binding}, nil
}
func (f *fakeRecoveryBindings) RecoveryEligible(_ context.Context, binding RecoveryBinding) error {
	if !f.eligible || f.binding != binding {
		return errors.New("intent or release changed")
	}
	return nil
}

type fakeRecoveryObserver struct{ observation RecoveryObservation }

func (f *fakeRecoveryObserver) Observe(context.Context, RecoveryBinding) (RecoveryObservation, error) {
	return f.observation, nil
}

type fakeRecoveryExecutor struct {
	calls      int
	beforeGate func()
	planned    bool
}

func (f *fakeRecoveryExecutor) PlannedLifecycle(string) bool { return f.planned }

func (f *fakeRecoveryExecutor) ExecuteRecovery(ctx context.Context, _, _ string, gate func(context.Context) error) (int, string, error) {
	f.calls++
	if f.beforeGate != nil {
		f.beforeGate()
	}
	if err := gate(ctx); err != nil {
		return 1, "", err
	}
	return 0, "recreated", nil
}
func recoveryHarness(t *testing.T) (*RecoveryController, *fakeRecoveryBindings, *fakeRecoveryObserver, *fakeRecoveryExecutor, *time.Time) {
	t.Helper()
	now := time.Date(2026, 9, 26, 10, 0, 0, 0, time.UTC)
	bindings := &fakeRecoveryBindings{binding: RecoveryBinding{ID: "binding-a", EnvFile: ".env.bot-binding-a", AppPort: 3000, AutoRecoverEnabled: true, DesiredRunning: true}, eligible: true}
	observer := &fakeRecoveryObserver{observation: RecoveryObservation{ContainerID: "old", Running: false}}
	executor := &fakeRecoveryExecutor{}
	stateRoot := t.TempDir()
	if err := os.Chmod(stateRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	controller := &RecoveryController{Bindings: bindings, Observer: observer, Executor: executor, StateRoot: stateRoot, Now: func() time.Time { return now }}
	controller.Logf = t.Logf
	return controller, bindings, observer, executor, &now
}

func TestPublishedLoopbackPortUsesContainerApplicationPort(t *testing.T) {
	ports := `{"3200/tcp":[{"HostIp":"127.0.0.1","HostPort":"3220"}]}`
	port, err := publishedLoopbackPort(ports, 3200)
	if err != nil || port != 3220 {
		t.Fatalf("published port = %d, %v", port, err)
	}
	for _, invalid := range []string{
		`{"3200/tcp":[{"HostIp":"0.0.0.0","HostPort":"3220"}]}`,
		`{"3200/tcp":[{"HostIp":"127.0.0.1","HostPort":"0"}]}`,
		`{"3200/tcp":[{"HostIp":"127.0.0.1","HostPort":"3220"},{"HostIp":"127.0.0.1","HostPort":"3221"}]}`,
		`{"3000/tcp":[{"HostIp":"127.0.0.1","HostPort":"3220"}]}`,
	} {
		if _, err := publishedLoopbackPort(invalid, 3200); err == nil {
			t.Fatalf("accepted unsafe publication: %s", invalid)
		}
	}
}

func TestRecoveryRestartsExitedBotAndSurvivesBrokerRestart(t *testing.T) {
	c, bindings, observer, executor, now := recoveryHarness(t)
	if err := c.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if executor.calls != 1 {
		t.Fatalf("restart calls = %d", executor.calls)
	}
	state, err := c.State(bindings.binding.ID)
	if err != nil || state.LastOutcome != "restarted" || state.LastReason != "unexpected_exit" {
		t.Fatalf("state = %+v, %v", state, err)
	}
	*now = now.Add(40 * time.Second)
	observer.observation = RecoveryObservation{ContainerID: "new", Running: true, Health: true, Ready: true}
	restarted := *c
	if err := restarted.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	state, err = restarted.State(bindings.binding.ID)
	if err != nil || !state.Ready || !state.FailureSince.IsZero() || len(state.Attempts) != 1 {
		t.Fatalf("persisted ready state = %+v, %v", state, err)
	}
	bindings.eligible = false // Operator stop remains effective after another broker tick.
	if err := restarted.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if executor.calls != 1 {
		t.Fatalf("operator stop triggered %d restarts", executor.calls)
	}
}

func TestPlannedRestartDoesNotCountAsUnexpectedExit(t *testing.T) {
	c, bindings, observer, executor, _ := recoveryHarness(t)
	executor.planned = true
	if err := c.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	state, err := c.State(bindings.binding.ID)
	if err != nil || state.LastReason != "planned_restart" || state.LastOutcome != "planned" || executor.calls != 0 {
		t.Fatalf("planned state = %+v, calls=%d, error=%v", state, executor.calls, err)
	}
	observer.observation = RecoveryObservation{ContainerID: "new", Running: true, Health: true, Ready: true}
	executor.planned = false
	if err := c.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	state, err = c.State(bindings.binding.ID)
	if err != nil || !state.Ready || executor.calls != 0 {
		t.Fatalf("ready state = %+v, calls=%d, error=%v", state, executor.calls, err)
	}
}

func TestRecoverySeparatesWhatsAppDisconnectFromProcessStall(t *testing.T) {
	c, bindings, observer, executor, now := recoveryHarness(t)
	observer.observation = RecoveryObservation{ContainerID: "live", Running: true, Health: true, Ready: false}
	for i := 0; i < 4; i++ {
		*now = now.Add(10 * time.Second)
		if err := c.Tick(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if executor.calls != 0 {
		t.Fatalf("disconnect triggered %d restarts", executor.calls)
	}
	state, _ := c.State(bindings.binding.ID)
	if state.LastReason != "whatsapp_disconnected" {
		t.Fatalf("reason = %q", state.LastReason)
	}
	observer.observation.Health = false
	for i := 0; i < 2; i++ {
		*now = now.Add(10 * time.Second)
		if err := c.Tick(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if executor.calls != 1 {
		t.Fatalf("health stall triggered %d restarts", executor.calls)
	}
}

func TestRecoveryGivesAFreshlyStartedBotTimeToAnswer(t *testing.T) {
	c, _, observer, executor, now := recoveryHarness(t)
	// 12-08: a release recycled MAG outside the broker and its HTTP server needed ~20 s; two checks 10 s apart
	// restarted it twice. A bot that starts slowly and then answers is left alone.
	observer.observation = RecoveryObservation{ContainerID: "fresh", Running: true, StartedAt: *now}
	for i := 0; i < 3; i++ {
		*now = now.Add(10 * time.Second)
		if err := c.Tick(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	observer.observation.Health, observer.observation.Ready = true, true
	*now = now.Add(10 * time.Second)
	if err := c.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if executor.calls != 0 {
		t.Fatalf("a starting bot was restarted %d times", executor.calls)
	}

	// One that never answers is recovered once the grace ends, and only then.
	observer.observation = RecoveryObservation{ContainerID: "hung", Running: true, StartedAt: *now}
	for *now = now.Add(10 * time.Second); now.Sub(observer.observation.StartedAt) < startupGrace; *now = now.Add(10 * time.Second) {
		if err := c.Tick(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if executor.calls != 0 {
		t.Fatalf("restarted %d times within the startup grace", executor.calls)
	}
	for i := 0; i < 2; i++ {
		if err := c.Tick(context.Background()); err != nil {
			t.Fatal(err)
		}
		*now = now.Add(10 * time.Second)
	}
	if executor.calls != 1 {
		t.Fatalf("a bot hung after its startup grace was restarted %d times", executor.calls)
	}

	// A bot that exits while starting is recovered at once.
	*now = now.Add(time.Minute)
	observer.observation = RecoveryObservation{ContainerID: "crashed", Running: false, StartedAt: now.Add(-5 * time.Second)}
	if err := c.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if executor.calls != 2 {
		t.Fatalf("a bot that exited while starting was restarted %d times in total", executor.calls)
	}
}

func TestRecoveryMemoryAndIntentGate(t *testing.T) {
	c, bindings, observer, executor, now := recoveryHarness(t)
	observer.observation = RecoveryObservation{ContainerID: "live", Running: true, Health: true, Ready: true, MemoryCurrent: 960, MemoryLimit: 1000, MemoryAnon: 960}
	executor.beforeGate = func() { bindings.eligible = false }
	if err := c.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	state, _ := c.State(bindings.binding.ID)
	if executor.calls != 1 || state.LastOutcome != "failed" {
		t.Fatalf("gate did not cancel recycle: %+v, calls=%d", state, executor.calls)
	}
	bindings.eligible = true
	executor.beforeGate = nil
	*now = now.Add(10 * time.Second)
	if err := c.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if executor.calls != 1 {
		t.Fatal("proactive cooldown was ignored")
	}
	*now = now.Add(16 * time.Minute)
	if err := c.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if executor.calls != 2 {
		t.Fatal("proactive recycle did not resume after cooldown")
	}
}

func TestRecoveryIgnoresPageCacheNearTheLimit(t *testing.T) {
	c, bindings, observer, executor, _ := recoveryHarness(t)
	// A just-started bot: the cgroup total is near the limit, but most of it is reclaimable cache.
	observer.observation = RecoveryObservation{ContainerID: "live", Running: true, Health: true, Ready: true, MemoryCurrent: 980, MemoryLimit: 1000, MemoryAnon: 200}
	if err := c.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if executor.calls != 0 {
		t.Fatalf("page cache triggered a recycle of %s: calls=%d", bindings.binding.ID, executor.calls)
	}
}

func TestRecoverySustainedAnonymousMemoryAndRepeatedOOM(t *testing.T) {
	c, bindings, observer, executor, now := recoveryHarness(t)
	observer.observation = RecoveryObservation{ContainerID: "live", Running: true, Health: true, Ready: true,
		MemoryCurrent: 870, MemoryLimit: 1000, MemoryAnon: 500}
	for i := 0; i < 3; i++ {
		if err := c.Tick(context.Background()); err != nil {
			t.Fatal(err)
		}
		if executor.calls != 0 {
			t.Fatal("memory was recycled before 30 seconds")
		}
		*now = now.Add(10 * time.Second)
	}
	if err := c.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if executor.calls != 1 {
		t.Fatalf("sustained memory recycle calls = %d", executor.calls)
	}
	observer.observation = RecoveryObservation{ContainerID: "oom-1", Running: false, OOMKilled: true, OOMKills: 1}
	*now = now.Add(35 * time.Second)
	if err := c.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	state, _ := c.State(bindings.binding.ID)
	if executor.calls != 2 || state.LastReason != "oom_exit" {
		t.Fatalf("first OOM state = %+v, calls=%d", state, executor.calls)
	}
	observer.observation.ContainerID, observer.observation.OOMKills = "oom-2", 2
	*now = now.Add(35 * time.Second)
	if err := c.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	state, _ = c.State(bindings.binding.ID)
	if executor.calls != 3 || state.LastReason != "oom_exit" {
		t.Fatalf("repeated OOM state = %+v, calls=%d", state, executor.calls)
	}
}

func TestRecoveryRetryBudgetAndMissedTargetPersist(t *testing.T) {
	c, bindings, _, executor, now := recoveryHarness(t)
	for i := 0; i < 4; i++ {
		if err := c.Tick(context.Background()); err != nil {
			t.Fatal(err)
		}
		*now = now.Add(35 * time.Second)
	}
	state, err := c.State(bindings.binding.ID)
	if err != nil || executor.calls != 3 || state.Incident == "" {
		t.Fatalf("retry state = %+v, calls=%d, err=%v", state, executor.calls, err)
	}
	restarted := *c
	if err := restarted.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	state, _ = restarted.State(bindings.binding.ID)
	if executor.calls != 3 || state.IncidentAt.IsZero() {
		t.Fatalf("durable incident = %+v, calls=%d", state, executor.calls)
	}
}

func TestRecoveryRejectsSymlinkState(t *testing.T) {
	c, bindings, _, executor, _ := recoveryHarness(t)
	outside := filepath.Join(t.TempDir(), "outside")
	if err := os.WriteFile(outside, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(c.StateRoot, bindings.binding.ID+".json")); err != nil {
		t.Fatal(err)
	}
	if err := c.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if executor.calls != 0 {
		t.Fatal("unsafe storage triggered restart")
	}
}
