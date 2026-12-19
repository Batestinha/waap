package daemon

import (
	"encoding/base64"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

func (s *Server) handleNativeAlbumPart(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 12<<20)
	var op struct {
		rpc.SendMediaRequest
		RequestID string `json:"requestId"`
		Kind      string `json:"kind"`
		Images    int    `json:"images"`
		Videos    int    `json:"videos"`
		Index     int    `json:"index"`
	}
	if decodeRequiredJSON(r, &op) != nil || len(op.RequestID) < 1 || len(op.RequestID) > 100 {
		writeError(w, 400, "Invalid album request")
		return
	}
	client, chat, ok := s.clientAndChat(w, op.ChatID)
	if !ok {
		return
	}
	if chat.Server != types.DefaultUserServer && chat.Server != types.HiddenUserServer && chat.Server != types.GroupServer {
		writeError(w, 400, "Invalid album conversation")
		return
	}
	parent, err := idempotentSendRequestExtra(chat, op.RequestID+"/album")
	if err != nil {
		writeError(w, 400, "Invalid album request ID")
		return
	}
	extra := parent
	var message *waE2E.Message
	var quote *waE2E.ContextInfo
	switch op.Kind {
	case "parent":
		if op.Images < 0 || op.Images > 10 || op.Videos < 0 || op.Videos > 10 || op.Images+op.Videos < 2 || op.Images+op.Videos > 10 {
			writeError(w, 400, "Invalid album size")
			return
		}
		quote, err = sendContextInfo(op.QuotedMessageID, op.QuoteRequired, nil, false, nil)
		if err == nil {
			quote, err = s.hydrateSendQuote(r.Context(), chat, quote, op.QuotedMessageID, op.QuoteRequired, nil)
		}
		if err != nil {
			writeCodedError(w, 400, "quote_unavailable", err.Error())
			return
		}
		message = &waE2E.Message{AlbumMessage: &waE2E.AlbumMessage{
			ExpectedImageCount: proto.Uint32(uint32(op.Images)), ExpectedVideoCount: proto.Uint32(uint32(op.Videos)), ContextInfo: quote,
		}}
	case "item":
		if op.Index < 0 || op.Index >= 10 || (op.MimeType != "image/jpeg" && op.MimeType != "image/png" && op.MimeType != "video/mp4") {
			writeError(w, 400, "Invalid album member")
			return
		}
		data, decodeErr := base64.StdEncoding.DecodeString(op.DataBase64)
		if decodeErr != nil || len(data) == 0 || len(data) > 8<<20 {
			writeError(w, 400, "Invalid album media")
			return
		}
		extra, err = idempotentSendRequestExtra(chat, op.RequestID+"/album/"+strconv.Itoa(op.Index))
		if err != nil {
			writeError(w, 400, "Invalid album member request ID")
			return
		}
		contextInfo, err := albumCaptionContext(chat, op.SendMediaRequest)
		if err != nil {
			writeError(w, 400, err.Error())
			return
		}
		request := rpc.SendMediaRequest{Filename: op.Filename, MimeType: op.MimeType, Caption: op.Caption}
		message, err = buildMediaMessage(r.Context(), client, request, data, false, contextInfo)
		if err != nil {
			writeSendError(w, err)
			return
		}
		message.MessageContextInfo = &waE2E.MessageContextInfo{MessageAssociation: &waE2E.MessageAssociation{AssociationType: waE2E.MessageAssociation_MEDIA_ALBUM.Enum(), ParentMessageKey: &waCommon.MessageKey{RemoteJID: proto.String(chat.String()), FromMe: proto.Bool(true), ID: proto.String(parent.ID)}, MessageIndex: proto.Int32(int32(op.Index))}}
	default:
		writeError(w, 400, "Unknown album operation")
		return
	}
	receipt, err := client.SendMessage(r.Context(), chat, message, extra)
	if err != nil {
		writeSendError(w, err)
		return
	}
	s.observeMessage(acceptedAlbumPart(chat, receipt, message, s.currentBotWid()), messageObservationAccepted)
	writeJSON(w, 200, s.quotedSendResponse(chat, receipt, op.QuotedMessageID, quote))
}

func albumCaptionContext(chat types.JID, request rpc.SendMediaRequest) (*waE2E.ContextInfo, error) {
	// UTF-8 needs at most three bytes per UTF-16 code unit in the console.
	if len(request.Caption) > 12000 || len(request.MentionedWIDs) > 1024 ||
		((len(request.MentionedWIDs) > 0 || request.MentionAll) && strings.TrimSpace(request.Caption) == "") ||
		(request.MentionAll && chat.Server != types.GroupServer) {
		return nil, errors.New("invalid album caption or mentions")
	}
	return sendContextInfo("", false, request.MentionedWIDs, request.MentionAll, nil)
}

func acceptedAlbumPart(chat types.JID, receipt whatsmeow.SendResponse, message *waE2E.Message, fallbackSender string) *events.Message {
	sender := receipt.Sender
	if sender.IsEmpty() {
		sender, _ = parseJID(fallbackSender)
	}
	return &events.Message{Info: types.MessageInfo{
		MessageSource: types.MessageSource{Chat: chat, Sender: sender, IsFromMe: true, IsGroup: chat.Server == types.GroupServer},
		ID:            receipt.ID, Timestamp: receipt.Timestamp,
	}, Message: message}
}

// The parent stanza is scoped to the same conversation as the item.
func normalizedAlbumAssociation(event *events.Message, messageType string) *rpc.AlbumAssociation {
	if messageType != "image" && messageType != "video" {
		return nil
	}
	for _, message := range eventMessageCandidates(event) {
		association := message.GetMessageContextInfo().GetMessageAssociation()
		if association.GetAssociationType() != waE2E.MessageAssociation_MEDIA_ALBUM {
			continue
		}
		key := association.GetParentMessageKey()
		id := key.GetID()
		if id == "" || id == string(event.Info.ID) || strings.ContainsAny(id, "_ \t\n\r") {
			continue
		}
		if remote := key.GetRemoteJID(); remote != "" && remote != event.Info.Chat.String() {
			continue
		}
		result := &rpc.AlbumAssociation{ParentStanzaID: id}
		if association.MessageIndex != nil && association.GetMessageIndex() >= 0 {
			result.ItemIndex = association.MessageIndex
		}
		return result
	}
	return nil
}
