package whatsmeow

import (
	"testing"

	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/types"
)

func TestLinkGroupNodeUsesCurrentLinksEnvelope(t *testing.T) {
	child := types.NewJID("120363411482219779", types.GroupServer)
	node := linkGroupNode(child)

	if node.Tag != "links" {
		t.Fatalf("expected links envelope, got %q", node.Tag)
	}
	links, ok := node.Content.([]waBinary.Node)
	if !ok || len(links) != 1 {
		t.Fatalf("expected one link node, got %#v", node.Content)
	}
	link := links[0]
	if link.Tag != "link" {
		t.Fatalf("expected link child, got %q", link.Tag)
	}
	if link.Attrs["link_type"] != string(types.GroupLinkChangeTypeSub) {
		t.Fatalf("unexpected link_type: %#v", link.Attrs["link_type"])
	}
	groups, ok := link.Content.([]waBinary.Node)
	if !ok || len(groups) != 1 {
		t.Fatalf("expected one group node, got %#v", link.Content)
	}
	if groups[0].Tag != "group" || groups[0].Attrs["jid"] != child {
		t.Fatalf("unexpected group node: %#v", groups[0])
	}
}

func TestUnlinkGroupNodeUsesCurrentDirectEnvelope(t *testing.T) {
	child := types.NewJID("120363411482219779", types.GroupServer)
	node := unlinkGroupNode(child)

	if node.Tag != "unlink" {
		t.Fatalf("expected unlink envelope, got %q", node.Tag)
	}
	if node.Attrs["unlink_type"] != string(types.GroupLinkChangeTypeSub) {
		t.Fatalf("unexpected unlink_type: %#v", node.Attrs["unlink_type"])
	}
	groups, ok := node.Content.([]waBinary.Node)
	if !ok || len(groups) != 1 {
		t.Fatalf("expected one group node, got %#v", node.Content)
	}
	if groups[0].Tag != "group" || groups[0].Attrs["jid"] != child {
		t.Fatalf("unexpected group node: %#v", groups[0])
	}
}
