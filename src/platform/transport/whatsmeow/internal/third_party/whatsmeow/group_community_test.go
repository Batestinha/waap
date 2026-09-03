package whatsmeow

import (
	"reflect"
	"testing"

	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/types"
)

func TestDeactivateCommunityNode(t *testing.T) {
	community := types.NewJID("120363409514566205", types.GroupServer)
	want := waBinary.Node{
		Tag: "leave",
		Content: []waBinary.Node{{
			Tag:   "community",
			Attrs: waBinary.Attrs{"id": community},
		}},
	}
	if got := deactivateCommunityNode(community); !reflect.DeepEqual(got, want) {
		t.Fatalf("deactivateCommunityNode() = %#v, want %#v", got, want)
	}
}
