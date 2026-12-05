// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

package whatsmeow

import (
	"testing"

	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/proto/waE2E"
)

func TestPrivateInlineFormReplyStanza(t *testing.T) {
	reply := &waE2E.Message{InteractiveResponseMessage: &waE2E.InteractiveResponseMessage{
		InteractiveResponseMessage: &waE2E.InteractiveResponseMessage_NativeFlowResponseMessage_{
			NativeFlowResponseMessage: &waE2E.InteractiveResponseMessage_NativeFlowResponseMessage{Name: new("form_message")},
		},
	}}
	if getTypeFromMessage(reply) != "media" {
		t.Fatal("expected a media stanza")
	}
	enc := privateMediaAttributes(reply, true)
	if enc["mediatype"] != "native_flow_response" || enc["native_flow_name"] != "form_message" {
		t.Fatalf("incorrect private form classification: %v", enc)
	}
	nodes := (&Client{}).getMessageContent(waBinary.Node{Tag: "participants"}, reply, waBinary.Attrs{"type": "media"}, false, nodeExtraParams{})
	if len(nodes) != 1 || nodes[0].Tag != "participants" {
		t.Fatal("an inline form answer must not include a business prompt classifier")
	}
	if len(privateMediaAttributes(reply, false)) != 0 {
		t.Fatal("group encryption metadata changed")
	}
	reply.GetInteractiveResponseMessage().GetNativeFlowResponseMessage().Name = new("quick_reply")
	if _, ok := privateMediaAttributes(reply, true)["native_flow_name"]; ok || getButtonTypeFromMessage(reply) != "interactive_response" {
		t.Fatal("unrelated response classification changed")
	}
}
