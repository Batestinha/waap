package daemon

import (
	waE2E "go.mau.fi/whatsmeow/proto/waE2E"
	"google.golang.org/protobuf/proto"
	"testing"
	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

func TestTemplateMentionsPreserveNativeWireContext(t *testing.T) {
	context, err := sendContextInfo("false_123@g.us_quote_456@s.whatsapp.net", true, []string{"456@s.whatsapp.net"}, true,
		[]rpc.GroupMention{{GroupJID: "789@g.us", GroupSubject: "Community walks"}})
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := proto.Marshal(context)
	if err != nil {
		t.Fatal(err)
	}
	decoded := &waE2E.ContextInfo{}
	if err = proto.Unmarshal(encoded, decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.GetNonJIDMentions() != 1 || len(decoded.GetMentionedJID()) != 1 || decoded.GetStanzaID() != "quote" {
		t.Fatalf("missing mention or quote context: %+v", decoded)
	}
	if len(decoded.GetGroupMentions()) != 1 || decoded.GetGroupMentions()[0].GetGroupSubject() != "Community walks" {
		t.Fatalf("missing native group mention: %+v", decoded)
	}
}

func TestTemplateMentionOnlyContextAndInvalidGroup(t *testing.T) {
	context, err := sendContextInfo("", false, nil, true, nil)
	if err != nil || context.GetNonJIDMentions() != 1 {
		t.Fatalf("all-members context dropped: %+v %v", context, err)
	}
	_, err = sendContextInfo("", false, nil, false, []rpc.GroupMention{{GroupJID: "456@s.whatsapp.net", GroupSubject: "Person"}})
	if err == nil {
		t.Fatal("accepted a person address as group mention")
	}
}
