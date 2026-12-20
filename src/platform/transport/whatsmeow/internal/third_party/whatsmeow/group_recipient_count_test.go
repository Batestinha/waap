package whatsmeow

import (
	"testing"

	"go.mau.fi/whatsmeow/types"
)

func TestWABPGroupRecipientCount(t *testing.T) {
	phone := func(user string, device uint16) types.JID {
		return types.JID{User: user, Server: types.DefaultUserServer, Device: device}
	}
	lid := func(user string, device uint16) types.JID {
		return types.JID{User: user, Server: types.HiddenUserServer, Device: device}
	}
	lookup := func(pns []types.JID) (map[types.JID]types.JID, error) {
		t.Helper()
		for _, pn := range pns {
			if pn.Device != 0 {
				t.Fatal("address resolution must operate on people")
			}
		}
		return map[types.JID]types.JID{phone("2", 0): lid("20", 0)}, nil
	}
	for _, test := range []struct {
		name    string
		devices []types.JID
		want    int
	}{
		{"duplicate devices and both own addresses", []types.JID{phone("1", 0), phone("1", 5), lid("10", 2), phone("2", 0), phone("2", 4), phone("2", 4)}, 1},
		{"known PN and LID are one person", []types.JID{phone("2", 4), lid("20", 1), lid("30", 0)}, 2},
		{"unlinked mixed addresses are ambiguous", []types.JID{phone("3", 1), lid("30", 1)}, -1},
		{"alone in the group", []types.JID{phone("1", 5), lid("10", 0)}, 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			got := countGroupRecipients(test.devices, phone("1", 2), lid("10", 3), lookup)
			if got != test.want {
				t.Fatalf("got %d recipients, want %d", got, test.want)
			}
		})
	}
}
