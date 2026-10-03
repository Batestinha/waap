package lifecyclebroker

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestHandlerValidatesEveryRequestAgainstCurrentManifest(t *testing.T) {
	executor := &fakeExecutor{}
	manifestChanged := false
	checks := 0
	handler := Handler{ExpectedPeerUID: 62003, ExpectedReleaseHash: "sha256:" + strings.Repeat("b", 64),
		Bindings: fakeBindings{}, Executor: executor, ValidateRelease: func(expected string) error {
			checks++
			if expected != "sha256:"+strings.Repeat("a", 64) {
				t.Fatal("lost console release identity")
			}
			if manifestChanged {
				return errors.New("enabled WABP release changed")
			}
			return nil
		}}
	if result := handler.Handle(context.Background(), 62003, strings.NewReader(validRequest())); result.Status != "succeeded" {
		t.Fatalf("unchanged WABP release should survive unrelated deployment: %#v", result)
	}
	manifestChanged = true
	if result := handler.Handle(context.Background(), 62003, strings.NewReader(validRequest())); result.Status != "failed" {
		t.Fatal("changed WABP manifest must invalidate the old console")
	}
	if checks != 2 {
		t.Fatal("release validation must not be cached")
	}
	handler.Handle(context.Background(), 1000, strings.NewReader(validRequest()))
	if checks != 2 {
		t.Fatal("wrong peers must be rejected before release reads")
	}
}

func TestStoredDigestRejectsTamperingAndIndirectPaths(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "manifest.json")
	data := []byte(`{"image":"verified"}`)
	if err := os.WriteFile(file, data, 0600); err != nil {
		t.Fatal(err)
	}
	digest := fmt.Sprintf("sha256:%x", sha256.Sum256(data))
	if os.Geteuid() != 0 {
		if verifyStoredDigest(file, digest) == nil {
			t.Fatal("non-root manifest accepted")
		}
		return
	}
	if err := verifyStoredDigest(file, digest); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte(`{"image":"changed"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if verifyStoredDigest(file, digest) == nil {
		t.Fatal("changed manifest accepted")
	}
	link := filepath.Join(dir, "link.json")
	if err := os.Symlink(file, link); err != nil {
		t.Fatal(err)
	}
	if verifyStoredDigest(link, digest) == nil {
		t.Fatal("indirect manifest accepted")
	}
}

type fakeBindings struct {
	envFile string
	err     error
}

func (f fakeBindings) ResolveBinding(context.Context, string) (string, error) {
	if f.envFile == "" {
		f.envFile = ".env.bot-account-a"
	}
	return f.envFile, f.err
}

type fakeExecutor struct {
	action  string
	binding string
	envFile string
	code    int
	output  string
	err     error
}

func (f *fakeExecutor) Execute(_ context.Context, action, binding, envFile string) (int, string, error) {
	f.action, f.binding, f.envFile = action, binding, envFile
	return f.code, f.output, f.err
}

func validRequest() string {
	return `{"schemaVersion":"topomare.wabp.lifecycle.v1","action":"start","runtimeBindingId":"binding-123","requestId":"request-123","expectedReleaseDigest":"sha256:` + strings.Repeat("a", 64) + `"}`
}

func TestHandlerAcceptsOnlyCorrelatedAllowlistedRequests(t *testing.T) {
	executor := &fakeExecutor{output: "started"}
	handler := Handler{
		ExpectedPeerUID:     62003,
		ExpectedReleaseHash: "sha256:" + strings.Repeat("a", 64),
		Bindings:            fakeBindings{},
		Executor:            executor,
	}
	response := handler.Handle(context.Background(), 62003, strings.NewReader(validRequest()))
	if response.Status != "succeeded" || response.ExitCode == nil || *response.ExitCode != 0 {
		t.Fatalf("unexpected response: %#v", response)
	}
	if executor.action != "start" || executor.binding != "binding-123" || executor.envFile != ".env.bot-account-a" {
		t.Fatalf("unexpected execution: %#v", executor)
	}

	wrongPeer := handler.Handle(context.Background(), 1000, strings.NewReader(validRequest()))
	if wrongPeer.Status != "failed" || !strings.Contains(wrongPeer.Output, "peer credential") {
		t.Fatalf("wrong peer was not rejected: %#v", wrongPeer)
	}

	unknown := handler
	unknown.Bindings = fakeBindings{err: errors.New("not found")}
	if result := unknown.Handle(context.Background(), 62003, strings.NewReader(validRequest())); !strings.Contains(result.Output, "not found") {
		t.Fatalf("unknown binding was not rejected: %#v", result)
	}
}

func TestHandlerRejectsUnsafeResolvedDescriptor(t *testing.T) {
	handler := Handler{
		ExpectedPeerUID:     62003,
		ExpectedReleaseHash: "sha256:" + strings.Repeat("a", 64),
		Bindings:            fakeBindings{envFile: "../.env.bot-escape"},
		Executor:            &fakeExecutor{},
	}
	result := handler.Handle(context.Background(), 62003, strings.NewReader(validRequest()))
	if !strings.Contains(result.Output, "unsafe descriptor") {
		t.Fatalf("unsafe resolved descriptor was not rejected: %#v", result)
	}
}

func TestHandlerRejectsFieldsActionsAndReleaseMismatch(t *testing.T) {
	handler := Handler{
		ExpectedPeerUID:     62003,
		ExpectedReleaseHash: "sha256:" + strings.Repeat("a", 64),
		Bindings:            fakeBindings{},
		Executor:            &fakeExecutor{},
	}
	extra := strings.TrimSuffix(validRequest(), "}") + `,"command":"id"}`
	if result := handler.Handle(context.Background(), 62003, strings.NewReader(extra)); result.Status != "failed" {
		t.Fatal("arbitrary command field was accepted")
	}
	duplicate := strings.Replace(validRequest(), `"action":"start"`, `"action":"start","action":"stop"`, 1)
	if result := handler.Handle(context.Background(), 62003, strings.NewReader(duplicate)); !strings.Contains(result.Output, "duplicate field") {
		t.Fatalf("duplicate field was not rejected: %#v", result)
	}
	arbitrary := strings.Replace(validRequest(), `"action":"start"`, `"action":"exec"`, 1)
	if result := handler.Handle(context.Background(), 62003, strings.NewReader(arbitrary)); result.Status != "failed" {
		t.Fatal("arbitrary action was accepted")
	}
	stale := strings.Replace(validRequest(), strings.Repeat("a", 64), strings.Repeat("b", 64), 1)
	if result := handler.Handle(context.Background(), 62003, strings.NewReader(stale)); !strings.Contains(result.Output, "enabled release") {
		t.Fatalf("stale release was not rejected: %#v", result)
	}
}

func TestOutputIsBounded(t *testing.T) {
	executor := &fakeExecutor{code: 1, output: strings.Repeat("x", maxOutput+100), err: errors.New("failed")}
	handler := Handler{
		ExpectedPeerUID:     62003,
		ExpectedReleaseHash: "sha256:" + strings.Repeat("a", 64),
		Bindings:            fakeBindings{},
		Executor:            executor,
	}
	result := handler.Handle(context.Background(), 62003, strings.NewReader(validRequest()))
	if len(result.Output) != maxOutput {
		t.Fatalf("output length = %d", len(result.Output))
	}
	invalid := bounded(string(bytes.Repeat([]byte{0xff}, maxOutput+100)))
	if !utf8.ValidString(invalid) || len([]byte(invalid)) > maxOutput {
		t.Fatalf("invalid UTF-8 was not normalized within the output bound")
	}
}

func TestLifecycleDatabaseURLIsPinnedToLeastPrivilegedLoopback(t *testing.T) {
	valid := "postgresql://wabp_lifecycle_agent:secret@127.0.0.1:35432/wa_bot?sslmode=disable&connect_timeout=5"
	if err := ValidateLifecycleDatabaseURL(valid); err != nil {
		t.Fatalf("valid lifecycle database URL was rejected: %v", err)
	}
	for _, candidate := range []string{
		"postgresql://wa_bot:secret@127.0.0.1:35432/wa_bot?sslmode=disable",
		"postgresql://wabp_lifecycle_agent:secret@postgres:5432/wa_bot?sslmode=disable",
		"postgresql://wabp_lifecycle_agent:secret@127.0.0.1/wa_bot?sslmode=disable",
		"postgresql://wabp_lifecycle_agent:secret@127.0.0.1:35432/other?sslmode=disable",
		"postgresql://wabp_lifecycle_agent:secret@127.0.0.1:35432/wa_bot?sslmode=require",
		"postgresql://wabp_lifecycle_agent:secret@127.0.0.1:35432/wa_bot?sslmode=disable&options=-csearch_path%3Dpublic",
	} {
		if err := ValidateLifecycleDatabaseURL(candidate); err == nil {
			t.Fatalf("unsafe lifecycle database URL was accepted: %s", candidate)
		}
	}
}
