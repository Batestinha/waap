// SPDX-License-Identifier: MPL-2.0

package whatsmeow

import (
	"testing"

	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/types"
	waLog "go.mau.fi/whatsmeow/util/log"
)

func TestParseGroupNodeReadsMemberLinkMode(t *testing.T) {
	cli := &Client{Log: waLog.Noop}
	node := func(children ...waBinary.Node) *waBinary.Node {
		return &waBinary.Node{
			Tag: "group",
			Attrs: waBinary.Attrs{
				"id": "120363000000000015", "subject": "fixture", "creation": "1700000000", "s_t": "1700000000",
				"creator": types.NewJID("1", types.HiddenUserServer), "s_o": types.NewJID("1", types.HiddenUserServer),
			},
			Content: children,
		}
	}
	for _, test := range []struct {
		mode string
		want types.GroupMemberLinkMode
	}{
		{"admin_link", types.GroupMemberLinkModeAdmin},
		{"all_member_link", types.GroupMemberLinkModeAllMember},
	} {
		info, err := cli.parseGroupNode(node(waBinary.Node{Tag: "member_link_mode", Content: []byte(test.mode)}))
		if err != nil {
			t.Fatal(err)
		}
		if info.MemberLinkMode != test.want {
			t.Errorf("MemberLinkMode = %q; want %q", info.MemberLinkMode, test.want)
		}
	}
	info, err := cli.parseGroupNode(node())
	if err != nil {
		t.Fatal(err)
	}
	if info.MemberLinkMode != "" {
		t.Errorf("MemberLinkMode without the node = %q; want empty", info.MemberLinkMode)
	}
}

func TestGroupPropertyUpdateResultNeedsConfirmation(t *testing.T) {
	if err := groupPropertyUpdateResult([]byte(`{"xwa2_group_update_property":{"state":"ACTIVE"}}`)); err != nil {
		t.Fatal(err)
	}
	for _, answer := range []string{`{}`, `null`, `{"xwa2_group_update_property":null}`, `{"xwa2_group_update_property":{"state":"SUSPENDED"}}`, `not json`} {
		if err := groupPropertyUpdateResult([]byte(answer)); err == nil {
			t.Errorf("answer %s was taken as a confirmation", answer)
		}
	}
}
