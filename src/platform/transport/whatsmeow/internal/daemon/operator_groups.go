package daemon

import (
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"net/http"
	"sort"
	"strings"
	"time"
	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

// The pinned provider exposes created_membership_requests as an unparsed group change.
// Only creations are actionable. Revocations and rejections must never reopen a request.
func membershipRequestParticipants(event *events.GroupInfo) []types.JID {
	requesters, _ := membershipRequestDetails(event)
	return requesters
}

// membershipRequestDetails also reads how the requests were made and which attribute names WhatsApp sent.
type membershipRequestInfo struct {
	method string
	keys   []string
}

func membershipRequestDetails(event *events.GroupInfo) ([]types.JID, membershipRequestInfo) {
	var requesters []types.JID
	var info membershipRequestInfo
	note := func(prefix string, attrs map[string]any) {
		for key, value := range attrs {
			info.keys = appendUniqueString(info.keys, prefix+key)
			if key == "request_method" && info.method == "" {
				if method, ok := value.(string); ok {
					info.method = method
				}
			}
		}
	}
	add := func(primary, alternate *types.JID) {
		for _, jid := range []*types.JID{primary, alternate} {
			if jid != nil && jid.User != "" && (jid.Server == types.DefaultUserServer || jid.Server == types.HiddenUserServer) {
				requesters = appendUniqueJID(requesters, jid.ToNonAD())
				return
			}
		}
	}
	for _, change := range event.UnknownChanges {
		if change == nil || change.Tag != "created_membership_requests" {
			continue
		}
		note("", change.Attrs)
		participants := change.GetChildrenByTag("participant")
		if len(participants) == 0 {
			add(event.Sender, event.SenderPN)
		}
		for _, participant := range participants {
			note("participant.", participant.Attrs)
			attrs := participant.AttrGetter()
			jid, phone := attrs.OptionalJID("jid"), attrs.OptionalJID("phone_number")
			if len(participants) == 1 && participant.Attrs["jid"] == nil && participant.Attrs["phone_number"] == nil {
				add(event.Sender, event.SenderPN)
			} else {
				add(jid, phone)
			}
		}
	}
	sort.Strings(info.keys)
	return requesters, info
}

func appendUniqueString(values []string, value string) []string {
	for _, existing := range values {
		if existing == value {
			return values
		}
	}
	return append(values, value)
}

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
	rows := make([]map[string]any, 0, len(requests))
	for _, request := range requests {
		row := map[string]any{"wid": request.JID.String(), "requestedAt": request.RequestedAt.UTC().Format(time.RFC3339)}
		if request.RequestMethod != "" {
			row["requestMethod"] = request.RequestMethod
		}
		if keys := sortedKeys(request.Attributes); len(keys) > 0 {
			row["attributeKeys"] = keys
		}
		rows = append(rows, row)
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

func sortedKeys(values map[string]string) []string {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}
