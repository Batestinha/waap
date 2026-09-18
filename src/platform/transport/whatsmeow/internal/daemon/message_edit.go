package daemon

import (
	"net/http"
	"strings"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

func (s *Server) handleEditMessage(w http.ResponseWriter, r *http.Request) {
	var request struct {
		MessageID     string             `json:"messageId"`
		Text          string             `json:"text"`
		MentionedWIDs []string           `json:"mentionedWids,omitempty"`
		MentionAll    bool               `json:"mentionAll,omitempty"`
		GroupMentions []rpc.GroupMention `json:"groupMentions,omitempty"`
	}
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	target, err := parseSerializedMessageID(request.MessageID)
	if err != nil || !target.fromMe || strings.TrimSpace(request.Text) == "" || len(request.Text) > 65536 {
		writeError(w, http.StatusBadRequest, "edits require a bot-authored message and bounded nonempty text")
		return
	}
	if request.MentionAll && target.chat.Server != types.GroupServer {
		writeError(w, http.StatusBadRequest, "all-members mentions require a group destination")
		return
	}
	contextInfo, err := sendContextInfo("", false, request.MentionedWIDs, request.MentionAll, request.GroupMentions)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	content := &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String(request.Text), ContextInfo: contextInfo}}
	if _, err := client.SendMessage(r.Context(), target.chat, client.BuildEdit(target.chat, types.MessageID(target.stanzaID), content)); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}
