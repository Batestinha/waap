package daemon

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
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

func TestWriteWhatsmeowIQErrorPreservesSanitizedStructuredDetails(t *testing.T) {
	recorder := httptest.NewRecorder()
	from := types.NewJID("120363409858426692", types.GroupServer)
	iqError := &whatsmeow.IQError{
		Code: 429,
		Text: "rate-overlimit",
		ErrorNode: &waBinary.Node{
			Tag: "err\x00or",
			Attrs: waBinary.Attrs{
				"code":        "429",
				"text":        "rate-overlimit",
				"type":        "wait",
				"retry_after": int64(3600),
				"reason":      "slow\x00down",
				"status":      []byte("secret-status-bytes"),
				"token":       "secret-token",
				"invite":      "secret-invite",
			},
			Content: []byte("secret-error-content"),
		},
		RawNode: &waBinary.Node{
			Tag: "i\x00q",
			Attrs: waBinary.Attrs{
				"id":        "iq-123",
				"type":      "error",
				"from":      from,
				"xmlns":     "w:g2",
				"t":         int64(1785461412),
				"auth":      "secret-auth",
				"cookie":    "secret-cookie",
				"signature": "secret-signature",
			},
			Content: []waBinary.Node{{
				Tag:     "secret",
				Content: []byte("secret-raw-content"),
			}},
		},
	}

	writeWhatsmeowIQError(recorder, http.StatusInternalServerError, iqError)

	if recorder.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusInternalServerError)
	}
	var response rpc.ErrorResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatalf("json.Unmarshal() error = %v", err)
	}
	if response.Message != "info query returned status 429: rate-overlimit" {
		t.Fatalf("response.Message = %q, want the existing IQ error message", response.Message)
	}
	if response.IQError == nil {
		t.Fatal("response.IQError = nil, want structured IQ details")
	}
	if response.IQError.Code != 429 || response.IQError.Text != "rate-overlimit" {
		t.Fatalf("response.IQError = %#v, want code 429 and rate-overlimit text", response.IQError)
	}
	if response.IQError.ErrorNodeTag != "error" {
		t.Fatalf("response.IQError.ErrorNodeTag = %q, want error", response.IQError.ErrorNodeTag)
	}
	wantErrorAttributes := map[string]string{
		"code":        "429",
		"text":        "rate-overlimit",
		"type":        "wait",
		"retry_after": "3600",
		"reason":      "slowdown",
	}
	if !reflect.DeepEqual(response.IQError.ErrorNodeAttributes, wantErrorAttributes) {
		t.Fatalf(
			"response.IQError.ErrorNodeAttributes = %#v, want %#v",
			response.IQError.ErrorNodeAttributes,
			wantErrorAttributes,
		)
	}
	if response.IQError.RawResponseTag != "iq" {
		t.Fatalf("response.IQError.RawResponseTag = %q, want iq", response.IQError.RawResponseTag)
	}
	wantRawAttributes := map[string]string{
		"id":    "iq-123",
		"type":  "error",
		"from":  from.String(),
		"xmlns": "w:g2",
		"t":     "1785461412",
	}
	if !reflect.DeepEqual(response.IQError.RawResponseAttributes, wantRawAttributes) {
		t.Fatalf(
			"response.IQError.RawResponseAttributes = %#v, want %#v",
			response.IQError.RawResponseAttributes,
			wantRawAttributes,
		)
	}
	serialized := recorder.Body.String()
	for _, secret := range []string{
		"secret-status-bytes",
		"secret-token",
		"secret-invite",
		"secret-error-content",
		"secret-auth",
		"secret-cookie",
		"secret-signature",
		"secret-raw-content",
	} {
		if strings.Contains(serialized, secret) {
			t.Fatalf("serialized response exposed %q: %s", secret, serialized)
		}
	}
}

func TestWriteWhatsmeowIQErrorNeverRendersUnknownNodeContent(t *testing.T) {
	recorder := httptest.NewRecorder()
	iqError := &whatsmeow.IQError{
		ErrorNode: &waBinary.Node{
			Tag: "error",
			Attrs: waBinary.Attrs{
				"token": "unknown-node-secret-attribute",
			},
			Content: []byte("unknown-node-secret-content"),
		},
	}

	writeWhatsmeowIQError(recorder, http.StatusInternalServerError, iqError)

	var response rpc.ErrorResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatalf("json.Unmarshal() error = %v", err)
	}
	if response.Message != "info query returned unknown error" {
		t.Fatalf("response.Message = %q, want safe unknown error message", response.Message)
	}
	if response.IQError == nil || response.IQError.ErrorNodeTag != "error" {
		t.Fatalf("response.IQError = %#v, want the safe error node tag", response.IQError)
	}
	if strings.Contains(recorder.Body.String(), "unknown-node-secret") {
		t.Fatalf("serialized response exposed IQ node data: %s", recorder.Body.String())
	}
}

func TestWriteWhatsmeowIQErrorKeepsOrdinaryErrorsUnchanged(t *testing.T) {
	recorder := httptest.NewRecorder()

	writeWhatsmeowIQError(recorder, http.StatusInternalServerError, errors.New("network failed"))

	if recorder.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusInternalServerError)
	}
	var response rpc.ErrorResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatalf("json.Unmarshal() error = %v", err)
	}
	if response.Message != "network failed" {
		t.Fatalf("response.Message = %q, want network failed", response.Message)
	}
	if response.IQError != nil {
		t.Fatalf("response.IQError = %#v, want nil", response.IQError)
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
}

func (f fakeLIDStore) PutManyLIDMappings(_ context.Context, mappings []store.LIDMapping) error {
	f.mappings = mappings
	return nil
}

func (f fakeLIDStore) PutLIDMapping(context.Context, types.JID, types.JID) error {
	return nil
}

func (f fakeLIDStore) GetPNForLID(_ context.Context, lid types.JID) (types.JID, error) {
	return f.pnByLID[lid], nil
}

func (f fakeLIDStore) GetLIDForPN(_ context.Context, pn types.JID) (types.JID, error) {
	return f.lidByPN[pn], nil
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
	if got.Payload["kind"] != "message_edit" {
		t.Fatalf("Payload = %#v", got.Payload)
	}
}

func TestPlaceholderRerequestCandidateSuppressesIncomingTextShells(t *testing.T) {
	event := &events.Message{}
	message := rpc.NormalizedMessage{
		ID:      "message-1",
		ChatID:  "120363425587996803@g.us",
		Type:    "chat",
		Body:    "[text]",
		Context: "group",
	}

	if !isPlaceholderRerequestCandidate(event, message, false) {
		t.Fatalf("isPlaceholderRerequestCandidate() = false, want true")
	}

	message.Mentions = []rpc.NormalizedMessageMention{{WID: "219606660714619@lid", Token: "@219606660714619"}}
	if !isPlaceholderRerequestCandidate(event, message, false) {
		t.Fatalf("isPlaceholderRerequestCandidate() with mention = false, want true")
	}

	message.Mentions = nil
	message.Body = "tudo ok?"
	if isPlaceholderRerequestCandidate(event, message, false) {
		t.Fatalf("isPlaceholderRerequestCandidate() with real text = true, want false")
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
