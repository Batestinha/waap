package lifecyclebroker

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	RequestSchema  = "topomare.wabp.lifecycle.v1"
	ResponseSchema = "topomare.wabp.lifecycle-result.v1"
	maxRequest     = 8 * 1024
	maxOutput      = 16 * 1024
	manifestLink   = "/etc/topomare/wabp/release-manifest.json"
	releaseStore   = "/etc/topomare/release-sets"
)

var (
	safeBindingID = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{0,127}$`)
	safeRequestID = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{7,127}$`)
	safeEnvFile   = regexp.MustCompile(`^\.env\.bot-[a-z0-9][a-z0-9_.-]{0,127}$`)
	releaseDigest = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)
)

type Request struct {
	SchemaVersion         string `json:"schemaVersion"`
	Action                string `json:"action"`
	RuntimeBindingID      string `json:"runtimeBindingId"`
	RequestID             string `json:"requestId"`
	ExpectedReleaseDigest string `json:"expectedReleaseDigest"`
}

type Response struct {
	SchemaVersion    string `json:"schemaVersion"`
	Action           string `json:"action"`
	RuntimeBindingID string `json:"runtimeBindingId"`
	RequestID        string `json:"requestId"`
	Status           string `json:"status"`
	ExitCode         *int   `json:"exitCode"`
	Output           string `json:"output"`
}

type BindingResolver interface {
	ResolveBinding(context.Context, string) (string, error)
}

type Executor interface {
	Execute(context.Context, string, string, string) (int, string, error)
}

type Handler struct {
	ExpectedPeerUID     uint32
	ExpectedReleaseHash string
	ValidateRelease     func(string) error
	Bindings            BindingResolver
	Executor            Executor
	RecoveryStatus      func(string) (string, error)
}

func (h Handler) Handle(ctx context.Context, peerUID uint32, input io.Reader) Response {
	request, err := decodeRequest(input)
	response := Response{
		SchemaVersion:    ResponseSchema,
		Action:           request.Action,
		RuntimeBindingID: request.RuntimeBindingID,
		RequestID:        request.RequestID,
		Status:           "failed",
		Output:           "request rejected",
	}
	if err != nil {
		response.Output = bounded(err.Error())
		return response
	}
	if peerUID != h.ExpectedPeerUID {
		response.Output = "peer credential is not the reserved WABP service identity"
		return response
	}
	if h.ValidateRelease != nil {
		if err := h.ValidateRelease(request.ExpectedReleaseDigest); err != nil {
			response.Output = bounded(err.Error())
			return response
		}
	} else if request.ExpectedReleaseDigest != h.ExpectedReleaseHash {
		response.Output = "expected coordinated release digest does not match the enabled release"
		return response
	}
	envFile, err := h.Bindings.ResolveBinding(ctx, request.RuntimeBindingID)
	if err != nil {
		response.Output = bounded(err.Error())
		return response
	}
	if !safeEnvFile.MatchString(envFile) {
		response.Output = "runtime binding resolved an unsafe descriptor name"
		return response
	}
	if request.Action == "status" {
		if h.RecoveryStatus == nil {
			response.Output = "recovery status is unavailable"
			return response
		}
		output, err := h.RecoveryStatus(request.RuntimeBindingID)
		if err != nil {
			response.Output = bounded(err.Error())
			return response
		}
		zero := 0
		response.ExitCode = &zero
		response.Status = "succeeded"
		response.Output = bounded(output)
		return response
	}
	exitCode, output, executeErr := h.Executor.Execute(ctx, request.Action, request.RuntimeBindingID, envFile)
	response.ExitCode = &exitCode
	response.Output = bounded(output)
	if executeErr != nil || exitCode != 0 {
		if response.Output == "" && executeErr != nil {
			response.Output = bounded(executeErr.Error())
		}
		return response
	}
	response.Status = "succeeded"
	return response
}

func decodeRequest(input io.Reader) (Request, error) {
	var request Request
	limited, err := io.ReadAll(io.LimitReader(input, maxRequest+1))
	if err != nil {
		return request, fmt.Errorf("read request: %w", err)
	}
	if len(limited) > maxRequest {
		return request, errors.New("request exceeds 8 KiB")
	}
	fields, err := exactObjectFields(limited)
	if err != nil {
		return request, err
	}
	decoder := json.NewDecoder(bytes.NewReader(limited))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil {
		return request, fmt.Errorf("decode request: %w", err)
	}
	if decoder.Decode(&struct{}{}) != io.EOF {
		return request, errors.New("request must contain exactly one JSON object")
	}
	if len(fields) != 5 {
		return request, errors.New("request must contain exactly five protocol fields")
	}
	for _, key := range []string{"schemaVersion", "action", "runtimeBindingId", "requestId", "expectedReleaseDigest"} {
		if _, ok := fields[key]; !ok {
			return request, fmt.Errorf("request is missing %s", key)
		}
	}
	if request.SchemaVersion != RequestSchema {
		return request, errors.New("unsupported request schema")
	}
	if request.Action != "start" && request.Action != "stop" && request.Action != "restart" && request.Action != "status" {
		return request, errors.New("action is not allowlisted")
	}
	if !safeBindingID.MatchString(request.RuntimeBindingID) {
		return request, errors.New("runtime binding ID is unsafe")
	}
	if !safeRequestID.MatchString(request.RequestID) {
		return request, errors.New("request ID is unsafe")
	}
	if !releaseDigest.MatchString(request.ExpectedReleaseDigest) {
		return request, errors.New("expected release digest is invalid")
	}
	return request, nil
}

func exactObjectFields(data []byte) (map[string]json.RawMessage, error) {
	decoder := json.NewDecoder(bytes.NewReader(data))
	token, err := decoder.Token()
	if err != nil {
		return nil, fmt.Errorf("decode request: %w", err)
	}
	delimiter, ok := token.(json.Delim)
	if !ok || delimiter != '{' {
		return nil, errors.New("request must be a JSON object")
	}
	fields := make(map[string]json.RawMessage)
	for decoder.More() {
		keyToken, err := decoder.Token()
		if err != nil {
			return nil, fmt.Errorf("decode request field: %w", err)
		}
		key, ok := keyToken.(string)
		if !ok {
			return nil, errors.New("request field name is invalid")
		}
		if _, exists := fields[key]; exists {
			return nil, fmt.Errorf("request contains duplicate field %s", key)
		}
		var value json.RawMessage
		if err := decoder.Decode(&value); err != nil {
			return nil, fmt.Errorf("decode request field %s: %w", key, err)
		}
		fields[key] = value
	}
	if _, err := decoder.Token(); err != nil {
		return nil, fmt.Errorf("decode request: %w", err)
	}
	if decoder.Decode(&struct{}{}) != io.EOF {
		return nil, errors.New("request must contain exactly one JSON object")
	}
	return fields, nil
}

func bounded(value string) string {
	data := []byte(strings.ToValidUTF8(value, "\uFFFD"))
	if len(data) <= maxOutput {
		return string(data)
	}
	data = data[len(data)-maxOutput:]
	for !utf8.Valid(data) {
		data = data[1:]
	}
	return string(data)
}

type PostgresBindings struct {
	DB *sql.DB
}

type RecoveryBinding struct {
	ID                 string
	EnvFile            string
	AppPort            int
	AutoRecoverEnabled bool
	DesiredRunning     bool
}

func (p PostgresBindings) ListRecoveryBindings(ctx context.Context) ([]RecoveryBinding, error) {
	rows, err := p.DB.QueryContext(ctx, `SELECT runtime_binding_id, env_file, app_port, auto_recover_enabled, desired_running
FROM public.wabp_lifecycle_runtime_bindings_v1 WHERE desired_running`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []RecoveryBinding
	for rows.Next() {
		var binding RecoveryBinding
		if err := rows.Scan(&binding.ID, &binding.EnvFile, &binding.AppPort, &binding.AutoRecoverEnabled, &binding.DesiredRunning); err != nil {
			return nil, err
		}
		if !safeBindingID.MatchString(binding.ID) || !safeEnvFile.MatchString(binding.EnvFile) || binding.AppPort < 1 || binding.AppPort > 65535 {
			return nil, errors.New("recovery view returned an unsafe binding")
		}
		result = append(result, binding)
	}
	return result, rows.Err()
}

func (p PostgresBindings) RecoveryEligible(ctx context.Context, expected RecoveryBinding) error {
	var current RecoveryBinding
	err := p.DB.QueryRowContext(ctx, `SELECT runtime_binding_id, env_file, app_port, auto_recover_enabled, desired_running
FROM public.wabp_lifecycle_runtime_bindings_v1 WHERE runtime_binding_id = $1`, expected.ID).Scan(
		&current.ID, &current.EnvFile, &current.AppPort, &current.AutoRecoverEnabled, &current.DesiredRunning)
	if err != nil {
		return fmt.Errorf("recheck recovery binding: %w", err)
	}
	// A binding without auto-recover is listed only for planned plugin-revision recycles (recovery.go
	// tickBinding); the recheck refuses if the operator changed its intent or settings since.
	if current != expected || !current.DesiredRunning {
		return errors.New("automatic recovery canceled by changed operator intent or binding")
	}
	return nil
}

// PlannedRecycle is the latest account-runtime process the bot recorded for a binding
// (wabp_lifecycle_planned_recycles_v1). The recycle fields are zero when that process
// never announced a plugin-revision recycle.
type PlannedRecycle struct {
	ProcessStartedAt    time.Time
	RecycleFromRevision int64
	RecycleRevision     int64
	RecycleRequestedAt  time.Time
	StoppedAt           time.Time
}

// PlannedRecycleSource is optional. Without it, or when it fails, exits keep the
// unexpected_exit label.
type PlannedRecycleSource interface {
	PlannedRecycle(context.Context, string) (PlannedRecycle, bool, error)
}

// PlannedRecycle reads the optional planned-recycle view. A missing row is not an error;
// a missing view or grant is, and the caller keeps the unexpected_exit label.
func (p PostgresBindings) PlannedRecycle(ctx context.Context, bindingID string) (PlannedRecycle, bool, error) {
	var result PlannedRecycle
	var processStartedAt, requestedAt, stoppedAt sql.NullTime
	var fromRevision, revision sql.NullInt64
	err := p.DB.QueryRowContext(ctx, `SELECT process_started_at, recycle_from_revision, recycle_revision, recycle_requested_at, stopped_at
FROM public.wabp_lifecycle_planned_recycles_v1 WHERE runtime_binding_id = $1`, bindingID).Scan(
		&processStartedAt, &fromRevision, &revision, &requestedAt, &stoppedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return result, false, nil
	}
	if err != nil {
		return result, false, fmt.Errorf("read planned recycle: %w", err)
	}
	if processStartedAt.Valid {
		result.ProcessStartedAt = processStartedAt.Time.UTC()
	}
	if fromRevision.Valid {
		result.RecycleFromRevision = fromRevision.Int64
	}
	if revision.Valid {
		result.RecycleRevision = revision.Int64
	}
	if requestedAt.Valid {
		result.RecycleRequestedAt = requestedAt.Time.UTC()
	}
	if stoppedAt.Valid {
		result.StoppedAt = stoppedAt.Time.UTC()
	}
	return result, true, nil
}

func (p PostgresBindings) ResolveBinding(ctx context.Context, bindingID string) (string, error) {
	var envFile string
	err := p.DB.QueryRowContext(
		ctx,
		`SELECT env_file FROM public.wabp_lifecycle_runtime_bindings_v1 WHERE runtime_binding_id = $1`,
		bindingID,
	).Scan(&envFile)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return "", errors.New("runtime binding is not authorized by the lifecycle view")
		}
		return "", fmt.Errorf("resolve runtime binding: %w", err)
	}
	if !safeEnvFile.MatchString(envFile) {
		return "", errors.New("runtime binding resolved an unsafe descriptor name")
	}
	return envFile, nil
}

type ReleaseExecutor struct {
	ReleaseRoot       string
	RuntimeConfigRoot string
	ManifestPath      string
	ManifestDigest    string
	CoordinatedDigest string
	RefreshRelease    bool
	Timeout           time.Duration
	mu                sync.Mutex
	plannedMu         sync.Mutex
	plannedUntil      map[string]time.Time
}

// PlannedLifecycle reports a brokered operator action and its short readiness grace.
func (e *ReleaseExecutor) PlannedLifecycle(bindingID string) bool {
	e.plannedMu.Lock()
	defer e.plannedMu.Unlock()
	until, ok := e.plannedUntil[bindingID]
	if !ok {
		return false
	}
	if until.IsZero() || time.Now().Before(until) {
		return true
	}
	delete(e.plannedUntil, bindingID)
	return false
}

func (e *ReleaseExecutor) markPlanned(bindingID string, until time.Time) {
	e.plannedMu.Lock()
	defer e.plannedMu.Unlock()
	if e.plannedUntil == nil {
		e.plannedUntil = make(map[string]time.Time)
	}
	e.plannedUntil[bindingID] = until
}

func (e *ReleaseExecutor) command(ctx context.Context, action, bindingID, envFile string) (*exec.Cmd, error) {
	// Resolve under the lifecycle lock. Other applications may advance the shared
	// release while this console and its byte-identical WABP manifest stay live.
	if e.RefreshRelease {
		digest, err := enabledReleaseForManifest(e.ManifestDigest)
		if err != nil {
			return nil, err
		}
		e.CoordinatedDigest = digest
	}
	if e.ReleaseRoot != "/opt/topomare/wabp/current" || e.RuntimeConfigRoot != "/etc/topomare/wabp/runtime-bindings" {
		return nil, errors.New("broker release or runtime root is not canonical")
	}
	if !releaseDigest.MatchString(e.ManifestDigest) {
		return nil, errors.New("WABP release-manifest digest is invalid")
	}
	if !releaseDigest.MatchString(e.CoordinatedDigest) {
		return nil, errors.New("coordinated release digest is invalid")
	}
	if !safeBindingID.MatchString(bindingID) {
		return nil, errors.New("runtime binding ID is unsafe")
	}
	if !safeEnvFile.MatchString(envFile) {
		return nil, errors.New("runtime descriptor name is unsafe")
	}
	envPath := filepath.Join(e.RuntimeConfigRoot, envFile)
	if err := requireRuntimeDescriptor(envPath, e.RuntimeConfigRoot); err != nil {
		return nil, err
	}
	tool := filepath.Join(e.ReleaseRoot, "ops", "release", "image_manifest.py")
	if err := requireImmutableFile(tool); err != nil {
		return nil, fmt.Errorf("release lifecycle tool: %w", err)
	}
	if err := requireCoordinatedManifest(e.ManifestPath, e.CoordinatedDigest); err != nil {
		return nil, fmt.Errorf("release manifest: %w", err)
	}
	args := []string{
		tool, "account-run",
		"--mode", "production",
		"--manifest", e.ManifestPath,
		"--manifest-sha256", e.ManifestDigest,
		"--coordinated-release-digest", e.CoordinatedDigest,
		"--repo-root", e.ReleaseRoot,
		"--security-overlay", "/etc/topomare/wabp/compose.security.yaml",
		"--env-root", e.RuntimeConfigRoot,
		"--env-file", envFile,
		"--expected-runtime-binding-id", bindingID,
		"--action", action,
	}
	command := exec.CommandContext(ctx, "/usr/bin/python3", args...)
	command.Dir = e.ReleaseRoot
	command.Env = []string{"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "LANG=C.UTF-8"}
	return command, nil
}

func (e *ReleaseExecutor) Execute(parent context.Context, action, bindingID, envFile string) (int, string, error) {
	e.markPlanned(bindingID, time.Time{})
	defer func() { e.markPlanned(bindingID, time.Now().Add(30*time.Second)) }()
	return e.execute(parent, action, bindingID, envFile, nil)
}

// ExecuteRecovery revalidates operator intent while holding the same host lock
// used by manual lifecycle actions and coordinated release changes.
func (e *ReleaseExecutor) ExecuteRecovery(parent context.Context, bindingID, envFile string, eligible func(context.Context) error) (int, string, error) {
	return e.execute(parent, "restart", bindingID, envFile, eligible)
}

func (e *ReleaseExecutor) execute(parent context.Context, action, bindingID, envFile string, eligible func(context.Context) error) (int, string, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	timeout := e.Timeout
	if timeout <= 0 {
		timeout = 20 * time.Minute
	}
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	releaseLock, err := acquireLifecycleLock(ctx)
	if err != nil {
		return 1, "", err
	}
	defer releaseLock()
	if eligible != nil {
		if err := eligible(ctx); err != nil {
			return 1, "", err
		}
	}
	command, err := e.command(ctx, action, bindingID, envFile)
	if err != nil {
		return 1, "", err
	}
	output := &tailBuffer{maximum: maxOutput}
	command.Stdout = output
	command.Stderr = output
	err = command.Run()
	if err == nil {
		return 0, output.String(), nil
	}
	if ctx.Err() != nil {
		return 124, output.String(), fmt.Errorf("lifecycle operation timed out: %w", ctx.Err())
	}
	var exitError *exec.ExitError
	if errors.As(err, &exitError) {
		exitCode := exitError.ExitCode()
		if exitCode < 1 {
			exitCode = 1
		}
		return exitCode, output.String(), err
	}
	return 1, output.String(), err
}

func requireRuntimeDescriptor(candidate, root string) error {
	cleanRoot := filepath.Clean(root)
	cleanCandidate := filepath.Clean(candidate)
	if filepath.Dir(cleanCandidate) != cleanRoot || !safeEnvFile.MatchString(filepath.Base(cleanCandidate)) {
		return errors.New("runtime descriptor escapes its canonical root")
	}
	info, err := os.Lstat(cleanCandidate)
	if err != nil {
		return fmt.Errorf("inspect runtime descriptor: %w", err)
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 || info.Size() > 64*1024 || info.Mode().Perm() != 0o600 {
		return errors.New("runtime descriptor must be a bounded mode-0600 non-symlink regular file")
	}
	if err := requireFileOwner(info, 62003); err != nil {
		return fmt.Errorf("runtime descriptor: %w", err)
	}
	return nil
}

func requireImmutableFile(candidate string) error {
	info, err := os.Lstat(candidate)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 || info.Mode().Perm()&0o022 != 0 {
		return errors.New("must be a non-symlink regular file without group/world write")
	}
	if err := requireFileOwner(info, 0); err != nil {
		return err
	}
	return nil
}

func requireCoordinatedManifest(candidate, coordinatedDigest string) error {
	if candidate != manifestLink || !releaseDigest.MatchString(coordinatedDigest) {
		return errors.New("manifest link or coordinated release digest is not canonical")
	}
	linkInfo, err := os.Lstat(candidate)
	if err != nil {
		return err
	}
	if linkInfo.Mode()&os.ModeSymlink == 0 {
		return errors.New("manifest must be the coordinated-release symlink")
	}
	if err := requireFileOwner(linkInfo, 0); err != nil {
		return fmt.Errorf("manifest symlink: %w", err)
	}
	releaseHash := strings.TrimPrefix(coordinatedDigest, "sha256:")
	expectedTarget := filepath.Join(releaseStore, releaseHash, "wabp-release-manifest.json")
	linkedTarget, err := os.Readlink(candidate)
	if err != nil {
		return err
	}
	if linkedTarget != expectedTarget {
		return errors.New("manifest symlink does not select the coordinated release store")
	}
	resolvedTarget, err := filepath.EvalSymlinks(expectedTarget)
	if err != nil {
		return err
	}
	if resolvedTarget != expectedTarget {
		return errors.New("manifest store path contains an indirect component")
	}
	return requireImmutableFile(expectedTarget)
}

// ValidateConsoleRelease accepts an older console only while its immutable
// WABP manifest is identical to the enabled one. A WABP deployment still
// requires a new console and broker; unrelated deployments do not.
func ValidateConsoleRelease(expectedDigest, manifestDigest string) error {
	if !releaseDigest.MatchString(expectedDigest) || !releaseDigest.MatchString(manifestDigest) {
		return errors.New("invalid lifecycle release digest")
	}
	if err := verifyStoredDigest(filepath.Join(releaseStore, strings.TrimPrefix(expectedDigest, "sha256:"), "release.json"), expectedDigest); err != nil {
		return fmt.Errorf("console release: %w", err)
	}
	if err := verifyStoredDigest(filepath.Join(releaseStore, strings.TrimPrefix(expectedDigest, "sha256:"), "wabp-release-manifest.json"), manifestDigest); err != nil {
		return fmt.Errorf("console WABP manifest: %w", err)
	}
	_, err := enabledReleaseForManifest(manifestDigest)
	return err
}

func enabledReleaseForManifest(manifestDigest string) (string, error) {
	const link = "/etc/topomare/enabled-release-set.json"
	info, err := os.Lstat(link)
	if err != nil {
		return "", err
	}
	if info.Mode()&os.ModeSymlink == 0 {
		return "", errors.New("enabled release must be a symlink")
	}
	if err := requireFileOwner(info, 0); err != nil {
		return "", err
	}
	target, err := os.Readlink(link)
	if err != nil {
		return "", err
	}
	digest := "sha256:" + filepath.Base(filepath.Dir(target))
	if !releaseDigest.MatchString(digest) || target != filepath.Join(releaseStore, strings.TrimPrefix(digest, "sha256:"), "release.json") {
		return "", errors.New("enabled release does not select the canonical release store")
	}
	if err := verifyStoredDigest(target, digest); err != nil {
		return "", err
	}
	if err := requireCoordinatedManifest(manifestLink, digest); err != nil {
		return "", err
	}
	if err := verifyStoredDigest(filepath.Join(filepath.Dir(target), "wabp-release-manifest.json"), manifestDigest); err != nil {
		return "", fmt.Errorf("enabled WABP release changed; recreate the console and broker: %w", err)
	}
	return digest, nil
}

func verifyStoredDigest(path, digest string) error {
	if err := requireImmutableFile(path); err != nil {
		return err
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return err
	}
	if resolved != path {
		return errors.New("release store path contains an indirect component")
	}
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, 8*1024*1024+1))
	if err != nil {
		return err
	}
	if len(data) > 8*1024*1024 || fmt.Sprintf("sha256:%x", sha256.Sum256(data)) != digest {
		return errors.New("immutable release content does not match its expected digest")
	}
	return nil
}

type tailBuffer struct {
	data    []byte
	maximum int
}

func (b *tailBuffer) Write(value []byte) (int, error) {
	b.data = append(b.data, value...)
	if len(b.data) > b.maximum {
		b.data = append([]byte(nil), b.data[len(b.data)-b.maximum:]...)
	}
	return len(value), nil
}

func (b *tailBuffer) String() string { return string(b.data) }

func ReadCredential(path string) (string, error) {
	value, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(value)), nil
}

func ValidReleaseDigest(value string) bool {
	return releaseDigest.MatchString(value)
}

func ValidateLifecycleDatabaseURL(value string) error {
	parsed, err := url.Parse(value)
	if err != nil {
		return fmt.Errorf("parse lifecycle database URL: %w", err)
	}
	if parsed.Scheme != "postgresql" && parsed.Scheme != "postgres" {
		return errors.New("lifecycle database URL must use postgresql")
	}
	if parsed.User == nil || parsed.User.Username() != "wabp_lifecycle_agent" {
		return errors.New("lifecycle database URL must authenticate as wabp_lifecycle_agent")
	}
	if password, present := parsed.User.Password(); !present || password == "" {
		return errors.New("lifecycle database URL must contain a non-empty password")
	}
	if parsed.Hostname() != "127.0.0.1" {
		return errors.New("lifecycle database URL must target IPv4 loopback")
	}
	port, err := strconv.Atoi(parsed.Port())
	if err != nil || port < 1 || port > 65535 {
		return errors.New("lifecycle database URL must contain an explicit valid port")
	}
	if parsed.Path != "/wa_bot" || parsed.Fragment != "" {
		return errors.New("lifecycle database URL must target only the wa_bot database")
	}
	query := parsed.Query()
	for key := range query {
		if key != "sslmode" && key != "connect_timeout" && key != "application_name" {
			return fmt.Errorf("lifecycle database URL contains unsupported query key %s", key)
		}
		if len(query[key]) != 1 {
			return fmt.Errorf("lifecycle database URL repeats query key %s", key)
		}
	}
	if query.Get("sslmode") != "disable" {
		return errors.New("loopback lifecycle database URL must set sslmode=disable")
	}
	return nil
}

func ParsePeerUID(raw string) (uint32, error) {
	parsed, err := strconv.ParseUint(raw, 10, 32)
	return uint32(parsed), err
}
