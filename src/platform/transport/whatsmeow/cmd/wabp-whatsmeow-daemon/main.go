package main

import (
	"context"
	"errors"
	"fmt"
	"github.com/google/uuid"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/store"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/daemon"
)

func main() {
	config := daemon.Config{
		RefreshVersion: refreshWAVersion,
		Addr:           envDefault("WABP_WHATSMEOW_ADDR", "127.0.0.1:32145"),
		StoreDialect:   envDefault("WABP_WHATSMEOW_STORE_DIALECT", "postgres"),
		StoreDSN:       storeDSNFromEnv(),
	}
	if raw := os.Getenv("WABP_COMPANION_SLOT"); raw != "" {
		slot, err := strconv.Atoi(raw)
		if err != nil || slot < 1 || slot > 65535 {
			log.Fatal("invalid companion slot")
		}
		key := os.Getenv("WABP_COMPANION_ROUTE_KEY")
		parsed, err := uuid.Parse(key)
		if err != nil || parsed.String() != key {
			log.Fatal("invalid companion reservation key")
		}
		config.Companion = &daemon.CompanionConfig{Slot: slot, RouteKey: key, AccountID: os.Getenv("WABP_COMPANION_ACCOUNT"), SessionID: os.Getenv("WABP_COMPANION_SESSION"), ApplicationDSN: os.Getenv("DATABASE_URL")}
		switch os.Getenv("WABP_COMPANION_ENFORCE") {
		case "1":
			config.OutboundHTTP = daemon.CompanionHTTPClient(filepath.Join("/run/wabp-companions", key, "egress.sock"))
			// This dedicated process also fetches unencrypted profile previews with net/http.
			http.DefaultClient = config.OutboundHTTP
		case "0":
		default:
			log.Fatal("missing or invalid companion routing policy")
		}
	}
	app := daemon.NewServer(config)
	defer app.Close()

	server := &http.Server{
		Addr:              config.Addr,
		Handler:           app.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	listener, err := net.Listen("tcp", config.Addr)
	if err != nil {
		log.Fatal(err)
	}
	fmt.Printf("WABP_LISTEN %s\n", listener.Addr())
	go func() {
		if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("whatsmeow daemon failed: %v", err)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	<-stop

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if err := server.Shutdown(ctx); err != nil {
		log.Printf("whatsmeow daemon shutdown failed: %v", err)
	}
}

func refreshWAVersion(ctx context.Context, client *http.Client) error {
	version, err := whatsmeow.GetLatestVersion(ctx, client)
	if err != nil {
		return err
	}
	if version == nil || version[2] == 0 {
		return errors.New("invalid WhatsApp version")
	}
	store.SetWAVersion(*version)
	return nil
}

func envDefault(key string, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func storeDSNFromEnv() string {
	if value := os.Getenv("WABP_WHATSMEOW_STORE_DSN"); value != "" {
		return value
	}
	return postgresURLWithSchema(os.Getenv("DATABASE_URL"), "whatsmeow")
}

func postgresURLWithSchema(raw string, schema string) string {
	parsed, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	if parsed.Scheme != "postgres" && parsed.Scheme != "postgresql" {
		return raw
	}
	query := parsed.Query()
	query.Set("schema", schema)
	parsed.RawQuery = query.Encode()
	return parsed.String()
}
