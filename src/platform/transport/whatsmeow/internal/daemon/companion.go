package daemon

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waCompanionReg"
	"go.mau.fi/whatsmeow/proto/waWa6"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
)

// One daemon owns one account or provisional linking session for its lifetime.
// Route choice and the credential store are immutable inside that process.
type CompanionConfig struct {
	RouteKey       string
	Slot           int
	AccountID      string
	SessionID      string
	ApplicationDSN string
}

type companionDevice struct {
	slot int
	key  string
}

func (c CompanionConfig) owner() (string, string, error) {
	if c.Slot < 1 || c.Slot > 65535 || (c.AccountID == "") == (c.SessionID == "") {
		return "", "", errors.New("invalid Whatsmeow companion reservation")
	}
	if c.AccountID != "" {
		return `"accountId"`, c.AccountID, nil
	}
	return `"sessionId"`, c.SessionID, nil
}

type companionReservation struct {
	column, owner, phone string
	pending, applied     sql.NullString
}

func (s *Server) reservation(ctx context.Context, options *StartOptions) (*companionReservation, error) {
	cfg := s.config.Companion
	if cfg == nil {
		return nil, nil
	}
	column, owner, err := cfg.owner()
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(cfg.ApplicationDSN) == "" {
		return nil, errors.New("companion application store is required")
	}
	if s.companionStore == nil {
		db, err := sql.Open("postgres", normalizeStoreDSN(cfg.ApplicationDSN).DSN)
		if err != nil {
			return nil, err
		}
		db.SetMaxOpenConns(2)
		s.companionStore = db
	}
	r := &companionReservation{column: column, owner: owner}
	var catalogue int
	var routeKey string
	err = s.companionStore.QueryRowContext(ctx, `SELECT c."routeKey"::text,c.catalogue,c."pendingKey",c."appliedKey",
        COALESCE(NULLIF(a."phoneNumber",''), CASE WHEN a.wid LIKE '%@s.whatsapp.net' OR a.wid LIKE '%@c.us'
        THEN split_part(split_part(a.wid,'@',1),':',1) END, c."targetNumber",'') FROM "WhatsmeowCompanion" c
        LEFT JOIN "WhatsAppAccount" a ON a.id=c."accountId" WHERE c.slot=$1 AND c.`+column+`=$2`,
		cfg.Slot, owner).Scan(&routeKey, &catalogue, &r.pending, &r.applied, &r.phone)
	if err != nil {
		return nil, fmt.Errorf("resolve companion reservation: %w", err)
	}
	if routeKey != cfg.RouteKey {
		return nil, errors.New("companion route no longer belongs to this reservation")
	}
	if catalogue != 1 {
		return nil, errors.New("unsupported companion catalogue revision")
	}
	r.phone = digitsOnly(r.phone)
	if r.phone != "" {
		for _, number := range []string{options.AccountPhoneNumber, options.ResetPhoneNumber} {
			if number != "" && digitsOnly(number) != r.phone {
				return nil, errors.New("requested number differs from the companion reservation")
			}
		}
		options.AccountPhoneNumber = r.phone
	}
	return r, nil
}

func (c CompanionConfig) commitment() string {
	digest := sha256.Sum256([]byte(c.RouteKey))
	return hex.EncodeToString(digest[:])
}

func publicDeviceKey(device *store.Device) string {
	digest := sha256.Sum256(device.IdentityKey.Pub[:])
	return hex.EncodeToString(digest[:])
}

func (r *companionReservation) selectDevice(devices []*store.Device, options StartOptions) (*store.Device, error) {
	if r != nil {
		// Prefer saved key evidence, including a pairing saved immediately before the linker crashed.
		for _, key := range []sql.NullString{r.pending, r.applied} {
			if !key.Valid {
				continue
			}
			for _, device := range devices {
				if device != nil && device.ID != nil && device.IdentityKey != nil && publicDeviceKey(device) == key.String {
					if r.phone != "" && !whatsmeowJIDMatchesPhone(device.ID, r.phone) {
						return nil, errors.New("saved companion belongs to a different phone")
					}
					return device, nil
				}
			}
		}
		if r.column == `"sessionId"` || digitsOnly(options.AccountPhoneNumber) == "" {
			return nil, nil // No authenticated match in a shared store.
		}
	}
	return selectWhatsmeowDevice(devices, options.AccountPhoneNumber, options.CreateNewDevice)
}

func (s *Server) holdCompanionPairing(ctx context.Context, slot int) error {
	if s.companionLease != nil {
		return nil
	}
	conn, err := s.companionStore.Conn(ctx)
	if err != nil {
		return err
	}
	var held bool
	if err = conn.QueryRowContext(ctx, `SELECT pg_try_advisory_lock(1874934202,$1)`, slot).Scan(&held); err != nil || !held {
		_ = conn.Close()
		if err != nil {
			return err
		}
		return errors.New("another process is pairing this companion")
	}
	s.companionLease = conn
	return nil
}

func (s *Server) prepareCompanion(ctx context.Context, r *companionReservation, device *store.Device) (*companionDevice, error) {
	if r == nil {
		return nil, nil
	}
	binding := &companionDevice{slot: s.config.Companion.Slot, key: publicDeviceKey(device)}
	if device.ID == nil {
		if err := s.holdCompanionPairing(ctx, binding.slot); err != nil {
			return nil, err
		}
		res, err := s.companionStore.ExecContext(ctx, `UPDATE "WhatsmeowCompanion" SET "pendingKey"=$1 WHERE slot=$2 AND `+r.column+`=$3`, binding.key, binding.slot, r.owner)
		if err != nil {
			return nil, err
		}
		if count, err := res.RowsAffected(); err != nil || count != 1 {
			return nil, errors.New("companion reservation changed before pairing")
		}
		return binding, nil
	}
	if r.applied.String == binding.key {
		return binding, nil
	}
	if r.pending.String == binding.key {
		return binding, s.confirmCompanion(ctx, binding, device.ID.String())
	}
	if r.applied.Valid {
		return nil, errors.New("saved credentials belong to a different companion")
	}
	return nil, nil // An existing linked device keeps its metadata until its next natural pairing.
}

// Called by whatsmeow before it persists credentials or acknowledges the pairing.
func (s *Server) acceptsCompanionPair(r *companionReservation, binding *companionDevice, jid types.JID) bool {
	if r.phone != "" && !whatsmeowJIDMatchesPhone(&jid, r.phone) {
		return false
	}
	if r.column != `"sessionId"` {
		return true
	}
	ctx, cancel := context.WithTimeout(s.connectionContext, 3*time.Second)
	defer cancel()
	phone := digitsOnly(jid.User)
	if phone == "" {
		return false
	}
	var available bool
	err := s.companionStore.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM "WhatsmeowCompanion"
        WHERE slot=$1 AND "sessionId"=$2 AND "pendingKey"=$3)
        AND NOT EXISTS (SELECT 1 FROM "WhatsAppAccount" a JOIN "WhatsmeowCompanion" c ON c."accountId"=a.id
        WHERE a."phoneNumber" IN ($4, '+' || $4) OR a.wid IN ($4 || '@s.whatsapp.net', $4 || '@c.us'))`,
		binding.slot, r.owner, binding.key, phone).Scan(&available)
	return err == nil && available
}

func (s *Server) confirmCompanion(ctx context.Context, binding *companionDevice, jid string) error {
	if binding == nil {
		return nil
	}
	result, err := s.companionStore.ExecContext(ctx, `UPDATE "WhatsmeowCompanion" SET "appliedKey"=$1,
		"pendingKey"=NULL,"appliedDevice"=$2 WHERE slot=$3 AND "pendingKey"=$1`, binding.key, jid, binding.slot)
	if err != nil {
		return err
	}
	if n, err := result.RowsAffected(); err != nil || n != 1 {
		var confirmed bool
		if err := s.companionStore.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM "WhatsmeowCompanion"
            WHERE slot=$1 AND "appliedKey"=$2 AND "appliedDevice"=$3)`, binding.slot, binding.key, jid).Scan(&confirmed); err != nil {
			return err
		}
		if !confirmed {
			return errors.New("companion pairing reservation was replaced")
		}
	}
	return nil
}

// The upstream callback supplies fresh crypto and version fields on every handshake.
func configureDesktop(client *whatsmeow.Client, slot int) error {
	model := fmt.Sprintf("WABP Desktop %05d", slot)
	props := proto.CloneOf(store.DeviceProps)
	props.Os = proto.String(model)
	props.Version = &waCompanionReg.DeviceProps_AppVersion{Primary: proto.Uint32(12), Secondary: proto.Uint32(0), Tertiary: proto.Uint32(0)}
	props.PlatformType = waCompanionReg.DeviceProps_CHROME.Enum()
	wire, err := proto.Marshal(props)
	if err != nil {
		return err
	}
	client.QRClientType, _ = pairingDesktop()
	client.GetClientPayload = func() *waWa6.ClientPayload {
		payload := client.Store.GetClientPayload()
		payload.UserAgent.Manufacturer = proto.String("WABP")
		payload.UserAgent.Device = proto.String(model)
		payload.UserAgent.OsVersion = proto.String("12.0.0")
		payload.UserAgent.OsBuildNumber = proto.String("12.0.0")
		payload.WebInfo.Browser = proto.String("Chrome")
		if payload.DevicePairingData != nil {
			payload.DevicePairingData.DeviceProps = wire
		}
		return payload
	}
	return nil
}

func pairingDesktop() (whatsmeow.PairClientType, string) {
	return whatsmeow.PairClientChrome, "Chrome (Linux)"
}
