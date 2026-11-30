package lifecyclebroker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"time"
)

// ConsoleObservation is the operator console container's last Docker state.
type ConsoleObservation struct {
	ContainerID string
	Status      string // Docker's State.Status: running, exited, created, restarting, ...
	ExitCode    int
	OOMKilled   bool
	FinishedAt  time.Time
}

// ConsoleWatchdog brings the operator console back after it crashed (2026-11-30: a V8 heap
// exhaustion, exit 134, left it down for 8 minutes because Compose runs it with restart "no"
// and the host sentinel leaves WABP recovery to WABP). It starts the SAME container again, so
// the release's image and configuration are unchanged. It never acts on a stop: exit 0 or 143
// (SIGTERM), or 137 without an OOM kill (a stop's timeout), is an operator or release decision.
// It skips while a release holds the lifecycle lock, acts once per crash, and gives up after
// MaxStarts crashes in Window so a console that crashes at boot is not restarted forever.
type ConsoleWatchdog struct {
	Observe   func(context.Context) (ConsoleObservation, bool, error)
	Start     func(context.Context, string) error
	TryLock   func(context.Context) (func(), bool, error)
	Now       func() time.Time
	Logf      func(string, ...any)
	Settle    time.Duration // how long a crash must be old before acting; zero = 20 s
	MaxStarts int           // zero = 3
	Window    time.Duration // zero = 1 h

	handled string
	starts  []time.Time
	gaveUp  string
}

// consoleCrashed says whether an exited console stopped by itself rather than being stopped.
func consoleCrashed(observation ConsoleObservation) bool {
	if observation.Status != "exited" {
		return false
	}
	if observation.OOMKilled {
		return true
	}
	switch observation.ExitCode {
	case 0, 143, 137:
		return false
	}
	return true
}

func (w *ConsoleWatchdog) now() time.Time {
	if w.Now != nil {
		return w.Now().UTC()
	}
	return time.Now().UTC()
}

func (w *ConsoleWatchdog) logf(format string, values ...any) {
	if w.Logf != nil {
		w.Logf(format, values...)
	}
}

// Tick observes the console once and starts it again if it crashed.
func (w *ConsoleWatchdog) Tick(ctx context.Context) error {
	observation, found, err := w.Observe(ctx)
	if err != nil || !found || !consoleCrashed(observation) {
		return err
	}
	key := observation.ContainerID + "@" + observation.FinishedAt.Format(time.RFC3339Nano)
	if key == w.handled || key == w.gaveUp {
		return nil
	}
	now := w.now()
	settle := w.Settle
	if settle == 0 {
		settle = 20 * time.Second
	}
	if !observation.FinishedAt.IsZero() && now.Sub(observation.FinishedAt) < settle {
		return nil
	}
	maxStarts, window := w.MaxStarts, w.Window
	if maxStarts == 0 {
		maxStarts = 3
	}
	if window == 0 {
		window = time.Hour
	}
	recent := w.starts[:0]
	for _, at := range w.starts {
		if now.Sub(at) < window {
			recent = append(recent, at)
		}
	}
	w.starts = recent
	if len(w.starts) >= maxStarts {
		w.gaveUp = key
		w.logf("console_recovery container=%s exit=%d oom=%t outcome=gave_up starts_in_window=%d", short(observation.ContainerID), observation.ExitCode, observation.OOMKilled, len(w.starts))
		return nil
	}
	release, locked, err := w.TryLock(ctx)
	if err != nil {
		return err
	}
	if !locked {
		// A release or a bot lifecycle change is under way; look again on the next tick.
		return nil
	}
	defer release()
	// Re-read under the lock: a release may have replaced the container meanwhile.
	again, found, err := w.Observe(ctx)
	if err != nil || !found || again.ContainerID != observation.ContainerID || !consoleCrashed(again) {
		return err
	}
	w.handled = key
	w.starts = append(w.starts, now)
	if err := w.Start(ctx, observation.ContainerID); err != nil {
		w.logf("console_recovery container=%s exit=%d oom=%t outcome=start_failed error=%q", short(observation.ContainerID), observation.ExitCode, observation.OOMKilled, err)
		return nil
	}
	w.logf("console_recovery container=%s exit=%d oom=%t outcome=started", short(observation.ContainerID), observation.ExitCode, observation.OOMKilled)
	return nil
}

func short(id string) string {
	if len(id) > 12 {
		return id[:12]
	}
	return id
}

// DockerConsoleObserver reads the console container of one Compose project.
func DockerConsoleObserver(project string) func(context.Context) (ConsoleObservation, bool, error) {
	return func(ctx context.Context) (ConsoleObservation, bool, error) {
		var result ConsoleObservation
		output, err := dockerOutput(ctx, "ps", "-a", "--no-trunc", "--filter", "label=com.docker.compose.project="+project,
			"--filter", "label=com.docker.compose.service=operator-console", "--format", "{{.ID}}")
		if err != nil {
			return result, false, err
		}
		ids := strings.Fields(output)
		if len(ids) == 0 {
			return result, false, nil
		}
		if len(ids) > 1 {
			return result, false, errors.New("multiple operator console containers matched")
		}
		output, err = dockerOutput(ctx, "inspect", "--format", "{{json .State}}", ids[0])
		if err != nil {
			return result, false, err
		}
		var state struct {
			Status     string
			ExitCode   int
			OOMKilled  bool
			FinishedAt string
		}
		if err := json.Unmarshal([]byte(output), &state); err != nil {
			return result, false, err
		}
		return ConsoleObservation{ContainerID: ids[0], Status: state.Status, ExitCode: state.ExitCode,
			OOMKilled: state.OOMKilled, FinishedAt: dockerTime(state.FinishedAt)}, true, nil
	}
}

// DockerStartContainer starts an existing container by its exact id.
func DockerStartContainer(ctx context.Context, id string) error {
	start, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	command := exec.CommandContext(start, "/usr/bin/docker", "start", id)
	command.Env = []string{"PATH=/usr/bin:/bin", "LANG=C.UTF-8"}
	if output, err := command.CombinedOutput(); err != nil {
		return fmt.Errorf("docker start: %w: %s", err, strings.TrimSpace(string(output)))
	}
	return nil
}

// TryLifecycleLock takes the lifecycle lock only if it is free right now.
func TryLifecycleLock(ctx context.Context) (func(), bool, error) {
	attempt, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()
	release, err := acquireLifecycleLock(attempt)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, false, nil
		}
		return nil, false, err
	}
	return release, true, nil
}
