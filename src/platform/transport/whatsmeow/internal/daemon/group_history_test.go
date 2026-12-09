package daemon

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waWeb"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

func TestJSNumberFollowsJavaScript(t *testing.T) {
	for input, want := range map[string]float64{
		"": 0, " 42 ": 42, "1e3": 1000, "0x1F": 31, "0o17": 15, "0b101": 5, "-7": -7, "+7": 7, ".5": 0.5, "5.": 5,
		"Infinity": math.Inf(1), "-Infinity": math.Inf(-1), "\u00a012\ufeff": 12,
	} {
		if got := jsNumber(input); got != want {
			t.Errorf("Number(%q) = %v, want %v", input, got, want)
		}
	}
	for _, input := range []string{"abc", "1_000", "-0x1", "1e", "0x", "12px", "\u0085" + "1"} {
		if got := jsNumber(input); !math.IsNaN(got) {
			t.Errorf("Number(%q) = %v, want NaN", input, got)
		}
	}
	if jsSafeInteger(1<<53) || !jsSafeInteger(1<<53-1) || jsSafeInteger(1.5) || jsSafeInteger(math.NaN()) {
		t.Errorf("Number.isSafeInteger differs")
	}
	if got := jsTrim("\u0085 x \ufeff\u2028"); got != "\u0085 x" {
		t.Errorf("trim = %q", got)
	}
}

func TestBaileysJIDHelpers(t *testing.T) {
	for input, want := range map[string]string{
		"5511911111111:3@s.whatsapp.net": "5511911111111@s.whatsapp.net",
		"5511911111111_1:3@c.us":         "5511911111111@s.whatsapp.net",
		"200000000000011:9@lid":          "200000000000011@lid",
		"nobody":                         "",
	} {
		if got := baileysNormalizedUser(input); got != want {
			t.Errorf("jidNormalizedUser(%q) = %q, want %q", input, got, want)
		}
	}
	if _, ok := baileysDirectUser("13135550001@s.whatsapp.net"); ok {
		t.Errorf("a bot is a direct user")
	}
	if user, ok := baileysDirectUser("200000000000011:2@lid"); !ok || user != "200000000000011@lid" {
		t.Errorf("LID device is not a direct user: %q", user)
	}
	jid := types.JID{User: "200000000000011", Server: types.HiddenUserServer, Device: 2}
	if got := baileysJIDString(jid); got != "200000000000011:2@lid" {
		t.Errorf("jid string = %q", got)
	}
	node := &waBinary.Node{Attrs: waBinary.Attrs{"jid": jid, "t": "1"}}
	if value, _ := nodeAttrString(node, "jid"); value != "200000000000011:2@lid" {
		t.Errorf("attr = %q", value)
	}
}

// ---- A share over a fake session -----------------------------------------------------------

const testGroup = "120363000000000001@g.us"

func testPropsIQ() *waBinary.Node {
	return &waBinary.Node{Tag: "iq", Attrs: waBinary.Attrs{"type": "result"}, Content: []waBinary.Node{{Tag: "props", Attrs: waBinary.Attrs{"protocol": "1"},
		Content: []waBinary.Node{
			{Tag: "prop", Attrs: waBinary.Attrs{"config_code": "15313", "config_value": "true"}},
			{Tag: "prop", Attrs: waBinary.Attrs{"config_code": "26451", "config_value": "true"}},
		}}}}
}

func testRecordIQ(participants ...waBinary.Attrs) *waBinary.Node {
	children := []waBinary.Node{{Tag: "participant", Attrs: waBinary.Attrs{"jid": "200000000000001@lid", "phone_number": "5511900000001@s.whatsapp.net", "type": "admin"}}}
	for _, attrs := range participants {
		children = append(children, waBinary.Node{Tag: "participant", Attrs: attrs})
	}
	return &waBinary.Node{Tag: "iq", Attrs: waBinary.Attrs{"type": "result"}, Content: []waBinary.Node{{Tag: "group",
		Attrs: waBinary.Attrs{"id": "120363000000000001", "addressing_mode": "lid"}, Content: children}}}
}

type unitTransport struct {
	fakeShareTransport
	props     *waBinary.Node
	record    *waBinary.Node
	iqErr     error
	onRequest func(id string)
	requests  int
}

func (u *unitTransport) historyProperties(context.Context, waBinary.Attrs) (*waBinary.Node, error) {
	return u.props, u.iqErr
}

func (u *unitTransport) groupRecord(context.Context, types.JID) (*waBinary.Node, error) {
	return u.record, u.iqErr
}

func (u *unitTransport) requestHistory(_ context.Context, _ types.MessageInfo, _ int) (string, error) {
	u.requests++
	id := "PEER-EARLY"
	if u.onRequest != nil {
		u.onRequest(id)
	}
	return id, nil
}

func newUnitShare(t *testing.T, now int64, record *waBinary.Node) (*Server, *unitTransport) {
	t.Helper()
	server := newGroupHistoryTestServer(now)
	transport := &unitTransport{props: testPropsIQ(), record: record}
	transport.fakeShareTransport = fakeShareTransport{fixtureIQ: &fixtureIQ{t: t}, server: server,
		ownIDs: groupHistoryOwn{ID: fixtureJID(t, "5511900000001:7@s.whatsapp.net"), LID: fixtureJID(t, "200000000000001:7@lid")}}
	server.groupHistory.transport = func() (groupHistoryTransport, error) { return transport, nil }
	return server, transport
}

func textRow(id string, participant string, timestamp int64, text string) *waWeb.WebMessageInfo {
	return &waWeb.WebMessageInfo{
		Key:              &waCommon.MessageKey{RemoteJID: proto.String(testGroup), FromMe: proto.Bool(false), ID: proto.String(id), Participant: proto.String(participant)},
		MessageTimestamp: proto.Uint64(uint64(timestamp)),
		Message:          &waE2E.Message{Conversation: proto.String(text)},
	}
}

func audienceFor(t *testing.T, server *Server, requested ...string) groupHistoryAudienceResponse {
	t.Helper()
	var response groupHistoryAudienceResponse
	if code := callGroupHistory(t, server.handleGroupHistoryAudience, groupHistoryAudienceRequest{ChatID: testGroup, Requested: requested}, &response); code != http.StatusOK {
		t.Fatalf("audience status %d", code)
	}
	return response
}

func TestGroupHistoryShareSessions(t *testing.T) {
	const now = 1_796_817_600
	member := waBinary.Attrs{"jid": "200000000000011@lid", "phone_number": "5511911111111@s.whatsapp.net", "join_time": "1796817540"}
	server, _ := newUnitShare(t, now, testRecordIQ(member))
	server.messages[testGroup] = []journalMessage{{source: textRow("A1", "200000000000011@lid", now-500, "hi")}}

	var errResponse map[string]any
	if code := callGroupHistory(t, server.handleGroupHistoryPrepare, groupHistoryPrepareRequest{ShareToken: "nope", Count: 25}, &errResponse); code != http.StatusNotFound {
		t.Errorf("unknown token: status %d", code)
	}
	first := audienceFor(t, server, "5511911111111@s.whatsapp.net")
	if first.ShareToken == "" || first.Audience == nil || first.CachedEligible == nil || *first.CachedEligible != 1 {
		t.Fatalf("audience = %+v", first)
	}
	if code := callGroupHistory(t, server.handleGroupHistoryPrepare, groupHistoryPrepareRequest{ShareToken: first.ShareToken, Count: 30}, &errResponse); code != http.StatusBadRequest ||
		errResponse["message"] != "selectedMessageCount must be 25, 50, or 100." {
		t.Errorf("count 30: status %d %v", code, errResponse)
	}
	if code := callGroupHistory(t, server.handleGroupHistorySend, groupHistorySendRequest{ShareToken: first.ShareToken}, &errResponse); code != http.StatusConflict {
		t.Errorf("send before prepare: status %d", code)
	}
	// A newer share in the same chat replaces the idle one.
	second := audienceFor(t, server, "5511911111111@s.whatsapp.net")
	if code := callGroupHistory(t, server.handleGroupHistoryPrepare, groupHistoryPrepareRequest{ShareToken: first.ShareToken, Count: 25}, &errResponse); code != http.StatusNotFound {
		t.Errorf("replaced token: status %d", code)
	}
	var prepared groupHistoryPrepareResponse
	if code := callGroupHistory(t, server.handleGroupHistoryPrepare, groupHistoryPrepareRequest{ShareToken: second.ShareToken, Count: 25}, &prepared); code != http.StatusOK ||
		prepared.SkippedReason != "" || prepared.MessageSources.Cached != 1 {
		t.Fatalf("prepare: status %d %+v", code, prepared)
	}
	if code := callGroupHistory(t, server.handleGroupHistoryPrepare, groupHistoryPrepareRequest{ShareToken: second.ShareToken, Count: 25}, &errResponse); code != http.StatusConflict {
		t.Errorf("prepare twice: status %d", code)
	}
	if code := callGroupHistory(t, server.handleGroupHistorySend, groupHistorySendRequest{ShareToken: second.ShareToken,
		UploadedMedia: []groupHistoryUploadedMedia{{ID: "false_x"}}}, &errResponse); code != http.StatusBadRequest {
		t.Errorf("unrequested upload: status %d %v", code, errResponse)
	}
	if code := callGroupHistory(t, server.handleGroupHistorySend, groupHistorySendRequest{ShareToken: second.ShareToken}, &errResponse); code != http.StatusNotFound {
		t.Errorf("a send consumes its share: status %d", code)
	}

	// Shares expire after ten minutes.
	third := audienceFor(t, server, "5511911111111@s.whatsapp.net")
	server.groupHistory.now = func() time.Time { return time.Unix(now, 0).Add(groupHistoryShareSessionTTL + time.Second) }
	if code := callGroupHistory(t, server.handleGroupHistoryPrepare, groupHistoryPrepareRequest{ShareToken: third.ShareToken, Count: 25}, &errResponse); code != http.StatusNotFound {
		t.Errorf("expired token: status %d", code)
	}
}

func TestGroupHistoryAudienceSkipsAndRateLimit(t *testing.T) {
	server, transport := newUnitShare(t, 1_796_817_600, testRecordIQ())
	if response := audienceFor(t, server); response.SkippedReason != "no-participants" {
		t.Errorf("no members: %+v", response)
	}
	if response := audienceFor(t, server, "5511911111111@s.whatsapp.net"); response.SkippedReason != "no-history-receivers" {
		t.Errorf("unknown member: %+v", response)
	}
	transport.ownIDs = groupHistoryOwn{}
	if response := audienceFor(t, server, "5511911111111@s.whatsapp.net"); response.SkippedReason != "history-disabled" {
		t.Errorf("no own ID: %+v", response)
	}
	transport.ownIDs = groupHistoryOwn{ID: fixtureJID(t, "5511900000001:7@s.whatsapp.net")}
	transport.iqErr = &whatsmeow.IQError{Code: http.StatusTooManyRequests, Text: "rate-overlimit"}
	var response map[string]any
	if code := callGroupHistory(t, server.handleGroupHistoryAudience, groupHistoryAudienceRequest{ChatID: testGroup,
		Requested: []string{"5511911111111@s.whatsapp.net"}}, &response); code != http.StatusTooManyRequests || response["code"] != "rate_overlimit" {
		t.Errorf("rate limit: status %d %v", code, response)
	}
}

// The journal can be empty when a group opens before its messages arrive: read it once more.
func TestGroupHistoryRereadsAnEmptyJournalOnce(t *testing.T) {
	const now = 1_796_817_600
	member := waBinary.Attrs{"jid": "200000000000011@lid", "phone_number": "5511911111111@s.whatsapp.net", "join_time": "1796817540"}
	server, transport := newUnitShare(t, now, testRecordIQ(member))
	waits := 0
	server.groupHistory.wait = func(_ context.Context, duration time.Duration) {
		waits++
		if duration != 1500*time.Millisecond {
			t.Errorf("waited %s", duration)
		}
		server.mu.Lock()
		server.messages[testGroup] = []journalMessage{{source: textRow("LATE1", "200000000000011@lid", now-300, "late")},
			{source: textRow("LATE2", "200000000000011@lid", now-200, "later")}}
		server.mu.Unlock()
	}
	share := audienceFor(t, server, "200000000000011@lid")
	var prepared groupHistoryPrepareResponse
	callGroupHistory(t, server.handleGroupHistoryPrepare, groupHistoryPrepareRequest{ShareToken: share.ShareToken, Count: 25}, &prepared)
	if waits != 1 || prepared.SkippedReason != "" || prepared.MessageSources.Cached != 2 || transport.requests != 0 {
		t.Errorf("waits %d, prepared %+v, phone requests %d", waits, prepared, transport.requests)
	}

	// A journal that had rows for the chat is not read again.
	waits = 0
	transport.onRequest = func(id string) { server.observeGroupHistorySync(groupHistorySyncEvent(id, nil)) }
	server.messages[testGroup] = []journalMessage{{source: textRow("AFTER", "200000000000011@lid", now-10, "after the join")}}
	share = audienceFor(t, server, "200000000000011@lid")
	callGroupHistory(t, server.handleGroupHistoryPrepare, groupHistoryPrepareRequest{ShareToken: share.ShareToken, Count: 25}, &prepared)
	if waits != 0 || prepared.SkippedReason != "no-history-messages" {
		t.Errorf("waits %d, prepared %+v", waits, prepared)
	}
}

// A phone answer can arrive before the request returns its ID.
func TestGroupHistoryPhoneAnswerBeforeTheRequestID(t *testing.T) {
	const now = 1_796_817_600
	member := waBinary.Attrs{"jid": "200000000000011@lid", "phone_number": "5511911111111@s.whatsapp.net", "join_time": "1796817540"}
	server, transport := newUnitShare(t, now, testRecordIQ(member))
	server.messages[testGroup] = []journalMessage{{source: textRow("ANCHOR", "200000000000011@lid", now-10, "after the join")}}
	transport.onRequest = func(id string) {
		server.observeGroupHistorySync(groupHistorySyncEvent("OTHER", []*waWeb.WebMessageInfo{textRow("WRONG", "200000000000011@lid", now-900, "other request")}))
		server.observeGroupHistorySync(groupHistorySyncEvent(id, []*waWeb.WebMessageInfo{textRow("OLD", "200000000000011@lid", now-1000, "from the phone")}))
	}
	share := audienceFor(t, server, "200000000000011@lid")
	var prepared groupHistoryPrepareResponse
	callGroupHistory(t, server.handleGroupHistoryPrepare, groupHistoryPrepareRequest{ShareToken: share.ShareToken, Count: 25}, &prepared)
	if prepared.MessageSources.Phone != 1 || prepared.SkippedReason != "" {
		t.Errorf("prepared %+v", prepared)
	}
}

// Join and leave notifications stand in for the membership stubs the former sender kept.
func TestGroupHistoryObservedMembershipFromGroupInfo(t *testing.T) {
	const now = 1_796_817_600
	member := waBinary.Attrs{"jid": "200000000000011@lid", "phone_number": "5511911111111@s.whatsapp.net"}
	server, _ := newUnitShare(t, now, testRecordIQ(member))
	group := fixtureJID(t, testGroup)
	lid := fixtureJID(t, "200000000000011@lid")
	server.observeGroupHistoryInfo(&events.GroupInfo{JID: group, Timestamp: time.Unix(now-100, 0), Join: []types.JID{lid}})
	if response := audienceFor(t, server, "5511911111111@s.whatsapp.net"); response.Audience == nil || response.Audience.JoinTime != now-100 {
		t.Fatalf("joined from the notification: %+v", response)
	}
	server.observeGroupHistoryInfo(&events.GroupInfo{JID: group, Timestamp: time.Unix(now-50, 0), Leave: []types.JID{fixtureJID(t, "5511911111111@s.whatsapp.net")}})
	if response := audienceFor(t, server, "200000000000011@lid"); response.SkippedReason != "no-history-receivers" {
		t.Errorf("left after joining: %+v", response)
	}
	// A history sync that carries an earlier share counts as well.
	server.groupHistory.membership = nil
	server.observeGroupHistoryInfo(&events.GroupInfo{JID: group, Timestamp: time.Unix(now-100, 0), Join: []types.JID{lid}})
	notice := textRow("NOTICE", "200000000000033@lid", now-20, "")
	notice.Message = groupHistoryNoticeMessage(&waE2E.MessageHistoryMetadata{HistoryReceivers: []string{"200000000000011@lid"}})
	event := groupHistorySyncEvent("", []*waWeb.WebMessageInfo{notice})
	event.Data.SyncType = nil
	server.observeGroupHistorySync(event)
	if response := audienceFor(t, server, "200000000000011@lid"); response.SkippedReason != "no-history-receivers" {
		t.Errorf("already received history: %+v", response)
	}
}

func TestGroupHistoryJournalRows(t *testing.T) {
	group := types.JID{User: "120363000000000001", Server: types.GroupServer}
	sender := types.JID{User: "200000000000001", Server: types.HiddenUserServer, Device: 3}
	inner := &waE2E.Message{Conversation: proto.String("from my phone")}
	entry := journalMessage{
		info: types.MessageInfo{MessageSource: types.MessageSource{Chat: group, Sender: sender, IsFromMe: true, IsGroup: true},
			ID: "3EB0LIVE", Timestamp: time.Unix(1_796_817_000, 0)},
		raw:  inner,
		wire: &waE2E.Message{DeviceSentMessage: &waE2E.DeviceSentMessage{DestinationJID: proto.String(testGroup), Message: inner}},
	}
	row := journalWebMessage(entry)
	if row.GetKey().GetParticipant() != "200000000000001:3@lid" || row.GetStatus() != waWeb.WebMessageInfo_SERVER_ACK ||
		row.GetMessage().GetConversation() != "from my phone" || row.GetMessageTimestamp() != 1_796_817_000 || !row.GetKey().GetFromMe() {
		t.Errorf("live row = %v", row)
	}
	source := textRow("HIST", "200000000000011@lid", 1_796_816_000, "history")
	if journalWebMessage(journalMessage{info: entry.info, source: source}) != source {
		t.Errorf("a history record is used as it is")
	}
	viewOnce := &waE2E.Message{ViewOnceMessage: &waE2E.FutureProofMessage{Message: inner}}
	if got := groupHistoryWire(&events.Message{Message: inner, RawMessage: viewOnce}); got != viewOnce {
		t.Errorf("the wire form is the message before unwrapping")
	}
	// An edit replaces the original in the journal: its stanza ID stays held.
	server := &Server{messages: map[string][]journalMessage{testGroup: {{
		message: rpc.NormalizedMessage{ID: serializeMessageID(false, testGroup, "3EB0ORIGINAL", "200000000000011@lid")},
		info:    types.MessageInfo{MessageSource: types.MessageSource{Chat: group, Sender: sender}, ID: "3EB0EDIT", Timestamp: time.Unix(1_796_817_000, 0)},
		wire:    &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{Type: waE2E.ProtocolMessage_MESSAGE_EDIT.Enum()}},
	}}}}
	rows, held := server.groupHistoryJournal(testGroup)
	if len(rows) != 1 || len(held) != 1 || held[0] != "3EB0ORIGINAL" {
		t.Errorf("rows %d, held %v", len(rows), held)
	}
}

func TestGroupHistoryNoticeErrorWording(t *testing.T) {
	err := groupHistoryNoticeError(errors.Join(errors.New("x"), whatsmeow.ErrServerReturnedError))
	if err.Error() != "WhatsApp did not acknowledge the group-history notice: server rejected it." {
		t.Errorf("err = %v", err)
	}
	err = groupHistoryNoticeError(fmt.Errorf("%w %d", whatsmeow.ErrServerReturnedError, 479))
	if err.Error() != "WhatsApp did not acknowledge the group-history notice: server rejected it (479)." {
		t.Errorf("err = %v", err)
	}
	other := errors.New("timed out")
	if groupHistoryNoticeError(other) != other {
		t.Errorf("other errors pass through")
	}
}

func TestMediaUploadHandler(t *testing.T) {
	server := newGroupHistoryTestServer(1_796_817_600)
	var gotType whatsmeow.MediaType
	var gotData []byte
	server.groupHistory.upload = func(_ context.Context, data []byte, mediaType whatsmeow.MediaType) (whatsmeow.UploadResponse, error) {
		gotType, gotData = mediaType, data
		return whatsmeow.UploadResponse{DirectPath: "/v/t62/x", MediaKey: []byte{1, 2}, FileSHA256: []byte{3}, FileEncSHA256: []byte{4}, FileLength: 4}, nil
	}
	post := func(kind string, body []byte) *httptest.ResponseRecorder {
		recorder := httptest.NewRecorder()
		server.handleMediaUpload(recorder, httptest.NewRequest(http.MethodPost, "/v1/media/upload?kind="+kind, bytes.NewReader(body)))
		return recorder
	}
	if recorder := post("ptt", []byte("opus")); recorder.Code != http.StatusOK || gotType != whatsmeow.MediaAudio || string(gotData) != "opus" ||
		!strings.Contains(recorder.Body.String(), `"mediaKey":"`+base64.StdEncoding.EncodeToString([]byte{1, 2})+`"`) ||
		!strings.Contains(recorder.Body.String(), `"mediaKeyTimestamp":1796817600`) {
		t.Errorf("upload: %d %s", recorder.Code, recorder.Body.String())
	}
	if recorder := post("sticker", []byte("webp")); recorder.Code != http.StatusOK || gotType != whatsmeow.MediaImage {
		t.Errorf("sticker: %d %s", recorder.Code, gotType)
	}
	if recorder := post("gif", []byte("x")); recorder.Code != http.StatusBadRequest {
		t.Errorf("unknown kind: %d", recorder.Code)
	}
	if recorder := post("image", nil); recorder.Code != http.StatusBadRequest {
		t.Errorf("empty file: %d", recorder.Code)
	}
	if recorder := post("document", make([]byte, mediaUploadMaxBytes+1)); recorder.Code != http.StatusRequestEntityTooLarge {
		t.Errorf("too large: %d", recorder.Code)
	}
	server.groupHistory.upload = func(context.Context, []byte, whatsmeow.MediaType) (whatsmeow.UploadResponse, error) {
		return whatsmeow.UploadResponse{}, &whatsmeow.IQError{Code: http.StatusTooManyRequests}
	}
	if recorder := post("video", []byte("mp4")); recorder.Code != http.StatusTooManyRequests {
		t.Errorf("rate limit: %d", recorder.Code)
	}
}
