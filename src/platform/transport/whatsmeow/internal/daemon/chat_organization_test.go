package daemon

import (
	"encoding/json"
	"testing"

	"go.mau.fi/whatsmeow/proto/waSyncAction"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"

	"google.golang.org/protobuf/proto"
	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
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

func TestOrganizationAppStatePreservesTimestampsAndRemovals(t *testing.T) {
	favorites := mapChatOrganizationAction(&events.AppState{
		Index: []string{"favorites"}, SyncActionValue: &waSyncAction.SyncActionValue{
			Timestamp: proto.Int64(23), FavoritesAction: &waSyncAction.FavoritesAction{},
		},
	})
	label := mapChatOrganizationAction(&events.AppState{
		Index: []string{"label_edit", "17"}, SyncActionValue: &waSyncAction.SyncActionValue{
			Timestamp: proto.Int64(31), LabelEditAction: &waSyncAction.LabelEditAction{
				Name: proto.String("Trips"), Type: waSyncAction.LabelEditAction_CUSTOM.Enum(), Deleted: proto.Bool(true),
			},
		},
	})
	member := mapChatOrganizationAction(&events.AppState{
		Index: []string{"label_jid", "17", "456@g.us"}, SyncActionValue: &waSyncAction.SyncActionValue{
			Timestamp: proto.Int64(37), LabelAssociationAction: &waSyncAction.LabelAssociationAction{Labeled: proto.Bool(false)},
		},
	})
	if favorites == nil || favorites.At != 23 || favorites.Chats == nil || len(*favorites.Chats) != 0 ||
		label == nil || label.At != 31 || label.Name != nil ||
		member == nil || member.At != 37 || member.ChatID != "456@g.us" || member.Member == nil || *member.Member {
		t.Fatalf("unexpected actions: %+v %+v %+v", favorites, label, member)
	}
	snapshot := &nativeOrganizationSnapshot{version: 53, startedAt: 41, actions: []rpc.ChatOrganizationAction{*label, *member}}
	data, err := json.Marshal(organizationSnapshot(snapshot, false))
	if err != nil || string(data) != `{"actions":[{"kind":"list","at":31,"id":"17","name":null},{"kind":"membership","at":37,"id":"17","name":null,"chatId":"456@g.us","member":false}],"collection":"lists","startedAt":41,"version":"53"}` {
		t.Fatalf("unexpected snapshot: %s, %v", data, err)
	}
}

func TestBusinessLabelAppStateKeepsNameAndPaletteIndex(t *testing.T) {
	label := &waSyncAction.LabelEditAction{
		Name: proto.String("Paid"), Color: proto.Int32(0),
		Type: waSyncAction.LabelEditAction_BUSINESS.Enum(),
	}
	action := func() *rpc.ChatOrganizationAction {
		return mapChatOrganizationAction(&events.AppState{
			Index: []string{"label_edit", "17"}, SyncActionValue: &waSyncAction.SyncActionValue{
				Timestamp: proto.Int64(19), LabelEditAction: label,
			},
		})
	}
	got := action()
	if got.Name != nil || got.BusinessLabel == nil || got.BusinessLabel.Name != "Paid" ||
		got.BusinessLabel.Color == nil || *got.BusinessLabel.Color != 0 {
		t.Fatalf("unexpected business label: %+v", got)
	}
	label.Type = waSyncAction.LabelEditAction_PREDEFINED.Enum()
	label.PredefinedID = proto.Int32(8)
	if got := action(); got.BusinessLabel == nil || got.Name != nil {
		t.Fatalf("predefined business label treated as a personal list: %+v", got)
	}
	label.Type = waSyncAction.LabelEditAction_CUSTOM.Enum()
	if got := action(); got.Name == nil || got.BusinessLabel != nil {
		t.Fatalf("personal list treated as a business label: %+v", got)
	}
	label.Deleted = proto.Bool(true)
	if got := action(); got.BusinessLabel != nil || got.Name != nil {
		t.Fatalf("deleted label is still visible: %+v", got)
	}
}

func TestBusinessLabelMembershipsKeepVerifiedAddressesAndExcludeLists(t *testing.T) {
	lid := types.NewJID("123", types.HiddenUserServer)
	pn := types.NewJID("456", types.DefaultUserServer)
	snapshot := &nativeOrganizationSnapshot{
		lists: map[string]*waSyncAction.LabelEditAction{
			"1": {Name: proto.String("Paid"), Type: waSyncAction.LabelEditAction_BUSINESS.Enum()},
			"2": {Name: proto.String("Personal"), Type: waSyncAction.LabelEditAction_CUSTOM.Enum()},
		},
		members: map[string]map[types.JID]bool{"1": {pn: true}, "2": {lid: true}},
	}
	if got := businessLabelMemberships(snapshot, []types.JID{lid, pn}); len(got) != 1 || len(got["1"]) != 1 || got["1"][0] != pn {
		t.Fatalf("unexpected business label memberships: %+v", got)
	}
}

func TestGroupReportUsesReceivedMessageStanza(t *testing.T) {
	group := types.NewJID("123", types.GroupServer)
	for _, id := range []string{"stanza", "false_123@g.us_stanza_456@lid"} {
		if got, err := groupReportStanza(id, group); err != nil || got != "stanza" {
			t.Fatalf("report target %q returned %q, %v", id, got, err)
		}
	}
	for _, id := range []string{"true_123@g.us_stanza", "false_124@g.us_stanza"} {
		if _, err := groupReportStanza(id, group); err == nil {
			t.Fatalf("unexpected report target %q", id)
		}
	}
}
