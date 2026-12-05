package daemon

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"go.mau.fi/whatsmeow"
	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/encoding/protojson"
)

func nativePromptMessage(variant string, data json.RawMessage) (*waE2E.Message, []waBinary.Node, error) {
	switch variant {
	case "inline_form_response":
		response := &waE2E.InteractiveResponseMessage{}
		if err := protojson.Unmarshal(data, response); err != nil {
			return nil, nil, err
		}
		flow := response.GetNativeFlowResponseMessage()
		ctx := response.GetContextInfo()
		if flow.GetName() != "form_message" || ctx.GetStanzaID() == "" || ctx.GetParticipant() == "" || inlineFormOffer(ctx.GetQuotedMessage().GetInteractiveMessage()) == nil {
			return nil, nil, fmt.Errorf("invalid form reply")
		}
		return &waE2E.Message{InteractiveResponseMessage: response}, nil, nil
	case "buttons":
		buttons := &waE2E.ButtonsMessage{}
		if err := protojson.Unmarshal(data, buttons); err != nil {
			return nil, nil, err
		}
		if len(buttons.GetButtons()) < 1 || len(buttons.GetButtons()) > 3 {
			return nil, nil, fmt.Errorf("expected one to three buttons")
		}
		return &waE2E.Message{DocumentWithCaptionMessage: &waE2E.FutureProofMessage{Message: &waE2E.Message{ButtonsMessage: buttons}}}, nil, nil
	case "list":
		list := &waE2E.ListMessage{}
		if err := protojson.Unmarshal(data, list); err != nil {
			return nil, nil, err
		}
		if len(list.GetSections()) == 0 {
			return nil, nil, fmt.Errorf("list sections required")
		}
		return &waE2E.Message{ListMessage: list}, []waBinary.Node{{Tag: "biz", Content: []waBinary.Node{{Tag: "list", Attrs: waBinary.Attrs{"type": "product_list", "v": "2"}}}}}, nil
	case "form_message", "galaxy_message", "mixed":
		interactive := &waE2E.InteractiveMessage{}
		if err := protojson.Unmarshal(data, interactive); err != nil {
			return nil, nil, err
		}
		buttons := interactive.GetNativeFlowMessage().GetButtons()
		if len(buttons) == 0 || len(buttons) > 3 {
			return nil, nil, fmt.Errorf("invalid native prompt")
		}
		for _, button := range buttons {
			name := button.GetName()
			if variant == "mixed" && name != "quick_reply" && name != "single_select" || variant != "mixed" && name != variant {
				return nil, nil, fmt.Errorf("unexpected button type")
			}
		}
		attrs := waBinary.Attrs{"name": variant}
		if variant == "mixed" {
			attrs["v"] = "9"
		}
		addon := waBinary.Node{Tag: "biz", Content: []waBinary.Node{{Tag: "interactive", Attrs: waBinary.Attrs{"type": "native_flow", "v": "1"},
			Content: []waBinary.Node{{Tag: "native_flow", Attrs: attrs}}}}}
		return &waE2E.Message{InteractiveMessage: interactive}, []waBinary.Node{addon}, nil
	default:
		return nil, nil, fmt.Errorf("unsupported native prompt variant")
	}
}

func (s *Server) handleNativePrompt(w http.ResponseWriter, r *http.Request) {
	var request struct {
		ChatID         string          `json:"chatId"`
		IdempotencyKey string          `json:"idempotencyKey"`
		Variant        string          `json:"variant"`
		Content        json.RawMessage `json:"content"`
	}
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, 400, "Invalid native prompt")
		return
	}
	client, chat, ok := s.clientAndChat(w, request.ChatID)
	if !ok {
		return
	}
	if chat.Server == types.LegacyUserServer {
		chat.Server = types.DefaultUserServer
	}
	if len(request.Content) > 128*1024 || request.IdempotencyKey == "" || (chat.Server != types.DefaultUserServer && chat.Server != types.HiddenUserServer && chat.Server != types.GroupServer) {
		writeError(w, 400, "Invalid prompt destination or content")
		return
	}
	if chat.Server == types.GroupServer && (request.Variant == "form_message" || request.Variant == "galaxy_message" || request.Variant == "inline_form_response") {
		writeError(w, 400, "A private form recipient is required")
		return
	}
	message, nodes, err := nativePromptMessage(request.Variant, request.Content)
	if err != nil {
		writeError(w, 400, err.Error())
		return
	}
	extra, err := idempotentSendRequestExtra(chat, request.IdempotencyKey)
	if err != nil {
		writeError(w, 400, err.Error())
		return
	}
	// Private routing can translate a PN to its LID. A reserved flow intent
	// already includes the binding and destination and must retain its parent.
	if strings.HasPrefix(request.IdempotencyKey, "flow-native-v1:") {
		sum := sha256.Sum256([]byte(request.IdempotencyKey))
		extra.ID = "3EB0" + strings.ToUpper(hex.EncodeToString(sum[:9]))
	}
	if len(nodes) > 0 {
		extra.AdditionalNodes = &nodes
	}
	receipt, err := s.mutateTextSend(r.Context(), client, chat, message, extra)
	if err != nil {
		writeSendError(w, err)
		return
	}
	s.observeAcceptedNativePrompt(chat, receipt, message)
	writeJSON(w, 200, s.outboundSendResponse(chat, receipt))
}

// observeAcceptedNativePrompt archives an acknowledged prompt of any variant.
// WhatsApp does not echo a device's own send back to that device, so without
// this the archive would never see buttons, lists or forms the bot sent. It
// uses the same deduplicating archive path as a socket echo.
func (s *Server) observeAcceptedNativePrompt(chat types.JID, receipt whatsmeow.SendResponse, message *waE2E.Message) {
	if message == nil || receipt.ID == "" || receipt.Timestamp.IsZero() {
		return
	}
	sender := receipt.Sender
	if sender.IsEmpty() {
		sender, _ = parseJID(s.currentBotWid())
	}
	s.observeWhatsAppMessage(&events.Message{Info: types.MessageInfo{
		MessageSource: types.MessageSource{Chat: chat, Sender: sender, IsFromMe: true, IsGroup: chat.Server == types.GroupServer},
		ID:            receipt.ID, Timestamp: receipt.Timestamp,
	}, Message: message})
}
