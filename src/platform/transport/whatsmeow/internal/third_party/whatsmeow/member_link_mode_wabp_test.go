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

func TestGroupPropertyAndSubgroupReadback(t *testing.T) {
	cli := &Client{Log: waLog.Noop}
	attrs := waBinary.Attrs{"id": "12345", "size": "0"}
	node := waBinary.Node{Tag: "group", Attrs: attrs, Content: []waBinary.Node{
		{Tag: "parent"}, {Tag: "allow_non_admin_sub_group_creation"}, {Tag: "allow_admin_reports"},
		{Tag: "member_share_group_history_mode", Content: []byte("all_member_share")}, {Tag: "general_chat"},
	}}
	group, err := cli.parseGroupNode(&node)
	if err != nil || !group.IsParent || !group.AllowNonAdminSubGroupCreation || !group.AllowAdminReports || group.MemberShareHistoryMode != "all_member_share" {
		t.Fatalf("group properties: %#v %v", group, err)
	}
	general, err := parseGroupLinkTargetNode(&node)
	if err != nil || !general.IsGeneralChat || general.IsDefaultSubGroup || general.ParticipantCount == nil || *general.ParticipantCount != 0 {
		t.Fatalf("general group: %#v %v", general, err)
	}
	node.Content = []waBinary.Node{{Tag: "default_sub_group"}, {Tag: "member_share_group_history_mode", Content: []byte("future_value")}}
	delete(attrs, "size")
	announcement, err := parseGroupLinkTargetNode(&node)
	if err != nil || announcement.IsGeneralChat || !announcement.IsDefaultSubGroup || announcement.ParticipantCount != nil {
		t.Fatalf("announcement group: %#v %v", announcement, err)
	}
	group, err = cli.parseGroupNode(&node)
	if err != nil || group.MemberShareHistoryMode != "" || group.AllowAdminReports || group.AllowNonAdminSubGroupCreation {
		t.Fatalf("missing/unknown attributes: %#v %v", group, err)
	}
}
