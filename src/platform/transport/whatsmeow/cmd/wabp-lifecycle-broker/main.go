//go:build linux

package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	_ "github.com/lib/pq"
	"golang.org/x/sys/unix"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/lifecyclebroker"
)

func main() {
	var databaseCredential, releaseCredential, manifestCredential string
	flag.StringVar(&databaseCredential, "database-url-file", "", "systemd credential containing the lifecycle role URL")
	flag.StringVar(&releaseCredential, "release-digest-file", "", "systemd credential containing the coordinated release digest")
	flag.StringVar(&manifestCredential, "manifest-digest-file", "", "systemd credential containing the WABP image-manifest digest")
	flag.Parse()
	if flag.NArg() != 0 || databaseCredential == "" || releaseCredential == "" || manifestCredential == "" {
		fatal("all three credential-file flags are required and positional arguments are forbidden")
	}
	databaseURL, err := lifecyclebroker.ReadCredential(databaseCredential)
	if err != nil {
		fatal("read database credential: %v", err)
	}
	releaseHash, err := lifecyclebroker.ReadCredential(releaseCredential)
	if err != nil {
		fatal("read release credential: %v", err)
	}
	manifestHash, err := lifecyclebroker.ReadCredential(manifestCredential)
	if err != nil {
		fatal("read manifest credential: %v", err)
	}
	if err := lifecyclebroker.ValidateLifecycleDatabaseURL(databaseURL); err != nil {
		fatal("validate database credential: %v", err)
	}
	if !lifecyclebroker.ValidReleaseDigest(releaseHash) {
		fatal("coordinated release credential is not an exact sha256 digest")
	}
	if !lifecyclebroker.ValidReleaseDigest(manifestHash) {
		fatal("WABP manifest credential is not an exact sha256 digest")
	}
	database, err := sql.Open("postgres", databaseURL)
	if err != nil {
		fatal("open lifecycle database: %v", err)
	}
	defer database.Close()
	database.SetMaxOpenConns(2)
	database.SetMaxIdleConns(1)
	probe, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := database.PingContext(probe); err != nil {
		fatal("probe lifecycle database: %v", err)
	}
	var databaseUser string
	var transactionReadOnly, statementTimeout, searchPath string
	var canReadView, canCreate, roleSafe, brokerRoleSafe, membershipsSafe, baseTableDenied, ownsNoObjects bool
	if err := database.QueryRowContext(
		probe,
		`SELECT current_user,
  has_table_privilege(current_user, 'public.wabp_lifecycle_runtime_bindings_v1', 'SELECT'),
  has_schema_privilege(current_user, 'public', 'CREATE'),
  current_setting('default_transaction_read_only'),
  current_setting('statement_timeout'),
  current_setting('search_path'),
  (SELECT role.rolcanlogin
          AND role.rolinherit
          AND NOT role.rolsuper
          AND NOT role.rolcreaterole
          AND NOT role.rolcreatedb
          AND NOT role.rolreplication
          AND NOT role.rolbypassrls
          AND role.rolconnlimit = 4
     FROM pg_roles AS role
    WHERE role.rolname = current_user),
  (SELECT NOT role.rolcanlogin
          AND NOT role.rolinherit
          AND NOT role.rolsuper
          AND NOT role.rolcreaterole
          AND NOT role.rolcreatedb
          AND NOT role.rolreplication
          AND NOT role.rolbypassrls
          AND role.rolconnlimit = -1
     FROM pg_roles AS role
    WHERE role.rolname = 'wabp_lifecycle_broker'),
  (SELECT count(*) = 1
           AND bool_and(parent.rolname = 'wabp_lifecycle_broker'
                        AND member.rolname = current_user
                        AND NOT link.admin_option)
      FROM pg_auth_members AS link
      JOIN pg_roles AS parent ON parent.oid = link.roleid
      JOIN pg_roles AS member ON member.oid = link.member
     WHERE parent.rolname IN ('wabp_lifecycle_broker', 'wabp_lifecycle_agent')
        OR member.rolname IN ('wabp_lifecycle_broker', 'wabp_lifecycle_agent')),
  NOT has_table_privilege(
    current_user,
    'public."RuntimeBinding"',
    'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'
  ),
  NOT EXISTS (
    SELECT 1
      FROM pg_class AS object
      JOIN pg_roles AS owner ON owner.oid = object.relowner
     WHERE owner.rolname IN ('wabp_lifecycle_broker', 'wabp_lifecycle_agent')
    UNION ALL
    SELECT 1
      FROM pg_proc AS object
      JOIN pg_roles AS owner ON owner.oid = object.proowner
     WHERE owner.rolname IN ('wabp_lifecycle_broker', 'wabp_lifecycle_agent')
  )`,
	).Scan(
		&databaseUser,
		&canReadView,
		&canCreate,
		&transactionReadOnly,
		&statementTimeout,
		&searchPath,
		&roleSafe,
		&brokerRoleSafe,
		&membershipsSafe,
		&baseTableDenied,
		&ownsNoObjects,
	); err != nil {
		fatal("verify lifecycle database role: %v", err)
	}
	if databaseUser != "wabp_lifecycle_agent" || !canReadView || canCreate ||
		transactionReadOnly != "on" || statementTimeout != "5s" ||
		searchPath != "pg_catalog, public" || !roleSafe ||
		!brokerRoleSafe || !membershipsSafe || !baseTableDenied || !ownsNoObjects {
		fatal("database credential is not the least-privileged wabp_lifecycle_agent role")
	}
	listener, err := activationListener()
	if err != nil {
		fatal("accept systemd socket: %v", err)
	}
	defer listener.Close()
	bindings := lifecyclebroker.PostgresBindings{DB: database}
	executor := &lifecyclebroker.ReleaseExecutor{
		ReleaseRoot:       "/opt/topomare/wabp/current",
		RuntimeConfigRoot: "/etc/topomare/wabp/runtime-bindings",
		ManifestPath:      "/etc/topomare/wabp/release-manifest.json",
		ManifestDigest:    manifestHash,
		CoordinatedDigest: releaseHash,
		RefreshRelease:    true,
		Timeout:           20 * time.Minute,
	}
	recovery := &lifecyclebroker.RecoveryController{
		Bindings: bindings,
		Executor: executor,
		Observer: lifecyclebroker.DockerRecoveryObserver{},
		Logf:     log.Printf,
	}
	handler := lifecyclebroker.Handler{
		ExpectedPeerUID:     62003,
		ExpectedReleaseHash: releaseHash,
		ValidateRelease: func(expected string) error {
			return lifecyclebroker.ValidateConsoleRelease(expected, manifestHash)
		},
		Bindings:       bindings,
		Executor:       executor,
		RecoveryStatus: recovery.Status,
	}
	// The operator console runs with restart "no" and the host sentinel leaves WABP recovery to WABP,
	// so the broker starts it again after a crash (console_recovery.go).
	console := &lifecyclebroker.ConsoleWatchdog{
		Observe: lifecyclebroker.DockerConsoleObserver("whatsapp-bot-platform"),
		Start:   lifecyclebroker.DockerStartContainer,
		TryLock: lifecyclebroker.TryLifecycleLock,
		Logf:    log.Printf,
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	go func() {
		ticker := time.NewTicker(10 * time.Second)
		defer ticker.Stop()
		for {
			if err := recovery.Tick(ctx); err != nil && ctx.Err() == nil {
				log.Printf("recovery observation failed: %v", err)
			}
			if err := console.Tick(ctx); err != nil && ctx.Err() == nil {
				log.Printf("console_recovery observation failed: %v", err)
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
	go func() {
		<-ctx.Done()
		_ = listener.Close()
	}()
	const maximumConcurrentConnections = 16
	slots := make(chan struct{}, maximumConcurrentConnections)
	for {
		select {
		case slots <- struct{}{}:
		case <-ctx.Done():
			return
		}
		connection, err := listener.Accept()
		if err != nil {
			<-slots
			if ctx.Err() != nil {
				return
			}
			fatal("accept connection: %v", err)
		}
		go func() {
			defer func() { <-slots }()
			serve(ctx, handler, connection)
		}()
	}
}

func activationListener() (net.Listener, error) {
	if os.Getenv("LISTEN_PID") != strconv.Itoa(os.Getpid()) || os.Getenv("LISTEN_FDS") != "1" {
		return nil, errors.New("exactly one systemd-activated socket is required")
	}
	file := os.NewFile(3, "wabp-lifecycle.socket")
	if file == nil {
		return nil, errors.New("systemd socket descriptor 3 is unavailable")
	}
	defer file.Close()
	return net.FileListener(file)
}

func peerUID(connection net.Conn) (uint32, error) {
	unixConnection, ok := connection.(*net.UnixConn)
	if !ok {
		return 0, errors.New("lifecycle connection is not a Unix socket")
	}
	raw, err := unixConnection.SyscallConn()
	if err != nil {
		return 0, err
	}
	var credential *unix.Ucred
	var controlErr error
	if err := raw.Control(func(fd uintptr) {
		credential, controlErr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
	}); err != nil {
		return 0, err
	}
	if controlErr != nil {
		return 0, controlErr
	}
	return credential.Uid, nil
}

func serve(parent context.Context, handler lifecyclebroker.Handler, connection net.Conn) {
	defer connection.Close()
	_ = connection.SetDeadline(time.Now().Add(21 * time.Minute))
	uid, err := peerUID(connection)
	if err != nil {
		writeResponse(connection, lifecyclebroker.Response{
			SchemaVersion: lifecyclebroker.ResponseSchema,
			Status:        "failed",
			Output:        "could not validate peer credentials",
		})
		return
	}
	writeResponse(connection, handler.Handle(parent, uid, connection))
}

func writeResponse(writer net.Conn, response lifecyclebroker.Response) {
	encoder := json.NewEncoder(writer)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(response)
}

func fatal(format string, values ...any) {
	fmt.Fprintf(os.Stderr, "wabp lifecycle broker: "+format+"\n", values...)
	os.Exit(1)
}
