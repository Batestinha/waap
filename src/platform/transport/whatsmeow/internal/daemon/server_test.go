package daemon

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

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
	deviceJID := types.NewADJID("351920121402", 0, 42)
	if !whatsmeowJIDMatchesPhone(&deviceJID, "351920121402") {
		t.Fatalf("whatsmeowJIDMatchesPhone() = false, want true for matching AD-JID")
	}
	if whatsmeowJIDMatchesPhone(&deviceJID, "351999999999") {
		t.Fatalf("whatsmeowJIDMatchesPhone() = true, want false for another account")
	}
	if whatsmeowJIDMatchesPhone(nil, "351920121402") {
		t.Fatalf("whatsmeowJIDMatchesPhone(nil) = true, want false")
	}
	if whatsmeowJIDMatchesPhone(&deviceJID, "") {
		t.Fatalf("whatsmeowJIDMatchesPhone(empty phone) = true, want false")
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

func TestSupportedMethodsIncludesNativeMessagePinning(t *testing.T) {
	for _, want := range []string{"pinMessage", "unpinMessage"} {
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

func TestCanonicalGroupMessageActionTargetUsesJournalLIDForPNAlias(t *testing.T) {
	const (
		groupID        = "120363412307436643@g.us"
		stanzaID       = "AC2B0224262DC714EF515FEBBE786FEE"
		canonicalLID   = "118000720031768@lid"
		quotedPhoneJID = "351928338869@s.whatsapp.net"
	)
	server := NewServer(Config{})
	group := types.NewJID("120363412307436643", types.GroupServer)
	sender := types.NewJID("118000720031768", types.HiddenUserServer)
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
	pn := types.NewJID("351928338869", types.DefaultUserServer)
	lid := types.NewJID("118000720031768", types.HiddenUserServer)
	const groupID = "120363412307436643@g.us"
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
		"true_120363412307436643@g.us_BOTAUTHOREDMESSAGE",
	)
	if err != nil {
		t.Fatalf("canonicalGroupMessageActionTarget() error = %v", err)
	}
	botPN := types.NewJID("351920121402", types.DefaultUserServer)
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
	pn := types.NewJID("351928338869", types.DefaultUserServer)
	lid := types.NewJID("118000720031768", types.HiddenUserServer)
	client := &whatsmeow.Client{Store: &store.Device{LIDs: fakeLIDStore{err: errors.New("mapping store unavailable")}}}
	participant := types.GroupParticipant{JID: lid, PhoneNumber: pn, LID: lid}

	tests := []struct {
		name   string
		sender string
		mode   types.AddressingMode
		want   types.JID
	}{
		{name: "LID mode maps phone alias", sender: "351928338869@c.us", mode: types.AddressingModeLID, want: lid},
		{name: "PN mode maps device LID alias", sender: "118000720031768:25@lid", mode: types.AddressingModePN, want: pn},
		{name: "default mode follows PN envelope behavior", sender: "118000720031768@lid", mode: "", want: pn},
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
	pn := types.NewJID("351928338869", types.DefaultUserServer)
	lid := types.NewJID("118000720031768", types.HiddenUserServer)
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
	pn := types.NewJID("351928338869", types.DefaultUserServer)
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
	botPN := types.NewJID("351920121402", types.DefaultUserServer)
	botLID := types.NewJID("75570285142027", types.HiddenUserServer)
	client := &whatsmeow.Client{Store: &store.Device{ID: &botPN, LID: botLID}}

	tests := []struct {
		name            string
		messageID       string
		wantFromMe      bool
		wantParticipant string
	}{
		{
			name:       "own PN overrides stale fromMe false",
			messageID:  "false_group@g.us_message-pn_351920121402@s.whatsapp.net",
			wantFromMe: true,
		},
		{
			name:       "own device LID overrides stale fromMe false",
			messageID:  "false_group@g.us_message-lid_75570285142027:25@lid",
			wantFromMe: true,
		},
		{
			name:            "other device LID overrides stale fromMe true",
			messageID:       "true_group@g.us_message-other_118000720031768:25@lid",
			wantFromMe:      false,
			wantParticipant: "118000720031768@lid",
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
		"false_120363412307436643@g.us_AC2B0224262DC714EF515FEBBE786FEE_118000720031768@lid",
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
	if builtKey.GetRemoteJID() != "120363412307436643@g.us" ||
		builtKey.GetID() != "AC2B0224262DC714EF515FEBBE786FEE" ||
		builtKey.GetParticipant() != "118000720031768@lid" || builtKey.GetFromMe() {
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
	botPN := types.NewJID("351920121402", types.DefaultUserServer)
	botLID := types.NewJID("75570285142027", types.HiddenUserServer)
	client := &whatsmeow.Client{Store: &store.Device{ID: &botPN, LID: botLID}}
	target, err := parseSerializedMessageID("false_group@g.us_message-1_75570285142027:25@lid")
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

func TestJIDAliasStringsIncludeNonDeviceForms(t *testing.T) {
	jid, err := types.ParseJID("351920121402:25@s.whatsapp.net")
	if err != nil {
		t.Fatalf("ParseJID() error = %v", err)
	}

	got := jidAliasStrings(jid)
	want := []string{
		"351920121402:25@s.whatsapp.net",
		"351920121402@s.whatsapp.net",
		"351920121402@c.us",
	}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("jidAliasStrings() = %#v, want %#v", got, want)
	}
}

func TestPlatformUserWidUsesLegacyPhoneWidWithoutDevice(t *testing.T) {
	jid, err := types.ParseJID("351920121402:25@s.whatsapp.net")
	if err != nil {
		t.Fatalf("ParseJID() error = %v", err)
	}

	if got := platformUserWid(jid); got != "351920121402@c.us" {
		t.Fatalf("platformUserWid() = %q, want 351920121402@c.us", got)
	}
}

func TestPNLookupJIDAcceptsLegacyPhoneWid(t *testing.T) {
	jid, err := types.ParseJID("351920121402@c.us")
	if err != nil {
		t.Fatalf("ParseJID() error = %v", err)
	}

	if got := pnLookupJID(jid).String(); got != "351920121402@s.whatsapp.net" {
		t.Fatalf("pnLookupJID() = %q, want 351920121402@s.whatsapp.net", got)
	}
}

func TestBuildSaveContactPatchUsesPrimaryAddressBookFlag(t *testing.T) {
	target := types.NewJID("351900000001", types.DefaultUserServer)
	lid := types.NewJID("219606660714619", types.HiddenUserServer)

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
	if action.GetFullName() != "Ana Rocha (Escalada)" || action.GetFirstName() != "Ana Rocha (Escalada)" {
		t.Fatalf("contact names = %q/%q, want saved display name", action.GetFullName(), action.GetFirstName())
	}
	if !action.GetSaveOnPrimaryAddressbook() {
		t.Fatalf("SaveOnPrimaryAddressbook = false, want true")
	}
	if action.GetPnJID() != "351900000001@s.whatsapp.net" {
		t.Fatalf("PnJID = %q, want phone JID", action.GetPnJID())
	}
	if action.GetLidJID() != "219606660714619@lid" {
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

func TestGroupParticipantDisplayNameUsesContactAlias(t *testing.T) {
	pn := types.NewJID("351900000001", types.DefaultUserServer)
	lid := types.NewJID("219606660714619", types.HiddenUserServer)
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

func (f fakeContactStore) PutPushName(context.Context, types.JID, string) (bool, string, error) {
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
	botPN, err := types.ParseJID("351920121402:25@s.whatsapp.net")
	if err != nil {
		t.Fatalf("ParseJID(botPN) error = %v", err)
	}
	botLID, err := types.ParseJID("219606660714619:25@lid")
	if err != nil {
		t.Fatalf("ParseJID(botLID) error = %v", err)
	}
	participantLID, err := types.ParseJID("219606660714619@lid")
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

func TestQuotedMessageIDRecognizesBareLIDBotAlias(t *testing.T) {
	contextInfo := &waE2E.ContextInfo{
		StanzaID:    proto.String("message-1"),
		RemoteJID:   proto.String("120363425587996803@g.us"),
		Participant: proto.String("219606660714619@lid"),
	}
	currentBotWids := []string{
		"351920121402:25@s.whatsapp.net",
		"351920121402@s.whatsapp.net",
		"219606660714619:25@lid",
		"219606660714619@lid",
	}

	got := quotedMessageID(contextInfo, "120363425587996803@g.us", currentBotWids)
	want := "true_120363425587996803@g.us_message-1_219606660714619@lid"
	if got != want {
		t.Fatalf("quotedMessageID() = %q, want %q", got, want)
	}
}

func TestHistorySyncSeedMessageInfoExtractsSerializedMessageID(t *testing.T) {
	got, ok, err := historySyncSeedMessageInfo("53901889921234@lid", &rpc.ChatHistorySyncMessage{
		ChatID:    "53901889921234@lid",
		MessageID: "false_53901889921234@lid_stanza-1",
		FromMe:    false,
		Timestamp: "2026-06-10T09:00:00.000Z",
	})
	if err != nil {
		t.Fatalf("historySyncSeedMessageInfo() error = %v", err)
	}
	if !ok {
		t.Fatalf("historySyncSeedMessageInfo() ok = false, want true")
	}
	if got.Chat.String() != "53901889921234@lid" {
		t.Fatalf("Chat = %q, want 53901889921234@lid", got.Chat.String())
	}
	if got.ID != "stanza-1" {
		t.Fatalf("ID = %q, want stanza-1", got.ID)
	}
	if got.IsFromMe {
		t.Fatalf("IsFromMe = true, want false")
	}
	if got.Sender.String() != "53901889921234@lid" {
		t.Fatalf("Sender = %q, want 53901889921234@lid", got.Sender.String())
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
				MentionedJID: []string{"219606660714619@lid"},
			},
		},
	}
	event := &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{
				Chat:    types.NewJID("120363425587996803", types.GroupServer),
				Sender:  types.NewJID("118000720031768", types.HiddenUserServer),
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

	got := normalizeMessage(event, false, "351920121402@s.whatsapp.net", []string{
		"351920121402@s.whatsapp.net",
		"219606660714619@lid",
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
	if strings.Join(mentionWIDs, ",") != "219606660714619@lid,351920121402@s.whatsapp.net" {
		t.Fatalf("Mentions = %#v", got.Mentions)
	}
}

func TestNormalizeMessageTreatsStickersAsDownloadableMedia(t *testing.T) {
	event := &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{
				Chat:    types.NewJID("120363425587996803", types.GroupServer),
				Sender:  types.NewJID("118000720031768", types.HiddenUserServer),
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

	got := normalizeMessage(event, true, "351920121402@s.whatsapp.net", nil)

	if got.Type != "sticker" || !got.HasMedia || got.Media == nil {
		t.Fatalf("normalized sticker = %#v", got)
	}
	if got.Media.MimeType != "image/webp" || got.Media.SizeBytes != 512 {
		t.Fatalf("sticker media = %#v", got.Media)
	}
}

func TestNormalizeMessageTreatsAlbumWrappersAsAlbumWithoutDownloadableMedia(t *testing.T) {
	event := &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{
				Chat:    types.NewJID("120363425587996803", types.GroupServer),
				Sender:  types.NewJID("118000720031768", types.HiddenUserServer),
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

	got := normalizeMessage(event, true, "351920121402@s.whatsapp.net", nil)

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
				Sender:   types.NewJID("351920121402", types.DefaultUserServer),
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

	got := normalizeMessage(event, true, "351920121402@s.whatsapp.net", nil)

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

func TestGroupParticipantInviteMessageUsesAddRequest(t *testing.T) {
	groupJID := types.NewJID("120363412307436643", types.GroupServer)
	phoneJID := types.NewJID("351929123664", types.DefaultUserServer)
	expiration := time.Date(2026, 8, 1, 12, 0, 0, 0, time.UTC)

	target, message, err := groupParticipantInviteMessage(groupJID, "Saturday Event", types.GroupParticipant{
		JID:         types.NewJID("56560625647847", types.HiddenUserServer),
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
		types.NewJID("120363412307436643", types.GroupServer),
		"Saturday Event",
		types.GroupParticipant{JID: types.NewJID("351929123664", types.DefaultUserServer)},
	)
	if err == nil {
		t.Fatal("groupParticipantInviteMessage() error = nil, want missing-code error")
	}
}
