package daemon

import (
	"encoding/base64"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
	"net/http"
	"strconv"
	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

func (s *Server) handleNativeAlbumPart(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 12<<20)
	var op struct {
		ChatID    string `json:"chatId"`
		RequestID string `json:"requestId"`
		Kind      string `json:"kind"`
		Images    int    `json:"images"`
		Videos    int    `json:"videos"`
		Index     int    `json:"index"`
		Filename  string `json:"filename"`
		MimeType  string `json:"mimeType"`
		Data      string `json:"dataBase64"`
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
	switch op.Kind {
	case "parent":
		if op.Images < 0 || op.Videos < 0 || op.Images+op.Videos < 2 || op.Images+op.Videos > 10 {
			writeError(w, 400, "Invalid album size")
			return
		}
		message = &waE2E.Message{AlbumMessage: &waE2E.AlbumMessage{ExpectedImageCount: proto.Uint32(uint32(op.Images)), ExpectedVideoCount: proto.Uint32(uint32(op.Videos))}}
	case "item":
		if op.Index < 0 || op.Index >= 10 || (op.MimeType != "image/jpeg" && op.MimeType != "image/png" && op.MimeType != "video/mp4") {
			writeError(w, 400, "Invalid album member")
			return
		}
		data, decodeErr := base64.StdEncoding.DecodeString(op.Data)
		if decodeErr != nil || len(data) == 0 || len(data) > 8<<20 {
			writeError(w, 400, "Invalid album media")
			return
		}
		extra, err = idempotentSendRequestExtra(chat, op.RequestID+"/album/"+strconv.Itoa(op.Index))
		if err != nil {
			writeError(w, 400, "Invalid album member request ID")
			return
		}
		message, err = buildMediaMessage(r.Context(), client, rpc.SendMediaRequest{Filename: op.Filename, MimeType: op.MimeType}, data, false, nil)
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
	writeJSON(w, 200, s.outboundSendResponse(chat, receipt))
}
