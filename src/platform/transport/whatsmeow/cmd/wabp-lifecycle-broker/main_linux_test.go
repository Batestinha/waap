//go:build linux

// Linux transport regression tests use only temporary Unix sockets and fake
// binding/execution boundaries; they never require PostgreSQL or Docker.
package main

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/lifecyclebroker"
)

type isolatedBindings struct{ called bool }

func (bindings *isolatedBindings) ResolveBinding(context.Context, string) (string, error) {
	bindings.called = true
	return ".env.bot-isolated", nil
}

type isolatedExecutor struct{ called bool }

func (executor *isolatedExecutor) Execute(context.Context, string, string, string) (int, string, error) {
	executor.called = true
	return 0, strings.Repeat("\"", 16*1024), nil
}

func isolatedListener(t *testing.T) *net.UnixListener {
	t.Helper()
	directory, err := os.MkdirTemp("/tmp", "wabp-peer-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(directory) })
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: filepath.Join(directory, "broker.sock"), Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	return listener
}

func isolatedPair(t *testing.T) (*net.UnixConn, *net.UnixConn) {
	t.Helper()
	listener := isolatedListener(t)
	client, err := net.DialUnix("unix", nil, listener.Addr().(*net.UnixAddr))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.Close() })
	server, err := listener.AcceptUnix()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })
	return client, server
}

func TestIsolatedLinuxPeerCredentials(t *testing.T) {
	_, server := isolatedPair(t)
	uid, err := peerUID(server)
	if err != nil || uid != uint32(os.Getuid()) {
		t.Fatalf("SO_PEERCRED identity mismatch: uid=%d err=%v", uid, err)
	}
	first, second := net.Pipe()
	defer first.Close()
	defer second.Close()
	if _, err := peerUID(first); err == nil {
		t.Fatal("non-Unix connection was accepted")
	}
}

func TestIsolatedLinuxSocketRoundTrip(t *testing.T) {
	for _, allowed := range []bool{true, false} {
		t.Run(strconv.FormatBool(allowed), func(t *testing.T) {
			client, server := isolatedPair(t)
			_ = client.SetDeadline(time.Now().Add(5 * time.Second))
			bindings := &isolatedBindings{}
			executor := &isolatedExecutor{}
			uid := uint32(os.Getuid())
			if !allowed {
				uid++
			}
			digest := "sha256:" + strings.Repeat("a", 64)
			handler := lifecyclebroker.Handler{ExpectedPeerUID: uid, ExpectedReleaseHash: digest, Bindings: bindings, Executor: executor}
			done := make(chan struct{})
			go func() {
				defer close(done)
				serve(context.Background(), handler, server)
			}()
			request := lifecyclebroker.Request{SchemaVersion: lifecyclebroker.RequestSchema, Action: "start", RuntimeBindingID: "isolated", RequestID: "isolated-request-001", ExpectedReleaseDigest: digest}
			if err := json.NewEncoder(client).Encode(request); err != nil {
				t.Fatal(err)
			}
			if err := client.CloseWrite(); err != nil {
				t.Fatal(err)
			}
			var response lifecyclebroker.Response
			if err := json.NewDecoder(client).Decode(&response); err != nil {
				t.Fatal(err)
			}
			<-done
			if allowed {
				if response.Status != "succeeded" || !bindings.called || !executor.called || len(response.Output) != 16*1024 || response.RequestID != request.RequestID {
					t.Fatalf("allowed Unix request did not retain exact bounded correlated result: status=%s bytes=%d", response.Status, len(response.Output))
				}
			} else if response.Status != "failed" || bindings.called || executor.called || !strings.Contains(response.Output, "peer credential") {
				t.Fatal("wrong peer UID reached binding resolution or execution")
			}
		})
	}
}

func TestIsolatedLinuxActivatedListener(t *testing.T) {
	if os.Getenv("TOPOMARE_ISOLATED_ACTIVATION_CHILD") == "1" {
		t.Setenv("LISTEN_PID", strconv.Itoa(os.Getpid()))
		t.Setenv("LISTEN_FDS", "1")
		listener, err := activationListener()
		if err != nil {
			t.Fatal(err)
		}
		defer listener.Close()
		if _, ok := listener.(*net.UnixListener); !ok {
			t.Fatal("activated descriptor was not a Unix listener")
		}
		return
	}
	listener := isolatedListener(t)
	descriptor, err := listener.File()
	if err != nil {
		t.Fatal(err)
	}
	defer descriptor.Close()
	command := exec.Command(os.Args[0], "-test.run=^TestIsolatedLinuxActivatedListener$", "-test.v")
	command.Env = append(os.Environ(), "TOPOMARE_ISOLATED_ACTIVATION_CHILD=1")
	command.ExtraFiles = []*os.File{descriptor}
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("activated FD3 child failed: %v: %s", err, output)
	}
	t.Setenv("LISTEN_PID", strconv.Itoa(os.Getpid()))
	t.Setenv("LISTEN_FDS", "2")
	if _, err := activationListener(); err == nil {
		t.Fatal("ambiguous activated descriptor count was accepted")
	}
	t.Setenv("LISTEN_PID", "0")
	t.Setenv("LISTEN_FDS", "1")
	if _, err := activationListener(); err == nil {
		t.Fatal("foreign activated process identity was accepted")
	}
}
