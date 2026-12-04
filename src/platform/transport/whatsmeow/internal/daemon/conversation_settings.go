package daemon

import (
	"net/http"
	"strings"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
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
	case "inspect":
		result := make(map[string]any)
		if contact, err := client.Store.Contacts.GetContact(ctx, jid); err == nil {
			result["saved"] = contact.FullName != "" || contact.FirstName != ""
			result["firstName"] = contact.FirstName
			result["savedName"] = contact.FullName
			for _, name := range []string{contact.FullName, contact.PushName, contact.BusinessName} {
				if name != "" {
					result["name"] = name
					break
				}
			}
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
		if list == nil || contactIsBlocked(list, jid, pn, lid) != (action == events.BlocklistChangeActionBlock) {
			writeError(w, http.StatusConflict, "WhatsApp did not confirm the requested block status")
			return
		}
		writeGroupSettingsMutationOK(w)
	default:
		writeError(w, http.StatusBadRequest, "unknown contact setting")
	}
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
	default:
		writeError(w, http.StatusBadRequest, "unknown conversation setting: "+strings.TrimSpace(request.Kind))
	}
}
