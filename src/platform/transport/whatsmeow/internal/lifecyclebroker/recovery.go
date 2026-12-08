//go:build linux

package lifecyclebroker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const recoveryStateRoot = "/var/lib/topomare/wabp-recovery"

type RecoveryObservation struct {
	ContainerID   string
	Running       bool
	OOMKilled     bool
	Health        bool
	Ready         bool
	MemoryCurrent uint64
	MemoryLimit   uint64
	MemoryAnon    uint64
	OOMKills      uint64
	// Container start and exit times from Docker; zero when unknown.
	StartedAt  time.Time
	FinishedAt time.Time
}

const plannedRecycleWindow = 2 * time.Minute

// startupGrace is how long a freshly started bot may take to answer /health before it counts as stalled. Releases
// and Docker recreate bots outside this broker, so no planned mark covers them, and a bot with many plugins needs
// about 20 s to open its HTTP server: on 12-08 two health checks 10 s apart restarted MAG twice right after a
// release had recycled it, leaving login codes without a sender. A bot that exits is still recovered at once, and
// one that hangs while starting is recovered when the grace ends (the bot's own Docker start period is 180 s).
const startupGrace = 2 * time.Minute

// isPlannedRecycle only changes a label, so every doubt answers false. The exited
// container must be the one that announced the recycle: the announcing process started
// inside it, announced before it exited, and recorded a graceful stop. A stop by itself
// (a graceful docker stop also records one) is never enough.
func isPlannedRecycle(observation RecoveryObservation, recycle PlannedRecycle, now time.Time) bool {
	requested, stopped := recycle.RecycleRequestedAt, recycle.StoppedAt
	started, finished := observation.StartedAt, observation.FinishedAt
	if requested.IsZero() || stopped.IsZero() || started.IsZero() || finished.IsZero() || recycle.ProcessStartedAt.IsZero() {
		return false
	}
	if recycle.RecycleFromRevision < 1 || recycle.RecycleRevision <= recycle.RecycleFromRevision {
		return false
	}
	if age := now.Sub(requested); age < 0 || age > plannedRecycleWindow {
		return false
	}
	if recycle.ProcessStartedAt.Before(started) || !recycle.ProcessStartedAt.Before(requested) {
		return false
	}
	if !started.Before(requested) || finished.Before(requested) {
		return false
	}
	return !stopped.Before(requested) && !stopped.After(finished.Add(5*time.Second))
}

func (c *RecoveryController) exitReason(ctx context.Context, bindingID string, observation RecoveryObservation, now time.Time) string {
	source, ok := c.Bindings.(PlannedRecycleSource)
	if !ok {
		return "unexpected_exit"
	}
	lookup, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	recycle, found, err := source.PlannedRecycle(lookup, bindingID)
	if err != nil {
		c.logf("recovery binding=%s planned_recycle_lookup_error=%q", bindingID, err)
		return "unexpected_exit"
	}
	if !found || !isPlannedRecycle(observation, recycle, now) {
		return "unexpected_exit"
	}
	c.logf("recovery binding=%s planned_recycle from_revision=%d to_revision=%d requested_at=%s", bindingID,
		recycle.RecycleFromRevision, recycle.RecycleRevision, recycle.RecycleRequestedAt.Format(time.RFC3339Nano))
	return "plugin_revision"
}

type RecoveryObserver interface {
	Observe(context.Context, RecoveryBinding) (RecoveryObservation, error)
}

type RecoveryState struct {
	SchemaVersion    int         `json:"schemaVersion"`
	RuntimeBindingID string      `json:"runtimeBindingId"`
	LastObservedAt   time.Time   `json:"lastObservedAt,omitempty"`
	LastReadyAt      time.Time   `json:"lastReadyAt,omitempty"`
	FailureSince     time.Time   `json:"failureSince,omitempty"`
	HighMemorySince  time.Time   `json:"highMemorySince,omitempty"`
	LastProactiveAt  time.Time   `json:"lastProactiveAt,omitempty"`
	LastAttemptAt    time.Time   `json:"lastAttemptAt,omitempty"`
	LastOutcome      string      `json:"lastOutcome,omitempty"`
	LastReason       string      `json:"lastReason,omitempty"`
	IncidentAt       time.Time   `json:"incidentAt,omitempty"`
	Incident         string      `json:"incident,omitempty"`
	Attempts         []time.Time `json:"attempts,omitempty"`
	ContainerID      string      `json:"containerId,omitempty"`
	OOMKills         uint64      `json:"oomKills,omitempty"`
	UnhealthyChecks  int         `json:"unhealthyChecks,omitempty"`
	Health           bool        `json:"health"`
	Ready            bool        `json:"ready"`
}

type RecoveryController struct {
	Bindings interface {
		ListRecoveryBindings(context.Context) ([]RecoveryBinding, error)
		RecoveryEligible(context.Context, RecoveryBinding) error
	}
	Executor interface {
		ExecuteRecovery(context.Context, string, string, func(context.Context) error) (int, string, error)
	}
	Observer  RecoveryObserver
	StateRoot string
	Now       func() time.Time
	Logf      func(string, ...any)
}

func (c *RecoveryController) root() string {
	if c.StateRoot != "" {
		return c.StateRoot
	}
	return recoveryStateRoot
}

func (c *RecoveryController) now() time.Time {
	if c.Now != nil {
		return c.Now().UTC()
	}
	return time.Now().UTC()
}

func (c *RecoveryController) logf(format string, values ...any) {
	if c.Logf != nil {
		c.Logf(format, values...)
	}
}

func (c *RecoveryController) State(bindingID string) (RecoveryState, error) {
	state := RecoveryState{SchemaVersion: 1, RuntimeBindingID: bindingID}
	if !safeBindingID.MatchString(bindingID) {
		return state, errors.New("unsafe recovery binding ID")
	}
	path := filepath.Join(c.root(), bindingID+".json")
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return state, nil
	}
	if err != nil {
		return state, err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm() != 0o600 || info.Size() > 64*1024 {
		return state, errors.New("unsafe recovery state file")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return state, err
	}
	if err := json.Unmarshal(data, &state); err != nil {
		return state, err
	}
	if state.SchemaVersion != 1 || state.RuntimeBindingID != bindingID {
		return state, errors.New("recovery state identity mismatch")
	}
	return state, nil
}

func (c *RecoveryController) Status(bindingID string) (string, error) {
	state, err := c.State(bindingID)
	if err != nil {
		return "", err
	}
	data, err := json.Marshal(state)
	return string(data), err
}

func (c *RecoveryController) save(state RecoveryState) error {
	root := c.root()
	if err := os.MkdirAll(root, 0o700); err != nil {
		return err
	}
	info, err := os.Lstat(root)
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode().Perm() != 0o700 {
		return errors.New("unsafe recovery state directory")
	}
	data, err := json.Marshal(state)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(root, ".recovery-")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp.Name(), filepath.Join(root, state.RuntimeBindingID+".json")); err != nil {
		return err
	}
	dir, err := os.Open(root)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func (c *RecoveryController) Tick(ctx context.Context) error {
	bindings, err := c.Bindings.ListRecoveryBindings(ctx)
	if err != nil {
		return err
	}
	for _, binding := range bindings {
		if err := c.tickBinding(ctx, binding); err != nil {
			c.logf("recovery binding=%s observation_error=%q", binding.ID, err)
		}
	}
	return nil
}

func (c *RecoveryController) tickBinding(ctx context.Context, binding RecoveryBinding) error {
	state, err := c.State(binding.ID)
	if err != nil {
		return err
	}
	observation, err := c.Observer.Observe(ctx, binding)
	if err != nil {
		return err
	}
	now := c.now()
	if !binding.AutoRecoverEnabled {
		// No crash recovery without auto-recover. But a planned plugin-revision recycle is the host's own
		// restart of a bot the operator wants running, so it comes back (a stopped worker would otherwise
		// stay down after every plugin install).
		return c.recoverPlannedRecycleOnly(ctx, binding, state, observation, now)
	}
	if planned, ok := c.Executor.(interface{ PlannedLifecycle(string) bool }); ok && planned.PlannedLifecycle(binding.ID) {
		state.LastObservedAt = now
		state.Health, state.Ready = observation.Health, observation.Ready
		state.FailureSince = time.Time{}
		state.UnhealthyChecks = 0
		if state.LastReason != "planned_restart" {
			state.LastReason, state.LastOutcome = "planned_restart", "planned"
			c.logf("recovery binding=%s reason=planned_restart outcome=observed", binding.ID)
		}
		return c.save(state)
	}
	state.LastObservedAt = now
	state.Health, state.Ready = observation.Health, observation.Ready
	if observation.ContainerID != state.ContainerID {
		state.ContainerID, state.OOMKills = observation.ContainerID, observation.OOMKills
	} else if observation.OOMKills > state.OOMKills {
		state.OOMKills = observation.OOMKills
		c.logf("recovery binding=%s oom_kill_count=%d", binding.ID, state.OOMKills)
	}
	starting := observation.Running && !observation.Health && !observation.StartedAt.IsZero() &&
		now.Sub(observation.StartedAt) < startupGrace
	if observation.Health || starting {
		state.UnhealthyChecks = 0
	} else {
		state.UnhealthyChecks++
	}
	if observation.Ready {
		state.LastReadyAt = now
		state.FailureSince = time.Time{}
		state.IncidentAt = time.Time{}
		state.Incident = ""
		state.LastOutcome = "ready"
	}
	if observation.Health && !observation.Ready && state.LastOutcome != "restarting" {
		state.LastReason = "whatsapp_disconnected"
	}
	proactive := memoryRecycleReason(observation, &state, now)
	processFailure := !observation.Running || (!observation.Health && state.UnhealthyChecks >= 2)
	if processFailure && state.FailureSince.IsZero() {
		state.FailureSince = now
	}
	if !state.FailureSince.IsZero() && !observation.Ready && now.Sub(state.FailureSince) >= 2*time.Minute && state.Incident == "" {
		state.Incident = "readiness target missed after recoverable process failure"
		state.IncidentAt = now
		c.logf("recovery binding=%s severity=critical incident=%q", binding.ID, state.Incident)
	}
	for len(state.Attempts) > 0 && now.Sub(state.Attempts[0]) > 2*time.Minute {
		state.Attempts = state.Attempts[1:]
	}
	reason := ""
	if processFailure {
		if observation.OOMKilled {
			reason = "oom_exit"
		} else if !observation.Running {
			reason = "unexpected_exit"
		} else {
			reason = "health_stall"
		}
	} else if proactive != "" && (state.LastProactiveAt.IsZero() || now.Sub(state.LastProactiveAt) >= 15*time.Minute) {
		reason = proactive
	}
	if reason == "" || state.Incident != "" || len(state.Attempts) >= 3 || (!state.LastAttemptAt.IsZero() && now.Sub(state.LastAttemptAt) < 20*time.Second) {
		if len(state.Attempts) >= 3 && processFailure && state.Incident == "" {
			state.Incident = "automatic recovery retry limit reached"
			state.IncidentAt = now
			c.logf("recovery binding=%s severity=critical incident=%q", binding.ID, state.Incident)
		}
		return c.save(state)
	}
	if reason == "unexpected_exit" {
		// Label only: attempts, backoff and incidents above are already decided.
		reason = c.exitReason(ctx, binding.ID, observation, now)
	}
	state.LastReason, state.LastOutcome, state.LastAttemptAt = reason, "restarting", now
	state.Attempts = append(state.Attempts, now)
	if proactive != "" && reason == proactive {
		state.LastProactiveAt = now
	}
	if err := c.save(state); err != nil {
		return err
	}
	c.logf("recovery binding=%s attempt=%d reason=%s outcome=started", binding.ID, len(state.Attempts), reason)
	attemptCtx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	code, output, executeErr := c.Executor.ExecuteRecovery(attemptCtx, binding.ID, binding.EnvFile, func(locked context.Context) error {
		return c.Bindings.RecoveryEligible(locked, binding)
	})
	if executeErr != nil || code != 0 {
		state.LastOutcome = "failed"
		c.logf("recovery binding=%s attempt=%d reason=%s outcome=failed exit=%d error=%q output=%q", binding.ID, len(state.Attempts), reason, code, executeErr, bounded(output))
	} else {
		state.LastOutcome = "restarted"
		c.logf("recovery binding=%s attempt=%d reason=%s outcome=restarted", binding.ID, len(state.Attempts), reason)
	}
	return c.save(state)
}

func (c *RecoveryController) recoverPlannedRecycleOnly(ctx context.Context, binding RecoveryBinding, state RecoveryState, observation RecoveryObservation, now time.Time) error {
	if observation.Running {
		return nil
	}
	if planned, ok := c.Executor.(interface{ PlannedLifecycle(string) bool }); ok && planned.PlannedLifecycle(binding.ID) {
		return nil
	}
	if state.ContainerID == observation.ContainerID && state.LastReason == "plugin_revision" {
		// Already restarted this exited container once (or tried): never loop on it.
		return nil
	}
	if c.exitReason(ctx, binding.ID, observation, now) != "plugin_revision" {
		return nil
	}
	state.LastObservedAt = now
	state.ContainerID = observation.ContainerID
	state.LastReason, state.LastOutcome, state.LastAttemptAt = "plugin_revision", "restarting", now
	state.Attempts = append(state.Attempts, now)
	if err := c.save(state); err != nil {
		return err
	}
	c.logf("recovery binding=%s attempt=%d reason=plugin_revision auto_recover=false outcome=started", binding.ID, len(state.Attempts))
	attemptCtx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	code, output, executeErr := c.Executor.ExecuteRecovery(attemptCtx, binding.ID, binding.EnvFile, func(locked context.Context) error {
		return c.Bindings.RecoveryEligible(locked, binding)
	})
	if executeErr != nil || code != 0 {
		state.LastOutcome = "failed"
		c.logf("recovery binding=%s reason=plugin_revision auto_recover=false outcome=failed exit=%d error=%q output=%q", binding.ID, code, executeErr, bounded(output))
	} else {
		state.LastOutcome = "restarted"
		c.logf("recovery binding=%s reason=plugin_revision auto_recover=false outcome=restarted", binding.ID)
	}
	return c.save(state)
}

func memoryRecycleReason(observation RecoveryObservation, state *RecoveryState, now time.Time) string {
	if !observation.Running || observation.MemoryLimit == 0 {
		state.HighMemorySince = time.Time{}
		return ""
	}
	// memory.current includes page cache the kernel reclaims on its own: a just-started bot reading its
	// files fills it, which is not pressure. Critical means anonymous memory near the limit; the raw
	// total only counts when the anon figure is unavailable.
	pressure := observation.MemoryAnon
	if pressure == 0 {
		pressure = observation.MemoryCurrent
	}
	if pressure*100 >= observation.MemoryLimit*95 {
		return "memory_critical"
	}
	if observation.MemoryCurrent*100 >= observation.MemoryLimit*85 && observation.MemoryAnon*2 >= observation.MemoryCurrent {
		if state.HighMemorySince.IsZero() {
			state.HighMemorySince = now
		}
		if now.Sub(state.HighMemorySince) >= 30*time.Second {
			return "memory_sustained"
		}
	} else {
		state.HighMemorySince = time.Time{}
	}
	return ""
}

type DockerRecoveryObserver struct{ Client *http.Client }

func (o DockerRecoveryObserver) Observe(ctx context.Context, binding RecoveryBinding) (RecoveryObservation, error) {
	var result RecoveryObservation
	project := "wa-bot-" + strings.Trim(strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_' || r == '-' {
			return r
		}
		return '-'
	}, binding.ID), "-")
	output, err := dockerOutput(ctx, "ps", "-a", "--filter", "label=com.docker.compose.project="+project,
		"--filter", "label=com.docker.compose.service=bot", "--format", "{{.ID}}")
	if err != nil {
		return result, err
	}
	ids := strings.Fields(output)
	if len(ids) > 1 {
		return result, errors.New("multiple bot containers matched the binding")
	}
	if len(ids) == 0 {
		return result, nil
	}
	result.ContainerID = ids[0]
	var state struct {
		Running    bool
		OOMKilled  bool
		Pid        int
		StartedAt  string
		FinishedAt string
	}
	output, err = dockerOutput(ctx, "inspect", "--format", "{{json .State}}", ids[0])
	if err != nil {
		return result, err
	}
	if err := json.Unmarshal([]byte(output), &state); err != nil {
		return result, err
	}
	result.Running, result.OOMKilled = state.Running, state.OOMKilled
	result.StartedAt, result.FinishedAt = dockerTime(state.StartedAt), dockerTime(state.FinishedAt)
	if !state.Running {
		return result, nil
	}
	output, err = dockerOutput(ctx, "inspect", "--format", "{{json .NetworkSettings.Ports}}", ids[0])
	if err != nil {
		return result, err
	}
	port, err := publishedLoopbackPort(output, binding.AppPort)
	if err != nil {
		return result, err
	}
	client := o.Client
	if client == nil {
		client = &http.Client{Timeout: 2 * time.Second}
	}
	for _, endpoint := range []struct {
		name        string
		destination *bool
	}{{"health", &result.Health}, {"ready", &result.Ready}} {
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/%s", port, endpoint.name), nil)
		if err != nil {
			return result, err
		}
		response, err := client.Do(request)
		if err == nil {
			*endpoint.destination = response.StatusCode == http.StatusOK
			_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 1024))
			response.Body.Close()
		}
	}
	if result.Ready {
		result.Health = true
	}
	if state.Pid > 0 {
		readCgroupMemory(state.Pid, &result)
	}
	return result, nil
}

// dockerTime reads Docker's RFC 3339 state times; its zero ("0001-01-01T00:00:00Z") and
// anything unparsable read as unknown.
func dockerTime(raw string) time.Time {
	parsed, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil || parsed.Year() < 2000 {
		return time.Time{}
	}
	return parsed.UTC()
}

func publishedLoopbackPort(raw string, appPort int) (int, error) {
	var bindings map[string][]struct {
		HostIP   string `json:"HostIp"`
		HostPort string `json:"HostPort"`
	}
	if err := json.Unmarshal([]byte(raw), &bindings); err != nil {
		return 0, fmt.Errorf("decode bot published ports: %w", err)
	}
	if appPort < 1 || appPort > 65535 {
		return 0, errors.New("bot application port is invalid")
	}
	selected := bindings[fmt.Sprintf("%d/tcp", appPort)]
	if len(selected) != 1 || selected[0].HostIP != "127.0.0.1" {
		return 0, errors.New("bot application port has no unique IPv4 loopback publication")
	}
	port, err := strconv.Atoi(selected[0].HostPort)
	if err != nil || port < 1 || port > 65535 {
		return 0, errors.New("bot published loopback port is invalid")
	}
	return port, nil
}

func dockerOutput(ctx context.Context, args ...string) (string, error) {
	probe, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	command := exec.CommandContext(probe, "/usr/bin/docker", args...)
	command.Env = []string{"PATH=/usr/bin:/bin", "LANG=C.UTF-8"}
	data, err := command.Output()
	if err != nil {
		return "", fmt.Errorf("docker observation: %w", err)
	}
	if len(data) > 64*1024 {
		return "", errors.New("docker observation exceeds 64 KiB")
	}
	return strings.TrimSpace(string(data)), nil
}

func readCgroupMemory(pid int, result *RecoveryObservation) {
	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/cgroup", pid))
	if err != nil {
		return
	}
	var path string
	for _, line := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(line, "0::/") {
			path = strings.TrimPrefix(line, "0::")
			break
		}
	}
	if path == "" || strings.Contains(path, "..") {
		return
	}
	root := filepath.Clean(filepath.Join("/sys/fs/cgroup", path))
	if root == "/sys/fs/cgroup" || !strings.HasPrefix(root, "/sys/fs/cgroup/") {
		return
	}
	readNumber := func(name string) uint64 {
		raw, err := os.ReadFile(filepath.Join(root, name))
		if err != nil {
			return 0
		}
		n, _ := strconv.ParseUint(strings.TrimSpace(string(raw)), 10, 64)
		return n
	}
	result.MemoryCurrent, result.MemoryLimit = readNumber("memory.current"), readNumber("memory.max")
	for _, item := range []struct {
		name   string
		target *uint64
	}{{"anon", &result.MemoryAnon}, {"oom_kill", &result.OOMKills}} {
		filename := "memory.stat"
		if item.name == "oom_kill" {
			filename = "memory.events"
		}
		data, err := os.ReadFile(filepath.Join(root, filename))
		if err != nil {
			continue
		}
		for _, line := range strings.Split(string(data), "\n") {
			fields := strings.Fields(line)
			if len(fields) == 2 && fields[0] == item.name {
				*item.target, _ = strconv.ParseUint(fields[1], 10, 64)
				break
			}
		}
	}
}
