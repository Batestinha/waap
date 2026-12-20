// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

package whatsmeow

import "go.mau.fi/whatsmeow/types"

// WABP: count distinct people from the actual encrypted recipient nodes. In a
// mixed-address send, an unlinked PN could duplicate a LID, so leave the total unknown.
func countGroupRecipients(devices []types.JID, ownPN, ownLID types.JID, lookup func([]types.JID) (map[types.JID]types.JID, error)) int {
	phones := make(map[types.JID]struct{})
	lids := make(map[types.JID]struct{})
	for _, device := range devices {
		jid := device.ToNonAD()
		if jid.IsEmpty() || jid.User == "" {
			return -1
		}
		if jid == ownPN.ToNonAD() || jid == ownLID.ToNonAD() {
			continue
		}
		switch jid.Server {
		case types.DefaultUserServer:
			phones[jid] = struct{}{}
		case types.HiddenUserServer:
			lids[jid] = struct{}{}
		default:
			return -1
		}
	}
	if len(phones) == 0 || len(lids) == 0 {
		return len(phones) + len(lids)
	}
	pns := make([]types.JID, 0, len(phones))
	for pn := range phones {
		pns = append(pns, pn)
	}
	mappings, err := lookup(pns)
	if err != nil {
		return -1
	}
	for _, pn := range pns {
		lid := mappings[pn].ToNonAD()
		if lid.IsEmpty() {
			return -1
		}
		if lid != ownLID.ToNonAD() {
			lids[lid] = struct{}{}
		}
	}
	return len(lids)
}
