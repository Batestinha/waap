package crewrelay

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	// RoleEndpointPath is the account runtime's crew-role endpoint (crewRoles.ts CREW_ROLE_ENDPOINT_PATH).
	RoleEndpointPath = "/.well-known/wabp-crew-role"
	// StatusPath is the relay's own status, answered locally.
	StatusPath = "/.well-known/wabp-crew-relay"
	// RelayHeader tells the bot a request came through the relay (crewRoles.ts CREW_RELAY_HEADER).
	RelayHeader = "Wabp-Crew-Relay"
	// RetryHeader marks a refusal made before the bot claimed anything (crewRoles.ts CREW_RETRY_HEADER).
	RetryHeader    = "Wabp-Crew-Retry"
	retryUnclaimed = "unclaimed"
	// Request bodies up to this size are kept so a request can go to another bot; bigger ones get one attempt.
	maxReplayableBody = 64 << 10
)

// Options tune a relay; zero values take the defaults.
type Options struct {
	PollInterval  time.Duration // health checks (2 s)
	PollTimeout   time.Duration // one health check (1.5 s)
	FailbackAfter time.Duration // the preferred bot must stay ready this long before it gets requests back (30 s)
	DrainDir      string        // a file named after a binding id here takes that bot out by hand
	Logf          func(format string, args ...any)
	Now           func() time.Time
	Transport     http.RoundTripper
}

type candidateState struct {
	Candidate
	index      int
	origin     *url.URL
	ready      bool
	preference int
	readySince time.Time
	checkedAt  time.Time
	problem    string
}

// Relay serves one crew role.
type Relay struct {
	role      RoleConfig
	options   Options
	transport http.RoundTripper
	health    *http.Client

	mu         sync.Mutex
	candidates []*candidateState
	active     *candidateState
	switchedAt time.Time
}

// New builds the relay for one role.
func New(role RoleConfig, options Options) (*Relay, error) {
	if options.PollInterval <= 0 {
		options.PollInterval = 2 * time.Second
	}
	if options.PollTimeout <= 0 {
		options.PollTimeout = 1500 * time.Millisecond
	}
	if options.FailbackAfter <= 0 {
		options.FailbackAfter = 30 * time.Second
	}
	if options.Logf == nil {
		options.Logf = func(string, ...any) {}
	}
	if options.Now == nil {
		options.Now = time.Now
	}
	if role.RefusePathPrefixes == nil {
		role.RefusePathPrefixes = []string{"/internal/"}
	}
	transport := options.Transport
	if transport == nil {
		// A fresh loopback connection for every request: a bot that is gone then always shows as a refused dial
		// (safe to send elsewhere), never as a pooled connection that dies after the request was written.
		transport = &http.Transport{
			Proxy:                 nil,
			DialContext:           (&net.Dialer{Timeout: time.Second}).DialContext,
			DisableKeepAlives:     true,
			ResponseHeaderTimeout: 60 * time.Second,
			DisableCompression:    true,
		}
	}
	relay := &Relay{role: role, options: options, transport: transport,
		health: &http.Client{Transport: transport, Timeout: options.PollTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
	for index, candidate := range role.Candidates {
		origin, err := url.Parse(strings.TrimSuffix(candidate.Origin, "/"))
		if err != nil {
			return nil, err
		}
		relay.candidates = append(relay.candidates, &candidateState{Candidate: candidate, index: index, origin: origin, problem: "not checked yet"})
	}
	return relay, nil
}

// Run checks the candidates until the context ends.
func (r *Relay) Run(ctx context.Context) {
	r.CheckOnce(ctx)
	ticker := time.NewTicker(r.options.PollInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			r.CheckOnce(ctx)
		}
	}
}

type roleStatus struct {
	SchemaVersion int    `json:"schemaVersion"`
	BindingID     string `json:"bindingId"`
	Role          string `json:"role"`
	Ready         bool   `json:"ready"`
	Preference    *int   `json:"preference"`
}

// CheckOnce asks every candidate how it stands, then picks the bot to serve.
func (r *Relay) CheckOnce(ctx context.Context) {
	type result struct {
		ready      bool
		preference int
		problem    string
	}
	results := make([]result, len(r.candidates))
	var wait sync.WaitGroup
	for index, candidate := range r.candidates {
		wait.Add(1)
		go func(index int, candidate *candidateState) {
			defer wait.Done()
			ready, preference, problem := r.check(ctx, candidate)
			results[index] = result{ready, preference, problem}
		}(index, candidate)
	}
	wait.Wait()
	now := r.options.Now()
	r.mu.Lock()
	defer r.mu.Unlock()
	for index, candidate := range r.candidates {
		got := results[index]
		if got.ready && (!candidate.ready || candidate.preference != got.preference) {
			candidate.readySince = now
		}
		candidate.ready, candidate.preference, candidate.problem, candidate.checkedAt = got.ready, got.preference, got.problem, now
	}
	r.chooseLocked(now)
}

func (r *Relay) check(ctx context.Context, candidate *candidateState) (bool, int, string) {
	if r.drained(candidate.BindingID) {
		return false, 0, "drained by hand"
	}
	ctx, cancel := context.WithTimeout(ctx, r.options.PollTimeout)
	defer cancel()
	target := candidate.origin.String() + RoleEndpointPath + "?role=" + url.QueryEscape(r.role.Role)
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return false, 0, "bad request"
	}
	response, err := r.health.Do(request)
	if err != nil {
		return false, 0, "unreachable"
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return false, 0, fmt.Sprintf("health check status %d", response.StatusCode)
	}
	var status roleStatus
	if err := json.NewDecoder(io.LimitReader(response.Body, 4096)).Decode(&status); err != nil {
		return false, 0, "unreadable health check"
	}
	switch {
	case status.SchemaVersion != 1:
		return false, 0, "unknown health check schema"
	case status.BindingID != candidate.BindingID:
		// A port mapped to the wrong bot must never get the role's requests.
		return false, 0, "a different bot answers on this port"
	case status.Role != r.role.Role:
		return false, 0, "answered for another role"
	case status.Preference == nil:
		return false, 0, "not a standby for this role"
	case !status.Ready:
		return false, *status.Preference, "not ready"
	}
	return true, *status.Preference, ""
}

func (r *Relay) drained(bindingID string) bool {
	if r.options.DrainDir == "" {
		return false
	}
	_, err := os.Stat(filepath.Join(r.options.DrainDir, bindingID))
	return err == nil
}

// ranked lists the ready candidates, most preferred first (ties: configuration order).
func (r *Relay) rankedLocked() []*candidateState {
	ready := []*candidateState{}
	for _, candidate := range r.candidates {
		if candidate.ready {
			ready = append(ready, candidate)
		}
	}
	sort.SliceStable(ready, func(left, right int) bool {
		if ready[left].preference != ready[right].preference {
			return ready[left].preference < ready[right].preference
		}
		return ready[left].index < ready[right].index
	})
	return ready
}

func (r *Relay) chooseLocked(now time.Time) {
	ranked := r.rankedLocked()
	previous := r.active
	switch {
	case len(ranked) == 0:
		r.active = nil
	case r.active == nil || !r.active.ready:
		r.active = ranked[0]
	case ranked[0].preference < r.active.preference && now.Sub(ranked[0].readySince) >= r.options.FailbackAfter:
		r.active = ranked[0]
	}
	if previous == r.active {
		return
	}
	r.switchedAt = now
	reason := "starting"
	if previous != nil {
		reason = fmt.Sprintf("%s: %s", maskDigits(previous.BindingID), previous.problemOrPreferred())
	}
	if r.active == nil {
		r.options.Logf("role=%s serving=none (no ready bot) previous=%s", r.role.Role, reason)
		return
	}
	r.options.Logf("role=%s serving=%s preference=%d previous=%s", r.role.Role, maskDigits(r.active.BindingID), r.active.preference, reason)
}

func (c *candidateState) problemOrPreferred() string {
	if c.ready {
		return "a more preferred bot is ready again"
	}
	return c.problem
}

// markDown takes a candidate out at once (it refused a connection, or refused a request before claiming it).
func (r *Relay) markDown(candidate *candidateState, problem string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !candidate.ready {
		return
	}
	candidate.ready, candidate.problem = false, problem
	r.chooseLocked(r.options.Now())
}

// attemptOrder is the active bot first, then the other ready bots by preference.
func (r *Relay) attemptOrder() []*candidateState {
	r.mu.Lock()
	defer r.mu.Unlock()
	order := []*candidateState{}
	if r.active != nil && r.active.ready {
		order = append(order, r.active)
	}
	for _, candidate := range r.rankedLocked() {
		if candidate != r.active {
			order = append(order, candidate)
		}
	}
	return order
}

var hopByHop = []string{"Connection", "Proxy-Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization",
	"Te", "Trailer", "Transfer-Encoding", "Upgrade"}

func cleanHeaders(header http.Header) {
	for _, field := range header.Values("Connection") {
		for _, name := range strings.Split(field, ",") {
			if name = strings.TrimSpace(name); name != "" {
				header.Del(name)
			}
		}
	}
	for _, name := range hopByHop {
		header.Del(name)
	}
}

func writeJSON(writer http.ResponseWriter, status int, value any) {
	writer.Header().Set("Content-Type", "application/json; charset=utf-8")
	writer.Header().Set("Cache-Control", "no-store")
	writer.WriteHeader(status)
	_ = json.NewEncoder(writer).Encode(value)
}

// ServeHTTP forwards one request to the serving bot, or to the next ready one when nothing reached the first.
func (r *Relay) ServeHTTP(writer http.ResponseWriter, request *http.Request) {
	switch request.URL.Path {
	case "/health":
		// Answered here: the relay holds this port (a console looking for a free port must see it taken).
		writeJSON(writer, http.StatusOK, map[string]any{"ok": true, "relay": "wabp-crew-relay", "role": r.role.Role})
		return
	case StatusPath:
		writeJSON(writer, http.StatusOK, r.Status())
		return
	}
	for _, prefix := range r.role.RefusePathPrefixes {
		if strings.HasPrefix(request.URL.Path, prefix) {
			writeJSON(writer, http.StatusNotFound, map[string]string{"error": "not_found"})
			return
		}
	}
	order := r.attemptOrder()
	if len(order) == 0 {
		writeJSON(writer, http.StatusServiceUnavailable, map[string]string{"error": "service_unavailable"})
		return
	}
	body, replayable, err := readReplayableBody(request)
	if err != nil {
		writeJSON(writer, http.StatusBadRequest, map[string]string{"error": "invalid_request"})
		return
	}
	idempotent := request.Method == http.MethodGet || request.Method == http.MethodHead
	for attempt, candidate := range order {
		last := attempt == len(order)-1 || !replayable
		outgoing, err := r.outgoing(request, candidate, body, replayable)
		if err != nil {
			writeJSON(writer, http.StatusBadGateway, map[string]string{"error": "bad_gateway"})
			return
		}
		response, err := r.transport.RoundTrip(outgoing)
		if err != nil {
			dialFailed := isDialError(err)
			if dialFailed {
				r.markDown(candidate, "refused a connection")
			} else {
				// It took the connection and then failed (a container port whose app is not listening drops it):
				// the request may have reached it, so it is not sent elsewhere, but the next one is.
				r.markDown(candidate, "failed a request")
			}
			// Nothing reached the bot (or the request is a read): another bot may take it.
			if !last && (dialFailed || idempotent) && request.Context().Err() == nil {
				continue
			}
			writeJSON(writer, http.StatusBadGateway, map[string]string{"error": "bad_gateway"})
			return
		}
		if !last && response.StatusCode == http.StatusServiceUnavailable && response.Header.Get(RetryHeader) == retryUnclaimed {
			_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 64<<10))
			response.Body.Close()
			r.markDown(candidate, "refused a request before claiming it")
			continue
		}
		copyResponse(writer, response)
		return
	}
}

func (r *Relay) outgoing(request *http.Request, candidate *candidateState, body []byte, replayable bool) (*http.Request, error) {
	target := *candidate.origin
	target.Path = request.URL.Path
	target.RawPath = request.URL.RawPath
	target.RawQuery = request.URL.RawQuery
	var reader io.Reader
	if replayable {
		if len(body) > 0 {
			reader = bytes.NewReader(body)
		}
	} else {
		reader = io.MultiReader(bytes.NewReader(body), request.Body)
	}
	outgoing, err := http.NewRequestWithContext(request.Context(), request.Method, target.String(), reader)
	if err != nil {
		return nil, err
	}
	outgoing.Header = request.Header.Clone()
	cleanHeaders(outgoing.Header)
	outgoing.Header.Set(RelayHeader, r.role.Role)
	// The bots' routes check the Host the gateway sent (a deployment's readiness host, for one).
	outgoing.Host = request.Host
	if replayable {
		outgoing.ContentLength = int64(len(body))
		if len(body) == 0 && request.ContentLength <= 0 {
			outgoing.Body = http.NoBody
		}
	} else {
		outgoing.ContentLength = request.ContentLength
	}
	return outgoing, nil
}

func readReplayableBody(request *http.Request) ([]byte, bool, error) {
	if request.Body == nil || request.Body == http.NoBody {
		return nil, true, nil
	}
	body, err := io.ReadAll(io.LimitReader(request.Body, maxReplayableBody+1))
	if err != nil {
		return nil, false, err
	}
	if len(body) > maxReplayableBody {
		return body, false, nil
	}
	return body, true, nil
}

func isDialError(err error) bool {
	var operation *net.OpError
	return errors.As(err, &operation) && operation.Op == "dial"
}

func copyResponse(writer http.ResponseWriter, response *http.Response) {
	defer response.Body.Close()
	header := writer.Header()
	for name, values := range response.Header {
		header[name] = append([]string(nil), values...)
	}
	cleanHeaders(header)
	header.Del(RetryHeader)
	writer.WriteHeader(response.StatusCode)
	controller := http.NewResponseController(writer)
	buffer := make([]byte, 32<<10)
	for {
		read, err := response.Body.Read(buffer)
		if read > 0 {
			if _, writeErr := writer.Write(buffer[:read]); writeErr != nil {
				return
			}
			// Streams (live archive events) reach the caller as they come.
			_ = controller.Flush()
		}
		if err != nil {
			return
		}
	}
}

// CandidateStatus is one bot in the relay's status.
type CandidateStatus struct {
	BindingID  string `json:"bindingId"`
	Ready      bool   `json:"ready"`
	Preference *int   `json:"preference,omitempty"`
	Serving    bool   `json:"serving"`
	Problem    string `json:"problem,omitempty"`
	ReadySince string `json:"readySince,omitempty"`
	CheckedAt  string `json:"checkedAt,omitempty"`
}

// Status is the relay's own report (GET /.well-known/wabp-crew-relay on its listen address).
type Status struct {
	Role       string            `json:"role"`
	Serving    string            `json:"serving,omitempty"`
	SwitchedAt string            `json:"switchedAt,omitempty"`
	Candidates []CandidateStatus `json:"candidates"`
}

func (r *Relay) Status() Status {
	r.mu.Lock()
	defer r.mu.Unlock()
	status := Status{Role: r.role.Role, Candidates: []CandidateStatus{}}
	if r.active != nil {
		status.Serving = r.active.BindingID
	}
	if !r.switchedAt.IsZero() {
		status.SwitchedAt = r.switchedAt.UTC().Format(time.RFC3339)
	}
	for _, candidate := range r.candidates {
		entry := CandidateStatus{BindingID: candidate.BindingID, Ready: candidate.ready, Serving: candidate == r.active, Problem: candidate.problem}
		if candidate.ready {
			preference := candidate.preference
			entry.Preference = &preference
			entry.ReadySince = candidate.readySince.UTC().Format(time.RFC3339)
		}
		if !candidate.checkedAt.IsZero() {
			entry.CheckedAt = candidate.checkedAt.UTC().Format(time.RFC3339)
		}
		status.Candidates = append(status.Candidates, entry)
	}
	return status
}

var digitRun = regexp.MustCompile(`[0-9]{6,}`)

// maskDigits keeps phone numbers inside binding ids out of the journal.
func maskDigits(value string) string {
	return digitRun.ReplaceAllString(value, "•••")
}
