package daemon

import (
	"bufio"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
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
