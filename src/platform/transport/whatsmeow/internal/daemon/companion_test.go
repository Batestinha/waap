package daemon

import (
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waCompanionReg"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
)

func TestCompanionRegistrationAndLogin(t *testing.T) {
	var container sqlstore.Container
	devices := []*store.Device{container.NewDevice(), container.NewDevice()}
	clients := make([]*whatsmeow.Client, len(devices))
	for i, d := range devices {
		clients[i] = whatsmeow.NewClient(d, nil)
		if err := configureDesktop(clients[i], i+1); err != nil {
			t.Fatal(err)
		}
	}
	for i, model := range []string{"WABP Desktop 00001", "WABP Desktop 00002"} {
		d, c := devices[i], clients[i]
		baseline := d.GetClientPayload()
		payload := c.GetClientPayload()
		if payload.UserAgent.GetDevice() != model || payload.UserAgent.GetManufacturer() != "WABP" ||
			payload.WebInfo.GetBrowser() != "Chrome" || baseline.UserAgent.GetDevice() == model {
			t.Fatal("wrong client-scoped metadata")
		}
		var actual waCompanionReg.DeviceProps
		if err := proto.Unmarshal(payload.DevicePairingData.DeviceProps, &actual); err != nil {
			t.Fatal(err)
		}
		if actual.GetOs() != model || actual.GetPlatformType() != waCompanionReg.DeviceProps_CHROME ||
			actual.GetVersion().GetPrimary() != 12 || !proto.Equal(actual.HistorySyncConfig, store.DeviceProps.HistorySyncConfig) {
			t.Fatal("invalid companion properties")
		}
		got, base := payload.DevicePairingData, baseline.DevicePairingData
		if !bytes.Equal(got.BuildHash, base.BuildHash) || !bytes.Equal(got.EIdent, base.EIdent) || !bytes.Equal(got.ESkeySig, base.ESkeySig) {
			t.Fatal("registration credentials or app build changed")
		}
		kind, label := pairingDesktop()
		if c.QRClientType != kind || label != "Chrome (Linux)" {
			t.Fatal("pairing label mismatch")
		}
		jid := types.NewADJID("19990000001", 0, 7)
		d.ID = &jid
		login := c.GetClientPayload()
		if login.UserAgent.GetDevice() != model || login.GetDevice() != 7 || login.DevicePairingData != nil ||
			!proto.Equal(login.UserAgent, payload.UserAgent) {
			t.Fatal("saved-device login metadata changed")
		}
	}
}

func TestCompanionHTTPSUsesOnlyItsWorker(t *testing.T) {
	tls := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "fixture") }))
	defer tls.Close()
	socket := filepath.Join(t.TempDir(), "egress.sock")
	ln, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	target := make(chan string, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		request, err := http.ReadRequest(bufio.NewReader(conn))
		if err != nil {
			return
		}
		target <- request.Method + " " + request.Host
		remote, err := net.Dial("tcp", tls.Listener.Addr().String())
		if err != nil {
			return
		}
		defer remote.Close()
		_, _ = io.WriteString(conn, "HTTP/1.1 200 Connection Established\r\n\r\n")
		go func() { _, _ = io.Copy(remote, conn); _ = remote.Close() }()
		_, _ = io.Copy(conn, remote)
	}()
	client := CompanionHTTPClient(socket)
	client.Timeout = 2 * time.Second
	defer client.CloseIdleConnections()
	transport := client.Transport.(*http.Transport)
	transport.TLSClientConfig = tls.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
	transport.TLSClientConfig.ServerName = "example.com" // httptest's fixture certificate
	resp, err := client.Get("https://media.whatsapp.net/fixture")
	if err != nil {
		t.Fatal(err)
	}
	data, err := io.ReadAll(resp.Body)
	resp.Body.Close()
	if err != nil || string(data) != "fixture" || <-target != "CONNECT media.whatsapp.net:443" {
		t.Fatal("wrong egress path")
	}
	missing := CompanionHTTPClient(filepath.Join(t.TempDir(), "missing"))
	missing.Timeout = time.Second
	if _, err := missing.Get(tls.URL); err == nil {
		t.Fatal("missing worker dialed direct")
	}
}

// The optional integration fixture creates and removes its own account in a disposable database.
func TestCompanionPostgresRecovery(t *testing.T) {
	dsn := os.Getenv("WABP_TEST_COMPANION_POSTGRES")
	if dsn == "" {
		t.Skip("isolated companion fixture database required")
	}
	ctx := context.Background()
	db, err := sql.Open("postgres", normalizeStoreDSN(dsn).DSN)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var database string
	if err := db.QueryRow("SELECT current_database()").Scan(&database); err != nil || database != "wabp_companion_fixture" {
		t.Fatal("requires the disposable wabp_companion_fixture database", err)
	}
	id := fmt.Sprintf("wabp-test-%d", time.Now().UnixNano())
	phone := fmt.Sprintf("1999%07d", time.Now().UnixNano()%10000000)
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err = tx.Exec(`SELECT pg_advisory_xact_lock(1874934201,1)`); err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Exec(`INSERT INTO "WhatsAppAccount"(id,"phoneNumber","updatedAt") VALUES($1,$2,now())`, id, phone); err != nil {
		t.Fatal(err)
	}
	var slot int
	var routeKey string
	err = tx.QueryRow(`INSERT INTO "WhatsmeowCompanion" (slot,"accountId")
        SELECT n,$1 FROM generate_series(1,65535) n WHERE NOT EXISTS (SELECT 1 FROM "WhatsmeowCompanion" c WHERE c.slot=n)
        ORDER BY n LIMIT 1 RETURNING slot,"routeKey"::text`, id).Scan(&slot, &routeKey)
	if err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	defer db.Exec(`DELETE FROM "WhatsAppAccount" WHERE id=$1`, id)
	cfg := Config{Companion: &CompanionConfig{Slot: slot, RouteKey: routeKey, AccountID: id, ApplicationDSN: dsn}}
	s := NewServer(cfg)
	defer s.Close()
	var c sqlstore.Container
	device := c.NewDevice()
	jid := types.NewADJID(phone, 0, 2)
	device.ID = &jid
	opts := StartOptions{}
	res, err := s.reservation(ctx, &opts)
	if err != nil {
		t.Fatal(err)
	}
	if opts.AccountPhoneNumber != jid.User {
		t.Fatal("lost account number")
	}
	legacy, err := s.prepareCompanion(ctx, res, device)
	if s.acceptsCompanionPair(res, nil, types.NewADJID("10000000000", 0, 2)) || !s.acceptsCompanionPair(res, nil, jid) {
		t.Fatal("pairing guard accepted a different phone or rejected the owner")
	}
	if legacy != nil || err != nil {
		t.Fatal("legacy registration was changed", err)
	}
	device.ID = nil
	first, err := s.prepareCompanion(ctx, res, device)
	if err != nil || first == nil {
		t.Fatal("reserve fresh device", err)
	}
	concurrent := NewServer(cfg)
	second, err := concurrent.reservation(ctx, &opts)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = concurrent.prepareCompanion(ctx, second, c.NewDevice()); err == nil {
		t.Fatal("duplicate pairing acquired the reservation")
	}
	concurrent.Close()
	s.Close() // Simulate exit after the credential was saved, before PairSuccess.
	retry := NewServer(cfg)
	defer retry.Close()
	res, err = retry.reservation(ctx, &opts)
	if err != nil {
		t.Fatal(err)
	}
	device.ID = &jid
	selected, err := res.selectDevice([]*store.Device{c.NewDevice(), device}, StartOptions{CreateNewDevice: true})
	if err != nil || selected != device {
		t.Fatal("saved candidate not recovered", err)
	}
	binding, err := retry.prepareCompanion(ctx, res, selected)
	if err != nil || binding.key != first.key {
		t.Fatal("registration not confirmed", err)
	}
	var key string
	var pending sql.NullString
	if err := retry.companionStore.QueryRow(`SELECT "appliedKey","pendingKey" FROM "WhatsmeowCompanion" WHERE slot=$1`, slot).Scan(&key, &pending); err != nil || key != first.key || pending.Valid {
		t.Fatal("unexpected saved registration", err)
	}
	if _, err := retry.reservation(ctx, &StartOptions{ResetPhoneNumber: "19990000001"}); err == nil {
		t.Fatal("cross-account reset accepted")
	}
}
