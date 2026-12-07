package crewrelay

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeBot is an account runtime: it answers the crew-role endpoint and records the requests the relay forwards.
type fakeBot struct {
	t          *testing.T
	bindingID  string
	mu         sync.Mutex
	ready      bool
	preference *int
	answerAs   string
	status     int
	unclaimed  bool
	hangUp     bool
	received   []receivedRequest
	server     *httptest.Server
}

type receivedRequest struct {
	method, path, body, relay, host string
}

func newFakeBot(t *testing.T, bindingID string, preference int) *fakeBot {
	bot := &fakeBot{t: t, bindingID: bindingID, ready: true, preference: &preference, status: http.StatusNoContent}
	bot.server = httptest.NewServer(http.HandlerFunc(bot.serve))
	t.Cleanup(bot.server.Close)
	return bot
}

func (b *fakeBot) serve(writer http.ResponseWriter, request *http.Request) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if request.URL.Path == RoleEndpointPath {
		if request.Header.Get(RelayHeader) != "" {
			b.t.Errorf("health checks must not carry the relay header")
		}
		answer := b.bindingID
		if b.answerAs != "" {
			answer = b.answerAs
		}
		_ = json.NewEncoder(writer).Encode(map[string]any{"schemaVersion": 1, "bindingId": answer,
			"role": request.URL.Query().Get("role"), "ready": b.ready, "preference": b.preference})
		return
	}
	body, _ := io.ReadAll(request.Body)
	b.received = append(b.received, receivedRequest{request.Method, request.URL.RequestURI(), string(body),
		request.Header.Get(RelayHeader), request.Host})
	if b.hangUp {
		// Like a published container port whose app is not listening: the connection is taken, then dropped.
		connection, _, err := writer.(http.Hijacker).Hijack()
		if err == nil {
			_ = connection.Close()
		}
		return
	}
	if b.unclaimed {
		writer.Header().Set(RetryHeader, "unclaimed")
	}
	writer.WriteHeader(b.status)
}

func (b *fakeBot) set(change func(*fakeBot)) {
	b.mu.Lock()
	defer b.mu.Unlock()
	change(b)
}

func (b *fakeBot) requests() []receivedRequest {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]receivedRequest(nil), b.received...)
}

type clock struct{ now time.Time }

func (c *clock) Now() time.Time { return c.now }

func newRelay(t *testing.T, bots []*fakeBot, drainDir string) (*Relay, *clock) {
	t.Helper()
	role := RoleConfig{Role: "login-codes", Listen: "127.0.0.1:3220"}
	for _, bot := range bots {
		role.Candidates = append(role.Candidates, Candidate{BindingID: bot.bindingID, Origin: bot.server.URL})
	}
	fake := &clock{now: time.Date(2026, 12, 7, 15, 0, 0, 0, time.UTC)}
	relay, err := New(role, Options{Now: fake.Now, DrainDir: drainDir, Logf: t.Logf})
	if err != nil {
		t.Fatal(err)
	}
	relay.CheckOnce(context.Background())
	return relay, fake
}

func send(t *testing.T, relay *Relay, method, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	request := httptest.NewRequest(method, "http://mfa-delivery.internal.example"+path, strings.NewReader(body))
	recorder := httptest.NewRecorder()
	relay.ServeHTTP(recorder, request)
	return recorder
}

func TestServesTheEmployerAndFailsOverToAReadyStandby(t *testing.T) {
	employer := newFakeBot(t, "bot-employer", 0)
	standby := newFakeBot(t, "bot-standby", 1)
	relay, fake := newRelay(t, []*fakeBot{standby, employer}, "")

	if got := send(t, relay, http.MethodPost, "/v1/codes", `{"a":1}`).Code; got != http.StatusNoContent {
		t.Fatalf("status %d", got)
	}
	if len(employer.requests()) != 1 || len(standby.requests()) != 0 {
		t.Fatalf("the employer must serve while it is ready (employer %d, standby %d)", len(employer.requests()), len(standby.requests()))
	}
	got := employer.requests()[0]
	if got.relay != "login-codes" || got.host != "mfa-delivery.internal.example" || got.body != `{"a":1}` {
		t.Fatalf("forwarded request lost its relay header, host or body: %+v", got)
	}

	employer.set(func(b *fakeBot) { b.ready = false })
	fake.now = fake.now.Add(2 * time.Second)
	relay.CheckOnce(context.Background())
	send(t, relay, http.MethodPost, "/v1/codes", `{"a":2}`)
	if len(standby.requests()) != 1 {
		t.Fatalf("the standby must serve while the employer is down")
	}

	// The employer is back: the standby keeps serving until the employer has stayed ready 30 s.
	employer.set(func(b *fakeBot) { b.ready = true })
	fake.now = fake.now.Add(2 * time.Second)
	relay.CheckOnce(context.Background())
	send(t, relay, http.MethodPost, "/v1/codes", `{"a":3}`)
	if len(standby.requests()) != 2 {
		t.Fatalf("failback must wait for the employer to stay ready")
	}
	fake.now = fake.now.Add(31 * time.Second)
	relay.CheckOnce(context.Background())
	send(t, relay, http.MethodPost, "/v1/codes", `{"a":4}`)
	if len(employer.requests()) != 2 {
		t.Fatalf("the employer must get the requests back after 30 s ready")
	}
	if status := relay.Status(); status.Serving != "bot-employer" || len(status.Candidates) != 2 {
		t.Fatalf("status: %+v", status)
	}
}

func TestRetriesOnAnotherBotOnlyWhenNothingWasClaimed(t *testing.T) {
	employer := newFakeBot(t, "bot-employer", 0)
	standby := newFakeBot(t, "bot-standby", 1)
	relay, fake := newRelay(t, []*fakeBot{employer, standby}, "")

	// Refused before any claim: the standby takes it, and the client never sees the retry marker.
	employer.set(func(b *fakeBot) { b.status, b.unclaimed = http.StatusServiceUnavailable, true })
	response := send(t, relay, http.MethodPost, "/v1/codes", `{"code":"x"}`)
	if response.Code != http.StatusNoContent || len(standby.requests()) != 1 || standby.requests()[0].body != `{"code":"x"}` {
		t.Fatalf("an unclaimed refusal must go to the standby with the same body (status %d)", response.Code)
	}

	// Refused after the bot took the request: passed through, never sent twice. (The employer gets the
	// requests back once it has stayed ready for 30 s.)
	relay.CheckOnce(context.Background())
	fake.now = fake.now.Add(31 * time.Second)
	relay.CheckOnce(context.Background())
	employer.set(func(b *fakeBot) { b.status, b.unclaimed = http.StatusServiceUnavailable, false })
	response = send(t, relay, http.MethodPost, "/v1/codes", `{"code":"y"}`)
	if response.Code != http.StatusServiceUnavailable || len(standby.requests()) != 1 {
		t.Fatalf("a claimed refusal must not be retried (status %d, standby %d)", response.Code, len(standby.requests()))
	}
	if response.Header().Get(RetryHeader) != "" {
		t.Fatalf("the retry marker is internal")
	}
}

func TestADownEmployerIsSkippedAtOnce(t *testing.T) {
	employer := newFakeBot(t, "bot-employer", 0)
	standby := newFakeBot(t, "bot-standby", 1)
	relay, _ := newRelay(t, []*fakeBot{employer, standby}, "")
	employer.server.Close()

	response := send(t, relay, http.MethodPost, "/v1/codes", `{"code":"z"}`)
	if response.Code != http.StatusNoContent || len(standby.requests()) != 1 {
		t.Fatalf("a refused connection must go to the standby (status %d)", response.Code)
	}
	if relay.Status().Serving != "bot-standby" {
		t.Fatalf("a refused connection must switch at once")
	}
}

func TestADroppedRequestIsNotResentButTheNextGoesToTheStandby(t *testing.T) {
	employer := newFakeBot(t, "bot-employer", 0)
	standby := newFakeBot(t, "bot-standby", 1)
	relay, _ := newRelay(t, []*fakeBot{employer, standby}, "")
	employer.set(func(b *fakeBot) { b.hangUp = true })

	response := send(t, relay, http.MethodPost, "/v1/codes", `{"code":"a"}`)
	if response.Code != http.StatusBadGateway || len(standby.requests()) != 0 {
		t.Fatalf("a request the employer may have taken must not be sent again (status %d)", response.Code)
	}
	if relay.Status().Serving != "bot-standby" {
		t.Fatalf("after a dropped request the standby must serve")
	}
	response = send(t, relay, http.MethodPost, "/v1/codes", `{"code":"b"}`)
	if response.Code != http.StatusNoContent || len(standby.requests()) != 1 {
		t.Fatalf("the next request must go to the standby (status %d)", response.Code)
	}
}

func TestNeverRoutesToAWrongBotADrainedBotOrANonStandby(t *testing.T) {
	impostor := newFakeBot(t, "bot-employer", 0)
	impostor.set(func(b *fakeBot) { b.answerAs = "bot-someone-else" })
	worker := newFakeBot(t, "bot-worker", 1)
	worker.set(func(b *fakeBot) { b.preference = nil })
	drained := newFakeBot(t, "bot-drained", 1)
	drainDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(drainDir, "bot-drained"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	relay, _ := newRelay(t, []*fakeBot{impostor, worker, drained}, drainDir)

	response := send(t, relay, http.MethodPost, "/v1/codes", `{}`)
	if response.Code != http.StatusServiceUnavailable {
		t.Fatalf("with no ready bot the relay must refuse (status %d)", response.Code)
	}
	for _, bot := range []*fakeBot{impostor, worker, drained} {
		if len(bot.requests()) != 0 {
			t.Fatalf("%s must get nothing", bot.bindingID)
		}
	}
	if err := os.Remove(filepath.Join(drainDir, "bot-drained")); err != nil {
		t.Fatal(err)
	}
	relay.CheckOnce(context.Background())
	if send(t, relay, http.MethodPost, "/v1/codes", `{}`).Code != http.StatusNoContent || len(drained.requests()) != 1 {
		t.Fatalf("an undrained standby must serve again")
	}
}

func TestAnswersHealthLocallyAndRefusesAdminPaths(t *testing.T) {
	employer := newFakeBot(t, "bot-employer", 0)
	relay, _ := newRelay(t, []*fakeBot{employer}, "")
	if response := send(t, relay, http.MethodGet, "/health", ""); response.Code != http.StatusOK ||
		!strings.Contains(response.Body.String(), "wabp-crew-relay") {
		t.Fatalf("health must be the relay's own: %d %s", response.Code, response.Body.String())
	}
	if response := send(t, relay, http.MethodPost, "/internal/admin/actions/restart", `{}`); response.Code != http.StatusNotFound {
		t.Fatalf("admin paths must never be forwarded (status %d)", response.Code)
	}
	if len(employer.requests()) != 0 {
		t.Fatalf("nothing may reach the bot")
	}
	response := send(t, relay, http.MethodGet, StatusPath, "")
	var status Status
	if err := json.Unmarshal(response.Body.Bytes(), &status); err != nil || status.Serving != "bot-employer" {
		t.Fatalf("status: %v %+v", err, status)
	}
}

func TestParseConfigKeepsEverythingOnLoopback(t *testing.T) {
	valid := `{"schemaVersion":1,"roles":[{"role":"login-codes","listen":"127.0.0.1:3220","candidates":[
		{"bindingId":"bot-a","origin":"http://127.0.0.1:3225"},{"bindingId":"bot-b","origin":"http://127.0.0.1:3224"}]}]}`
	config, err := ParseConfig([]byte(valid))
	if err != nil {
		t.Fatal(err)
	}
	if got := config.Roles[0].RefusePathPrefixes; len(got) != 1 || got[0] != "/internal/" {
		t.Fatalf("default refused paths: %v", got)
	}
	for name, raw := range map[string]string{
		"public listen":      strings.Replace(valid, `"127.0.0.1:3220"`, `"0.0.0.0:3220"`, 1),
		"remote candidate":   strings.Replace(valid, `http://127.0.0.1:3225`, `http://10.0.0.5:3225`, 1),
		"candidate on relay": strings.Replace(valid, `http://127.0.0.1:3225`, `http://127.0.0.1:3220`, 1),
		"repeated bot":       strings.Replace(valid, `"bot-b"`, `"bot-a"`, 1),
		"unknown field":      strings.Replace(valid, `"schemaVersion":1`, `"schemaVersion":1,"extra":true`, 1),
		"wrong schema":       strings.Replace(valid, `"schemaVersion":1`, `"schemaVersion":2`, 1),
	} {
		if _, err := ParseConfig([]byte(raw)); err == nil {
			t.Errorf("%s must be refused", name)
		}
	}
}

func TestMaskDigitsKeepsNumbersOutOfTheJournal(t *testing.T) {
	if got := maskDigits("bot-wa-351912345678-7f36c2"); got != "bot-wa-•••-7f36c2" {
		t.Fatalf("got %q", got)
	}
}
