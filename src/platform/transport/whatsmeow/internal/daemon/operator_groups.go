package daemon

import (
	"context"
	"fmt"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"net/http"
	"os"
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
	// unnamed: a member added somebody and WhatsApp did not say whom. The sender is the member who added, never the requester.
	unnamed bool
}

const addedByMember = "non_admin_add"

// A request made by adding is looked up in the group's pending requests; WhatsApp stamps both with the same server clock.
const addedRequestWindow = 30 * time.Second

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
		sender := func(attrs map[string]any) {
			method, _ := change.Attrs["request_method"].(string)
			if own, ok := attrs["request_method"].(string); ok {
				method = own
			}
			if method == addedByMember {
				info.unnamed = true
				return
			}
			add(event.Sender, event.SenderPN)
		}
		if len(participants) == 0 {
			sender(nil)
		}
		for _, participant := range participants {
			note("participant.", participant.Attrs)
			attrs := participant.AttrGetter()
			jid, phone := attrs.OptionalJID("jid"), attrs.OptionalJID("phone_number")
			if len(participants) == 1 && participant.Attrs["jid"] == nil && participant.Attrs["phone_number"] == nil {
				sender(participant.Attrs)
			} else {
				add(jid, phone)
			}
		}
	}
	sort.Strings(info.keys)
	return requesters, info
}

// addedRequesters picks the pending requests that belong to an event which did not name its requester.
func addedRequesters(event *events.GroupInfo, requests []types.GroupParticipantRequest) []types.JID {
	var requesters []types.JID
	for _, request := range requests {
		if request.JID.User == "" || request.RequestMethod != "" && request.RequestMethod != addedByMember {
			continue
		}
		if event.Sender != nil && request.JID.ToNonAD() == event.Sender.ToNonAD() || event.SenderPN != nil && request.JID.ToNonAD() == event.SenderPN.ToNonAD() {
			continue
		}
		if distance := request.RequestedAt.Sub(event.Timestamp).Abs(); distance > addedRequestWindow {
			continue
		}
		requesters = appendUniqueJID(requesters, request.JID.ToNonAD())
	}
	return requesters
}

// The pending list can lag the notification.
var addedRequestLookups = []time.Duration{time.Second, 5 * time.Second, 20 * time.Second}

// publishUnnamedMembershipRequests looks the requester up in the pending requests. If they can't be read or none fits,
// nothing is published: a request that waits is better than a decision about the wrong person.
func (s *Server) publishUnnamedMembershipRequests(event *events.GroupInfo) {
	_, info := membershipRequestDetails(event)
	if !info.unnamed {
		return
	}
	reason := "none of the pending requests fits"
	for _, wait := range addedRequestLookups {
		time.Sleep(wait)
		client, err := s.requireClient()
		if err != nil {
			reason = err.Error()
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		requests, err := client.GetGroupRequestParticipants(ctx, event.JID)
		cancel()
		if err != nil {
			// A refusal (for example a rate limit) is not asked again.
			reason = err.Error()
			break
		}
		if requesters := addedRequesters(event, requests); len(requesters) > 0 {
			for _, change := range participantChanges(event, "membership_request", requesters, info) {
				s.publishParticipantChange(change)
			}
			return
		}
	}
	fmt.Fprintf(os.Stderr, "membership request without a requester: %s\n", reason)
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
