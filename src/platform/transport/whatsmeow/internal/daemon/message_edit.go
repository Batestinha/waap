package daemon

import (
	"net/http"
	"strings"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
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
	edit := client.BuildEdit(target.chat, types.MessageID(target.stanzaID), content)
	response, err := client.SendMessage(r.Context(), target.chat, edit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	// The sending device does not receive its own edit as an inbound event.
	// Feed the acknowledged edit through the same durable observation path so
	// its archive projection and later history readback retain the new text.
	s.observeAcceptedMessageMutation(target, response, edit)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) observeAcceptedMessageMutation(target parsedSerializedMessageID, response whatsmeow.SendResponse, message *waE2E.Message) {
	fallbackSender, _ := parseJID(s.currentBotWid())
	s.observeMessage(acceptedMessageMutation(target, response, message, fallbackSender), messageObservationAccepted)
}

func acceptedMessageMutation(target parsedSerializedMessageID, response whatsmeow.SendResponse, message *waE2E.Message, fallbackSender types.JID) *events.Message {
	sender := response.Sender
	if target.fromMe && !target.sender.IsEmpty() {
		sender = target.sender
	}
	if sender.IsEmpty() {
		sender = fallbackSender
	}
	timestamp := response.Timestamp
	if timestamp.IsZero() {
		timestamp = time.Now()
	}
	return &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{Chat: target.chat, Sender: sender, IsFromMe: true, IsGroup: target.chat.Server == types.GroupServer},
			ID:            response.ID, Timestamp: timestamp,
		},
		Message: message, RawMessage: message,
	}
}
