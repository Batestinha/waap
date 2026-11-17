package daemon

import (
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

// Accepted packs must enter the primary journal and archive without depending
// on a secondary Web client recognizing or echoing this message format.
func (s *Server) observeAcceptedStickerPack(chat types.JID, response whatsmeow.SendResponse, message *waE2E.Message) {
	if message.GetStickerPackMessage() == nil || response.ID == "" {
		return
	}
	sender := response.Sender
	if sender.IsEmpty() {
		sender, _ = parseJID(s.currentBotWid())
	}
	timestamp := response.Timestamp
	if timestamp.IsZero() {
		timestamp = time.Now()
	}
	s.handleWhatsmeowEvent(&events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{Chat: chat, Sender: sender, IsFromMe: true, IsGroup: chat.Server == types.GroupServer},
			ID:            response.ID, Timestamp: timestamp,
		},
		Message: message,
	})
}
