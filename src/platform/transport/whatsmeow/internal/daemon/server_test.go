package daemon

import (
	"bufio"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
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
			name: "strips prisma schema and disables ssl for shared compose postgres",
			raw:  "postgresql://wa_bot:wa_bot@wabp-postgres:5432/wa_bot?schema=public",
			want: "postgresql://wa_bot:wa_bot@wabp-postgres:5432/wa_bot?sslmode=disable",
		},
		{
			name: "preserves explicit sslmode",
			raw:  "postgresql://wa_bot:wa_bot@wabp-postgres:5432/wa_bot?schema=public&sslmode=require",
			want: "postgresql://wa_bot:wa_bot@wabp-postgres:5432/wa_bot?sslmode=require",
		},
		{
			name: "does not force sslmode for external hosts",
			raw:  "postgresql://wa_bot:wa_bot@db.example.test:5432/wa_bot?schema=public",
			want: "postgresql://wa_bot:wa_bot@db.example.test:5432/wa_bot",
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

func TestJIDAliasStringsIncludeNonDeviceForms(t *testing.T) {
	jid, err := types.ParseJID("351920121402:25@s.whatsapp.net")
	if err != nil {
		t.Fatalf("ParseJID() error = %v", err)
	}

	got := jidAliasStrings(jid)
	want := []string{
		"351920121402:25@s.whatsapp.net",
		"351920121402@s.whatsapp.net",
	}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("jidAliasStrings() = %#v, want %#v", got, want)
	}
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
