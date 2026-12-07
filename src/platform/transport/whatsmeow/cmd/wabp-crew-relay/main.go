// Command wabp-crew-relay holds each crew role's loopback address and forwards its requests to the crew's
// employer, or to a ready standby worker while the employer is down (internal/crewrelay).
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/crewrelay"
)

func main() {
	var configPath, drainDir string
	flag.StringVar(&configPath, "config", "", "crew relay configuration (JSON, required)")
	flag.StringVar(&drainDir, "drain-dir", "", "a file named after a binding id here takes that bot out by hand")
	flag.Parse()
	if flag.NArg() != 0 {
		fatal("positional arguments are not accepted")
	}
	if configPath == "" {
		fatal("--config is required")
	}
	config, err := crewrelay.LoadConfig(configPath)
	if err != nil {
		fatal("%v", err)
	}
	logger := log.New(os.Stderr, "", 0)
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()

	var wait sync.WaitGroup
	for _, role := range config.Roles {
		relay, err := crewrelay.New(role, crewrelay.Options{DrainDir: drainDir, Logf: logger.Printf})
		if err != nil {
			fatal("role %s: %v", role.Role, err)
		}
		wait.Add(2)
		go func() {
			defer wait.Done()
			relay.Run(ctx)
		}()
		go func(role crewrelay.RoleConfig) {
			defer wait.Done()
			serve(ctx, role, relay, logger)
		}(role)
	}
	wait.Wait()
}

func serve(ctx context.Context, role crewrelay.RoleConfig, relay *crewrelay.Relay, logger *log.Logger) {
	listener, err := listenWhenFree(ctx, role.Listen, logger)
	if err != nil {
		if ctx.Err() == nil {
			fatal("role %s: listen %s: %v", role.Role, role.Listen, err)
		}
		return
	}
	server := &http.Server{Handler: relay, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 120 * time.Second}
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
	}()
	logger.Printf("role=%s listening on %s", role.Role, role.Listen)
	if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
		fatal("role %s: serve: %v", role.Role, err)
	}
}

// listenWhenFree waits while another process holds the address: the relay can start before the employer's own
// runtime gives the port up, and takes it the moment it is free.
func listenWhenFree(ctx context.Context, address string, logger *log.Logger) (net.Listener, error) {
	var waitingSince time.Time
	for {
		listener, err := net.Listen("tcp", address)
		if err == nil {
			if !waitingSince.IsZero() {
				logger.Printf("listen %s: free after %s", address, time.Since(waitingSince).Round(time.Millisecond))
			}
			return listener, nil
		}
		if !errors.Is(err, syscall.EADDRINUSE) {
			return nil, err
		}
		if waitingSince.IsZero() {
			waitingSince = time.Now()
			logger.Printf("listen %s: in use, waiting for it to be free", address)
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(250 * time.Millisecond):
		}
	}
}

func fatal(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "wabp-crew-relay: "+format+"\n", args...)
	os.Exit(1)
}
