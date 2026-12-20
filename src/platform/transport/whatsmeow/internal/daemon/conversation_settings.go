package daemon

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waServerSync"
	"go.mau.fi/whatsmeow/proto/waSyncAction"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

func (s *Server) handleNativeContactSettings(w http.ResponseWriter, r *http.Request) {
	var request struct {
		WID  string `json:"wid"`
		Kind string `json:"kind"`
	}
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, jid, ok := s.clientAndChat(w, request.WID)
	if !ok {
		return
	}
	ctx := r.Context()
	jid, pn, lid := contactSaveJIDs(ctx, client, jid)
	if !isSaveableContactJID(jid) {
		writeError(w, http.StatusBadRequest, "a user contact is required")
		return
	}
	switch request.Kind {
	case "common-groups":
		groups, err := commonGroups(ctx, client, appendUniqueJID(appendUniqueJID([]types.JID{jid}, pn), lid))
		if err != nil {
			writeProviderError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, groups)
	case "inspect":
		result := make(map[string]any)
		aliases := appendUniqueJID(appendUniqueJID([]types.JID{jid}, pn), lid)
		contact, contactErr := client.Store.Contacts.GetContact(ctx, jid)
		for _, alias := range aliases[1:] {
			if contactErr == nil && isAddressBookContact(contact) {
				break
			}
			if candidate, err := client.Store.Contacts.GetContact(ctx, alias); err == nil && isAddressBookContact(candidate) {
				contact, contactErr = candidate, nil
			}
		}
		if contactErr == nil {
			result["saved"] = isAddressBookContact(contact)
			result["firstName"] = contact.FirstName
			result["savedName"] = contact.FullName
			for _, name := range []string{contact.FullName, contact.PushName, contact.BusinessName} {
				if name != "" {
					result["name"] = name
					break
				}
			}
		}
		if flag := s.getContactSyncFlag(client, aliases); flag != nil {
			result["syncToAddressBook"] = *flag
		}
		if !pn.IsEmpty() {
			result["number"] = pn.User
		}
		if list, err := client.GetBlocklist(ctx, ""); err == nil && list != nil {
			result["blocked"] = contactIsBlocked(list, jid, pn, lid)
		}
		address := jid
		if !pn.IsEmpty() {
			address = pn
		}
		if profiles, err := client.GetUserInfo(ctx, []types.JID{address}); err == nil {
			if native, found := profiles[address]; found {
				if native.Status != "" {
					result["about"] = native.Status
				}
				if native.VerifiedName != nil {
					if data, err := client.GetBusinessProfile(ctx, address); err == nil && data != nil {
						result["businessProfile"] = data
					}
				}
			}
		}
		if photo, err := client.GetProfilePictureInfo(ctx, address, &whatsmeow.GetProfilePictureParams{Preview: true}); err == nil && photo != nil {
			result["profilePictureUrl"] = photo.URL
		}
		result["observedAt"] = time.Now().UTC()
		result["source"] = "whatsmeow"
		writeJSON(w, http.StatusOK, result)
	case "remove":
		s.contactSaveMu.Lock()
		defer s.contactSaveMu.Unlock()
		patch := buildRemoveContactPatch(jid, pn, lid)
		if err := client.FetchAppState(ctx, patch.Type, false, false); err != nil {
			writeProviderError(w, err)
			return
		}
		version, _, err := client.Store.AppState.GetAppStateVersion(ctx, string(patch.Type))
		if err != nil {
			writeProviderError(w, err)
			return
		}
		err = client.SendAppStateAtVersion(ctx, patch, version)
		if err != nil && !errors.Is(err, appstate.ErrNoAppStateMutations) {
			writeProviderError(w, err)
			return
		}
		known, err := isKnownAddressBookContact(ctx, client, jid)
		if err != nil {
			writeProviderError(w, err)
			return
		}
		if known {
			writeError(w, http.StatusConflict, "WhatsApp did not confirm address-book removal")
			return
		}
		writeGroupSettingsMutationOK(w)
	case "block", "unblock":
		action := events.BlocklistChangeAction(request.Kind)
		list, err := client.UpdateBlocklist(ctx, jid, action, "")
		if err != nil {
			writeProviderError(w, err)
			return
		}
		if list == nil {
			list, err = client.GetBlocklist(ctx, "")
		}
		if err != nil {
			writeProviderError(w, err)
			return
		}
		blocked := action == events.BlocklistChangeActionBlock
		if list == nil || contactIsBlocked(list, jid, pn, lid) != blocked {
			writeError(w, http.StatusConflict, "WhatsApp did not confirm the requested block status")
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true, "blocked": blocked})
	default:
		writeError(w, http.StatusBadRequest, "unknown contact setting")
	}
}

type observedContactSyncFlag struct {
	value *bool
	at    time.Time
}

func (s *Server) observeContactSyncFlag(client *whatsmeow.Client, event *events.Contact) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.client != client {
		return
	}
	jid := event.JID.ToNonAD()
	if !event.Timestamp.Before(s.contactSyncFlags[jid].at) {
		var flag *bool
		if event.Action != nil && event.Action.SaveOnPrimaryAddressbook != nil {
			flag = proto.Bool(event.Action.GetSaveOnPrimaryAddressbook())
		}
		s.contactSyncFlags[jid] = observedContactSyncFlag{value: flag, at: event.Timestamp}
	}
}

func (s *Server) getContactSyncFlag(client *whatsmeow.Client, jids []types.JID) *bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.client != client {
		return nil
	}
	var newest observedContactSyncFlag
	for _, jid := range jids {
		if observed := s.contactSyncFlags[jid]; observed.at.After(newest.at) {
			newest = observed
		}
	}
	return newest.value
}

func buildRemoveContactPatch(jid, pn, lid types.JID) appstate.PatchInfo {
	patch := appstate.PatchInfo{Type: appstate.WAPatchCriticalUnblockLow}
	for _, alias := range appendUniqueJID(appendUniqueJID([]types.JID{jid}, pn), lid) {
		if !alias.IsEmpty() {
			patch.Mutations = append(patch.Mutations, appstate.MutationInfo{
				Index: []string{appstate.IndexContact, alias.String()}, Version: 2,
				Value:     &waSyncAction.SyncActionValue{ContactAction: &waSyncAction.ContactAction{}},
				Operation: waServerSync.SyncdMutation_REMOVE,
			})
		}
	}
	return patch
}

func contactIsBlocked(list *types.Blocklist, jids ...types.JID) bool {
	for _, item := range list.Items {
		if !item.Active {
			continue
		}
		for _, jid := range jids {
			if !jid.IsEmpty() && (item.LID.ToNonAD() == jid.ToNonAD() || item.PN.ToNonAD() == jid.ToNonAD()) {
				return true
			}
		}
	}
	return false
}

func (s *Server) handleNativeChatSettings(w http.ResponseWriter, r *http.Request) {
	var request struct {
		ChatID          string `json:"chatId"`
		Kind            string `json:"kind"`
		Until           *int64 `json:"until"`
		DurationSeconds *int   `json:"durationSeconds"`
		Enabled         *bool  `json:"enabled"`
		ListID          string `json:"listId"`
		Name            string `json:"name"`
	}
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, jid, ok := s.clientAndChat(w, request.ChatID)
	if !ok {
		return
	}
	ctx := r.Context()
	jid = jid.ToNonAD()
	if jid.Server == types.LegacyUserServer {
		jid = pnLookupJID(jid)
	}
	if jid.Server != types.GroupServer && !isSaveableContactJID(jid) {
		writeError(w, http.StatusBadRequest, "a user or group chat is required")
		return
	}
	// WhatsApp addresses personal app-state settings by LID when it has a mapping.
	if jid.Server == types.DefaultUserServer {
		lid, err := client.Store.LIDs.GetLIDForPN(ctx, jid)
		if err != nil {
			writeProviderError(w, err)
			return
		}
		if !lid.IsEmpty() {
			jid = lid
		}
	}
	switch request.Kind {
	case "chat-favorites", "set-chat-favorite", "chat-lists", "set-chat-list-member", "create-chat-list", "rename-chat-list", "delete-chat-list":
		s.handleChatOrganization(w, r, client, jid, nativeOrganizationRequest{
			ChatID: request.ChatID, Kind: request.Kind, ListID: request.ListID, Name: request.Name, Enabled: request.Enabled,
		})
	case "inspect":
		settings, err := client.Store.ChatSettings.GetChatSettings(ctx, jid)
		if err != nil {
			writeProviderError(w, err)
			return
		}
		result := map[string]any{"source": "whatsmeow.appstate", "observedAt": time.Now().UTC()}
		if settings.Found {
			result["archived"] = settings.Archived
			result["pinned"] = settings.Pinned
			muted := settings.MutedUntil.After(time.Now())
			result["muted"] = muted
			if muted && !settings.MutedUntil.Equal(store.MutedForever) {
				result["mutedUntil"] = settings.MutedUntil.UnixMilli()
			}
		}
		prefs := s.getConversationPreferences(jid)
		if prefs.Timer != nil {
			result["disappearingSeconds"] = *prefs.Timer
		}
		if prefs.Private != nil {
			result["advancedChatPrivacy"] = *prefs.Private
		}
		writeJSON(w, http.StatusOK, result)
	case "mute", "unmute":
		if request.Until != nil && (*request.Until <= time.Now().UnixMilli() || request.Kind == "unmute") {
			writeError(w, http.StatusBadRequest, "choose a future mute expiry")
			return
		}
		if err := client.SendAppState(ctx, appstate.BuildMuteAbs(jid, request.Kind == "mute", request.Until)); err != nil {
			writeProviderError(w, err)
			return
		}
		writeGroupSettingsMutationOK(w)
	case "disappearing":
		if jid.Server == types.GroupServer || request.DurationSeconds == nil {
			writeError(w, http.StatusBadRequest, "a direct chat and a timer are required")
			return
		}
		switch *request.DurationSeconds {
		case 0, 86400, 604800, 7776000:
		default:
			writeError(w, http.StatusBadRequest, "unsupported disappearing timer")
			return
		}
		if err := client.SetDisappearingTimer(ctx, jid, time.Duration(*request.DurationSeconds)*time.Second, time.Time{}); err != nil {
			writeProviderError(w, err)
			return
		}
		writeGroupSettingsMutationOK(w)
	case "direct-privacy":
		if jid.Server == types.GroupServer || request.Enabled == nil {
			writeError(w, http.StatusBadRequest, "a direct chat and a privacy setting are required")
			return
		}
		now := time.Now()
		setting := &waE2E.Message{LimitSharingMessage: &waE2E.FutureProofMessage{Message: &waE2E.Message{
			ProtocolMessage: &waE2E.ProtocolMessage{
				Type: waE2E.ProtocolMessage_LIMIT_SHARING.Enum(),
				LimitSharing: &waCommon.LimitSharing{
					SharingLimited:               request.Enabled,
					Trigger:                      waCommon.LimitSharing_CHAT_SETTING.Enum(),
					LimitSharingSettingTimestamp: proto.Int64(now.UnixMilli()),
					InitiatedByMe:                proto.Bool(true),
				},
			},
		}}}
		if _, err := client.SendMessage(ctx, jid, setting); err != nil {
			writeProviderError(w, err)
			return
		}
		// A send acknowledgement does not prove that the linked native client applied the policy.
		writeJSON(w, http.StatusOK, map[string]any{"status": "requested"})
	default:
		writeError(w, http.StatusBadRequest, "unknown conversation setting: "+strings.TrimSpace(request.Kind))
	}
}

type observedChatPreferences struct {
	Timer     *uint32
	TimerAt   int64
	Private   *bool
	PrivacyAt int64
}

func appStateChatAddress(ctx context.Context, client *whatsmeow.Client, jid types.JID) types.JID {
	jid = jid.ToNonAD()
	if jid.Server == types.LegacyUserServer {
		jid = pnLookupJID(jid)
	}
	if jid.Server == types.DefaultUserServer {
		if lid, err := client.Store.LIDs.GetLIDForPN(ctx, jid); err == nil && !lid.IsEmpty() {
			return lid
		}
	}
	return jid
}

func (s *Server) observeConversationPreferenceMessage(event *events.Message) {
	if event == nil || !isSaveableContactJID(event.Info.Chat) {
		return
	}
	raw := event.Message
	protocol := raw.GetProtocolMessage()
	if wrapped := raw.GetLimitSharingMessage().GetMessage(); wrapped != nil {
		protocol = wrapped.GetProtocolMessage()
	}
	if protocol == nil {
		return
	}
	switch protocol.GetType() {
	case waE2E.ProtocolMessage_EPHEMERAL_SETTING:
		timestamp := protocol.GetEphemeralSettingTimestamp()
		if timestamp == 0 {
			timestamp = event.Info.Timestamp.Unix()
		}
		s.recordConversationPreferences(event.Info.Chat.ToNonAD(), protocol.EphemeralExpiration, timestamp, nil, 0)
	case waE2E.ProtocolMessage_LIMIT_SHARING:
		limit := protocol.GetLimitSharing()
		if limit == nil {
			return
		}
		timestamp := limit.GetLimitSharingSettingTimestamp()
		if timestamp == 0 {
			timestamp = event.Info.Timestamp.UnixMilli()
		}
		s.recordConversationPreferences(event.Info.Chat.ToNonAD(), nil, 0, limit.SharingLimited, timestamp)
	}
}

func (s *Server) getConversationPreferences(jid types.JID) observedChatPreferences {
	owner := s.currentBotWid()
	s.chatPreferenceMu.Lock()
	defer s.chatPreferenceMu.Unlock()
	if owner == "" || owner != s.chatPreferenceOwner {
		return observedChatPreferences{}
	}
	return s.chatPreferences[jid]
}

func (s *Server) recordConversationPreferences(jid types.JID, timer *uint32, timerAt int64, private *bool, privacyAt int64) {
	if timer == nil && private == nil {
		return
	}
	owner := s.currentBotWid()
	if owner == "" {
		return
	}
	s.chatPreferenceMu.Lock()
	defer s.chatPreferenceMu.Unlock()
	if s.chatPreferenceOwner != owner || s.chatPreferences == nil {
		s.chatPreferences = make(map[types.JID]observedChatPreferences)
		s.chatPreferenceOwner = owner
	}
	current, exists := s.chatPreferences[jid]
	if !exists && len(s.chatPreferences) >= 16_384 {
		return
	}
	if timer != nil && (current.Timer == nil || timerAt > current.TimerAt) {
		current.Timer = proto.Uint32(*timer)
		current.TimerAt = timerAt
	}
	if private != nil && (current.Private == nil || privacyAt > current.PrivacyAt) {
		current.Private = proto.Bool(*private)
		current.PrivacyAt = privacyAt
	}
	s.chatPreferences[jid] = current
}
