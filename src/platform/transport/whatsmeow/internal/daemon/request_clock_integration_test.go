package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
)

// An isolated Redis owns both transports' grants. Its absolute expiry uses
// the same server clock for every sample, independent of OS scheduling.
func TestNativeClockWithTypeScript(t *testing.T) {
	url := os.Getenv("WABP_FLOW_CLOCK_REDIS_URL")
	if url == "" {
		t.Skip("requires an isolated Redis and the TypeScript fixture")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	acquire, closeClock, err := CreateNativeClock(url)
	if err != nil {
		t.Fatal(err)
	}
	defer closeClock()
	options, err := redis.ParseURL(url)
	if err != nil {
		t.Fatal(err)
	}
	observer := redis.NewClient(options)
	defer observer.Close()
	root, err := filepath.Abs("../../../../../..")
	if err != nil {
		t.Fatal(err)
	}
	ready := filepath.Join(t.TempDir(), "ready")
	cmd := exec.CommandContext(ctx, filepath.Join(root, "node_modules/.bin/tsx"), filepath.Join(root, "tests/fixtures/native-flow-clock.ts"), ready)
	var out, diagnostics bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &diagnostics
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	for {
		if _, err := os.Stat(ready); err == nil {
			break
		}
		select {
		case err := <-done:
			t.Fatalf("TypeScript exited before acquiring: %v %s", err, diagnostics.String())
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(20 * time.Millisecond):
		}
	}
	var expiries []int64
	for i := 0; i < 2; i++ {
		if err := acquire(ctx); err != nil {
			t.Fatal(err)
		}
		expiry, err := observer.Do(ctx, "PEXPIRETIME", "wabp:native-request-clock:v1").Int64()
		if err != nil || expiry <= 0 {
			t.Fatalf("observing Go grant: %v %d", err, expiry)
		}
		expiries = append(expiries, expiry)
	}
	if err := <-done; err != nil {
		t.Fatalf("TypeScript clock: %v %s", err, diagnostics.String())
	}
	var js []int64
	if err := json.Unmarshal(out.Bytes(), &js); err != nil || len(js) != 2 {
		t.Fatalf("TypeScript grants: %v %s", err, out.String())
	}
	expiries = append(expiries, js...)
	sort.Slice(expiries, func(i, j int) bool { return expiries[i] < expiries[j] })
	for i := 1; i < len(expiries); i++ {
		delta := expiries[i] - expiries[i-1]
		if delta < nativeInterval.Milliseconds() {
			t.Fatalf("grants separated by only %d ms", delta)
		}
		t.Logf("shared grant interval: %d ms", delta)
	}
}
