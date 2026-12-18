package daemon

import (
	"reflect"
	"testing"

	"go.mau.fi/whatsmeow/proto/waSyncAction"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
)

func TestNativeChatListEditPreservesTypeAndOrder(t *testing.T) {
	snapshot := &nativeOrganizationSnapshot{lists: map[string]*waSyncAction.LabelEditAction{
		"7": {Name: proto.String("Climbing"), Type: waSyncAction.LabelEditAction_CUSTOM.Enum(), OrderIndex: proto.Int32(3)},
		"9": {Name: proto.String("Business"), Type: waSyncAction.LabelEditAction_BUSINESS.Enum(), OrderIndex: proto.Int32(4)},
	}}
	if _, _, err := prepareChatListEdit(snapshot, nativeOrganizationRequest{Kind: "delete-chat-list", ListID: "9"}); err == nil {
		t.Fatal("business label accepted as a personal list")
	}
	id, action, err := prepareChatListEdit(snapshot, nativeOrganizationRequest{Kind: "rename-chat-list", ListID: "7", Name: " Outdoors "})
	if err != nil || id != "7" || action.GetName() != "Outdoors" || action.GetOrderIndex() != 3 ||
		action.GetType() != waSyncAction.LabelEditAction_CUSTOM || snapshot.lists[id].GetName() != "Climbing" {
		t.Fatalf("unexpected list edit: %q, %v, %v", id, action, err)
	}
	id, action, err = prepareChatListEdit(snapshot, nativeOrganizationRequest{Kind: "create-chat-list", Name: "Home"})
	if err != nil || id != "10" || action.GetOrderIndex() != 5 || !action.GetIsActive() {
		t.Fatalf("unexpected new list: %q, %v, %v", id, action, err)
	}
}

func TestOrganizationListsExposeOnlyPersonalListsForSelectedChat(t *testing.T) {
	jid := types.NewJID("123", types.HiddenUserServer)
	snapshot := &nativeOrganizationSnapshot{
		lists: map[string]*waSyncAction.LabelEditAction{
			"1": {Name: proto.String("Personal"), Type: waSyncAction.LabelEditAction_CUSTOM.Enum()},
			"2": {Name: proto.String("Deleted"), Type: waSyncAction.LabelEditAction_CUSTOM.Enum(), Deleted: proto.Bool(true)},
			"3": {Name: proto.String("Business"), Type: waSyncAction.LabelEditAction_BUSINESS.Enum()},
		},
		members: map[string]map[types.JID]bool{"1": {jid: true}},
	}
	if rows := organizationListsForChat(snapshot, jid); len(rows) != 1 || rows[0]["id"] != "1" || rows[0]["member"] != true {
		t.Fatalf("unexpected lists for chat: %+v", rows)
	}
}

func TestOrganizationSnapshotIncludesAccountMembership(t *testing.T) {
	favorite := types.NewJID("123", types.HiddenUserServer)
	member := types.NewJID("456", types.GroupServer)
	snapshot := &nativeOrganizationSnapshot{
		version: 23, favorites: []types.JID{favorite},
		lists: map[string]*waSyncAction.LabelEditAction{
			"1": {Name: proto.String("Trips"), Type: waSyncAction.LabelEditAction_CUSTOM.Enum()},
			"2": {Name: proto.String("Deleted"), Type: waSyncAction.LabelEditAction_CUSTOM.Enum(), Deleted: proto.Bool(true)},
			"3": {Name: proto.String("Business"), Type: waSyncAction.LabelEditAction_BUSINESS.Enum()},
		},
		members: map[string]map[types.JID]bool{"1": {favorite: false, member: true}, "2": {favorite: true}},
	}
	if got := organizationSnapshot(snapshot, true); !reflect.DeepEqual(got, map[string]any{
		"version": "23", "favorites": []string{favorite.String()},
	}) {
		t.Fatalf("unexpected favourites: %+v", got)
	}
	if got := organizationSnapshot(snapshot, false); !reflect.DeepEqual(got, map[string]any{
		"version": "23", "lists": []map[string]any{{"id": "1", "name": "Trips", "chats": []string{member.String()}}},
	}) {
		t.Fatalf("unexpected lists: %+v", got)
	}
}
