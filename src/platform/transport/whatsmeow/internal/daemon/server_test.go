package daemon

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/proto"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

type historyPollMessageSecretStore struct {
	secret []byte
	sender types.JID
}

func (s historyPollMessageSecretStore) PutMessageSecrets(context.Context, []store.MessageSecretInsert) error {
	return nil
}

func (s historyPollMessageSecretStore) PutMessageSecret(
	context.Context,
	types.JID,
	types.JID,
	types.MessageID,
	[]byte,
) error {
	return nil
}

func (s historyPollMessageSecretStore) GetMessageSecret(
	context.Context,
	types.JID,
	types.JID,
	types.MessageID,
) ([]byte, types.JID, error) {
	return s.secret, s.sender, nil
}

func TestGroupMembershipRequestNotifications(t *testing.T) {
	group := types.NewJID("123", types.GroupServer)
	actor := types.NewJID("101", types.HiddenUserServer)
	requester := types.NewJID("202", types.HiddenUserServer)
	other := types.NewJID("303", types.DefaultUserServer)
	participant := func(key string, jid types.JID) waBinary.Node {
		return waBinary.Node{Tag: "participant", Attrs: waBinary.Attrs{key: jid}}
	}
	for _, tc := range []struct {
		name    string
		changes []*waBinary.Node
		want    []string
	}{
		{"explicit requesters", []*waBinary.Node{{Tag: "created_membership_requests", Content: []waBinary.Node{
			participant("jid", requester), participant("jid", requester), participant("phone_number", other),
		}}}, []string{requester.String(), other.String()}},
		{"empty participant uses envelope", []*waBinary.Node{{Tag: "created_membership_requests", Content: []waBinary.Node{{Tag: "participant"}}}}, []string{actor.String()}},
		{"valid alternate requester", []*waBinary.Node{{Tag: "created_membership_requests", Content: []waBinary.Node{
			{Tag: "participant", Attrs: waBinary.Attrs{"jid": group, "phone_number": other}},
		}}}, []string{other.String()}},
		{"requester in envelope", []*waBinary.Node{{Tag: "created_membership_requests"}}, []string{actor.String()}},
		{"revoked request", []*waBinary.Node{{Tag: "revoked_membership_requests"}}, nil},
		{"invalid participant", []*waBinary.Node{{Tag: "created_membership_requests", Content: []waBinary.Node{
			participant("jid", group),
		}}}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			event := &events.GroupInfo{JID: group, Sender: &actor, Timestamp: time.Unix(123, 0), UnknownChanges: tc.changes}
			changes := new(Server).normalizeGroupInfoParticipantChanges(event)
			if len(tc.want) == 0 {
				if len(changes) != 0 {
					t.Fatalf("unexpected change: %+v", changes)
				}
				return
			}
			if len(changes) != 1 || changes[0].Action != "membership_request" || changes[0].ChatID != group.String() ||
				changes[0].ActorWid != actor.String() || !reflect.DeepEqual(changes[0].AffectedWIDs, tc.want) {
				t.Fatalf("unexpected request notification: %+v", changes)
			}
		})
	}
}

func TestMembershipRequestCarriesRequestMethod(t *testing.T) {
	group := types.NewJID("120363000000000001", types.GroupServer)
	adder := types.NewJID("111111111111111", types.HiddenUserServer)
	requester := types.NewJID("222222222222222", types.HiddenUserServer)
	event := &events.GroupInfo{JID: group, Sender: &adder, Timestamp: time.Unix(123, 0), UnknownChanges: []*waBinary.Node{{
		Tag:     "created_membership_requests",
		Attrs:   waBinary.Attrs{"request_method": "non_admin_add"},
		Content: []waBinary.Node{{Tag: "participant", Attrs: waBinary.Attrs{"jid": requester, "phone_number": types.NewJID("351900000000", types.DefaultUserServer)}}},
	}}}
	changes := new(Server).normalizeGroupInfoParticipantChanges(event)
	if len(changes) != 1 || changes[0].RequestMethod != "non_admin_add" || changes[0].ActorWid != adder.String() ||
		!reflect.DeepEqual(changes[0].AffectedWIDs, []string{requester.String()}) ||
		!reflect.DeepEqual(changes[0].RequestAttributeKeys, []string{"participant.jid", "participant.phone_number", "request_method"}) {
		t.Fatalf("unexpected request notification: %+v", changes)
	}
	join := &events.GroupInfo{JID: group, Sender: &adder, Timestamp: time.Unix(124, 0), Join: []types.JID{requester}}
	if changes := new(Server).normalizeGroupInfoParticipantChanges(join); len(changes) != 1 || changes[0].RequestMethod != "" || changes[0].RequestAttributeKeys != nil {
		t.Fatalf("a join must not carry request details: %+v", changes)
	}
}

// 12-03: a member added somebody, WhatsApp named nobody, and the bot tried to let in the member who added.
func TestAddedByMemberWithoutAddressIsNeverTheSender(t *testing.T) {
	group := types.NewJID("120363000000000001", types.GroupServer)
	adder := types.NewJID("111111111111111", types.HiddenUserServer)
	added := types.NewJID("222222222222222", types.HiddenUserServer)
	at := time.Unix(1000, 0)
	for name, content := range map[string][]waBinary.Node{
		"no participant":              nil,
		"one participant, no address": {{Tag: "participant"}},
	} {
		event := &events.GroupInfo{JID: group, Sender: &adder, Timestamp: at, UnknownChanges: []*waBinary.Node{{
			Tag: "created_membership_requests", Attrs: waBinary.Attrs{"request_method": "non_admin_add"}, Content: content}}}
		if changes := new(Server).normalizeGroupInfoParticipantChanges(event); len(changes) != 0 {
			t.Fatalf("%s: the adder became the requester: %+v", name, changes)
		}
		if _, info := membershipRequestDetails(event); !info.unnamed {
			t.Fatalf("%s: the request must be looked up", name)
		}
		got := addedRequesters(event, []types.GroupParticipantRequest{
			{JID: added, RequestedAt: at.Add(time.Second), RequestMethod: "non_admin_add"},
			{JID: adder, RequestedAt: at, RequestMethod: "non_admin_add"},
			{JID: types.NewJID("333", types.HiddenUserServer), RequestedAt: at, RequestMethod: "invite_link"},
			{JID: types.NewJID("444", types.HiddenUserServer), RequestedAt: at.Add(-time.Hour), RequestMethod: "non_admin_add"},
		})
		if !reflect.DeepEqual(got, []types.JID{added}) {
			t.Fatalf("%s: requesters = %v", name, got)
		}
		changes := participantChanges(event, "membership_request", got, membershipRequestInfo{method: "non_admin_add"})
		if len(changes) != 1 || changes[0].ActorWid != adder.String() || !reflect.DeepEqual(changes[0].AffectedWIDs, []string{added.String()}) {
			t.Fatalf("%s: unexpected change: %+v", name, changes)
		}
	}
}

func TestPictureChangedEventPreservesAddressAndRemoval(t *testing.T) {
	at := time.Date(2026, 12, 18, 23, 53, 0, 0, time.UTC)
	for _, test := range []struct {
		server string
		want   string
		remove bool
	}{
		{types.DefaultUserServer, "123@c.us", false},
		{types.HiddenUserServer, "123@lid", true},
		{types.GroupServer, "123@g.us", true},
		{types.BroadcastServer, "", false},
	} {
		got := pictureChangedEvent(&events.Picture{JID: types.NewJID("123", test.server), Timestamp: at, Remove: test.remove})
		if test.want == "" {
			if got != nil {
				t.Fatalf("unexpected picture event for %s: %+v", test.server, got)
			}
			continue
		}
		if got == nil || got.Type != "picture" || got.ChatID != test.want || got.PictureRemoved != test.remove || got.At != at.Format(time.RFC3339Nano) {
			t.Fatalf("unexpected picture event for %s: %+v", test.server, got)
		}
	}
}

func TestEventsStreamFlushesInitialComment(t *testing.T) {
	server := NewServer(Config{})
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, httpServer.URL+"/v1/events", nil)
	if err != nil {
		t.Fatalf("NewRequestWithContext() error = %v", err)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("GET /v1/events error = %v", err)
	}
	defer response.Body.Close()

	if response.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/events status = %d, want %d", response.StatusCode, http.StatusOK)
	}
	line, err := bufio.NewReader(response.Body).ReadString('\n')
	if err != nil {
		t.Fatalf("ReadString() error = %v", err)
	}
	if !strings.HasPrefix(line, ": connected") {
		t.Fatalf("initial SSE line = %q, want connected comment", line)
	}
}

func TestNormalizePollContentEnforcesCanonicalWireContract(t *testing.T) {
	title255 := strings.Repeat("😀", pollMaxTitleCodepoints)
	option100 := strings.Repeat("é", pollMaxOptionCodepoints)
	question, options, err := normalizePollContent("  "+title255+"  ", []string{" 1) Yes ", option100})
	if err != nil {
		t.Fatalf("normalizePollContent() error = %v", err)
	}
	if question != title255 || len(options) != 2 || options[0] != "1) Yes" || options[1] != option100 {
		t.Fatalf("normalizePollContent() = %q, %#v", question, options)
	}

	tests := []struct {
		name     string
		question string
		options  []string
	}{
		{name: "blank title", question: " ", options: []string{"1) Yes", "2) No"}},
		{name: "long title", question: strings.Repeat("x", pollMaxTitleCodepoints+1), options: []string{"1) Yes", "2) No"}},
		{name: "one option", question: "Choose", options: []string{"1) Yes"}},
		{name: "thirteen options", question: "Choose", options: make([]string, pollMaxOptions+1)},
		{name: "blank option", question: "Choose", options: []string{"1) Yes", " "}},
		{name: "long option", question: "Choose", options: []string{"1) Yes", strings.Repeat("x", pollMaxOptionCodepoints+1)}},
		{name: "duplicate option", question: "Choose", options: []string{"1) Same", "1) Same"}},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if _, _, err := normalizePollContent(test.question, test.options); err == nil {
				t.Fatal("normalizePollContent() error = nil")
			}
		})
	}
}

func TestSendPollRejectsInvalidContentWithStableCodeBeforeClientUse(t *testing.T) {
	server := NewServer(Config{})
	request := httptest.NewRequest(
		http.MethodPost,
		"/v1/send/poll",
		strings.NewReader(`{"chatId":"group@g.us","question":"Choose","options":["Only one"]}`),
	)
	recorder := httptest.NewRecorder()

	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want %d; body = %s", recorder.Code, http.StatusBadRequest, recorder.Body.String())
	}
	var response rpc.ErrorResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatalf("json.Unmarshal() error = %v", err)
	}
	if response.Code != "poll_content_invalid" {
		t.Fatalf("response.Code = %q, want poll_content_invalid", response.Code)
	}
}

func TestSendTextRechecksNotAfterImmediatelyBeforeProviderMutation(t *testing.T) {
	server := NewServer(Config{})
	server.client = &whatsmeow.Client{}
	deadline := time.Date(2026, 8, 21, 12, 0, 1, 0, time.UTC)
	times := []time.Time{deadline.Add(-time.Second), deadline}
	server.textSendNow = func() time.Time {
		now := times[0]
		times = times[1:]
		return now
	}
	mutationCalled := false
	server.textSendMutation = func(
		context.Context,
		*whatsmeow.Client,
		types.JID,
		*waE2E.Message,
		whatsmeow.SendRequestExtra,
	) (whatsmeow.SendResponse, error) {
		mutationCalled = true
		return whatsmeow.SendResponse{}, nil
	}
	request := httptest.NewRequest(
		http.MethodPost,
		"/v1/send/text",
		strings.NewReader(fmt.Sprintf(
			`{"chatId":"351900000001@s.whatsapp.net","text":"code","idempotencyKey":"%s","notAfter":"%s"}`,
			strings.Repeat("a", 43),
			deadline.Format(time.RFC3339Nano),
		)),
	)
	recorder := httptest.NewRecorder()

	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusConflict {
		t.Fatalf("status = %d, want %d; body = %s", recorder.Code, http.StatusConflict, recorder.Body.String())
	}
	var response rpc.ErrorResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatalf("json.Unmarshal() error = %v", err)
	}
	if response.Code != "send_constraint_expired" {
		t.Fatalf("response.Code = %q, want send_constraint_expired", response.Code)
	}
	if mutationCalled {
		t.Fatal("provider mutation was called after notAfter expired")
	}
}

func TestSendTextQuotesOwnPrivateOTPWithBodyAndSender(t *testing.T) {
	server := NewServer(Config{})
	bot, err := parseJID("351900000002@s.whatsapp.net")
	if err != nil {
		t.Fatal(err)
	}
	server.client = &whatsmeow.Client{Store: &store.Device{ID: &bot}}
	var sent *waE2E.Message
	server.textSendMutation = func(_ context.Context, _ *whatsmeow.Client, _ types.JID, message *waE2E.Message, _ whatsmeow.SendRequestExtra) (whatsmeow.SendResponse, error) {
		sent = message
		return whatsmeow.SendResponse{ID: "reply-id", Timestamp: time.Now()}, nil
	}
	request := httptest.NewRequest(http.MethodPost, "/v1/send/text", strings.NewReader(
		`{"chatId":"351900000001@s.whatsapp.net","text":"Explanation","quotedMessageId":"true_351900000001@s.whatsapp.net_code-id","quotedMessageText":"56612617","quoteRequired":true}`))
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d; body = %s", recorder.Code, recorder.Body.String())
	}
	context := sent.GetExtendedTextMessage().GetContextInfo()
	if context.GetStanzaID() != "code-id" || context.GetParticipant() != bot.String() || context.GetQuotedMessage().GetConversation() != "56612617" || context.GetRemoteJID() != "" {
		t.Fatalf("OTP quote has incomplete or misleading context: %+v", context)
	}
}

func TestSendTextQuotesOwnPrivateOTPWithLIDSender(t *testing.T) {
	server := NewServer(Config{})
	botPN, err := parseJID("351900000002@s.whatsapp.net")
	if err != nil {
		t.Fatal(err)
	}
	botLID, err := parseJID("777777777@lid")
	if err != nil {
		t.Fatal(err)
	}
	server.client = &whatsmeow.Client{Store: &store.Device{ID: &botPN, LID: botLID}}
	var sent *waE2E.Message
	server.textSendMutation = func(_ context.Context, _ *whatsmeow.Client, _ types.JID, message *waE2E.Message, _ whatsmeow.SendRequestExtra) (whatsmeow.SendResponse, error) {
		sent = message
		return whatsmeow.SendResponse{ID: "reply-id", Timestamp: time.Now()}, nil
	}
	request := httptest.NewRequest(http.MethodPost, "/v1/send/text", strings.NewReader(
		`{"chatId":"123456789@lid","text":"Explanation","quotedMessageId":"true_123456789@lid_code-id","quotedMessageText":"56612617","quoteRequired":true}`))
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d; body = %s", recorder.Code, recorder.Body.String())
	}
	context := sent.GetExtendedTextMessage().GetContextInfo()
	if context.GetParticipant() != botLID.String() || context.GetQuotedMessage().GetConversation() != "56612617" {
		t.Fatalf("LID OTP quote has wrong sender or body: %+v", context)
	}
}

func TestSendTextRejectsInvalidOrAlreadyExpiredNotAfterWithoutProviderMutation(t *testing.T) {
	deadline := time.Date(2026, 8, 21, 12, 0, 1, 0, time.UTC)
	for _, test := range []struct {
		name       string
		notAfter   string
		wantStatus int
		wantCode   string
	}{
		{name: "invalid", notAfter: "not-a-timestamp", wantStatus: http.StatusBadRequest, wantCode: "send_constraint_invalid"},
		{name: "expired", notAfter: deadline.Format(time.RFC3339Nano), wantStatus: http.StatusConflict, wantCode: "send_constraint_expired"},
	} {
		t.Run(test.name, func(t *testing.T) {
			server := NewServer(Config{})
			server.client = &whatsmeow.Client{}
			server.textSendNow = func() time.Time { return deadline }
			mutationCalled := false
			server.textSendMutation = func(
				context.Context,
				*whatsmeow.Client,
				types.JID,
				*waE2E.Message,
				whatsmeow.SendRequestExtra,
			) (whatsmeow.SendResponse, error) {
				mutationCalled = true
				return whatsmeow.SendResponse{}, nil
			}
			request := httptest.NewRequest(
				http.MethodPost,
				"/v1/send/text",
				strings.NewReader(fmt.Sprintf(
					`{"chatId":"351900000001@s.whatsapp.net","text":"code","idempotencyKey":"%s","notAfter":"%s"}`,
					strings.Repeat("a", 43),
					test.notAfter,
				)),
			)
			recorder := httptest.NewRecorder()

			server.Handler().ServeHTTP(recorder, request)

			if recorder.Code != test.wantStatus {
				t.Fatalf("status = %d, want %d; body = %s", recorder.Code, test.wantStatus, recorder.Body.String())
			}
			var response rpc.ErrorResponse
			if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
				t.Fatalf("json.Unmarshal() error = %v", err)
			}
			if response.Code != test.wantCode {
				t.Fatalf("response.Code = %q, want %q", response.Code, test.wantCode)
			}
			if mutationCalled {
				t.Fatal("provider mutation was called for a rejected notAfter")
			}
		})
	}
}

func TestWriteRateOverLimitErrorEmitsStructuredProviderRejection(t *testing.T) {
	recorder := httptest.NewRecorder()
	err := fmt.Errorf("participant update failed: %w", &whatsmeow.IQError{
		Code: http.StatusTooManyRequests,
		Text: "rate-overlimit",
	})

	if !writeRateOverLimitError(recorder, err) {
		t.Fatal("writeRateOverLimitError() = false, want true")
	}
	if recorder.Code != http.StatusTooManyRequests {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusTooManyRequests)
	}
	var response rpc.ErrorResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatalf("json.Unmarshal() error = %v", err)
	}
	if response.Code != "rate_overlimit" || response.Outcome != "rejected" {
		t.Fatalf("response = %#v, want structured rejected rate_overlimit", response)
	}
}

func TestWriteRateOverLimitErrorDoesNotClassifyOtherIQErrors(t *testing.T) {
	recorder := httptest.NewRecorder()
	err := &whatsmeow.IQError{Code: http.StatusForbidden, Text: "forbidden"}

	if writeRateOverLimitError(recorder, err) {
		t.Fatal("writeRateOverLimitError() = true, want false")
	}
}

func TestWriteParticipantRateOverLimitErrorInspectsEveryResultRow(t *testing.T) {
	recorder := httptest.NewRecorder()
	participants := []types.GroupParticipant{
		{Error: http.StatusForbidden},
		{Error: http.StatusTooManyRequests},
	}

	if !writeParticipantRateOverLimitError(recorder, participants) {
		t.Fatal("writeParticipantRateOverLimitError() = false, want true")
	}
	if recorder.Code != http.StatusTooManyRequests {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusTooManyRequests)
	}
	var response rpc.ErrorResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatalf("json.Unmarshal() error = %v", err)
	}
	if response.Code != "rate_overlimit" || response.Outcome != "rejected" {
		t.Fatalf("response = %#v, want structured rejected rate_overlimit", response)
	}
}

func TestWriteParticipantUpdateRejectedErrorDoesNotReportFailureAsSuccess(t *testing.T) {
	recorder := httptest.NewRecorder()
	participants := []types.GroupParticipant{
		{Error: 0},
		{Error: http.StatusForbidden},
	}

	if !writeParticipantUpdateRejectedError(recorder, participants) {
		t.Fatal("writeParticipantUpdateRejectedError() = false, want true")
	}
	if recorder.Code != http.StatusConflict {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusConflict)
	}
	var response rpc.ErrorResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatalf("json.Unmarshal() error = %v", err)
	}
	if response.Code != "participant_update_rejected" || response.Outcome != "rejected" {
		t.Fatalf("response = %#v, want structured participant rejection", response)
	}
}

func TestSanitizeStoreDSN(t *testing.T) {
	tests := []struct {
		name string
		raw  string
		want string
	}{
		{
			name: "converts prisma schema to search path and disables ssl for shared compose postgres",
			raw:  "postgresql://wa_bot:wa_bot@wabp-postgres:5432/wa_bot?schema=whatsmeow",
			want: "postgresql://wa_bot:wa_bot@wabp-postgres:5432/wa_bot?search_path=whatsmeow&sslmode=disable",
		},
		{
			name: "disables ssl for scoped shared compose postgres aliases",
			raw:  "postgresql://wa_bot:wa_bot@wabp-wa-bot-bot-wa-magn-lson-93ed63-postgres:5432/wa_bot?schema=whatsmeow",
			want: "postgresql://wa_bot:wa_bot@wabp-wa-bot-bot-wa-magn-lson-93ed63-postgres:5432/wa_bot?search_path=whatsmeow&sslmode=disable",
		},
		{
			name: "preserves explicit sslmode",
			raw:  "postgresql://wa_bot:wa_bot@wabp-postgres:5432/wa_bot?schema=public&sslmode=require",
			want: "postgresql://wa_bot:wa_bot@wabp-postgres:5432/wa_bot?search_path=public&sslmode=require",
		},
		{
			name: "does not force sslmode for external hosts",
			raw:  "postgresql://wa_bot:wa_bot@db.example.test:5432/wa_bot?schema=public",
			want: "postgresql://wa_bot:wa_bot@db.example.test:5432/wa_bot?search_path=public",
		},
		{
			name: "leaves non postgres dsn unchanged",
			raw:  "file:whatsmeow.db",
			want: "file:whatsmeow.db",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := sanitizeStoreDSN(test.raw); got != test.want {
				t.Fatalf("sanitizeStoreDSN() = %q, want %q", got, test.want)
			}
		})
	}
}

func TestNormalizeStoreDSNReportsSchema(t *testing.T) {
	got := normalizeStoreDSN("postgresql://wa_bot:wa_bot@wabp-postgres:5432/wa_bot?schema=whatsmeow")
	if got.Schema != "whatsmeow" {
		t.Fatalf("normalizeStoreDSN().Schema = %q, want whatsmeow", got.Schema)
	}
}

func TestWhatsmeowJIDMatchesPhone(t *testing.T) {
	deviceJID := types.NewADJID("351999000101", 0, 42)
	if !whatsmeowJIDMatchesPhone(&deviceJID, "351999000101") {
		t.Fatalf("whatsmeowJIDMatchesPhone() = false, want true for matching AD-JID")
	}
	if whatsmeowJIDMatchesPhone(&deviceJID, "351999999999") {
		t.Fatalf("whatsmeowJIDMatchesPhone() = true, want false for another account")
	}
	if whatsmeowJIDMatchesPhone(nil, "351999000101") {
		t.Fatalf("whatsmeowJIDMatchesPhone(nil) = true, want false")
	}
	if whatsmeowJIDMatchesPhone(&deviceJID, "") {
		t.Fatalf("whatsmeowJIDMatchesPhone(empty phone) = true, want false")
	}
}

func TestSelectWhatsmeowDeviceIsolatesAccounts(t *testing.T) {
	firstJID := types.NewADJID("351900000001", 0, 1)
	secondJID := types.NewADJID("351900000002", 0, 2)
	first := &store.Device{ID: &firstJID}
	second := &store.Device{ID: &secondJID}
	tests := []struct {
		name      string
		devices   []*store.Device
		phone     string
		newDevice bool
		want      *store.Device
		wantError bool
	}{
		{name: "select second account", devices: []*store.Device{first, second}, phone: "+351 900 000 002", want: second},
		{name: "new account does not borrow existing credentials", devices: []*store.Device{first}, phone: "351900000002"},
		{name: "anonymous new link always gets fresh device", devices: []*store.Device{first}, newDevice: true},
		{name: "legacy single account remains readable", devices: []*store.Device{first}, want: first},
		{name: "multiple accounts require a selector", devices: []*store.Device{first, second}, wantError: true},
		{name: "duplicate matching sessions fail closed", devices: []*store.Device{second, second}, phone: "351900000002", wantError: true},
		{name: "empty store creates a device"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got, err := selectWhatsmeowDevice(test.devices, test.phone, test.newDevice)
			if (err != nil) != test.wantError || got != test.want {
				t.Fatalf("selected wrong device: got %p, want %p, error %v", got, test.want, err)
			}
		})
	}
}

func TestStartRefusesToReuseAnotherRunningAccount(t *testing.T) {
	jid := types.NewADJID("351900000001", 0, 1)
	server := NewServer(Config{})
	server.started = true
	server.client = whatsmeow.NewClient(&store.Device{ID: &jid}, nil)
	for _, options := range []StartOptions{{AccountPhoneNumber: "351900000002"}, {CreateNewDevice: true}} {
		if err := server.Start(context.Background(), options); err == nil || !strings.Contains(err.Error(), "refusing to reuse") {
			t.Fatalf("expected account mismatch before touching storage or network; got %v", err)
		}
		if server.client.Store.ID != &jid || !server.started {
			t.Fatal("another account's running device was modified")
		}
	}
}

func TestRawQRBatchDoesNotOverwriteTimedCodes(t *testing.T) {
	server := NewServer(Config{})
	id, output := server.broker.Subscribe()
	defer server.broker.Unsubscribe(id)
	server.handleWhatsmeowEvent(&events.QR{Codes: []string{"first", "future"}})
	select {
	case event := <-output:
		t.Fatalf("raw QR batch bypassed timed channel: %s", event.Type)
	default:
	}
}

func TestQRChannelForwardsActiveCodeAndExpires(t *testing.T) {
	server := NewServer(Config{})
	client := whatsmeow.NewClient(&store.Device{}, nil)
	server.client, server.started = client, true
	id, output := server.broker.Subscribe()
	defer server.broker.Unsubscribe(id)
	input := make(chan whatsmeow.QRChannelItem, 3)
	input <- whatsmeow.QRChannelItem{Event: whatsmeow.QRChannelEventCode, Code: "active-code"}
	input <- whatsmeow.QRChannelTimeout
	close(input)
	server.forwardQRChannel(context.Background(), client, input)
	if event := <-output; event.Type != "qr" || event.QR != "active-code" {
		t.Fatalf("active QR was lost: %+v", event)
	}
	if event := <-output; event.Type != "disconnected" || !strings.Contains(event.Reason, "expired") {
		t.Fatalf("expiry was not reported: %+v", event)
	}
}

func TestQRChannelDropsStoppedReplacedOrCancelledSession(t *testing.T) {
	for _, scenario := range []string{"stopped", "replaced", "cancelled"} {
		t.Run(scenario, func(t *testing.T) {
			server := NewServer(Config{})
			client := whatsmeow.NewClient(&store.Device{}, nil)
			server.client, server.started = client, true
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			switch scenario {
			case "stopped":
				server.started = false
			case "replaced":
				server.client = whatsmeow.NewClient(&store.Device{}, nil)
			case "cancelled":
				cancel()
			}
			id, output := server.broker.Subscribe()
			defer server.broker.Unsubscribe(id)
			input := make(chan whatsmeow.QRChannelItem, 1)
			input <- whatsmeow.QRChannelItem{Event: whatsmeow.QRChannelEventCode, Code: "stale-code"}
			close(input)
			server.forwardQRChannel(ctx, client, input)
			select {
			case event := <-output:
				t.Fatalf("stale QR escaped: %s", event.Type)
			default:
			}
		})
	}
}

type authResetDeviceStore struct {
	devices []*store.Device
	deleted []string
	loadErr error
}

func (s *authResetDeviceStore) GetAllDevices(context.Context) ([]*store.Device, error) {
	return s.devices, s.loadErr
}

func (s *authResetDeviceStore) PutDevice(context.Context, *store.Device) error { return nil }

func (s *authResetDeviceStore) DeleteDevice(_ context.Context, device *store.Device) error {
	s.deleted = append(s.deleted, device.ID.String())
	return nil
}

func TestAuthResetPreservesOtherAccountsWhenRelinkingRevokedDevice(t *testing.T) {
	otherJID := types.NewADJID("351900000001", 0, 1)
	targetJID := types.NewADJID("351900000002", 0, 2)
	for _, targetPresent := range []bool{false, true} {
		t.Run(fmt.Sprintf("target_present_%v", targetPresent), func(t *testing.T) {
			devices := &authResetDeviceStore{}
			other := &store.Device{ID: &otherJID, Container: devices}
			devices.devices = []*store.Device{nil, other, {Container: devices}}
			if targetPresent {
				devices.devices = append(devices.devices, &store.Device{ID: &targetJID, Container: devices})
			}
			deleted, err := resetMatchingWhatsmeowDevices(context.Background(), devices, "+351 900 000 002")
			want := 0
			if targetPresent {
				want = 1
			}
			if err != nil || deleted != want || len(devices.deleted) != want {
				t.Fatalf("reset selected phone: deleted=%d, recorded=%v, error=%v", deleted, devices.deleted, err)
			}
			if other.Deleted || other.ID != &otherJID {
				t.Fatal("reset changed another account's device")
			}
			if targetPresent && devices.deleted[0] != targetJID.String() {
				t.Fatalf("deleted wrong device: %v", devices.deleted)
			}
		})
	}
}

func TestAuthResetRequiresSelectedPhoneAndSuccessfulStoreRead(t *testing.T) {
	devices := &authResetDeviceStore{}
	if _, err := resetMatchingWhatsmeowDevices(context.Background(), devices, ""); err == nil {
		t.Fatal("reset accepted a missing phone selector")
	}
	devices.loadErr = errors.New("store unavailable")
	if _, err := resetMatchingWhatsmeowDevices(context.Background(), devices, "351900000002"); !errors.Is(err, devices.loadErr) {
		t.Fatalf("reset hid storage failure: %v", err)
	}
	if len(devices.deleted) != 0 {
		t.Fatalf("reset deleted devices after preflight failure: %v", devices.deleted)
	}
}

func TestSupportedMethodsIncludesAccountDisplayName(t *testing.T) {
	for _, method := range supportedMethods {
		if method == "setAccountDisplayName" {
			return
		}
	}
	t.Fatalf("supportedMethods does not include setAccountDisplayName")
}

func TestSupportedMethodsIncludesNativeMessageOperations(t *testing.T) {
	for _, want := range []string{"markMessageRead", "pinMessage", "unpinMessage", "editMessage"} {
		found := false
		for _, method := range supportedMethods {
			if method == want {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("supportedMethods does not include %s", want)
		}
	}
}

func TestMarkMessageReadEndpointMapsCanonicalTargets(t *testing.T) {
	tests := []struct {
		name       string
		messageID  string
		wantStanza string
		wantChat   string
		wantSender string
	}{
		{
			name:       "private message",
			messageID:  "false_user@s.whatsapp.net_message-1",
			wantStanza: "message-1",
			wantChat:   "user@s.whatsapp.net",
		},
		{
			name:       "group message",
			messageID:  "false_group@g.us_message-2_member:4@lid",
			wantStanza: "message-2",
			wantChat:   "group@g.us",
			wantSender: "member@lid",
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			server := NewServer(Config{})
			server.client = &whatsmeow.Client{}
			server.markReadMutation = func(
				_ context.Context,
				_ *whatsmeow.Client,
				ids []types.MessageID,
				readAt time.Time,
				chat types.JID,
				sender types.JID,
			) error {
				if want := []types.MessageID{types.MessageID(test.wantStanza)}; !reflect.DeepEqual(ids, want) {
					t.Fatalf("ids = %v, want %v", ids, want)
				}
				if got, want := readAt.UTC().Format(time.RFC3339Nano), "2026-10-04T10:11:12.345Z"; got != want {
					t.Fatalf("readAt = %s, want %s", got, want)
				}
				if got := chat.String(); got != test.wantChat {
					t.Fatalf("chat = %q, want %q", got, test.wantChat)
				}
				if got := sender.String(); got != test.wantSender {
					t.Fatalf("sender = %q, want %q", got, test.wantSender)
				}
				return nil
			}
			request := httptest.NewRequest(
				http.MethodPost,
				"/v1/messages/read",
				strings.NewReader(fmt.Sprintf(
					`{"messageId":%q,"readAt":"2026-10-04T10:11:12.345Z"}`,
					test.messageID,
				)),
			)
			recorder := httptest.NewRecorder()

			server.Handler().ServeHTTP(recorder, request)

			if recorder.Code != http.StatusOK {
				t.Fatalf("status = %d, want %d; body = %s", recorder.Code, http.StatusOK, recorder.Body.String())
			}
		})
	}
}

func TestMarkMessageReadEndpointValidatesBeforeClientUse(t *testing.T) {
	server := NewServer(Config{})
	for _, body := range []string{
		`{"messageId":"not-serialized","readAt":"2026-10-04T10:11:12Z"}`,
		`{"messageId":"true_user@s.whatsapp.net_message-1","readAt":"2026-10-04T10:11:12Z"}`,
		`{"messageId":"false_group@g.us_message-1","readAt":"2026-10-04T10:11:12Z"}`,
		`{"messageId":"false_user@s.whatsapp.net_message-1","readAt":"not-a-time"}`,
	} {
		request := httptest.NewRequest(http.MethodPost, "/v1/messages/read", strings.NewReader(body))
		recorder := httptest.NewRecorder()

		server.Handler().ServeHTTP(recorder, request)

		if recorder.Code != http.StatusBadRequest {
			t.Fatalf("status = %d, want %d; body = %s", recorder.Code, http.StatusBadRequest, recorder.Body.String())
		}
	}
}

func TestMarkMessageReadEndpointReportsProviderFailures(t *testing.T) {
	server := NewServer(Config{})
	server.client = &whatsmeow.Client{}
	server.markReadMutation = func(
		context.Context,
		*whatsmeow.Client,
		[]types.MessageID,
		time.Time,
		types.JID,
		types.JID,
	) error {
		return errors.New("receipt rejected")
	}
	request := httptest.NewRequest(
		http.MethodPost,
		"/v1/messages/read",
		strings.NewReader(`{"messageId":"false_user@s.whatsapp.net_message-1","readAt":"2026-10-04T10:11:12Z"}`),
	)
	recorder := httptest.NewRecorder()

	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want %d; body = %s", recorder.Code, http.StatusInternalServerError, recorder.Body.String())
	}
}

func TestSupportedMethodsIncludesPollShadowRetention(t *testing.T) {
	for _, want := range []string{
		"deleteArchiveShadows",
		"pruneArchiveShadows",
		"releasePollSendReceipt",
		"releasePollSendReceiptsByOwner",
		"reactivatePollSendHistoryOwner",
	} {
		found := false
		for _, method := range supportedMethods {
			if method == want {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("supportedMethods does not include %s", want)
		}
	}
}

func TestSupportedMethodsExcludeBaileysOwnedCommunityLinking(t *testing.T) {
	for _, baileysOnlyMethod := range []string{"linkCommunityGroup", "unlinkCommunityGroup"} {
		for _, method := range supportedMethods {
			if method == baileysOnlyMethod {
				t.Fatalf("whatsmeow advertised Baileys-owned method %q", baileysOnlyMethod)
			}
		}
	}
}

func TestSerializeMessageIDCanonicalizesGroupParticipantDeviceSuffix(t *testing.T) {
	got := serializeMessageID(
		false,
		"120363000000000013@g.us",
		"3EB009CE8C60A39424C226",
		"100000000000001:12@lid",
	)
	want := "false_120363000000000013@g.us_3EB009CE8C60A39424C226_100000000000001@lid"
	if got != want {
		t.Fatalf("serializeMessageID() = %q, want %q", got, want)
	}
}

func TestCanonicalGroupMessageActionTargetUsesJournalLIDForPNAlias(t *testing.T) {
	const (
		groupID        = "120363000000000010@g.us"
		stanzaID       = "AC2B0224262DC714EF515FEBBE786FEE"
		canonicalLID   = "100000000000001@lid"
		quotedPhoneJID = "351900000001@s.whatsapp.net"
	)
	server := NewServer(Config{})
	group := types.NewJID("120363000000000010", types.GroupServer)
	sender := types.NewJID("100000000000001", types.HiddenUserServer)
	canonicalID := serializeMessageID(false, groupID, stanzaID, canonicalLID)
	server.messages[groupID] = []journalMessage{{
		message: rpc.NormalizedMessage{ID: canonicalID, ChatID: groupID},
		info: types.MessageInfo{
			MessageSource: types.MessageSource{
				Chat:    group,
				Sender:  sender,
				IsGroup: true,
			},
			ID: types.MessageID(stanzaID),
		},
	}}

	target, journalAuthoritative, err := server.canonicalGroupMessageActionTarget(
		serializeMessageID(false, groupID, stanzaID, quotedPhoneJID),
	)
	if err != nil {
		t.Fatalf("canonicalGroupMessageActionTarget() error = %v", err)
	}
	if target.chat.String() != groupID {
		t.Fatalf("target.chat = %s, want %s", target.chat, groupID)
	}
	if target.stanzaID != stanzaID {
		t.Fatalf("target.stanzaID = %s, want %s", target.stanzaID, stanzaID)
	}
	if target.sender.String() != canonicalLID {
		t.Fatalf("target.sender = %s, want journal LID %s", target.sender, canonicalLID)
	}
	if target.fromMe {
		t.Fatalf("target.fromMe = true, want false")
	}
	if !journalAuthoritative {
		t.Fatalf("journalAuthoritative = false, want true")
	}
}

func TestResolveGroupMessageActionTargetPreservesJournalPN(t *testing.T) {
	pn := types.NewJID("351900000001", types.DefaultUserServer)
	lid := types.NewJID("100000000000001", types.HiddenUserServer)
	const groupID = "120363000000000010@g.us"
	const stanzaID = "AC2B0224262DC714EF515FEBBE786FEE"
	server := NewServer(Config{})
	server.messages[groupID] = []journalMessage{{
		message: rpc.NormalizedMessage{
			ID:     serializeMessageID(false, groupID, stanzaID, pn.String()),
			ChatID: groupID,
		},
	}}
	client := &whatsmeow.Client{Store: &store.Device{
		LIDs: fakeLIDStore{lidByPN: map[types.JID]types.JID{pn: lid}},
	}}
	target, journalAuthoritative, err := server.canonicalGroupMessageActionTarget(
		serializeMessageID(false, groupID, stanzaID, lid.String()),
	)
	if err != nil {
		t.Fatalf("canonicalGroupMessageActionTarget() error = %v", err)
	}

	resolved, err := resolveGroupMessageActionTarget(context.Background(), client, target, journalAuthoritative)
	if err != nil {
		t.Fatalf("resolveGroupMessageActionTarget() error = %v", err)
	}
	if resolved.sender != pn {
		t.Fatalf("resolved.sender = %s, want authoritative journal PN %s", resolved.sender, pn)
	}
}

func TestGroupMessageActionTargetAllowsOwnMessageWithoutParticipant(t *testing.T) {
	server := NewServer(Config{})
	target, journalAuthoritative, err := server.canonicalGroupMessageActionTarget(
		"true_120363000000000010@g.us_BOTAUTHOREDMESSAGE",
	)
	if err != nil {
		t.Fatalf("canonicalGroupMessageActionTarget() error = %v", err)
	}
	botPN := types.NewJID("351999000101", types.DefaultUserServer)
	client := &whatsmeow.Client{Store: &store.Device{ID: &botPN}}
	resolved, err := resolveGroupMessageActionTarget(context.Background(), client, target, journalAuthoritative)
	if err != nil {
		t.Fatalf("resolveGroupMessageActionTarget() error = %v", err)
	}
	key := client.BuildMessageKey(resolved.chat, resolved.sender, types.MessageID(resolved.stanzaID))
	if !key.GetFromMe() {
		t.Fatalf("key.FromMe = false, want true")
	}
	if key.GetParticipant() != "" {
		t.Fatalf("key.Participant = %q, want omitted", key.GetParticipant())
	}
	if _, err = buildPinInChatMessage(
		key,
		waE2E.PinInChatMessage_PIN_FOR_ALL,
		86400,
		time.Unix(1, 0),
	); err != nil {
		t.Fatalf("buildPinInChatMessage() error = %v", err)
	}
}

func TestGroupMessageActionParticipantUsesGroupAddressingMode(t *testing.T) {
	pn := types.NewJID("351900000001", types.DefaultUserServer)
	lid := types.NewJID("100000000000001", types.HiddenUserServer)
	client := &whatsmeow.Client{Store: &store.Device{LIDs: fakeLIDStore{err: errors.New("mapping store unavailable")}}}
	participant := types.GroupParticipant{JID: lid, PhoneNumber: pn, LID: lid}

	tests := []struct {
		name   string
		sender string
		mode   types.AddressingMode
		want   types.JID
	}{
		{name: "LID mode maps phone alias", sender: "351900000001@c.us", mode: types.AddressingModeLID, want: lid},
		{name: "PN mode maps device LID alias", sender: "100000000000001:25@lid", mode: types.AddressingModePN, want: pn},
		{name: "default mode follows PN envelope behavior", sender: "100000000000001@lid", mode: "", want: pn},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			sender, err := parseJID(test.sender)
			if err != nil {
				t.Fatalf("parseJID() error = %v", err)
			}
			resolved, err := groupMessageActionParticipantForAddressingMode(
				context.Background(),
				client,
				sender,
				&types.GroupInfo{AddressingMode: test.mode, Participants: []types.GroupParticipant{participant}},
			)
			if err != nil {
				t.Fatalf("groupMessageActionParticipantForAddressingMode() error = %v", err)
			}
			if resolved != test.want {
				t.Fatalf("resolved = %s, want %s", resolved, test.want)
			}
		})
	}
}

func TestGroupMessageActionParticipantUsesPersistentMappingForFormerMember(t *testing.T) {
	pn := types.NewJID("351900000001", types.DefaultUserServer)
	lid := types.NewJID("100000000000001", types.HiddenUserServer)
	client := &whatsmeow.Client{Store: &store.Device{LIDs: fakeLIDStore{
		lidByPN: map[types.JID]types.JID{pn: lid},
		pnByLID: map[types.JID]types.JID{lid: pn},
	}}}

	resolvedLID, err := groupMessageActionParticipantForAddressingMode(
		context.Background(), client, pn, &types.GroupInfo{AddressingMode: types.AddressingModeLID},
	)
	if err != nil {
		t.Fatalf("resolve persistent LID error = %v", err)
	}
	if resolvedLID != lid {
		t.Fatalf("resolved LID = %s, want %s", resolvedLID, lid)
	}
	resolvedPN, err := groupMessageActionParticipantForAddressingMode(
		context.Background(), client, lid, &types.GroupInfo{AddressingMode: types.AddressingModePN},
	)
	if err != nil {
		t.Fatalf("resolve persistent PN error = %v", err)
	}
	if resolvedPN != pn {
		t.Fatalf("resolved PN = %s, want %s", resolvedPN, pn)
	}
}

func TestGroupMessageActionParticipantRejectsMissingAddressModeAlias(t *testing.T) {
	pn := types.NewJID("351900000001", types.DefaultUserServer)
	for _, test := range []struct {
		name  string
		store fakeLIDStore
	}{
		{name: "missing mapping", store: fakeLIDStore{}},
		{name: "mapping store error", store: fakeLIDStore{err: errors.New("mapping lookup failed")}},
	} {
		t.Run(test.name, func(t *testing.T) {
			client := &whatsmeow.Client{Store: &store.Device{LIDs: test.store}}
			if _, err := groupMessageActionParticipantForAddressingMode(
				context.Background(), client, pn, &types.GroupInfo{AddressingMode: types.AddressingModeLID},
			); err == nil {
				t.Fatalf("unresolvable LID mapping error = nil")
			}
		})
	}
}

func TestPinMessageTargetKeyUsesCurrentIdentityAndBareParticipants(t *testing.T) {
	botPN := types.NewJID("351999000101", types.DefaultUserServer)
	botLID := types.NewJID("10000000000027", types.HiddenUserServer)
	client := &whatsmeow.Client{Store: &store.Device{ID: &botPN, LID: botLID}}

	tests := []struct {
		name            string
		messageID       string
		wantFromMe      bool
		wantParticipant string
	}{
		{
			name:       "own PN overrides stale fromMe false",
			messageID:  "false_group@g.us_message-pn_351999000101@s.whatsapp.net",
			wantFromMe: true,
		},
		{
			name:       "own device LID overrides stale fromMe false",
			messageID:  "false_group@g.us_message-lid_10000000000027:25@lid",
			wantFromMe: true,
		},
		{
			name:            "other device LID overrides stale fromMe true",
			messageID:       "true_group@g.us_message-other_100000000000001:25@lid",
			wantFromMe:      false,
			wantParticipant: "100000000000001@lid",
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			target, err := parseSerializedMessageID(test.messageID)
			if err != nil {
				t.Fatalf("parseSerializedMessageID() error = %v", err)
			}
			key := client.BuildMessageKey(target.chat, target.sender, types.MessageID(target.stanzaID))
			if key.GetFromMe() != test.wantFromMe {
				t.Fatalf("key.FromMe = %t, want %t", key.GetFromMe(), test.wantFromMe)
			}
			if key.GetParticipant() != test.wantParticipant {
				t.Fatalf("key.Participant = %q, want %q", key.GetParticipant(), test.wantParticipant)
			}
		})
	}
}

func TestBuildPinInChatMessageUsesCanonicalTargetKeyAndDuration(t *testing.T) {
	target, err := parseSerializedMessageID(
		"false_120363000000000010@g.us_AC2B0224262DC714EF515FEBBE786FEE_100000000000001@lid",
	)
	if err != nil {
		t.Fatalf("parseSerializedMessageID() error = %v", err)
	}
	timestamp := time.Date(2026, time.July, 31, 11, 31, 3, 378000000, time.UTC)

	client := &whatsmeow.Client{Store: &store.Device{}}
	key := client.BuildMessageKey(target.chat, target.sender, types.MessageID(target.stanzaID))
	message, err := buildPinInChatMessage(
		key,
		waE2E.PinInChatMessage_PIN_FOR_ALL,
		604800,
		timestamp,
	)
	if err != nil {
		t.Fatalf("buildPinInChatMessage() error = %v", err)
	}
	pin := message.GetPinInChatMessage()
	if pin == nil {
		t.Fatalf("PinInChatMessage = nil")
	}
	builtKey := pin.GetKey()
	if builtKey.GetRemoteJID() != "120363000000000010@g.us" ||
		builtKey.GetID() != "AC2B0224262DC714EF515FEBBE786FEE" ||
		builtKey.GetParticipant() != "100000000000001@lid" || builtKey.GetFromMe() {
		t.Fatalf("pin key = %#v", builtKey)
	}
	if pin.GetType() != waE2E.PinInChatMessage_PIN_FOR_ALL {
		t.Fatalf("pin type = %s, want PIN_FOR_ALL", pin.GetType())
	}
	if pin.GetSenderTimestampMS() != timestamp.UnixMilli() {
		t.Fatalf("sender timestamp = %d, want %d", pin.GetSenderTimestampMS(), timestamp.UnixMilli())
	}
	if got := message.GetMessageContextInfo().GetMessageAddOnDurationInSecs(); got != 604800 {
		t.Fatalf("pin duration = %d, want 604800", got)
	}
}

func TestBuildPinInChatMessageBuildsUnpinWithZeroDuration(t *testing.T) {
	botPN := types.NewJID("351999000101", types.DefaultUserServer)
	botLID := types.NewJID("10000000000027", types.HiddenUserServer)
	client := &whatsmeow.Client{Store: &store.Device{ID: &botPN, LID: botLID}}
	target, err := parseSerializedMessageID("false_group@g.us_message-1_10000000000027:25@lid")
	if err != nil {
		t.Fatalf("parseSerializedMessageID() error = %v", err)
	}
	key := client.BuildMessageKey(target.chat, target.sender, types.MessageID(target.stanzaID))

	message, err := buildPinInChatMessage(
		key,
		waE2E.PinInChatMessage_UNPIN_FOR_ALL,
		0,
		time.Unix(1, 0),
	)
	if err != nil {
		t.Fatalf("buildPinInChatMessage() error = %v", err)
	}
	pin := message.GetPinInChatMessage()
	if pin.GetType() != waE2E.PinInChatMessage_UNPIN_FOR_ALL {
		t.Fatalf("pin type = %s, want UNPIN_FOR_ALL", pin.GetType())
	}
	if !pin.GetKey().GetFromMe() {
		t.Fatalf("unpin target key fromMe = false, want true")
	}
	if pin.GetKey().GetParticipant() != "" {
		t.Fatalf("unpin target participant = %q, want omitted for own message", pin.GetKey().GetParticipant())
	}
	if got := message.GetMessageContextInfo().GetMessageAddOnDurationInSecs(); got != 0 {
		t.Fatalf("unpin duration = %d, want 0", got)
	}
}

func TestBuildPinInChatMessageRejectsInvalidDurations(t *testing.T) {
	key := &waCommon.MessageKey{
		RemoteJID:   proto.String("group@g.us"),
		FromMe:      proto.Bool(false),
		ID:          proto.String("message-1"),
		Participant: proto.String("member@lid"),
	}
	for _, duration := range []int{0, 86401, 604799, 2592001} {
		if _, err := buildPinInChatMessage(
			key,
			waE2E.PinInChatMessage_PIN_FOR_ALL,
			duration,
			time.Now(),
		); err == nil {
			t.Fatalf("buildPinInChatMessage(duration=%d) error = nil", duration)
		}
	}
	if _, err := buildPinInChatMessage(
		key,
		waE2E.PinInChatMessage_UNPIN_FOR_ALL,
		86400,
		time.Now(),
	); err == nil {
		t.Fatalf("buildPinInChatMessage(unpin duration=86400) error = nil")
	}
}

func TestMessagePinEndpointsValidateTargetsBeforeClientUse(t *testing.T) {
	server := NewServer(Config{})
	tests := []struct {
		name string
		path string
		body string
	}{
		{
			name: "malformed pin target",
			path: "/v1/messages/pin",
			body: `{"messageId":"not-serialized","durationSeconds":86400}`,
		},
		{
			name: "edit another sender's message",
			path: "/v1/messages/edit",
			body: `{"messageId":"false_group@g.us_message-1_member@lid","text":"Closed"}`,
		},
		{
			name: "empty edit",
			path: "/v1/messages/edit",
			body: `{"messageId":"true_group@g.us_message-1","text":" "}`,
		},
		{
			name: "private all-members edit",
			path: "/v1/messages/edit",
			body: `{"messageId":"true_user@s.whatsapp.net_message-1","text":"Closed","mentionAll":true}`,
		},
		{
			name: "private pin target",
			path: "/v1/messages/pin",
			body: `{"messageId":"false_user@s.whatsapp.net_message-1","durationSeconds":86400}`,
		},
		{
			name: "invalid pin duration",
			path: "/v1/messages/pin",
			body: `{"messageId":"false_group@g.us_message-1_member@lid","durationSeconds":60}`,
		},
		{
			name: "group target without participant",
			path: "/v1/messages/unpin",
			body: `{"messageId":"false_group@g.us_message-1"}`,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodPost, test.path, strings.NewReader(test.body))
			recorder := httptest.NewRecorder()

			server.Handler().ServeHTTP(recorder, request)

			if recorder.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want %d; body = %s", recorder.Code, http.StatusBadRequest, recorder.Body.String())
			}
		})
	}
}

func TestWriteGroupInfoErrorMapsWrappedGroupNotFound(t *testing.T) {
	recorder := httptest.NewRecorder()

	writeGroupInfoError(recorder, errors.Join(errors.New("group lookup failed"), whatsmeow.ErrGroupNotFound))

	if recorder.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusNotFound)
	}
	var response rpc.ErrorResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatalf("json.Unmarshal() error = %v", err)
	}
	if response.Code != "group_not_found" {
		t.Fatalf("response.Code = %q, want group_not_found", response.Code)
	}
}

// 12-04: whatsmeow's send path wraps the group lookup's error ("failed to get group members: %w"); nothing was sent.
func TestWriteSendErrorReportsGoneGroupsAsNotSent(t *testing.T) {
	cases := []struct {
		err    error
		status int
		code   string
	}{
		{fmt.Errorf("failed to get group members: %w", whatsmeow.ErrGroupNotFound), http.StatusNotFound, "group_not_found"},
		{fmt.Errorf("failed to get group members: %w", whatsmeow.ErrNotInGroup), http.StatusForbidden, "group_not_member"},
		{errors.New("failed to send message node: websocket closed"), http.StatusInternalServerError, ""},
	}
	for _, c := range cases {
		recorder := httptest.NewRecorder()
		writeSendError(recorder, c.err)
		if recorder.Code != c.status {
			t.Fatalf("%v: status = %d, want %d", c.err, recorder.Code, c.status)
		}
		var response rpc.ErrorResponse
		if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
			t.Fatalf("json.Unmarshal() error = %v", err)
		}
		if response.Code != c.code || response.Message != c.err.Error() {
			t.Fatalf("%v: response = %+v, want code %q", c.err, response, c.code)
		}
	}
}

func TestWriteGroupInfoErrorKeepsUnknownErrorsInternal(t *testing.T) {
	recorder := httptest.NewRecorder()

	writeGroupInfoError(recorder, errors.New("network failed"))

	if recorder.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusInternalServerError)
	}
	var response rpc.ErrorResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatalf("json.Unmarshal() error = %v", err)
	}
	if response.Code != "" {
		t.Fatalf("response.Code = %q, want empty", response.Code)
	}
}

func TestWriteGroupInfoErrorMapsOnlyTypedMembershipDenial(t *testing.T) {
	for _, test := range []struct {
		err    error
		status int
		code   string
	}{
		{errors.Join(errors.New("group lookup failed"), whatsmeow.ErrNotInGroup), http.StatusForbidden, "group_not_member"},
		{errors.New("forbidden"), http.StatusInternalServerError, ""},
		{whatsmeow.ErrIQForbidden, http.StatusInternalServerError, ""},
	} {
		recorder := httptest.NewRecorder()
		writeGroupInfoError(recorder, test.err)
		var response rpc.ErrorResponse
		if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
			t.Fatal(err)
		}
		if recorder.Code != test.status || response.Code != test.code {
			t.Fatalf("%v: status=%d code=%q", test.err, recorder.Code, response.Code)
		}
	}
}

func TestJIDAliasStringsIncludeNonDeviceForms(t *testing.T) {
	jid, err := types.ParseJID("351999000101:25@s.whatsapp.net")
	if err != nil {
		t.Fatalf("ParseJID() error = %v", err)
	}

	got := jidAliasStrings(jid)
	want := []string{
		"351999000101:25@s.whatsapp.net",
		"351999000101@s.whatsapp.net",
		"351999000101@c.us",
	}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("jidAliasStrings() = %#v, want %#v", got, want)
	}
}

func TestPlatformUserWidUsesLegacyPhoneWidWithoutDevice(t *testing.T) {
	jid, err := types.ParseJID("351999000101:25@s.whatsapp.net")
	if err != nil {
		t.Fatalf("ParseJID() error = %v", err)
	}

	if got := platformUserWid(jid); got != "351999000101@c.us" {
		t.Fatalf("platformUserWid() = %q, want 351999000101@c.us", got)
	}
}

func TestPNLookupJIDAcceptsLegacyPhoneWid(t *testing.T) {
	jid, err := types.ParseJID("351999000101@c.us")
	if err != nil {
		t.Fatalf("ParseJID() error = %v", err)
	}

	if got := pnLookupJID(jid).String(); got != "351999000101@s.whatsapp.net" {
		t.Fatalf("pnLookupJID() = %q, want 351999000101@s.whatsapp.net", got)
	}
}

func TestBuildSaveContactPatchUsesPrimaryAddressBookFlag(t *testing.T) {
	target := types.NewJID("351900000001", types.DefaultUserServer)
	lid := types.NewJID("100000000000021", types.HiddenUserServer)

	patch := buildSaveContactPatch(target, "Ana Rocha (Escalada)", target, lid)

	if patch.Type != appstate.WAPatchCriticalUnblockLow {
		t.Fatalf("patch.Type = %q, want %q", patch.Type, appstate.WAPatchCriticalUnblockLow)
	}
	if len(patch.Mutations) != 1 {
		t.Fatalf("len(patch.Mutations) = %d, want 1", len(patch.Mutations))
	}
	mutation := patch.Mutations[0]
	if strings.Join(mutation.Index, ",") != "contact,351900000001@s.whatsapp.net" {
		t.Fatalf("mutation.Index = %#v, want contact target index", mutation.Index)
	}
	if mutation.Version != 2 {
		t.Fatalf("mutation.Version = %d, want 2", mutation.Version)
	}
	action := mutation.Value.GetContactAction()
	if action.GetFullName() != "Ana Rocha (Escalada)" || action.GetFirstName() != "Ana" {
		t.Fatalf("contact names = %q/%q, want full label and structured first name", action.GetFullName(), action.GetFirstName())
	}
	if !action.GetSaveOnPrimaryAddressbook() {
		t.Fatalf("SaveOnPrimaryAddressbook = false, want true")
	}
	if action.GetPnJID() != "351900000001@s.whatsapp.net" {
		t.Fatalf("PnJID = %q, want phone JID", action.GetPnJID())
	}
	if action.GetLidJID() != "100000000000021@lid" {
		t.Fatalf("LidJID = %q, want LID", action.GetLidJID())
	}
}

func TestIsAddressBookContactRequiresSavedName(t *testing.T) {
	tests := []struct {
		name    string
		contact types.ContactInfo
		want    bool
	}{
		{
			name:    "full name",
			contact: types.ContactInfo{Found: true, FullName: "Ana Rocha"},
			want:    true,
		},
		{
			name:    "first name",
			contact: types.ContactInfo{Found: true, FirstName: "Ana"},
			want:    true,
		},
		{
			name:    "push name only",
			contact: types.ContactInfo{Found: true, PushName: "Ana"},
			want:    false,
		},
		{
			name:    "business name only",
			contact: types.ContactInfo{Found: true, BusinessName: "Ana Studio"},
			want:    false,
		},
		{
			name:    "redacted phone only",
			contact: types.ContactInfo{Found: true, RedactedPhone: "+351....001"},
			want:    false,
		},
		{
			name:    "blank saved name",
			contact: types.ContactInfo{Found: true, FullName: " ", FirstName: "\t"},
			want:    false,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := isAddressBookContact(test.contact); got != test.want {
				t.Fatalf("isAddressBookContact() = %t, want %t", got, test.want)
			}
		})
	}
}

func TestIsKnownContactAcceptsOnlyVerifiedPNLIDAddressBookAliases(t *testing.T) {
	pn := types.NewJID("351900000001", types.DefaultUserServer)
	lid := types.NewJID("100000000000021", types.HiddenUserServer)
	addressBookContact := types.ContactInfo{Found: true, FullName: "Ana Rocha"}

	for _, test := range []struct {
		name       string
		requested  types.JID
		contacts   fakeContactStore
		lidStore   fakeLIDStore
		wantKnown  bool
		wantStatus int
	}{
		{
			name:      "PN address book contact for LID request",
			requested: lid,
			contacts:  fakeContactStore{pn: addressBookContact},
			lidStore: fakeLIDStore{
				pnByLID: map[types.JID]types.JID{lid: pn},
			},
			wantKnown:  true,
			wantStatus: http.StatusOK,
		},
		{
			name:      "LID address book contact for PN request",
			requested: pn,
			contacts:  fakeContactStore{lid: addressBookContact},
			lidStore: fakeLIDStore{
				lidByPN: map[types.JID]types.JID{pn: lid},
			},
			wantKnown:  true,
			wantStatus: http.StatusOK,
		},
		{
			name:       "unmapped PN contact for LID request",
			requested:  lid,
			contacts:   fakeContactStore{pn: addressBookContact},
			lidStore:   fakeLIDStore{},
			wantKnown:  false,
			wantStatus: http.StatusOK,
		},
		{
			name:      "different mapped PN contact for LID request",
			requested: lid,
			contacts:  fakeContactStore{pn: addressBookContact},
			lidStore: fakeLIDStore{
				pnByLID: map[types.JID]types.JID{
					lid: types.NewJID("351900000002", types.DefaultUserServer),
				},
			},
			wantKnown:  false,
			wantStatus: http.StatusOK,
		},
		{
			name:       "mapping lookup error",
			requested:  lid,
			contacts:   fakeContactStore{pn: addressBookContact},
			lidStore:   fakeLIDStore{err: errors.New("mapping lookup failed")},
			wantKnown:  false,
			wantStatus: http.StatusInternalServerError,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			server := NewServer(Config{})
			server.client = &whatsmeow.Client{Store: &store.Device{
				Contacts: test.contacts,
				LIDs:     test.lidStore,
			}}
			request := httptest.NewRequest(
				http.MethodGet,
				"/v1/is-known-contact?wid="+test.requested.String(),
				nil,
			)
			recorder := httptest.NewRecorder()

			server.Handler().ServeHTTP(recorder, request)

			if recorder.Code != test.wantStatus {
				t.Fatalf("status = %d, want %d; body = %s", recorder.Code, test.wantStatus, recorder.Body.String())
			}
			if test.wantStatus != http.StatusOK {
				if strings.Contains(recorder.Body.String(), `"known":true`) {
					t.Fatalf("failed alias lookup returned known=true: %s", recorder.Body.String())
				}
				return
			}
			var response struct {
				Known bool `json:"known"`
			}
			if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
				t.Fatalf("json.Unmarshal() error = %v", err)
			}
			if response.Known != test.wantKnown {
				t.Fatalf("known = %t, want %t", response.Known, test.wantKnown)
			}
		})
	}
}

func TestGroupParticipantDisplayNameUsesContactAlias(t *testing.T) {
	pn := types.NewJID("351900000001", types.DefaultUserServer)
	lid := types.NewJID("100000000000021", types.HiddenUserServer)
	client := &whatsmeow.Client{Store: &store.Device{
		Contacts: fakeContactStore{
			pn: types.ContactInfo{Found: true, PushName: "Ana Rocha"},
		},
		LIDs: fakeLIDStore{
			pnByLID: map[types.JID]types.JID{lid: pn},
		},
	}}
	participant := types.GroupParticipant{JID: lid}

	if got := groupParticipantDisplayName(context.Background(), client, participant); got != "Ana Rocha" {
		t.Fatalf("groupParticipantDisplayName() = %q, want Ana Rocha", got)
	}
}

func TestContactProfileNamesReadsOnlyPushNameAndUsernameAcrossAliases(t *testing.T) {
	pn := types.NewJID("351900000001", types.DefaultUserServer)
	lid := types.NewJID("100000000000021", types.HiddenUserServer)
	client := &whatsmeow.Client{Store: &store.Device{
		Contacts: fakeContactStore{
			pn:  types.ContactInfo{Found: true, PushName: "Ana Rocha", FullName: "Saved Address Book Name"},
			lid: types.ContactInfo{Found: true, Username: "ana", BusinessName: "Business Name"},
		},
		LIDs: fakeLIDStore{
			pnByLID: map[types.JID]types.JID{lid: pn},
			lidByPN: map[types.JID]types.JID{pn: lid},
		},
	}}

	pushName, username := contactProfileNames(context.Background(), client, lid)

	if pushName != "Ana Rocha" || username != "ana" {
		t.Fatalf("contactProfileNames() = %q/%q, want Ana Rocha/ana", pushName, username)
	}
}

func TestHealthRecordsWhatsAppConnectionAndCallbackTimes(t *testing.T) {
	server := NewServer(Config{})
	server.handleWhatsmeowEvent(&events.Connected{})
	connected := server.health(context.Background())
	if connected.LastConnectedAt == "" || connected.LastCallbackAt == "" {
		t.Fatalf("missing connection or callback evidence: %+v", connected)
	}
	server.handleWhatsmeowEvent(&events.Disconnected{})
	disconnected := server.health(context.Background())
	if disconnected.LastConnectedAt != connected.LastConnectedAt || disconnected.LastCallbackAt == "" {
		t.Fatalf("lost connection or callback evidence: %+v", disconnected)
	}
}

func TestHealthDisplayNameFallbackDoesNotHoldServerMutex(t *testing.T) {
	botPN := types.NewJID("351999000101", types.DefaultUserServer)
	contacts := &blockingContactStore{
		fakeContactStore: fakeContactStore{
			botPN: types.ContactInfo{Found: true, PushName: "Runtime Bot"},
		},
		started: make(chan struct{}, 1),
		release: make(chan struct{}),
	}
	server := NewServer(Config{})
	server.client = &whatsmeow.Client{Store: &store.Device{
		ID:       &botPN,
		Contacts: contacts,
	}}

	healthDone := make(chan rpc.HealthResponse, 1)
	go func() {
		healthDone <- server.health(context.Background())
	}()
	select {
	case <-contacts.started:
	case <-time.After(time.Second):
		t.Fatal("health did not enter the contact-store fallback")
	}

	mutexAcquired := make(chan struct{})
	go func() {
		server.mu.Lock()
		server.started = true
		server.mu.Unlock()
		close(mutexAcquired)
	}()
	select {
	case <-mutexAcquired:
	case <-time.After(100 * time.Millisecond):
		close(contacts.release)
		t.Fatal("health held the server mutex while the contact store was blocked")
	}

	close(contacts.release)
	select {
	case response := <-healthDone:
		if response.DisplayName != "Runtime Bot" {
			t.Fatalf("DisplayName = %q, want Runtime Bot", response.DisplayName)
		}
	case <-time.After(time.Second):
		t.Fatal("health did not finish after the contact store was released")
	}
}

func TestIsSaveableContactJIDRejectsGroupJIDs(t *testing.T) {
	groupJID, err := types.ParseJID("120363000000000000@g.us")
	if err != nil {
		t.Fatalf("ParseJID() error = %v", err)
	}
	userJID, err := types.ParseJID("351900000001@c.us")
	if err != nil {
		t.Fatalf("ParseJID() error = %v", err)
	}

	if isSaveableContactJID(groupJID) {
		t.Fatalf("isSaveableContactJID(group) = true, want false")
	}
	if !isSaveableContactJID(userJID) {
		t.Fatalf("isSaveableContactJID(user) = false, want true")
	}
}

type fakeContactStore map[types.JID]types.ContactInfo

type blockingContactStore struct {
	fakeContactStore
	started chan struct{}
	release chan struct{}
}

func (f *blockingContactStore) GetContact(ctx context.Context, user types.JID) (types.ContactInfo, error) {
	select {
	case f.started <- struct{}{}:
	default:
	}
	select {
	case <-f.release:
		return f.fakeContactStore[user], nil
	case <-ctx.Done():
		return types.ContactInfo{}, ctx.Err()
	}
}

func (f fakeContactStore) PutPushName(context.Context, types.JID, string) (bool, string, error) {
	return false, "", nil
}

func (f fakeContactStore) PutUsername(context.Context, types.JID, string) (bool, string, error) {
	return false, "", nil
}

func (f fakeContactStore) PutBusinessName(context.Context, types.JID, string) (bool, string, error) {
	return false, "", nil
}

func (f fakeContactStore) PutContactName(context.Context, types.JID, string, string) error {
	return nil
}

func (f fakeContactStore) PutAllContactNames(context.Context, []store.ContactEntry) error {
	return nil
}

func (f fakeContactStore) PutManyRedactedPhones(context.Context, []store.RedactedPhoneEntry) error {
	return nil
}

func (f fakeContactStore) GetContact(_ context.Context, user types.JID) (types.ContactInfo, error) {
	return f[user], nil
}

func (f fakeContactStore) GetAllContacts(context.Context) (map[types.JID]types.ContactInfo, error) {
	return f, nil
}

type fakeLIDStore struct {
	pnByLID  map[types.JID]types.JID
	lidByPN  map[types.JID]types.JID
	mappings []store.LIDMapping
	err      error
}

func (f fakeLIDStore) PutManyLIDMappings(_ context.Context, mappings []store.LIDMapping) error {
	f.mappings = mappings
	return nil
}

func (f fakeLIDStore) PutLIDMapping(context.Context, types.JID, types.JID) error {
	return nil
}

func (f fakeLIDStore) GetPNForLID(_ context.Context, lid types.JID) (types.JID, error) {
	return f.pnByLID[lid], f.err
}

func (f fakeLIDStore) GetLIDForPN(_ context.Context, pn types.JID) (types.JID, error) {
	return f.lidByPN[pn], f.err
}

func (f fakeLIDStore) GetManyLIDsForPNs(_ context.Context, pns []types.JID) (map[types.JID]types.JID, error) {
	result := map[types.JID]types.JID{}
	for _, pn := range pns {
		if lid, ok := f.lidByPN[pn]; ok {
			result[pn] = lid
		}
	}
	return result, nil
}

func TestGroupParticipantMatchesBotAliasWithBareLID(t *testing.T) {
	botPN, err := types.ParseJID("351999000101:25@s.whatsapp.net")
	if err != nil {
		t.Fatalf("ParseJID(botPN) error = %v", err)
	}
	botLID, err := types.ParseJID("100000000000021:25@lid")
	if err != nil {
		t.Fatalf("ParseJID(botLID) error = %v", err)
	}
	participantLID, err := types.ParseJID("100000000000021@lid")
	if err != nil {
		t.Fatalf("ParseJID(participantLID) error = %v", err)
	}

	participant := &types.GroupParticipant{JID: participantLID}
	aliases := []types.JID{}
	aliases = appendUniqueJIDAliases(aliases, botPN)
	aliases = appendUniqueJIDAliases(aliases, botLID)

	if !groupParticipantMatchesAnyBotAlias(participant, aliases) {
		t.Fatalf("groupParticipantMatchesAnyBotAlias() = false, want true")
	}
}

func TestIdempotentSendRequestExtraIsStableAndChatScoped(t *testing.T) {
	firstChat, err := parseJID("120363000000111@g.us")
	if err != nil {
		t.Fatalf("parse first chat: %v", err)
	}
	secondChat, err := parseJID("120363000000222@g.us")
	if err != nil {
		t.Fatalf("parse second chat: %v", err)
	}

	first, err := idempotentSendRequestExtra(firstChat, "announcement:42:file:1")
	if err != nil {
		t.Fatalf("first idempotent send extra: %v", err)
	}
	repeated, err := idempotentSendRequestExtra(firstChat, " announcement:42:file:1 ")
	if err != nil {
		t.Fatalf("repeated idempotent send extra: %v", err)
	}
	otherChat, err := idempotentSendRequestExtra(secondChat, "announcement:42:file:1")
	if err != nil {
		t.Fatalf("other-chat idempotent send extra: %v", err)
	}

	if first.ID == "" || first.ID != repeated.ID {
		t.Fatalf("stable message ID mismatch: first=%q repeated=%q", first.ID, repeated.ID)
	}
	if first.ID == otherChat.ID {
		t.Fatalf("message ID must be chat-scoped: %q", first.ID)
	}
	if !strings.HasPrefix(string(first.ID), "3EB0") || len(first.ID) != 22 {
		t.Fatalf("message ID has invalid web format: %q", first.ID)
	}

	withoutKey, err := idempotentSendRequestExtra(firstChat, " ")
	if err != nil {
		t.Fatalf("empty key: %v", err)
	}
	if withoutKey.ID != "" {
		t.Fatalf("empty key unexpectedly forced message ID %q", withoutKey.ID)
	}
	if _, err := idempotentSendRequestExtra(firstChat, strings.Repeat("x", 513)); err == nil {
		t.Fatal("oversized idempotency key unexpectedly accepted")
	}

	firstSecret, err := idempotentPollMessageSecret(firstChat, "announcement:42:file:1")
	if err != nil {
		t.Fatalf("first poll secret: %v", err)
	}
	repeatedSecret, err := idempotentPollMessageSecret(firstChat, " announcement:42:file:1 ")
	if err != nil {
		t.Fatalf("repeated poll secret: %v", err)
	}
	otherChatSecret, err := idempotentPollMessageSecret(secondChat, "announcement:42:file:1")
	if err != nil {
		t.Fatalf("other-chat poll secret: %v", err)
	}
	if len(firstSecret) != 32 || !reflect.DeepEqual(firstSecret, repeatedSecret) {
		t.Fatalf("poll secret must be stable and 32 bytes: first=%x repeated=%x", firstSecret, repeatedSecret)
	}
	if reflect.DeepEqual(firstSecret, otherChatSecret) {
		t.Fatal("poll secret must be chat-scoped")
	}
}

func TestQuotedMessageIDRecognizesBareLIDBotAlias(t *testing.T) {
	contextInfo := &waE2E.ContextInfo{
		StanzaID:    proto.String("message-1"),
		RemoteJID:   proto.String("120363425587996803@g.us"),
		Participant: proto.String("100000000000021@lid"),
	}
	currentBotWids := []string{
		"351999000101:25@s.whatsapp.net",
		"351999000101@s.whatsapp.net",
		"100000000000021:25@lid",
		"100000000000021@lid",
	}

	got := quotedMessageID(contextInfo, "120363425587996803@g.us", currentBotWids)
	want := "true_120363425587996803@g.us_message-1_100000000000021@lid"
	if got != want {
		t.Fatalf("quotedMessageID() = %q, want %q", got, want)
	}
}

func TestHistorySyncSeedMessageInfoExtractsSerializedMessageID(t *testing.T) {
	got, ok, err := historySyncSeedMessageInfo("10000000000025@lid", &rpc.ChatHistorySyncMessage{
		ChatID:    "10000000000025@lid",
		MessageID: "false_10000000000025@lid_stanza-1",
		FromMe:    false,
		Timestamp: "2026-06-10T09:00:00.000Z",
	})
	if err != nil {
		t.Fatalf("historySyncSeedMessageInfo() error = %v", err)
	}
	if !ok {
		t.Fatalf("historySyncSeedMessageInfo() ok = false, want true")
	}
	if got.Chat.String() != "10000000000025@lid" {
		t.Fatalf("Chat = %q, want 10000000000025@lid", got.Chat.String())
	}
	if got.ID != "stanza-1" {
		t.Fatalf("ID = %q, want stanza-1", got.ID)
	}
	if got.IsFromMe {
		t.Fatalf("IsFromMe = true, want false")
	}
	if got.Sender.String() != "10000000000025@lid" {
		t.Fatalf("Sender = %q, want 10000000000025@lid", got.Sender.String())
	}
	if got.Timestamp.Format(time.RFC3339Nano) != "2026-06-10T09:00:00Z" {
		t.Fatalf("Timestamp = %q, want 2026-06-10T09:00:00Z", got.Timestamp.Format(time.RFC3339Nano))
	}
}

func TestNormalizeMessageRecoversBotInvokeTextAndMention(t *testing.T) {
	inner := &waE2E.Message{
		ExtendedTextMessage: &waE2E.ExtendedTextMessage{
			Text: proto.String("tudo ok?"),
			ContextInfo: &waE2E.ContextInfo{
				MentionedJID: []string{"100000000000021@lid"},
			},
		},
	}
	event := &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{
				Chat:    types.NewJID("120363425587996803", types.GroupServer),
				Sender:  types.NewJID("100000000000001", types.HiddenUserServer),
				IsGroup: true,
			},
			ID:        "message-1",
			Timestamp: time.Date(2026, 7, 16, 10, 11, 39, 0, time.UTC),
			Type:      "chat",
		},
		Message:     &waE2E.Message{},
		RawMessage:  &waE2E.Message{BotInvokeMessage: &waE2E.FutureProofMessage{Message: inner}},
		IsBotInvoke: true,
	}

	got := normalizeMessage(event, false, "351999000101@s.whatsapp.net", []string{
		"351999000101@s.whatsapp.net",
		"100000000000021@lid",
	})

	if got.Body != "tudo ok?" {
		t.Fatalf("Body = %q, want tudo ok?", got.Body)
	}
	if got.Type != "chat" {
		t.Fatalf("Type = %q, want chat", got.Type)
	}
	mentionWIDs := make([]string, 0, len(got.Mentions))
	for _, mention := range got.Mentions {
		mentionWIDs = append(mentionWIDs, mention.WID)
	}
	if strings.Join(mentionWIDs, ",") != "100000000000021@lid,351999000101@s.whatsapp.net" {
		t.Fatalf("Mentions = %#v", got.Mentions)
	}
}

func TestNormalizeMessageTreatsStickersAsDownloadableMedia(t *testing.T) {
	event := &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{
				Chat:    types.NewJID("120363425587996803", types.GroupServer),
				Sender:  types.NewJID("100000000000001", types.HiddenUserServer),
				IsGroup: true,
			},
			ID:        "sticker-1",
			Timestamp: time.Date(2026, 7, 16, 10, 11, 39, 0, time.UTC),
		},
		Message: &waE2E.Message{
			StickerMessage: &waE2E.StickerMessage{
				Mimetype:   proto.String("image/webp"),
				FileLength: proto.Uint64(512),
				Width:      proto.Uint32(128),
				Height:     proto.Uint32(128),
			},
		},
	}

	got := normalizeMessage(event, true, "351999000101@s.whatsapp.net", nil)

	if got.Type != "sticker" || !got.HasMedia || got.Media == nil {
		t.Fatalf("normalized sticker = %#v", got)
	}
	if got.Media.MimeType != "image/webp" || got.Media.SizeBytes != 512 {
		t.Fatalf("sticker media = %#v", got.Media)
	}
}

func TestDownloadableMessageFindsWrappedDocument(t *testing.T) {
	document := &waE2E.DocumentMessage{
		FileName:   proto.String("original.mp4"),
		Mimetype:   proto.String("video/mp4"),
		DirectPath: proto.String("/media/path"),
	}
	message := &waE2E.Message{
		DocumentWithCaptionMessage: &waE2E.FutureProofMessage{
			Message: &waE2E.Message{DocumentMessage: document},
		},
	}

	if got := downloadableMessage(message); got != document {
		t.Fatalf("downloadableMessage() = %T, want wrapped document", got)
	}
}

func TestNormalizeMessageTreatsAlbumWrappersAsAlbumWithoutDownloadableMedia(t *testing.T) {
	event := &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{
				Chat:    types.NewJID("120363425587996803", types.GroupServer),
				Sender:  types.NewJID("100000000000001", types.HiddenUserServer),
				IsGroup: true,
			},
			ID:        "album-1",
			Timestamp: time.Date(2026, 7, 16, 10, 11, 39, 0, time.UTC),
			Type:      "media",
		},
		Message: &waE2E.Message{
			AlbumMessage: &waE2E.AlbumMessage{
				ExpectedImageCount: proto.Uint32(3),
				ExpectedVideoCount: proto.Uint32(1),
			},
		},
	}

	got := normalizeMessage(event, true, "351999000101@s.whatsapp.net", nil)

	if got.Type != "album" {
		t.Fatalf("Type = %q, want album; normalized = %#v", got.Type, got)
	}
	if got.HasMedia || got.Media != nil {
		t.Fatalf("album wrapper media = %#v, hasMedia = %t; want no downloadable media", got.Media, got.HasMedia)
	}
	if got.Context != "group" {
		t.Fatalf("Context = %q, want group", got.Context)
	}
}

func TestNormalizeMessageProjectsProtocolEditsAsTheirOriginalMessage(t *testing.T) {
	event := &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{
				Chat:     types.NewJID("alice", types.DefaultUserServer),
				Sender:   types.NewJID("351999000101", types.DefaultUserServer),
				IsFromMe: true,
			},
			ID:        "protocol-edit-1",
			Timestamp: time.Date(2026, 7, 16, 10, 11, 39, 0, time.UTC),
		},
		Message: &waE2E.Message{
			ProtocolMessage: &waE2E.ProtocolMessage{
				Type: waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
				Key: &waCommon.MessageKey{
					RemoteJID: proto.String("alice@s.whatsapp.net"),
					FromMe:    proto.Bool(true),
					ID:        proto.String("original-1"),
				},
				EditedMessage: &waE2E.Message{
					Conversation: proto.String("corrected text"),
				},
			},
		},
	}

	got := normalizeMessage(event, true, "351999000101@s.whatsapp.net", nil)

	if got.Type != "chat" || got.Body != "corrected text" {
		t.Fatalf("normalized edit = %#v", got)
	}
	if got.ID != "true_alice@s.whatsapp.net_original-1" {
		t.Fatalf("ID = %q", got.ID)
	}
	if got.Payload != nil {
		t.Fatalf("Payload = %#v, want no generic edit payload", got.Payload)
	}
}

func TestNormalizedMessagePayloadProjectsSafeCanonicalObjects(t *testing.T) {
	endsAt := time.Date(2026, 8, 2, 18, 0, 0, 0, time.UTC).Unix()
	poll := normalizedMessagePayloadForMessage(&waE2E.Message{PollCreationMessage: &waE2E.PollCreationMessage{
		EncKey:                 []byte("secret-poll-key"),
		Name:                   proto.String("Dinner?"),
		Options:                []*waE2E.PollCreationMessage_Option{{OptionName: proto.String("1) Yes")}, {OptionName: proto.String("2) No")}},
		SelectableOptionsCount: proto.Uint32(1),
		EndTime:                proto.Int64(endsAt),
		PollType:               waE2E.PollType_QUIZ.Enum(),
		AllowAddOption:         proto.Bool(true),
		HideParticipantName:    proto.Bool(true),
	}})
	if poll == nil || poll.Version != 1 || poll.Kind != "poll" || poll.Poll == nil {
		t.Fatalf("poll payload = %#v", poll)
	}
	if poll.Poll.Question != "Dinner?" || len(poll.Poll.Options) != 2 || poll.Poll.Options[1].Ordinal != 2 || len(poll.Poll.Options[0].ID) != 64 {
		t.Fatalf("poll projection = %#v", poll.Poll)
	}
	if poll.Poll.EndsAt != "2026-08-02T18:00:00Z" || poll.Poll.PollType != "quiz" || !poll.Poll.AllowAddOption || !poll.Poll.HideParticipantName {
		t.Fatalf("poll metadata = %#v", poll.Poll)
	}
	assertCanonicalPayloadExcludes(t, poll, "secret-poll-key", "encKey")

	startsAt := time.Date(2026, 8, 3, 9, 30, 0, 0, time.UTC).Unix()
	event := normalizedMessagePayloadForMessage(&waE2E.Message{EventMessage: &waE2E.EventMessage{
		Name:               proto.String("Morning walk"),
		Description:        proto.String("Meet by the river"),
		StartTime:          proto.Int64(startsAt),
		Location:           &waE2E.LocationMessage{Name: proto.String("Riverside"), DegreesLatitude: proto.Float64(38.7223), DegreesLongitude: proto.Float64(-9.1393), JPEGThumbnail: []byte("secret-thumbnail")},
		JoinLink:           proto.String("https://example.test/join"),
		IsCanceled:         proto.Bool(true),
		ExtraGuestsAllowed: proto.Bool(true),
		ReminderOffsetSec:  proto.Int64(900),
	}})
	if event == nil || event.Event == nil || event.Event.Title != "Morning walk" || event.Event.StartsAt != "2026-08-03T09:30:00Z" {
		t.Fatalf("event payload = %#v", event)
	}
	if event.Event.Location == nil || event.Event.Location.Name != "Riverside" || event.Event.ReminderOffsetSeconds == nil || *event.Event.ReminderOffsetSeconds != 900 {
		t.Fatalf("event metadata = %#v", event.Event)
	}
	assertCanonicalPayloadExcludes(t, event, "secret-thumbnail", "JPEGThumbnail")

	live := normalizedMessagePayloadForMessage(&waE2E.Message{LiveLocationMessage: &waE2E.LiveLocationMessage{
		DegreesLatitude:                   proto.Float64(38.71),
		DegreesLongitude:                  proto.Float64(-9.14),
		AccuracyInMeters:                  proto.Uint32(4),
		SpeedInMps:                        proto.Float32(1.5),
		DegreesClockwiseFromMagneticNorth: proto.Uint32(180),
		Caption:                           proto.String("On my way"),
		SequenceNumber:                    proto.Int64(7),
		JPEGThumbnail:                     []byte("private-preview"),
	}})
	if live == nil || live.Location == nil || !live.Location.Live || live.Location.SequenceNumber == nil || *live.Location.SequenceNumber != 7 {
		t.Fatalf("live location payload = %#v", live)
	}
	assertCanonicalPayloadExcludes(t, live, "private-preview", "JPEGThumbnail")

	vcard := "BEGIN:VCARD\nFN:Alice Example\nTEL;TYPE=CELL:+351900000001\nTEL:+351900000002\nEND:VCARD"
	contacts := normalizedMessagePayloadForMessage(&waE2E.Message{ContactMessage: &waE2E.ContactMessage{
		DisplayName:   proto.String("Alice Example"),
		Vcard:         proto.String(vcard),
		IsSelfContact: proto.Bool(true),
	}})
	if contacts == nil || len(contacts.Contacts) != 1 || len(contacts.Contacts[0].Phones) != 2 || !contacts.Contacts[0].SelfContact || contacts.Contacts[0].VCard != vcard {
		t.Fatalf("contacts payload = %#v", contacts)
	}
	if body := messageBody(&waE2E.Message{ContactMessage: &waE2E.ContactMessage{Vcard: proto.String(vcard)}}); body != "" {
		t.Fatalf("nameless contact body exposed vCard: %q", body)
	}

	response := normalizedMessagePayloadForMessage(&waE2E.Message{TemplateButtonReplyMessage: &waE2E.TemplateButtonReplyMessage{
		SelectedID:          proto.String("confirm"),
		SelectedDisplayText: proto.String("Confirm"),
		SelectedIndex:       proto.Uint32(2),
	}})
	if response == nil || response.Response == nil || response.Response.ControlType != "template" || response.Response.SelectedID != "confirm" || response.Response.SelectedIndex == nil || *response.Response.SelectedIndex != 2 {
		t.Fatalf("interactive response payload = %#v", response)
	}

	assertCanonicalPayloadFixtures(t, []*rpc.NormalizedMessagePayload{poll, event, live, contacts, response})
}

func assertCanonicalPayloadExcludes(t *testing.T, payload *rpc.NormalizedMessagePayload, excluded ...string) {
	t.Helper()
	encoded, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("json.Marshal() error = %v", err)
	}
	for _, value := range excluded {
		if strings.Contains(string(encoded), value) {
			t.Fatalf("canonical payload %s contains excluded value %q", encoded, value)
		}
	}
}

func assertCanonicalPayloadFixtures(t *testing.T, payloads []*rpc.NormalizedMessagePayload) {
	t.Helper()
	expectedJSON, err := os.ReadFile("../../../../../../tests/fixtures/normalized-message-payloads.json")
	if err != nil {
		t.Fatalf("read shared canonical payload fixtures: %v", err)
	}
	actualJSON, err := json.Marshal(payloads)
	if err != nil {
		t.Fatalf("marshal projected canonical payloads: %v", err)
	}
	var expected, actual any
	if err := json.Unmarshal(expectedJSON, &expected); err != nil {
		t.Fatalf("decode expected canonical payload fixtures: %v", err)
	}
	if err := json.Unmarshal(actualJSON, &actual); err != nil {
		t.Fatalf("decode projected canonical payloads: %v", err)
	}
	if !reflect.DeepEqual(actual, expected) {
		t.Fatalf("projected canonical payloads = %s, want fixture %s", actualJSON, expectedJSON)
	}
}

func TestBuildEventResponseStateUpdateProjectsSafeSemanticFields(t *testing.T) {
	event := &events.Message{Info: types.MessageInfo{
		MessageSource: types.MessageSource{
			Chat:    types.NewJID("120363000000000016", types.GroupServer),
			Sender:  types.NewJID("100000000000001", types.HiddenUserServer),
			IsGroup: true,
		},
		ID:        "event-response-1",
		Timestamp: time.Date(2026, 8, 4, 10, 0, 0, 0, time.UTC),
	}}
	responseTimestamp := time.Date(2026, 8, 4, 10, 5, 0, 0, time.UTC)
	update, err := buildEventResponseStateUpdate(
		event,
		"true_120363000000000016@g.us_event-1_351999000101@c.us",
		&waE2E.EventResponseMessage{
			Response:        waE2E.EventResponseMessage_MAYBE.Enum(),
			TimestampMS:     proto.Int64(responseTimestamp.UnixMilli()),
			ExtraGuestCount: proto.Int32(2),
		},
		"351999000101@c.us",
	)
	if err != nil {
		t.Fatalf("buildEventResponseStateUpdate() error = %v", err)
	}
	if update.SourceWaMsgID != "false_120363000000000016@g.us_event-response-1_100000000000001@lid" ||
		update.ActorWid != "100000000000001@lid" || update.OccurredAt != responseTimestamp.Format(time.RFC3339Nano) {
		t.Fatalf("event response identity = %#v", update)
	}
	if update.Payload.Kind != "event_response" || update.Payload.Response != "maybe" || update.Payload.GuestCount == nil || *update.Payload.GuestCount != 2 {
		t.Fatalf("event response payload = %#v", update.Payload)
	}
	encoded, err := json.Marshal(update)
	if err != nil {
		t.Fatalf("json.Marshal() error = %v", err)
	}
	for _, unsafe := range []string{"encPayload", "encIV", "messageSecret", "protobuf"} {
		if strings.Contains(string(encoded), unsafe) {
			t.Fatalf("object state update contains unsafe field %q: %s", unsafe, encoded)
		}
	}
}

func TestLiveLocationStateUpdateEmitsInsteadOfNormalMessage(t *testing.T) {
	server := NewServer(Config{})
	server.polls = newMemoryPollRegistry()
	server.pollAccountID = "351999000101@c.us"
	subscriberID, eventChannel := server.broker.Subscribe()
	defer server.broker.Unsubscribe(subscriberID)
	event := &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{
				Chat:    types.NewJID("120363000000000016", types.GroupServer),
				Sender:  types.NewJID("100000000000001", types.HiddenUserServer),
				IsGroup: true,
			},
			ID:        "live-update-1",
			Timestamp: time.Date(2026, 8, 4, 11, 0, 0, 0, time.UTC),
		},
		Message: &waE2E.Message{LiveLocationMessage: &waE2E.LiveLocationMessage{
			DegreesLatitude:  proto.Float64(38.7223),
			DegreesLongitude: proto.Float64(-9.1393),
			SequenceNumber:   proto.Int64(4),
			JPEGThumbnail:    []byte("private-thumbnail"),
			ContextInfo: &waE2E.ContextInfo{
				StanzaID:    proto.String("live-origin-1"),
				RemoteJID:   proto.String("120363000000000016@g.us"),
				Participant: proto.String("100000000000001@lid"),
			},
		}},
	}

	server.handleWhatsmeowEvent(event)
	got := receiveBrokerEvent(t, eventChannel)
	if got.Type != "object_state_update" || got.ObjectStateUpdate == nil || got.NormalizedMessage != nil {
		t.Fatalf("broker event = %#v", got)
	}
	update := got.ObjectStateUpdate
	if update.SourceWaMsgID != "false_120363000000000016@g.us_live-update-1_100000000000001@lid" ||
		update.TargetWaMsgID != "false_120363000000000016@g.us_live-origin-1_100000000000001@lid" {
		t.Fatalf("live location ids = %#v", update)
	}
	if update.Payload.Location == nil || update.Payload.Location.Latitude != 38.7223 || update.Payload.Location.SequenceNumber == nil || *update.Payload.Location.SequenceNumber != 4 {
		t.Fatalf("live location payload = %#v", update.Payload)
	}
	encoded, err := json.Marshal(update)
	if err != nil {
		t.Fatalf("json.Marshal() error = %v", err)
	}
	if strings.Contains(string(encoded), "private-thumbnail") || strings.Contains(string(encoded), "JPEGThumbnail") {
		t.Fatalf("live location state leaks thumbnail: %s", encoded)
	}
	assertNoBrokerEvent(t, eventChannel)
}

func TestObjectStateUpdateRetriesAfterBrokerBackpressure(t *testing.T) {
	server := NewServer(Config{})
	server.polls = newMemoryPollRegistry()
	server.pollAccountID = "351999000101@c.us"
	event := &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{
				Chat:    types.NewJID("120363000000000016", types.GroupServer),
				Sender:  types.NewJID("100000000000001", types.HiddenUserServer),
				IsGroup: true,
			},
			ID:        "live-update-backpressure",
			Timestamp: time.Date(2026, 8, 4, 11, 0, 0, 0, time.UTC),
		},
		Message: &waE2E.Message{LiveLocationMessage: &waE2E.LiveLocationMessage{
			DegreesLatitude:  proto.Float64(38.7223),
			DegreesLongitude: proto.Float64(-9.1393),
			SequenceNumber:   proto.Int64(2),
			ContextInfo: &waE2E.ContextInfo{
				StanzaID:    proto.String("live-origin-1"),
				RemoteJID:   proto.String("120363000000000016@g.us"),
				Participant: proto.String("100000000000001@lid"),
			},
		}},
	}
	server.broker.backlog = make([]rpc.Event, brokerBacklogCapacity)
	server.handleWhatsmeowEvent(event)
	if len(server.broker.backlog) != brokerBacklogCapacity {
		t.Fatalf("backlog length = %d, want full backlog without lossy append", len(server.broker.backlog))
	}

	server.broker.backlog = nil
	subscriberID, eventChannel := server.broker.Subscribe()
	defer server.broker.Unsubscribe(subscriberID)
	server.handleWhatsmeowEvent(event)
	got := receiveBrokerEvent(t, eventChannel)
	if got.Type != "object_state_update" || got.ObjectStateUpdate == nil || got.ObjectStateUpdate.SourceWaMsgID == "" {
		t.Fatalf("retried object state event = %#v", got)
	}

	server.handleWhatsmeowEvent(event)
	assertNoBrokerEvent(t, eventChannel)
}

func TestInitialLiveLocationWithoutTargetRemainsANormalMessage(t *testing.T) {
	server := NewServer(Config{})
	event := &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{
				Chat:   types.NewJID("100000000000001", types.HiddenUserServer),
				Sender: types.NewJID("100000000000001", types.HiddenUserServer),
			},
			ID:        "live-origin-1",
			Timestamp: time.Date(2026, 8, 4, 11, 0, 0, 0, time.UTC),
		},
		Message: &waE2E.Message{LiveLocationMessage: &waE2E.LiveLocationMessage{
			DegreesLatitude:  proto.Float64(38.7223),
			DegreesLongitude: proto.Float64(-9.1393),
		}},
	}

	update, detected, err := server.normalizeObjectStateUpdate(event)
	if err != nil || detected || update != nil {
		t.Fatalf("normalizeObjectStateUpdate() = %#v, detected %t, error %v", update, detected, err)
	}
}

func TestNewLiveLocationThatQuotesAnotherMessageIsNotAStateUpdate(t *testing.T) {
	server := NewServer(Config{})
	event := &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{
				Chat:    types.NewJID("120363000000000016", types.GroupServer),
				Sender:  types.NewJID("100000000000001", types.HiddenUserServer),
				IsGroup: true,
			},
			ID:        "live-origin-quoted",
			Timestamp: time.Date(2026, 8, 4, 11, 0, 0, 0, time.UTC),
		},
		Message: &waE2E.Message{LiveLocationMessage: &waE2E.LiveLocationMessage{
			DegreesLatitude:  proto.Float64(38.7223),
			DegreesLongitude: proto.Float64(-9.1393),
			SequenceNumber:   proto.Int64(0),
			ContextInfo: &waE2E.ContextInfo{
				StanzaID:    proto.String("quoted-chat-message"),
				RemoteJID:   proto.String("120363000000000016@g.us"),
				Participant: proto.String("351999000101@c.us"),
			},
		}},
	}

	update, detected, err := server.normalizeObjectStateUpdate(event)
	if err != nil || detected || update != nil {
		t.Fatalf("normalizeObjectStateUpdate() = %#v, detected %t, error %v", update, detected, err)
	}
}

func TestEncryptedEventResponseIsNeverEmittedAsANormalMessageWhenDecryptionFails(t *testing.T) {
	server := NewServer(Config{})
	subscriberID, eventChannel := server.broker.Subscribe()
	defer server.broker.Unsubscribe(subscriberID)
	event := &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{
				Chat:    types.NewJID("120363000000000016", types.GroupServer),
				Sender:  types.NewJID("100000000000001", types.HiddenUserServer),
				IsGroup: true,
			},
			ID:        "event-response-encrypted",
			Timestamp: time.Date(2026, 8, 4, 11, 0, 0, 0, time.UTC),
		},
		Message: &waE2E.Message{EncEventResponseMessage: &waE2E.EncEventResponseMessage{
			EventCreationMessageKey: &waCommon.MessageKey{
				RemoteJID:   proto.String("120363000000000016@g.us"),
				Participant: proto.String("351999000101@c.us"),
				ID:          proto.String("event-1"),
			},
			EncPayload: []byte("ciphertext"),
			EncIV:      []byte("private-iv"),
		}},
	}

	server.handleWhatsmeowEvent(event)
	assertNoBrokerEvent(t, eventChannel)
	if len(server.messageObservations) != 0 {
		t.Fatalf("failed decryption consumed message observation retry state: %#v", server.messageObservations)
	}
}

func TestMutableObjectStateMessageClassifiesHistoryUpdatesOnly(t *testing.T) {
	pollUpdate := &events.Message{Message: &waE2E.Message{PollUpdateMessage: &waE2E.PollUpdateMessage{}}}
	eventResponse := &events.Message{Message: &waE2E.Message{EncEventResponseMessage: &waE2E.EncEventResponseMessage{}}}
	liveUpdate := &events.Message{Message: &waE2E.Message{LiveLocationMessage: &waE2E.LiveLocationMessage{
		SequenceNumber: proto.Int64(1),
	}}}
	initialLiveLocation := &events.Message{Message: &waE2E.Message{LiveLocationMessage: &waE2E.LiveLocationMessage{
		SequenceNumber: proto.Int64(0),
	}}}

	if !mutableObjectStateMessage(pollUpdate) {
		t.Fatal("poll update was not classified as mutable object state")
	}
	if !mutableObjectStateMessage(eventResponse) {
		t.Fatal("encrypted event response was not classified as mutable object state")
	}
	if !mutableObjectStateMessage(liveUpdate) {
		t.Fatal("live-location update was not classified as mutable object state")
	}
	if mutableObjectStateMessage(initialLiveLocation) {
		t.Fatal("initial live location was incorrectly classified as a state update")
	}
}

func TestBuildObjectStateUpdateAllowsActorlessLiveLocationOnly(t *testing.T) {
	event := &events.Message{Info: types.MessageInfo{
		MessageSource: types.MessageSource{Chat: types.NewJID("120363000000000016", types.GroupServer), IsGroup: true},
		ID:            "actorless-live-update",
		Timestamp:     time.Date(2026, 8, 4, 11, 0, 0, 0, time.UTC),
	}}
	live, err := buildObjectStateUpdate(event, "false_120363000000000016@g.us_live-origin", event.Info.Timestamp, rpc.ObjectStateUpdatePayload{
		Version: 1,
		Kind:    "live_location",
		Location: &rpc.ObjectStateLiveLocation{
			Latitude:  38.7223,
			Longitude: -9.1393,
		},
	}, "")
	if err != nil || live == nil || live.ActorWid != "" {
		t.Fatalf("actorless live update = %#v, error %v", live, err)
	}
	response, err := buildObjectStateUpdate(event, "false_120363000000000016@g.us_event-origin", event.Info.Timestamp, rpc.ObjectStateUpdatePayload{
		Version:  1,
		Kind:     "event_response",
		Response: "going",
	}, "")
	if err == nil || response != nil {
		t.Fatalf("actorless event response = %#v, error %v", response, err)
	}
}

func TestHistoryLiveLocationUpdateIsTypedAndIdempotent(t *testing.T) {
	registry := newMemoryPollRegistry()
	server := NewServer(Config{})
	server.polls = registry
	server.pollAccountID = "351999000101@c.us"
	chat := types.NewJID("120363000000000016", types.GroupServer)
	sender := types.NewJID("100000000000001", types.HiddenUserServer)
	origin := &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{Chat: chat, Sender: sender, IsGroup: true},
			ID:            "live-origin-history",
			Timestamp:     time.Date(2026, 8, 4, 10, 0, 0, 0, time.UTC),
		},
		Message: &waE2E.Message{LiveLocationMessage: &waE2E.LiveLocationMessage{
			DegreesLatitude:  proto.Float64(38.7223),
			DegreesLongitude: proto.Float64(-9.1393),
		}},
	}
	update := &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{Chat: chat, Sender: sender, IsGroup: true},
			ID:            "live-update-history",
			Timestamp:     time.Date(2026, 8, 4, 10, 5, 0, 0, time.UTC),
		},
		Message: &waE2E.Message{LiveLocationMessage: &waE2E.LiveLocationMessage{
			DegreesLatitude:  proto.Float64(38.7230),
			DegreesLongitude: proto.Float64(-9.1400),
			SequenceNumber:   proto.Int64(2),
			ContextInfo: &waE2E.ContextInfo{
				StanzaID:    proto.String("live-origin-history"),
				RemoteJID:   proto.String(chat.String()),
				Participant: proto.String(sender.String()),
			},
		}},
	}

	server.storeParsedHistoryMessages([]*events.Message{update, origin})
	server.storeParsedHistoryMessages([]*events.Message{origin, update})

	messages, err := server.chatMessages(chat.String(), 10, false, false)
	if err != nil {
		t.Fatalf("chatMessages() error = %v", err)
	}
	if len(messages) != 1 || messages[0].Payload == nil || messages[0].Payload.Kind != "location" {
		t.Fatalf("history messages = %#v, want only the initial location", messages)
	}
	pollVotes, updates, err := registry.ReadObjectStateEvents(context.Background(), server.pollAccountID, chat.String(), 10)
	if err != nil {
		t.Fatalf("ReadObjectStateEvents() error = %v", err)
	}
	if len(pollVotes) != 0 || len(updates) != 1 {
		t.Fatalf("typed state readback = %#v votes, %#v updates", pollVotes, updates)
	}
	if updates[0].SourceWaMsgID == messages[0].ID || updates[0].Payload.Kind != "live_location" {
		t.Fatalf("typed live-location update = %#v", updates[0])
	}
}

func TestHistoryPollVoteChangeAndClearAreChronologicalAndIdempotentWhenReplayedOutOfOrder(t *testing.T) {
	registry := newMemoryPollRegistry()
	server := NewServer(Config{})
	server.polls = registry
	server.pollAccountID = "351999000101@c.us"
	chat := types.NewJID("120363000000000016", types.GroupServer)
	pollOwner := types.NewJID("351910000001", types.DefaultUserServer)
	voter := types.NewJID("351999000101", types.DefaultUserServer)
	secret := []byte("0123456789abcdef0123456789abcdef")
	server.client = whatsmeow.NewClient(&store.Device{
		ID:  &voter,
		LID: types.NewJID("100000000000001", types.HiddenUserServer),
		MsgSecrets: historyPollMessageSecretStore{
			secret: secret,
			sender: pollOwner,
		},
	}, waLog.Noop)
	base := time.Date(2026, 8, 4, 10, 0, 0, 0, time.UTC)
	origin := &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{Chat: chat, Sender: pollOwner, IsGroup: true},
			ID:            "poll-origin-history",
			Timestamp:     base,
		},
		Message: pollCreationMessage("Alpha", "Beta"),
	}
	optionHashes := whatsmeow.HashPollOptions([]string{"Alpha", "Beta"})
	buildUpdate := func(id string, selectedOptions [][]byte, at time.Time) *events.Message {
		t.Helper()
		pollUpdate, err := server.client.EncryptPollVote(context.Background(), &origin.Info, &waE2E.PollVoteMessage{
			SelectedOptions: selectedOptions,
		})
		if err != nil {
			t.Fatalf("EncryptPollVote(%q) error = %v", id, err)
		}
		pollUpdate.SenderTimestampMS = proto.Int64(at.UnixMilli())
		return &events.Message{
			Info: types.MessageInfo{
				MessageSource: types.MessageSource{
					Chat:     chat,
					Sender:   voter,
					IsGroup:  true,
					IsFromMe: true,
				},
				ID:        types.MessageID(id),
				Timestamp: at,
			},
			Message: &waE2E.Message{PollUpdateMessage: pollUpdate},
		}
	}
	vote := buildUpdate("poll-vote-history", [][]byte{optionHashes[0]}, base.Add(time.Minute))
	change := buildUpdate("poll-change-history", [][]byte{optionHashes[1]}, base.Add(2*time.Minute))
	clear := buildUpdate("poll-clear-history", [][]byte{}, base.Add(3*time.Minute))
	if err := server.registerPollCreation(
		context.Background(),
		server.normalizeMessage(origin, true),
		origin,
		origin.Message,
	); err != nil {
		t.Fatalf("registerPollCreation() error = %v", err)
	}
	normalizedVote, detected, err := server.normalizePollVote(vote)
	if err != nil || !detected || normalizedVote == nil {
		t.Fatalf("normalizePollVote() = %#v, detected %t, error %v", normalizedVote, detected, err)
	}
	if len(registry.votes) != 0 || len(registry.voteHistory) != 0 || len(registry.pollEvents) != 0 {
		t.Fatalf(
			"normalization advanced durable poll state before atomic store: votes %#v history %#v events %#v",
			registry.votes,
			registry.voteHistory,
			registry.pollEvents,
		)
	}
	if err := server.storeDurablePollVote(normalizedVote); err != nil {
		t.Fatalf("storeDurablePollVote() error = %v", err)
	}
	if len(registry.votes) != 1 || len(registry.voteHistory) != 1 || len(registry.pollEvents) != 1 {
		t.Fatalf(
			"atomic poll store = votes %#v history %#v events %#v",
			registry.votes,
			registry.voteHistory,
			registry.pollEvents,
		)
	}
	registry.votes = map[string]map[string]rpc.PollVoteUpdate{}
	registry.voteHistory = map[string][]memoryPollVoteRevision{}
	registry.pollEvents = map[string]rpc.PollVoteUpdate{}

	server.storeParsedHistoryMessages([]*events.Message{clear, vote, origin, change})
	server.storeParsedHistoryMessages([]*events.Message{change, origin, clear, vote})

	messages, err := server.chatMessages(chat.String(), 10, false, false)
	if err != nil {
		t.Fatalf("chatMessages() error = %v", err)
	}
	if len(messages) != 1 || messages[0].Payload == nil || messages[0].Payload.Kind != "poll" {
		t.Fatalf("history messages = %#v, want only the original poll", messages)
	}
	_, currentVotes, _, found, err := registry.ReadVotes(
		context.Background(),
		server.pollAccountID,
		messages[0].ID,
		nil,
	)
	if err != nil || !found || len(currentVotes) != 1 {
		t.Fatalf("ReadVotes() = %#v, found %t, error %v", currentVotes, found, err)
	}
	if currentVotes[0].SourceWaMsgID != pollVoteSourceMessageID(clear, server.currentBotWid()) ||
		len(currentVotes[0].SelectedOptions) != 0 {
		t.Fatalf("current poll state = %#v, want the chronological clear", currentVotes[0])
	}
	stagedVotes, updates, err := registry.ReadObjectStateEvents(
		context.Background(),
		server.pollAccountID,
		chat.String(),
		10,
	)
	if err != nil || len(updates) != 0 || len(stagedVotes) != 3 {
		t.Fatalf("durable poll chronology = %#v votes, %#v updates, error %v", stagedVotes, updates, err)
	}
	wantSources := []string{
		pollVoteSourceMessageID(vote, server.currentBotWid()),
		pollVoteSourceMessageID(change, server.currentBotWid()),
		pollVoteSourceMessageID(clear, server.currentBotWid()),
	}
	for index, wantSource := range wantSources {
		if stagedVotes[index].SourceWaMsgID != wantSource {
			t.Fatalf("durable poll event %d source = %q, want %q", index, stagedVotes[index].SourceWaMsgID, wantSource)
		}
	}
	if len(stagedVotes[0].SelectedOptionNames) != 1 || stagedVotes[0].SelectedOptionNames[0] != "Alpha" ||
		len(stagedVotes[1].SelectedOptionNames) != 1 || stagedVotes[1].SelectedOptionNames[0] != "Beta" ||
		len(stagedVotes[2].SelectedOptions) != 0 {
		t.Fatalf("durable vote/change/clear payloads = %#v", stagedVotes)
	}
}

func TestGroupParticipantInviteMessageUsesAddRequest(t *testing.T) {
	groupJID := types.NewJID("120363000000000010", types.GroupServer)
	phoneJID := types.NewJID("351999000106", types.DefaultUserServer)
	expiration := time.Date(2026, 8, 1, 12, 0, 0, 0, time.UTC)

	target, message, err := groupParticipantInviteMessage(groupJID, "Saturday Event", types.GroupParticipant{
		JID:         types.NewJID("10000000000026", types.HiddenUserServer),
		PhoneNumber: phoneJID,
		Error:       http.StatusForbidden,
		AddRequest: &types.GroupParticipantAddRequest{
			Code:       "invite-code",
			Expiration: expiration,
		},
	})
	if err != nil {
		t.Fatalf("groupParticipantInviteMessage() error = %v", err)
	}
	if target != phoneJID {
		t.Fatalf("target = %s, want %s", target, phoneJID)
	}
	invite := message.GetGroupInviteMessage()
	if invite == nil {
		t.Fatal("GroupInviteMessage is nil")
	}
	if invite.GetGroupJID() != groupJID.String() ||
		invite.GetInviteCode() != "invite-code" ||
		invite.GetInviteExpiration() != expiration.Unix() ||
		invite.GetGroupName() != "Saturday Event" {
		t.Fatalf("GroupInviteMessage = %#v", invite)
	}
}

func TestGroupParticipantInviteMessageRequiresAddRequest(t *testing.T) {
	_, _, err := groupParticipantInviteMessage(
		types.NewJID("120363000000000010", types.GroupServer),
		"Saturday Event",
		types.GroupParticipant{JID: types.NewJID("351999000106", types.DefaultUserServer)},
	)
	if err == nil {
		t.Fatal("groupParticipantInviteMessage() error = nil, want missing-code error")
	}
}

func TestGroupParticipantInviteDeliveryClassifiesFailureBeforeSend(t *testing.T) {
	sendCalls := 0
	err := sendGroupParticipantInviteV4WithSender(
		context.Background(),
		types.NewJID("120363000000000010", types.GroupServer),
		"Saturday Event",
		types.GroupParticipant{JID: types.NewJID("351999000106", types.DefaultUserServer)},
		func(context.Context, types.JID, *waE2E.Message) error {
			sendCalls++
			return nil
		},
	)
	if sendCalls != 0 {
		t.Fatalf("sender calls = %d, want 0", sendCalls)
	}
	if got := groupParticipantInviteDeliveryStatus(err); got != rpc.RequiredGroupCreatorInviteDeliveryFailedBeforeSend {
		t.Fatalf("delivery status = %q, want %q (error %v)", got, rpc.RequiredGroupCreatorInviteDeliveryFailedBeforeSend, err)
	}
}

func TestGroupParticipantInviteDeliveryClassifiesSendErrorAsOutcomeUncertain(t *testing.T) {
	sendCalls := 0
	err := sendGroupParticipantInviteV4WithSender(
		context.Background(),
		types.NewJID("120363000000000010", types.GroupServer),
		"Saturday Event",
		types.GroupParticipant{
			JID:         types.NewJID("10000000000026", types.HiddenUserServer),
			PhoneNumber: types.NewJID("351999000106", types.DefaultUserServer),
			AddRequest: &types.GroupParticipantAddRequest{
				Code:       "invite-code",
				Expiration: time.Date(2026, 8, 1, 12, 0, 0, 0, time.UTC),
			},
		},
		func(context.Context, types.JID, *waE2E.Message) error {
			sendCalls++
			return errors.New("connection closed before acknowledgement")
		},
	)
	if sendCalls != 1 {
		t.Fatalf("sender calls = %d, want 1", sendCalls)
	}
	if got := groupParticipantInviteDeliveryStatus(err); got != rpc.RequiredGroupCreatorInviteDeliveryOutcomeUncertain {
		t.Fatalf("delivery status = %q, want %q (error %v)", got, rpc.RequiredGroupCreatorInviteDeliveryOutcomeUncertain, err)
	}
}

func TestGroupParticipantInviteDeliveryPreservesRateLimitCause(t *testing.T) {
	err := sendGroupParticipantInviteV4WithSender(
		context.Background(),
		types.NewJID("120363000000000010", types.GroupServer),
		"Saturday Event",
		types.GroupParticipant{
			JID:         types.NewJID("10000000000026", types.HiddenUserServer),
			PhoneNumber: types.NewJID("351999000106", types.DefaultUserServer),
			AddRequest: &types.GroupParticipantAddRequest{
				Code:       "invite-code",
				Expiration: time.Date(2026, 8, 1, 12, 0, 0, 0, time.UTC),
			},
		},
		func(context.Context, types.JID, *waE2E.Message) error {
			return &whatsmeow.IQError{Code: http.StatusTooManyRequests, Text: "rate-overlimit"}
		},
	)

	if !isRateOverLimitError(err) {
		t.Fatalf("invite error = %v, want structured rate-limit cause", err)
	}
	if got := groupParticipantInviteDeliveryStatus(err); got != rpc.RequiredGroupCreatorInviteDeliveryOutcomeUncertain {
		t.Fatalf("delivery status = %q, want %q", got, rpc.RequiredGroupCreatorInviteDeliveryOutcomeUncertain)
	}
}

func TestRequiredCreatorParticipantResultPreservesSingleProviderObservation(t *testing.T) {
	observedLID := types.NewJID("100000000000001", types.HiddenUserServer)
	observedPN := types.NewJID("351900000001", types.DefaultUserServer)
	participant := types.GroupParticipant{
		JID:         observedLID,
		PhoneNumber: observedPN,
		LID:         observedLID,
		Error:       http.StatusForbidden,
	}

	row, err := singleRequiredGroupCreatorParticipantResult([]types.GroupParticipant{participant})
	if err != nil || row == nil || *row != participant {
		t.Fatalf("single provider row = %#v, %v", row, err)
	}
	observation := requiredGroupCreatorProviderObservation(*row)
	if observation.JID != observedLID.String() ||
		observation.PhoneNumber != observedPN.String() ||
		observation.LID != observedLID.String() {
		t.Fatalf("provider observation = %#v", observation)
	}

	empty, err := singleRequiredGroupCreatorParticipantResult(nil)
	if err != nil || empty != nil {
		t.Fatalf("empty provider response = %#v, %v", empty, err)
	}
}

func TestRequiredCreatorParticipantResultRejectsEveryMultirowOrdering(t *testing.T) {
	requestedPN := types.GroupParticipant{
		JID:         types.NewJID("351900000001", types.DefaultUserServer),
		PhoneNumber: types.NewJID("351900000001", types.DefaultUserServer),
	}
	unexpectedLID := types.GroupParticipant{
		JID: types.NewJID("100000000000001", types.HiddenUserServer),
		LID: types.NewJID("100000000000001", types.HiddenUserServer),
	}

	for _, rows := range [][]types.GroupParticipant{
		{requestedPN, unexpectedLID},
		{unexpectedLID, requestedPN},
	} {
		if row, err := singleRequiredGroupCreatorParticipantResult(rows); err == nil || row != nil {
			t.Fatalf("multirow provider response accepted: row=%#v error=%v", row, err)
		}
	}
}

func TestSendTextNativeURLPreviewPreservesQuote(t *testing.T) {
	server := NewServer(Config{})
	bot, _ := parseJID("351900000002@s.whatsapp.net")
	server.client = &whatsmeow.Client{Store: &store.Device{ID: &bot}}
	chat, _ := parseJID("351900000001@s.whatsapp.net")
	server.messages[chat.String()] = []journalMessage{{
		message: rpc.NormalizedMessage{ID: "true_351900000001@s.whatsapp.net_question"},
		info:    types.MessageInfo{MessageSource: types.MessageSource{Chat: chat, Sender: bot, IsFromMe: true}},
		raw:     &waE2E.Message{Conversation: proto.String("Where can I browse history?")},
	}}
	var sent *waE2E.Message
	server.textSendMutation = func(_ context.Context, _ *whatsmeow.Client, _ types.JID, message *waE2E.Message, _ whatsmeow.SendRequestExtra) (whatsmeow.SendResponse, error) {
		sent = message
		return whatsmeow.SendResponse{ID: "preview-id", Timestamp: time.Now()}, nil
	}
	request := httptest.NewRequest(http.MethodPost, "/v1/send/text", strings.NewReader(`{"chatId":"351900000001@s.whatsapp.net","text":"Browse https://chatarchive.topomare.pt","quotedMessageId":"true_351900000001@s.whatsapp.net_question","quoteRequired":true,"urlPreview":{"url":"https://chatarchive.topomare.pt","title":"Archive","description":"Your conversations"}}`))
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d; body = %s", recorder.Code, recorder.Body.String())
	}
	extended := sent.GetExtendedTextMessage()
	if extended.GetMatchedText() != "https://chatarchive.topomare.pt" || extended.GetTitle() != "Archive" || extended.GetDescription() != "Your conversations" || extended.GetContextInfo().GetStanzaID() != "question" {
		t.Fatalf("native preview and quote missing: %+v", extended)
	}
	if extended.GetContextInfo().GetQuotedMessage().GetConversation() != "Where can I browse history?" || extended.GetContextInfo().GetParticipant() != bot.String() || extended.GetContextInfo().GetRemoteJID() != "" {
		t.Fatalf("preview replaced original quote: %+v", extended.GetContextInfo())
	}
}

func TestHistoryRequestAnchorResumesOnlyTheRequestedChat(t *testing.T) {
	s := &Server{}
	request := rpc.SyncChatHistoryRequest{ChatID: "10000000000025@lid", ExactAnchor: true}
	if _, _, err := s.historyRequestAnchor(request); err == nil {
		t.Fatal("accepted a missing checkpoint")
	}
	request.OldestMessage = &rpc.ChatHistorySyncMessage{
		ChatID: request.ChatID, Timestamp: "2026-06-10T09:00:00Z",
		MessageID: "false_10000000000026@lid_other",
	}
	if _, _, err := s.historyRequestAnchor(request); err == nil {
		t.Fatal("accepted another chat's serialized checkpoint")
	}
	request.OldestMessage.MessageID = "false_10000000000025@lid_next"
	got, ok, err := s.historyRequestAnchor(request)
	if err != nil || !ok || got.ID != "next" || got.Chat.String() != request.ChatID {
		t.Fatalf("unexpected checkpoint: %v %v %v", got, ok, err)
	}
}
