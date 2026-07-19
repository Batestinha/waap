package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"syscall"
	"time"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/daemon"
)

func main() {
	config := daemon.Config{
		Addr:         envDefault("WABP_WHATSMEOW_ADDR", "127.0.0.1:32145"),
		StoreDialect: envDefault("WABP_WHATSMEOW_STORE_DIALECT", "postgres"),
		StoreDSN:     storeDSNFromEnv(),
	}
	app := daemon.NewServer(config)
	defer app.Close()

	server := &http.Server{
		Addr:              config.Addr,
		Handler:           app.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		log.Printf("whatsmeow daemon listening on %s", config.Addr)
		if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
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
