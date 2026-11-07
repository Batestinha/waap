package daemon

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/types/events"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

// A companion cannot rewrite a collection, so once the server's own snapshot
// fails verification the only repair is the primary device's copy, whose hash
// the library adopts as-is. Requests are spaced out: each one costs the phone
// an upload of the whole collection.
const appStateRecoveryMinInterval = 10 * time.Minute

var errAppStateRecoveryPending = errors.New("app state recovery already requested; wait for the primary device")

type appStateRecoveryState struct {
	RequestedAt      time.Time
	RequestID        string
	CompletedAt      time.Time
	CompletedVersion uint64
	LastError        string
}

func parsePatchName(value string) (appstate.WAPatchName, bool) {
	for _, name := range appstate.AllPatchNames {
		if string(name) == value {
			return name, true
		}
	}
	return "", false
}

func (s *Server) appStateRecoveryFor(name appstate.WAPatchName) *appStateRecoveryState {
	if s.appStateRecovery == nil {
		s.appStateRecovery = map[string]*appStateRecoveryState{}
	}
	state := s.appStateRecovery[string(name)]
	if state == nil {
		state = &appStateRecoveryState{}
		s.appStateRecovery[string(name)] = state
	}
	return state
}

// requestAppStateRecovery sends one recovery request through send, unless one
// went out recently and force is not set.
func (s *Server) requestAppStateRecovery(name appstate.WAPatchName, force bool, send func() (string, error)) (string, error) {
	s.appStateRecoveryMu.Lock()
	state := s.appStateRecoveryFor(name)
	if !force && !state.RequestedAt.IsZero() && time.Since(state.RequestedAt) < appStateRecoveryMinInterval {
		id := state.RequestID
		s.appStateRecoveryMu.Unlock()
		return id, errAppStateRecoveryPending
	}
	state.RequestedAt = time.Now()
	s.appStateRecoveryMu.Unlock()

	id, err := send()

	s.appStateRecoveryMu.Lock()
	defer s.appStateRecoveryMu.Unlock()
	if err != nil {
		state.RequestedAt = time.Time{}
		state.LastError = err.Error()
		return "", err
	}
	state.RequestID = id
	state.LastError = ""
	fmt.Fprintf(os.Stderr, "app state %s: recovery requested from the primary device (%s)\n", name, id)
	return id, nil
}

func sendAppStateRecoveryRequest(ctx context.Context, client *whatsmeow.Client, name appstate.WAPatchName) func() (string, error) {
	return func() (string, error) {
		resp, err := client.SendMessage(ctx, client.Store.GetJID().ToNonAD(), whatsmeow.BuildAppStateRecoveryRequest(name), whatsmeow.SendRequestExtra{Peer: true})
		if err != nil {
			return "", err
		}
		return resp.ID, nil
	}
}

func (s *Server) noteAppStateSync(event *events.AppStateSyncComplete) {
	fmt.Fprintf(os.Stderr, "app state %s synced to v%d (recovery=%v)\n", event.Name, event.Version, event.Recovery)
	if event.Name == appstate.WAPatchRegularLow {
		s.favoriteStickerMu.Lock()
		s.favoriteStickersLoaded = true
		s.favoriteStickerMu.Unlock()
	}
	if !event.Recovery {
		return
	}
	s.appStateRecoveryMu.Lock()
	defer s.appStateRecoveryMu.Unlock()
	state := s.appStateRecoveryFor(event.Name)
	state.CompletedAt = time.Now()
	state.CompletedVersion = event.Version
}

func (s *Server) handleAppStateRecover(w http.ResponseWriter, r *http.Request) {
	var request rpc.AppStateRecoveryRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	name, ok := parsePatchName(request.Collection)
	if !ok {
		writeError(w, http.StatusBadRequest, "unknown app state collection")
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	id, err := s.requestAppStateRecovery(name, request.Force, sendAppStateRecoveryRequest(r.Context(), client, name))
	if errors.Is(err, errAppStateRecoveryPending) {
		writeError(w, http.StatusConflict, err.Error())
		return
	}
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, rpc.AppStateRecoveryResponse{Collection: string(name), RequestID: id})
}

func (s *Server) handleAppStateStatus(w http.ResponseWriter, r *http.Request) {
	name, ok := parsePatchName(r.URL.Query().Get("collection"))
	if !ok {
		writeError(w, http.StatusBadRequest, "unknown app state collection")
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	version, hash, err := client.Store.AppState.GetAppStateVersion(r.Context(), string(name))
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.appStateRecoveryMu.Lock()
	state := *s.appStateRecoveryFor(name)
	s.appStateRecoveryMu.Unlock()
	response := rpc.AppStateStatusResponse{Collection: string(name), Version: version, HasHash: hash != [128]byte{}}
	if !state.RequestedAt.IsZero() {
		response.RecoveryRequestedAt = state.RequestedAt.UTC().Format(time.RFC3339)
		response.RecoveryRequestID = state.RequestID
	}
	if !state.CompletedAt.IsZero() {
		response.RecoveryCompletedAt = state.CompletedAt.UTC().Format(time.RFC3339)
		response.RecoveryVersion = state.CompletedVersion
	}
	response.RecoveryError = state.LastError
	writeJSON(w, http.StatusOK, response)
}
