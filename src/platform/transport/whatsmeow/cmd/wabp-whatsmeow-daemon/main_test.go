package main

import (
	"context"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/store"
)

type versionRoundTrip func(*http.Request) (*http.Response, error)

func (f versionRoundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestRefreshWAVersionBeforeClientsStart(t *testing.T) {
	original := store.GetWAVersion()
	t.Cleanup(func() { store.SetWAVersion(original) })
	client := &http.Client{Transport: versionRoundTrip(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host != "web.whatsapp.com" || r.Header.Get("Sec-Fetch-Mode") != "navigate" {
			t.Fatalf("unexpected version request: %s", r.URL)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"client_revision":1054821409,"fixture":true}`)), Header: make(http.Header)}, nil
	})}
	if err := refreshWAVersion(context.Background(), client); err != nil {
		t.Fatal(err)
	}
	if got := store.GetWAVersion(); got != (store.WAVersionContainer{2, 3000, 1054821409}) {
		t.Fatalf("version = %v", got)
	}
}

func TestRefreshWAVersionFailurePreservesBundledVersion(t *testing.T) {
	original := store.GetWAVersion()
	for _, body := range []string{`unavailable`, `{"client_revision":0,"fixture":true}`} {
		client := &http.Client{Transport: versionRoundTrip(func(*http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header)}, nil
		})}
		if err := refreshWAVersion(context.Background(), client); err == nil {
			t.Fatal("expected invalid version error")
		}
		if got := store.GetWAVersion(); got != original {
			t.Fatalf("version changed after failed lookup: %v", got)
		}
	}
}

func TestRefreshWAVersionHonorsStartupDeadline(t *testing.T) {
	client := &http.Client{Transport: versionRoundTrip(func(r *http.Request) (*http.Response, error) {
		<-r.Context().Done()
		return nil, r.Context().Err()
	})}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	if err := refreshWAVersion(ctx, client); err == nil {
		t.Fatal("expected timeout")
	}
}

func TestStoreDSNFromEnvDefaultsDatabaseURLToWhatsmeowSchema(t *testing.T) {
	t.Setenv("WABP_WHATSMEOW_STORE_DSN", "")
	t.Setenv("DATABASE_URL", "postgresql://wa_bot:wa_bot@postgres:5432/wa_bot?schema=public")

	got := storeDSNFromEnv()
	want := "postgresql://wa_bot:wa_bot@postgres:5432/wa_bot?schema=whatsmeow"
	if got != want {
		t.Fatalf("storeDSNFromEnv() = %q, want %q", got, want)
	}
}

func TestStoreDSNFromEnvPreservesExplicitWhatsmeowDSN(t *testing.T) {
	t.Setenv("WABP_WHATSMEOW_STORE_DSN", "postgresql://wa_bot:wa_bot@postgres:5432/wa_bot?schema=custom_whatsmeow")
	t.Setenv("DATABASE_URL", "postgresql://wa_bot:wa_bot@postgres:5432/wa_bot?schema=public")

	got := storeDSNFromEnv()
	want := "postgresql://wa_bot:wa_bot@postgres:5432/wa_bot?schema=custom_whatsmeow"
	if got != want {
		t.Fatalf("storeDSNFromEnv() = %q, want %q", got, want)
	}
}
