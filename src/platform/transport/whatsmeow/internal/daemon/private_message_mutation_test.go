package daemon

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/proto"
	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

func TestEncryptedPrivateReactionUsesEnvelopeChatForArchiveTarget(t *testing.T) {
	own := types.NewJID("111", types.HiddenUserServer)
	peer := types.NewJID("222", types.HiddenUserServer)
	phone := types.NewJID("333", types.DefaultUserServer)
	secrets := historyPollMessageSecretStore{secret: bytes.Repeat([]byte{1}, 32), sender: own}
	sender := whatsmeow.NewClient(&store.Device{ID: &phone, LID: peer, MsgSecrets: secrets}, waLog.Noop)
	root := types.MessageInfo{MessageSource: types.MessageSource{Chat: own, Sender: own}, ID: "original"}
	reaction := sender.BuildReaction(own, own, root.ID, "👍").GetReactionMessage()
	encrypted, err := sender.EncryptReaction(context.Background(), &root, reaction)
	if err != nil {
		t.Fatal(err)
	}
	server := newMessageObservationTestServer()
	server.client = whatsmeow.NewClient(&store.Device{ID: &phone, LID: own, MsgSecrets: secrets}, waLog.Noop)
	event := privateObservationEvent("reaction", &waE2E.Message{EncReactionMessage: encrypted}, time.Now())
	event.Info.Chat, event.Info.Sender = peer, peer
	subscriber, channel := server.broker.Subscribe()
	defer server.broker.Unsubscribe(subscriber)
	server.handleWhatsmeowEvent(event)
	got := receiveBrokerEvent(t, channel).NormalizedMessage
	if got == nil || got.Reaction == nil || got.Reaction.TargetMessageID != "true_222@lid_original" {
		t.Fatal("encrypted reaction did not target the archived message in the peer's chat")
	}
}

func TestPrivateReceivedMutationTargets(t *testing.T) {
	mutations := []struct {
		name string
		raw  func(*waCommon.MessageKey) *waE2E.Message
		id   func(rpc.NormalizedMessage) string
	}{
		{"edit", func(key *waCommon.MessageKey) *waE2E.Message {
			return &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
				Type: waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(), Key: key,
				EditedMessage: &waE2E.Message{Conversation: proto.String("edited")},
			}}
		}, func(message rpc.NormalizedMessage) string { return message.ID }},
		{"revoke", func(key *waCommon.MessageKey) *waE2E.Message {
			return &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{Type: waE2E.ProtocolMessage_REVOKE.Enum(), Key: key}}
		}, func(message rpc.NormalizedMessage) string {
			if message.ReplyTo == nil {
				return ""
			}
			return message.ReplyTo.MessageID
		}},
		{"reaction", func(key *waCommon.MessageKey) *waE2E.Message {
			return &waE2E.Message{ReactionMessage: &waE2E.ReactionMessage{Key: key, Text: proto.String("👍")}}
		}, func(message rpc.NormalizedMessage) string {
			if message.Reaction == nil {
				return ""
			}
			return message.Reaction.TargetMessageID
		}},
	}
	for _, mutation := range mutations {
		for _, address := range []struct{ chat, alt string }{
			{types.HiddenUserServer, types.DefaultUserServer},
			{types.DefaultUserServer, types.HiddenUserServer},
		} {
			for _, actor := range []struct {
				name   string
				device uint16
				own    bool
			}{{"peer", 7, false}, {"own-phone", 0, true}, {"own-device", 25, true}} {
				for _, targetOwn := range []bool{false, true} {
					for _, journal := range []string{"absent", "same-chat", "alternate-chat"} {
						name := fmt.Sprintf("%s/%s/%s/own-target=%v/%s", mutation.name, address.chat, actor.name, targetOwn, journal)
						t.Run(name, func(t *testing.T) {
							server := newMessageObservationTestServer()
							chat := types.NewJID("222", address.chat)
							alternate := types.NewJID("333", address.alt)
							own := types.NewJID("111", address.chat)
							sender, remote := chat, own
							if actor.own {
								sender, remote = own, alternate
							}
							sender.Device = actor.device
							key := &waCommon.MessageKey{RemoteJID: proto.String(remote.String()), ID: proto.String("target"),
								FromMe: proto.Bool(actor.own == targetOwn)}
							event := privateObservationEvent("mutation", mutation.raw(key), time.Now())
							event.Info.Chat, event.Info.Sender, event.Info.IsFromMe = chat, sender, actor.own
							if actor.own {
								event.Info.RecipientAlt = alternate
							} else {
								event.Info.SenderAlt = alternate
							}

							// A matching stanza in the key's remote chat must never win.
							server.messages[remote.String()] = []journalMessage{{
								info: types.MessageInfo{ID: "target"},
								message: rpc.NormalizedMessage{
									ID: serializeMessageID(targetOwn, remote.String(), "target", ""), FromMe: targetOwn,
								},
							}}
							if remote == alternate {
								// The alias is a legitimate lookup only when the target direction agrees.
								server.messages[remote.String()][0].message.FromMe = !targetOwn
							}
							wantChat := chat
							if journal == "alternate-chat" {
								wantChat = alternate
							}
							want := serializeMessageID(targetOwn, wantChat.String(), "target", "")
							if journal != "absent" {
								server.messages[wantChat.String()] = []journalMessage{{
									info:    types.MessageInfo{ID: "target"},
									message: rpc.NormalizedMessage{ID: want, FromMe: targetOwn},
								}}
							}
							if got := mutation.id(server.normalizeMessage(event, false)); got != want {
								t.Fatalf("target = %q, want %q", got, want)
							}
							withoutJournal := serializeMessageID(targetOwn, chat.String(), "target", "")
							if got := mutation.id(normalizeMessage(event, true, own.String(), nil)); got != withoutJournal {
								t.Fatalf("history target = %q, want %q", got, withoutJournal)
							}
						})
					}
				}
			}
		}
	}
}

func TestAcceptedOwnReactionAndRevokePublishOnce(t *testing.T) {
	for _, action := range []string{"reaction", "removal", "revoke", "rejected-reaction", "rejected-revoke"} {
		t.Run(action, func(t *testing.T) {
			server := newMessageObservationTestServer()
			own := types.NewJID("111", types.DefaultUserServer)
			ownLID := types.NewJID("112", types.HiddenUserServer)
			chat := types.NewJID("222", types.HiddenUserServer)
			server.client = &whatsmeow.Client{Store: &store.Device{ID: &own, LID: ownLID}}
			subscriber, channel := server.broker.Subscribe()
			defer server.broker.Unsubscribe(subscriber)
			target := "false_" + chat.String() + "_target"
			isRevoke := strings.HasSuffix(action, "revoke")
			if isRevoke {
				target = "true_" + chat.String() + "_target"
			}
			rejected := strings.HasPrefix(action, "rejected")
			response := whatsmeow.SendResponse{ID: "accepted-mutation", Timestamp: time.Now(), Sender: ownLID}
			var sent *waE2E.Message
			server.textSendMutation = func(_ context.Context, _ *whatsmeow.Client, _ types.JID, message *waE2E.Message, _ whatsmeow.SendRequestExtra) (whatsmeow.SendResponse, error) {
				sent = message
				if rejected {
					return whatsmeow.SendResponse{}, errors.New("send rejected")
				}
				return response, nil
			}
			recorder := httptest.NewRecorder()
			emoji := "👍"
			if action == "removal" {
				emoji = ""
			}
			if isRevoke {
				request := httptest.NewRequest(http.MethodPost, "/v1/messages/delete", strings.NewReader(fmt.Sprintf(`{"messageId":%q}`, target)))
				server.handleDeleteMessage(recorder, request)
			} else {
				server.operateChatMessage(context.Background(), recorder, server.client, chat, chatOperationRequest{
					Action: "react", MessageID: target, Emoji: &emoji,
				})
			}
			if rejected {
				if recorder.Code < 400 || sent == nil {
					t.Fatalf("expected a failed send, status %d", recorder.Code)
				}
				assertNoBrokerEvent(t, channel)
				return
			}
			if recorder.Code != http.StatusOK {
				t.Fatalf("status = %d", recorder.Code)
			}
			got := receiveBrokerEvent(t, channel)
			message := got.NormalizedMessage
			if message == nil || !message.FromMe || got.DeliveryID == "" {
				t.Fatal("expected a durable own message observation")
			}
			if message.FromPrimaryPhone || len(got.ChatStates) != 0 {
				t.Fatal("a provider receipt does not establish primary-phone activity")
			}
			if isRevoke {
				if got.MessageKind != rpc.MessageKindSystem || message.Type != "message_deleted" ||
					message.ReplyTo == nil || message.ReplyTo.MessageID != target {
					t.Fatal("incorrect revoke projection")
				}
			} else if message.Reaction == nil || message.Reaction.TargetMessageID != target ||
				message.Reaction.Emoji != emoji || message.Reaction.Removed != (action == "removal") {
				t.Fatal("incorrect reaction projection")
			}

			// A later echo can carry different PN/LID and device information.
			echo := privateObservationEvent(string(response.ID), sent, response.Timestamp)
			echo.Info.Chat = types.NewJID("333", types.DefaultUserServer)
			echo.Info.RecipientAlt = chat
			echo.Info.Sender, echo.Info.IsFromMe, echo.Info.PushName = own, true, "Own device"
			echo.Info.Sender.Device = 20
			server.handleWhatsmeowEvent(echo)
			assertNoBrokerEvent(t, channel)
		})
	}
}
