package whatsmeow

import (
	"context"
	"testing"

	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"go.mau.fi/whatsmeow/util/gcmutil"
	"google.golang.org/protobuf/proto"
)

type eventResponseSecretStore struct {
	secret []byte
	sender types.JID
}

func (s eventResponseSecretStore) PutMessageSecrets(context.Context, []store.MessageSecretInsert) error {
	return nil
}

func (s eventResponseSecretStore) PutMessageSecret(context.Context, types.JID, types.JID, types.MessageID, []byte) error {
	return nil
}

func (s eventResponseSecretStore) GetMessageSecret(context.Context, types.JID, types.JID, types.MessageID) ([]byte, types.JID, error) {
	return s.secret, s.sender, nil
}

func TestDecryptEventResponseUsesOriginalEventSecret(t *testing.T) {
	chat := types.NewJID("120363429396203662", types.GroupServer)
	originalSender := types.NewJID("351920121402", types.DefaultUserServer)
	responseSender := types.NewJID("118000720031768", types.HiddenUserServer)
	originalMessageID := types.MessageID("event-1")
	baseSecret := []byte("0123456789abcdef0123456789abcdef")
	plaintext, err := proto.Marshal(&waE2E.EventResponseMessage{
		Response:        waE2E.EventResponseMessage_GOING.Enum(),
		TimestampMS:     proto.Int64(1_775_300_700_000),
		ExtraGuestCount: proto.Int32(2),
	})
	if err != nil {
		t.Fatalf("proto.Marshal() error = %v", err)
	}
	secretKey, additionalData := generateMsgSecretKey(
		EncSecretEventResponse,
		responseSender,
		originalMessageID,
		originalSender,
		baseSecret,
	)
	iv := []byte("0123456789ab")
	ciphertext, err := gcmutil.Encrypt(secretKey, iv, plaintext, additionalData)
	if err != nil {
		t.Fatalf("gcmutil.Encrypt() error = %v", err)
	}
	client := &Client{Store: &store.Device{MsgSecrets: eventResponseSecretStore{
		secret: baseSecret,
		sender: originalSender,
	}}}
	event := &events.Message{
		Info: types.MessageInfo{MessageSource: types.MessageSource{
			Chat:    chat,
			Sender:  responseSender,
			IsGroup: true,
		}},
		Message: &waE2E.Message{EncEventResponseMessage: &waE2E.EncEventResponseMessage{
			EventCreationMessageKey: &waCommon.MessageKey{
				RemoteJID:   proto.String(chat.String()),
				Participant: proto.String(originalSender.String()),
				ID:          proto.String(string(originalMessageID)),
			},
			EncPayload: ciphertext,
			EncIV:      iv,
		}},
	}

	got, err := client.DecryptEventResponse(context.Background(), event)
	if err != nil {
		t.Fatalf("DecryptEventResponse() error = %v", err)
	}
	if got.GetResponse() != waE2E.EventResponseMessage_GOING || got.GetExtraGuestCount() != 2 || got.GetTimestampMS() != 1_775_300_700_000 {
		t.Fatalf("DecryptEventResponse() = %#v", got)
	}
}
