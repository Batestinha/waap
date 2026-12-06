// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

package whatsmeow

import (
	"context"
	"errors"
	"testing"

	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

func TestEventStanzaClassification(t *testing.T) {
	creation := &waE2E.Message{EventMessage: &waE2E.EventMessage{Name: proto.String("Climb")}}
	response := &waE2E.Message{EncEventResponseMessage: &waE2E.EncEventResponseMessage{}}
	edit := &waE2E.Message{SecretEncryptedMessage: &waE2E.SecretEncryptedMessage{
		SecretEncType: waE2E.SecretEncryptedMessage_EVENT_EDIT.Enum(),
	}}
	for name, testCase := range map[string]struct {
		message *waE2E.Message
		meta    string
		edit    types.EditAttribute
	}{
		"creation": {creation, "creation", types.EditAttributeEmpty},
		"response": {response, "response", types.EditAttributeEmpty},
		"edit":     {edit, "edit", types.EditAttributeMessageEdit},
		"ephemeral response": {
			&waE2E.Message{EphemeralMessage: &waE2E.FutureProofMessage{Message: response}}, "response", types.EditAttributeEmpty,
		},
	} {
		if got := getTypeFromMessage(testCase.message); got != "event" {
			t.Fatalf("%s: stanza type = %q", name, got)
		}
		nodes := (&Client{}).getMessageContent(waBinary.Node{Tag: "participants"}, testCase.message, waBinary.Attrs{"type": "event"}, false, nodeExtraParams{})
		if len(nodes) != 2 || nodes[1].Tag != "meta" || nodes[1].Attrs["event_type"] != testCase.meta {
			t.Fatalf("%s: meta nodes = %+v", name, nodes)
		}
		if got := getEditAttribute(testCase.message); got != testCase.edit {
			t.Fatalf("%s: edit attribute = %q", name, got)
		}
	}
	message := &waE2E.SecretEncryptedMessage{SecretEncType: waE2E.SecretEncryptedMessage_MESSAGE_EDIT.Enum()}
	if getTypeFromMessage(&waE2E.Message{SecretEncryptedMessage: message}) == "event" {
		t.Fatal("a message edit must not be classified as an event")
	}
}

func eventTestClient(secret []byte, creator types.JID) *Client {
	own := types.NewADJID("351920121402", 0, 12)
	return &Client{Store: &store.Device{
		ID:         &own,
		LID:        types.NewJID("118000720031768", types.HiddenUserServer),
		MsgSecrets: eventResponseSecretStore{secret: secret, sender: creator},
	}}
}

func TestEventResponseRoundTripUsesTheCreatorNamespace(t *testing.T) {
	chat := types.NewJID("120363429396203662", types.GroupServer)
	creator := types.NewJID("200000000000001", types.HiddenUserServer)
	secret := []byte("0123456789abcdef0123456789abcdef")
	client := eventTestClient(secret, creator)
	info := &types.MessageInfo{ID: "event-1", MessageSource: types.MessageSource{Chat: chat, Sender: creator, IsGroup: true}}
	encrypted, err := client.EncryptEventResponse(context.Background(), info, &waE2E.EventResponseMessage{
		Response:        waE2E.EventResponseMessage_MAYBE.Enum(),
		TimestampMS:     proto.Int64(1_775_300_700_000),
		ExtraGuestCount: proto.Int32(1),
	})
	if err != nil {
		t.Fatalf("EncryptEventResponse() error = %v", err)
	}
	if encrypted.GetEventCreationMessageKey().GetParticipant() != creator.String() || encrypted.GetEventCreationMessageKey().GetID() != "event-1" {
		t.Fatalf("event key = %+v", encrypted.GetEventCreationMessageKey())
	}
	decrypted, err := client.DecryptEventResponse(context.Background(), &events.Message{
		Info: types.MessageInfo{MessageSource: types.MessageSource{
			Chat: chat, Sender: client.Store.LID, IsGroup: true,
		}},
		Message: &waE2E.Message{EncEventResponseMessage: encrypted},
	})
	if err != nil {
		t.Fatalf("DecryptEventResponse() error = %v", err)
	}
	if decrypted.GetResponse() != waE2E.EventResponseMessage_MAYBE || decrypted.GetExtraGuestCount() != 1 {
		t.Fatalf("decrypted = %+v", decrypted)
	}
	if _, err := client.DecryptEventResponse(context.Background(), &events.Message{
		Info: types.MessageInfo{MessageSource: types.MessageSource{
			Chat: chat, Sender: types.NewJID("351920121402", types.DefaultUserServer), IsGroup: true,
		}},
		Message: &waE2E.Message{EncEventResponseMessage: encrypted},
	}); err == nil {
		t.Fatal("a LID-namespace response must not decrypt as the phone-number responder")
	}
}

func TestEventEditRoundTripCarriesTheReplacementEvent(t *testing.T) {
	chat := types.NewJID("120363429396203662", types.GroupServer)
	creator := types.NewJID("351920121402", types.DefaultUserServer)
	secret := []byte("abcdef0123456789abcdef0123456789")
	client := eventTestClient(secret, creator)
	info := &types.MessageInfo{ID: "event-2", MessageSource: types.MessageSource{Chat: chat, Sender: creator, IsFromMe: true, IsGroup: true}}
	edit, err := client.BuildEventEdit(context.Background(), info, &waE2E.EventMessage{
		Name:       proto.String("Climb"),
		IsCanceled: proto.Bool(true),
		StartTime:  proto.Int64(1_775_400_000),
	})
	if err != nil {
		t.Fatalf("BuildEventEdit() error = %v", err)
	}
	if string(edit.GetMessageContextInfo().GetMessageSecret()) != string(secret) {
		t.Fatal("the edit must carry the event's message secret")
	}
	decrypted, err := client.DecryptSecretEncryptedMessage(context.Background(), &events.Message{
		Info:    types.MessageInfo{MessageSource: types.MessageSource{Chat: chat, Sender: creator, IsFromMe: true, IsGroup: true}},
		Message: edit,
	})
	if err != nil {
		t.Fatalf("DecryptSecretEncryptedMessage() error = %v", err)
	}
	replacement := decrypted.GetProtocolMessage().GetEditedMessage().GetEventMessage()
	if decrypted.GetProtocolMessage().GetType() != waE2E.ProtocolMessage_MESSAGE_EDIT || !replacement.GetIsCanceled() || replacement.GetName() != "Climb" {
		t.Fatalf("decrypted edit = %+v", decrypted)
	}

	stranger := eventTestClient(secret, types.NewJID("351911111111", types.DefaultUserServer))
	if _, err := stranger.BuildEventEdit(context.Background(), info, &waE2E.EventMessage{}); err == nil {
		t.Fatal("only the event creator can edit an event")
	}
	missing := eventTestClient(nil, creator)
	if _, err := missing.BuildEventEdit(context.Background(), info, &waE2E.EventMessage{}); !errors.Is(err, ErrOriginalMessageSecretNotFound) {
		t.Fatalf("missing secret error = %v", err)
	}
}
