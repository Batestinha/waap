package daemon

import (
	"errors"
	"net/http"
	"time"

	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

// Delete the account's conversation through the native app-state owner. The
// cutoff excludes future messages; WABP archive retention is managed separately.
func buildDeleteChatPatch(chatID string, cutoff time.Time) (appstate.PatchInfo, error) {
	chat, err := parseJID(chatID)
	if err != nil {
		return appstate.PatchInfo{}, err
	}
	chat = chat.ToNonAD()
	if chat.Server == types.LegacyUserServer {
		chat.Server = types.DefaultUserServer
	}
	if chat.User == "" || (chat.Server != types.GroupServer && chat.Server != types.DefaultUserServer && chat.Server != types.HiddenUserServer) {
		return appstate.PatchInfo{}, errors.New("chatId must identify a group or private conversation")
	}
	if cutoff.IsZero() {
		return appstate.PatchInfo{}, errors.New("chat deletion requires a fixed cutoff")
	}
	return appstate.BuildDeleteChat(chat, cutoff, nil, false), nil
}

func (s *Server) handleDeleteChat(w http.ResponseWriter, r *http.Request) {
	var request rpc.ChatRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	patch, err := buildDeleteChatPatch(request.ChatID, time.Now())
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	// Do not retry an uncertain mutation or dispatch it through a second provider.
	if err := client.SendAppState(r.Context(), patch); err != nil {
		writeProviderError(w, err)
		return
	}
	s.mu.Lock()
	catalog := s.knownChats
	sameClient := s.client == client
	s.mu.Unlock()
	if sameClient && catalog != nil {
		if jid, err := parseJID(request.ChatID); err == nil {
			catalog.observe(&events.DeleteChat{JID: jid, Timestamp: time.Now()})
		}
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}
