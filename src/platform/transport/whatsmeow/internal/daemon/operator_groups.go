package daemon

import (
	"go.mau.fi/whatsmeow/types"
	"net/http"
	"strings"
	"time"
	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

func (s *Server) handleGroupMembershipRequests(w http.ResponseWriter, r *http.Request) {
	info, client, ok := s.groupInfoResponse(w, r)
	if !ok {
		return
	}
	requests, err := client.GetGroupRequestParticipants(r.Context(), info.JID)
	if err != nil {
		writeProviderError(w, err)
		return
	}
	rows := make([]map[string]string, 0, len(requests))
	for _, request := range requests {
		rows = append(rows, map[string]string{"wid": request.JID.String(), "requestedAt": request.RequestedAt.UTC().Format(time.RFC3339)})
	}
	writeJSON(w, http.StatusOK, rows)
}

func (s *Server) handleJoinGroupByInvite(w http.ResponseWriter, r *http.Request) {
	var request struct {
		InviteLink           string                         `json:"inviteLink"`
		NativeMutationPacing *rpc.NativeGroupMutationPacing `json:"nativeMutationPacing,omitempty"`
	}
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if !strings.HasPrefix(request.InviteLink, "https://chat.whatsapp.com/") {
		writeError(w, http.StatusBadRequest, "A WhatsApp group invite link is required.")
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	jid, err := runNativeGroupMutation(r.Context(), s.nativeGroupMutations, request.NativeMutationPacing, func() (types.JID, error) { return client.JoinGroupWithLink(r.Context(), request.InviteLink) })
	if err != nil {
		writeProviderError(w, err)
		return
	}
	// The provider returns a JID for both immediate membership and approval requests.
	// Report joined only when an authoritative roster confirms this account.
	status := "requested"
	if info, readErr := client.GetGroupInfo(r.Context(), jid); readErr == nil {
		aliases := s.currentBotAliasJIDs()
		for idx := range info.Participants {
			if groupParticipantMatchesAnyBotAlias(&info.Participants[idx], aliases) {
				status = "joined"
				break
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]string{"chatId": jid.String(), "status": status})
}
