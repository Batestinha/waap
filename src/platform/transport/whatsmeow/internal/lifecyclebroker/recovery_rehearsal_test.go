//go:build linux && rehearsal

package lifecyclebroker

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

type dockerRehearsalExecutor struct{ container string }

func (d dockerRehearsalExecutor) ExecuteRecovery(ctx context.Context, _, _ string, gate func(context.Context) error) (int, string, error) {
	if err := gate(ctx); err != nil {
		return 1, "", err
	}
	output, err := exec.CommandContext(ctx, "docker", "start", d.container).CombinedOutput()
	if err != nil {
		return 1, string(output), err
	}
	return 0, string(output), nil
}

func TestIsolatedImageRecoveryRehearsal(t *testing.T) {
	image := os.Getenv("WABP_RECOVERY_REHEARSAL_IMAGE")
	if image == "" {
		t.Fatal("WABP_RECOVERY_REHEARSAL_IMAGE is required")
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	listener.Close()
	name := fmt.Sprintf("wabp-recovery-rehearsal-%d", os.Getpid())
	server := `require('http').createServer((request,response)=>{if(request.url==='/health'||request.url==='/ready'){response.writeHead(200,{'content-type':'application/json'});response.end('{"ok":true}');return}response.writeHead(404);response.end()}).listen(3000,'0.0.0.0')`
	command := exec.Command("docker", "run", "--detach", "--name", name,
		"--restart", "no", "--memory", "1g", "--memory-swap", "1g",
		"--label", "com.docker.compose.project=wa-bot-binding-a",
		"--label", "com.docker.compose.service=bot",
		"--publish", fmt.Sprintf("127.0.0.1:%d:3000", port),
		image, "node", "-e", server)
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("start isolated image: %v: %s", err, output)
	}
	t.Cleanup(func() { _ = exec.Command("docker", "rm", "--force", name).Run() })
	ready := func() bool {
		client := http.Client{Timeout: time.Second}
		response, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/ready", port))
		if err != nil {
			return false
		}
		response.Body.Close()
		return response.StatusCode == 200
	}
	initialDeadline := time.Now().Add(20 * time.Second)
	for !ready() && time.Now().Before(initialDeadline) {
		time.Sleep(100 * time.Millisecond)
	}
	if !ready() {
		t.Fatal("isolated image did not become ready")
	}
	bindings := &fakeRecoveryBindings{binding: RecoveryBinding{ID: "binding-a", EnvFile: ".env.bot-binding-a", HostPort: port, AutoRecoverEnabled: true, DesiredRunning: true}, eligible: true}
	root := t.TempDir()
	if err := os.Chmod(root, 0o700); err != nil {
		t.Fatal(err)
	}
	controller := RecoveryController{Bindings: bindings, Observer: DockerRecoveryObserver{}, Executor: dockerRehearsalExecutor{container: name}, StateRoot: root, Logf: t.Logf}
	if output, err := exec.Command("docker", "kill", name).CombinedOutput(); err != nil {
		t.Fatalf("inject kill: %v: %s", err, output)
	}
	killedAt := time.Now()
	if err := controller.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	deadline := killedAt.Add(120 * time.Second)
	for !ready() && time.Now().Before(deadline) {
		time.Sleep(time.Second)
	}
	if !ready() {
		t.Fatal("/ready did not recover within 120 seconds")
	}
	if elapsed := time.Since(killedAt); elapsed > 120*time.Second {
		t.Fatalf("recovery took %s", elapsed)
	}
	t.Logf("isolated /ready recovered in %s", time.Since(killedAt))
	bindings.eligible = false
	if output, err := exec.Command("docker", "stop", name).CombinedOutput(); err != nil {
		t.Fatalf("intentional stop: %v: %s", err, output)
	}
	if err := controller.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	output, err := exec.Command("docker", "inspect", "--format", "{{.State.Running}}", name).Output()
	if err != nil || strings.TrimSpace(string(output)) != "false" {
		t.Fatalf("intentional stop was reversed: %q, %v", output, err)
	}
}
