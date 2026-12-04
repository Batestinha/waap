package daemon

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf16"

	"go.mau.fi/whatsmeow"
	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

// Always read the current group, including our participant role, from the server before a mutation.
func (s *Server) groupForMutation(w http.ResponseWriter, r *http.Request, chatID string) (*whatsmeow.Client, *types.GroupInfo, bool) {
	client, chat, ok := s.clientAndChat(w, chatID)
	if !ok {
		return nil, nil, false
	}
	if chat.Server != types.GroupServer || chat.User == "" {
		writeError(w, http.StatusBadRequest, "a group chat is required")
		return nil, nil, false
	}
	info, err := client.GetGroupInfo(r.Context(), chat)
	if err != nil {
		writeProviderError(w, err)
		return nil, nil, false
	}
	if info == nil || info.JID != chat || !s.groupCapabilities(info).BotIsMember {
		writeError(w, http.StatusForbidden, "the current account is not a confirmed group member")
		return nil, nil, false
	}
	return client, info, true
}

type groupPropertyRequest struct {
	ChatID  string `json:"chatId"`
	Enabled *bool  `json:"enabled"`
	Mode    string `json:"mode"`
}

func (s *Server) handleGroupProperty(w http.ResponseWriter, r *http.Request) {
	var request groupPropertyRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	setting := r.PathValue("setting")
	switch setting {
	case "community-member-add", "community-group-create", "report-to-admin", "advanced-chat-privacy":
		if request.Enabled == nil {
			writeError(w, http.StatusBadRequest, "enabled is required")
			return
		}
	case "history-share":
		if request.Mode != "all_member_share" && request.Mode != "admin_share" {
			writeError(w, http.StatusBadRequest, "invalid history share mode")
			return
		}
	default:
		writeError(w, http.StatusNotFound, "unknown group setting")
		return
	}
	s.groupSettingsMu.Lock()
	defer s.groupSettingsMu.Unlock()
	client, info, ok := s.groupForMutation(w, r, request.ChatID)
	if !ok {
		return
	}
	if !s.groupCapabilities(info).BotIsAdmin || (strings.HasPrefix(setting, "community-") && !info.IsParent) {
		writeError(w, http.StatusForbidden, "the setting requires an administrator of the selected group or community")
		return
	}
	var apply func() error
	var matches func(*types.GroupInfo) bool
	ctx := r.Context()
	switch setting {
	case "community-member-add":
		mode := types.GroupMemberAddModeAdmin
		if *request.Enabled {
			mode = types.GroupMemberAddModeAllMember
		}
		matches = func(current *types.GroupInfo) bool { return current.MemberAddMode == mode }
		apply = func() error { return client.SetGroupMemberAddMode(ctx, info.JID, mode) }
	case "community-group-create":
		matches = func(current *types.GroupInfo) bool { return current.AllowNonAdminSubGroupCreation == *request.Enabled }
		apply = func() error { return client.SetCommunityGroupCreatePermission(ctx, info.JID, *request.Enabled) }
	case "advanced-chat-privacy":
		matches = func(current *types.GroupInfo) bool {
			return current.AdvancedChatPrivacy != nil && *current.AdvancedChatPrivacy == *request.Enabled
		}
		apply = func() error { return client.SetGroupAdvancedChatPrivacy(ctx, info.JID, *request.Enabled) }
	case "report-to-admin":
		matches = func(current *types.GroupInfo) bool { return current.AllowAdminReports == *request.Enabled }
		apply = func() error { return client.SetGroupAdminReports(ctx, info.JID, *request.Enabled) }
	case "history-share":
		matches = func(current *types.GroupInfo) bool { return current.MemberShareHistoryMode == request.Mode }
		apply = func() error { return client.SetGroupHistoryShareMode(ctx, info.JID, request.Mode) }
	}
	if !matches(info) {
		if err := apply(); err != nil {
			writeProviderError(w, err)
			return
		}
		if err := verifyNativeGroupChange(ctx, func() (bool, error) {
			current, err := client.GetGroupInfo(ctx, info.JID)
			return err == nil && current != nil && matches(current), err
		}); err != nil {
			writeProviderError(w, err)
			return
		}
	}
	writeGroupSettingsMutationOK(w)
}

func verifyNativeGroupChange(ctx context.Context, read func() (bool, error)) error {
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(500 * time.Millisecond):
			}
		}
		ok, err := read()
		if err != nil {
			return err
		}
		if ok {
			return nil
		}
	}
	return errors.New("WhatsApp acknowledged the change, but its group metadata did not confirm it")
}

func isCommunityOwner(info *types.GroupInfo, aliases []types.JID) bool {
	if info == nil || !info.IsParent {
		return false
	}
	for i := range info.Participants {
		member := &info.Participants[i]
		if member.IsSuperAdmin && groupParticipantMatchesAnyBotAlias(member, aliases) &&
			(info.OwnerJID.IsEmpty() && info.OwnerPN.IsEmpty() || groupParticipantMatchesAnyJIDAlias(member, []types.JID{info.OwnerJID, info.OwnerPN})) {
			return true
		}
	}
	return false
}

func (s *Server) handleDeactivateCommunity(w http.ResponseWriter, r *http.Request) {
	var request rpc.ChatRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, info, ok := s.groupForMutation(w, r, request.ChatID)
	if !ok {
		return
	}
	if !isCommunityOwner(info, s.currentBotAliasJIDs()) {
		writeError(w, http.StatusForbidden, "the current account must own the parent community")
		return
	}
	if err := client.DeactivateCommunity(r.Context(), info.JID); err != nil {
		writeProviderError(w, err)
		return
	}
	// GetGroupInfo returning forbidden can also mean a membership change. Only accept
	// an explicit missing group or metadata showing that the parent was dismantled.
	if err := verifyNativeGroupChange(r.Context(), func() (bool, error) {
		current, err := client.GetGroupInfo(r.Context(), info.JID)
		if errors.Is(err, whatsmeow.ErrGroupNotFound) {
			return true, nil
		}
		return err == nil && current != nil && !current.IsParent, err
	}); err != nil {
		writeProviderError(w, err)
		return
	}
	writeGroupSettingsMutationOK(w)
}

func memberTagMessage(tag string, now time.Time) (*waE2E.Message, whatsmeow.SendRequestExtra, error) {
	tag = strings.TrimSpace(tag)
	if len(utf16.Encode([]rune(tag))) > 30 {
		return nil, whatsmeow.SendRequestExtra{}, errors.New("group member tag must be 30 characters or fewer")
	}
	nodes := []waBinary.Node{{Tag: "meta", Attrs: waBinary.Attrs{"appdata": "member_tag", "tag_reason": "user_update"}}}
	return &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
		Type:        waE2E.ProtocolMessage_GROUP_MEMBER_LABEL_CHANGE.Enum(),
		MemberLabel: &waE2E.MemberLabel{Label: proto.String(tag), LabelTimestamp: proto.Int64(now.Unix())},
	}}, whatsmeow.SendRequestExtra{AdditionalNodes: &nodes}, nil
}

func (s *Server) handleGroupMemberTag(w http.ResponseWriter, r *http.Request) {
	var request struct {
		ChatID string  `json:"chatId"`
		Tag    *string `json:"tag"`
	}
	if err := decodeRequiredJSON(r, &request); err != nil || request.Tag == nil {
		writeError(w, http.StatusBadRequest, "chatId and tag are required")
		return
	}
	message, extra, err := memberTagMessage(*request.Tag, time.Now())
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, info, ok := s.groupForMutation(w, r, request.ChatID)
	if !ok {
		return
	}
	if _, err := client.SendMessage(r.Context(), info.JID, message, extra); err != nil {
		writeProviderError(w, err)
		return
	}
	writeGroupSettingsMutationOK(w)
}
