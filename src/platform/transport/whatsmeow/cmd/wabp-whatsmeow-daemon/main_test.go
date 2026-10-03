package main

import "testing"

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
