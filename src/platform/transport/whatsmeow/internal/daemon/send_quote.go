package daemon

import (
	"context"
	"errors"
	"strings"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

func (s *Server) hydrateSendQuote(ctx context.Context, chat types.JID, info *waE2E.ContextInfo, messageID string, required bool, snapshot *rpc.SendQuoteSnapshot) (*waE2E.ContextInfo, error) {
	if strings.TrimSpace(messageID) == "" {
		if required {
			return s.unavailableSendQuote(info, true)
		}
		return info, nil
	}
	source, err := parseSerializedMessageID(messageID)
	if err != nil || info == nil {
		return s.unavailableSendQuote(info, required)
	}

	entry, found, _ := s.journalMessageByID(messageID)
	sourceAddress := source.chat
	var snapshotKey parsedSerializedMessageID
	if snapshot != nil {
		snapshotKey, err = parseSerializedMessageID(snapshot.MessageID)
		snapshotChat, chatErr := parseJID(snapshot.ChatID)
		if err != nil || chatErr != nil || snapshotKey.stanzaID != source.stanzaID ||
			snapshotKey.fromMe != source.fromMe || snapshot.FromMe != source.fromMe ||
			quoteAddress(snapshotChat) != quoteAddress(snapshotKey.chat) || !s.sameQuoteChat(ctx, snapshotKey.chat, source.chat) {
			snapshot = nil
		} else {
			sourceAddress = snapshotKey.chat
			if !found && snapshot.MessageID != messageID {
				entry, found, _ = s.journalMessageByID(snapshot.MessageID)
			}
		}
	}

	sender := source.sender
	var quoted *waE2E.Message
	if found {
		if journalQuoteExcluded(entry) {
			return s.unavailableSendQuote(info, required)
		}
		if !entry.info.Sender.IsEmpty() {
			sender = entry.info.Sender
		}
		quoted = entry.raw
	}
	if quoted == nil && snapshot != nil {
		if !snapshotKey.sender.IsEmpty() {
			sender = snapshotKey.sender
		} else if author, authErr := parseJID(snapshot.AuthorWID); authErr == nil {
			sender = author
		}
		quoted = snapshotQuoteMessage(snapshot)
	}

	crossChat := !s.sameQuoteChat(ctx, source.chat, chat)
	if crossChat {
		source.sender = quoteAddress(sender)
		if !s.privateQuoteDestinationMatches(source, quoteAddress(chat)) {
			return nil, errors.New("The quoted message must belong to this chat or to the original group sender. Nothing was sent.")
		}
	}
	if quoted == nil || s.sensitiveQuoteExcluded(ctx, source.stanzaID, messageContextInfo(quoted).GetStanzaID()) {
		return s.unavailableSendQuote(info, required)
	}
	privateParticipant := quoteAddress(chat)
	if !crossChat && privateParticipant.Server == types.DefaultUserServer {
		if sourceAddress.Server == types.HiddenUserServer {
			privateParticipant = sourceAddress
		} else if lid := s.knownQuoteLID(ctx, privateParticipant); !lid.IsEmpty() {
			privateParticipant = lid
		}
	}
	if source.fromMe && s.client != nil && s.client.Store != nil {
		store := s.client.Store
		switch {
		case chat.Server == types.GroupServer && !sender.IsEmpty():
			// The journal or archived key records the group participant's actual addressing mode.
		case (privateParticipant.Server == types.HiddenUserServer || sender.Server == types.HiddenUserServer) && !store.LID.IsEmpty():
			sender = store.LID
		case store.ID != nil:
			sender = *store.ID
		}
	} else if !source.fromMe && !crossChat && chat.Server != types.GroupServer {
		sender = privateParticipant
	}
	if sender = quoteAddress(sender); sender.User == "" || (sender.Server != types.DefaultUserServer && sender.Server != types.HiddenUserServer) {
		return s.unavailableSendQuote(info, required)
	}
	info.Participant = proto.String(sender.String())
	info.QuotedMessage = proto.Clone(quoted).(*waE2E.Message)
	info.RemoteJID = nil
	if crossChat {
		info.RemoteJID = proto.String(source.chat.String())
	}
	return info, nil
}

func (s *Server) unavailableSendQuote(info *waE2E.ContextInfo, required bool) (*waE2E.ContextInfo, error) {
	if required {
		return nil, errors.New("The required quoted message is unavailable. Nothing was sent.")
	}
	if s.client != nil && s.client.Log != nil {
		s.client.Log.Warnf("Optional quoted message is unavailable. Sending without the quote.")
	}
	if info != nil {
		info.StanzaID, info.RemoteJID, info.Participant, info.QuotedMessage = nil, nil, nil, nil
		if proto.Size(info) == 0 {
			info = nil
		}
	}
	return info, nil
}

func quoteAddress(jid types.JID) types.JID {
	jid = jid.ToNonAD()
	if jid.Server == types.LegacyUserServer {
		jid.Server = types.DefaultUserServer
	}
	return jid
}

func (s *Server) sameQuoteChat(ctx context.Context, a, b types.JID) bool {
	a, b = quoteAddress(a), quoteAddress(b)
	if a == b {
		return true
	}
	if a.Server == types.HiddenUserServer {
		a, b = b, a
	}
	return a.Server == types.DefaultUserServer && b.Server == types.HiddenUserServer && s.knownQuoteLID(ctx, a) == b
}

func (s *Server) knownQuoteLID(ctx context.Context, pn types.JID) types.JID {
	if s.client == nil || s.client.Store == nil || s.client.Store.LIDs == nil {
		return types.EmptyJID
	}
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	lid, err := s.client.Store.LIDs.GetLIDForPN(ctx, pn)
	if err != nil {
		return types.EmptyJID
	}
	return quoteAddress(lid)
}

func journalQuoteExcluded(entry journalMessage) bool {
	if entry.message.Privacy != nil && entry.message.Privacy.ViewOnce {
		return true
	}
	viewOnce, _ := messageDeliveryPrivacy(entry.raw, 0)
	expiration := messageContextInfo(entry.raw).GetExpiration()
	return viewOnce || expiration > 0 && !entry.info.Timestamp.IsZero() &&
		!time.Now().Before(entry.info.Timestamp.Add(time.Duration(expiration)*time.Second))
}

func (s *Server) sensitiveQuoteExcluded(ctx context.Context, stanzaID, nestedStanzaID string) bool {
	registry, account := s.sensitiveRegistry()
	if registry == nil || account == "" {
		return s.config.StoreDSN != ""
	}
	ids := []string{stanzaID}
	if nestedStanzaID != "" {
		ids = append(ids, nestedStanzaID)
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	blocked, err := registry.ContainsSensitiveMessage(ctx, account, ids)
	return blocked || err != nil
}

func snapshotQuoteMessage(snapshot *rpc.SendQuoteSnapshot) *waE2E.Message {
	// Match the archive's character limit even for callers other than WAAP.
	body := snapshot.Body
	characters := 0
	for offset := range body {
		if characters == 4096 {
			body = body[:offset]
			break
		}
		characters++
	}
	caption := optionalString(body)
	switch snapshot.MessageType {
	case "image":
		return &waE2E.Message{ImageMessage: &waE2E.ImageMessage{Caption: caption}}
	case "video":
		return &waE2E.Message{VideoMessage: &waE2E.VideoMessage{Caption: caption}}
	case "document":
		return &waE2E.Message{DocumentMessage: &waE2E.DocumentMessage{Caption: caption}}
	case "audio", "ptt":
		return &waE2E.Message{AudioMessage: &waE2E.AudioMessage{PTT: proto.Bool(snapshot.MessageType == "ptt")}}
	case "sticker":
		return &waE2E.Message{StickerMessage: &waE2E.StickerMessage{}}
	case "sticker_pack":
		return &waE2E.Message{StickerPackMessage: &waE2E.StickerPackMessage{Caption: caption}}
	}
	if !snapshot.HasMedia && body != "" {
		return &waE2E.Message{Conversation: proto.String(body)}
	}
	return nil
}

func (s *Server) journalAcceptedSend(chat types.JID, receipt whatsmeow.SendResponse, message *waE2E.Message) {
	if receipt.ID == "" {
		return
	}
	sender := receipt.Sender
	if sender.IsEmpty() {
		sender, _ = parseJID(s.currentBotWid())
	}
	s.ingestMessageObservation(&events.Message{Info: types.MessageInfo{
		MessageSource: types.MessageSource{Chat: chat, Sender: sender, IsFromMe: true, IsGroup: chat.Server == types.GroupServer},
		ID:            receipt.ID, Timestamp: receipt.Timestamp,
	}, Message: message}, messageObservationOutbound)
}

func (s *Server) quotedSendResponse(chat types.JID, receipt whatsmeow.SendResponse, messageID string, info *waE2E.ContextInfo) rpc.OutboundSendResponse {
	response := s.outboundSendResponse(chat, receipt)
	response.QuoteDropped = strings.TrimSpace(messageID) != "" && info.GetQuotedMessage() == nil
	return response
}
