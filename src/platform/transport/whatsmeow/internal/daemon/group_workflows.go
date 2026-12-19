package daemon

import (
	"fmt"
	"net/http"
	"strings"

	"go.mau.fi/whatsmeow/types"
)

func (s *Server) handleNativeGroupWorkflow(w http.ResponseWriter, r *http.Request) {
	var request struct {
		ChatID  string `json:"chatId"`
		Kind    string `json:"kind"`
		Target  string `json:"target"`
		Message string `json:"messageId"`
	}
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, info, ok := s.groupForMutation(w, r, request.ChatID)
	if !ok {
		return
	}
	role := s.groupCapabilities(info)
	ctx := r.Context()
	switch request.Kind {
	case "past-members":
		if info.IsParent {
			writeError(w, http.StatusBadRequest, "choose an ordinary group")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"items": s.pastGroupMembers(info.JID), "coverage": "observed", "windowDays": 60})
	case "reports":
		if info.IsParent || !role.BotIsAdmin {
			writeError(w, http.StatusForbidden, "the current account must be a group admin")
			return
		}
		ids, err := client.GetReportedGroupMessageIDs(ctx, info.JID)
		if err != nil {
			writeProviderError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"messageIds": ids})
	case "report":
		if info.IsParent || !info.AllowAdminReports {
			writeError(w, http.StatusForbidden, "this group has not enabled reports to admins")
			return
		}
		id, err := groupReportStanza(request.Message, info.JID)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		if err := client.ReportGroupMessageToAdmins(ctx, info.JID, id); err != nil {
			writeProviderError(w, err)
			return
		}
		writeGroupSettingsMutationOK(w)
	case "join-subgroup":
		child, err := parseJID(request.Target)
		if err != nil || child.Server != types.GroupServer || child == info.JID || !info.IsParent {
			writeError(w, http.StatusBadRequest, "choose a group in the selected community")
			return
		}
		children, err := client.GetSubGroups(ctx, info.JID)
		if err != nil {
			writeProviderError(w, err)
			return
		}
		for _, group := range children {
			if group.JID == child {
				pending, err := client.JoinLinkedGroup(ctx, info.JID, child)
				if err != nil {
					writeProviderError(w, err)
					return
				}
				if pending {
					writeJSON(w, http.StatusOK, map[string]any{"status": "pending"})
					return
				}
				err = verifyNativeGroupChange(ctx, func() (bool, error) {
					current, err := client.GetGroupInfo(ctx, child)
					return err == nil && current != nil && current.LinkedParentJID == info.JID && s.groupCapabilities(current).BotIsMember, err
				})
				if err != nil {
					writeProviderError(w, err)
					return
				}
				writeJSON(w, http.StatusOK, map[string]any{"status": "joined"})
				return
			}
		}
		writeError(w, http.StatusForbidden, "the selected group is absent from the community's linked group directory")
	case "transfer-owner":
		if !isCommunityOwner(info, s.currentBotAliasJIDs()) {
			writeError(w, http.StatusForbidden, "the current account must own the community")
			return
		}
		target, err := parseJID(request.Target)
		if err != nil || !isSaveableContactJID(target) {
			writeError(w, http.StatusBadRequest, "choose another community admin")
			return
		}
		target, pn, lid := contactSaveJIDs(ctx, client, target)
		aliases := []types.JID{target, pn, lid}
		for idx := range info.Participants {
			member := &info.Participants[idx]
			if !member.IsAdmin || member.IsSuperAdmin || !groupParticipantMatchesAnyJIDAlias(member, aliases) {
				continue
			}
			if err := client.TransferCommunityOwnership(ctx, info.JID, member.JID); err != nil {
				writeProviderError(w, err)
				return
			}
			if err := verifyNativeGroupChange(ctx, func() (bool, error) {
				fresh, err := client.GetGroupInfo(ctx, info.JID)
				return err == nil && isCommunityOwner(fresh, aliases) && !isCommunityOwner(fresh, s.currentBotAliasJIDs()), err
			}); err != nil {
				writeProviderError(w, err)
				return
			}
			writeGroupSettingsMutationOK(w)
			return
		}
		writeError(w, http.StatusConflict, "the successor must already be a community admin")
	default:
		writeError(w, http.StatusBadRequest, "unknown group workflow")
	}
}

func groupReportStanza(raw string, group types.JID) (string, error) {
	id := strings.TrimSpace(raw)
	if id == "" || len(id) > 160 {
		return "", fmt.Errorf("a message ID is required")
	}
	if strings.HasPrefix(id, "false_") || strings.HasPrefix(id, "true_") {
		target, err := parseSerializedMessageID(id)
		if err != nil || target.chat != group || target.fromMe {
			return "", fmt.Errorf("choose a received message from this group")
		}
		id = target.stanzaID
	}
	return id, nil
}
