package daemon

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

func TestCommunityOwnerMustBeCurrentParentSuperadmin(t *testing.T) {
	bot := types.NewJID("1", types.HiddenUserServer)
	pn := types.NewJID("100", types.DefaultUserServer)
	other := types.NewJID("2", types.HiddenUserServer)
	info := &types.GroupInfo{OwnerPN: pn, GroupParent: types.GroupParent{IsParent: true}, Participants: []types.GroupParticipant{{JID: bot, PhoneNumber: pn, IsSuperAdmin: true}}}
	if !isCommunityOwner(info, []types.JID{bot}) {
		t.Fatal("owner with confirmed PN/LID was rejected")
	}
	info.OwnerPN = other
	if isCommunityOwner(info, []types.JID{bot}) {
		t.Fatal("different owner")
	}
	info.OwnerPN = pn
	if isCommunityOwner(info, []types.JID{other}) {
		t.Fatal("different member")
	}
	info.IsParent = false
	if isCommunityOwner(info, []types.JID{bot}) {
		t.Fatal("ordinary group")
	}
	info.IsParent = true
	info.Participants[0].IsSuperAdmin = false
	if isCommunityOwner(info, []types.JID{bot}) {
		t.Fatal("ordinary member")
	}
}

func TestNativeMemberTagEnvelope(t *testing.T) {
	for _, tag := range []string{"", "host", strings.Repeat("💡", 15)} {
		msg, extra, err := memberTagMessage(tag, time.Unix(25, 0))
		if err != nil {
			t.Fatal(err)
		}
		pm := msg.GetProtocolMessage()
		if pm.GetType() != waE2E.ProtocolMessage_GROUP_MEMBER_LABEL_CHANGE || pm.GetMemberLabel().GetLabel() != tag || pm.GetMemberLabel().GetLabelTimestamp() != 25 {
			t.Fatal("unexpected member label")
		}
		nodes := *extra.AdditionalNodes
		if len(nodes) != 1 || nodes[0].Tag != "meta" || nodes[0].Attrs["appdata"] != "member_tag" || nodes[0].Attrs["tag_reason"] != "user_update" {
			t.Fatal("missing user-update metadata")
		}
	}
	if _, _, err := memberTagMessage(strings.Repeat("💡", 16), time.Now()); err == nil {
		t.Fatal("oversized UTF-16 label accepted")
	}
}

func TestGroupPictureCenterCropAsJPEG(t *testing.T) {
	source := image.NewRGBA(image.Rect(0, 0, 9, 3))
	for y := 0; y < 3; y++ {
		for x := 0; x < 9; x++ {
			c := color.RGBA{R: 255, A: 255}
			if x >= 3 && x < 6 {
				c = color.RGBA{G: 255, A: 255}
			}
			source.SetRGBA(x, y, c)
		}
	}
	var input bytes.Buffer
	if err := png.Encode(&input, source); err != nil {
		t.Fatal(err)
	}
	data, err := squareGroupJPEG(input.Bytes(), 640)
	if err != nil {
		t.Fatal(err)
	}
	out, err := jpeg.Decode(bytes.NewReader(data))
	if err != nil || out.Bounds().Dx() != 640 || out.Bounds().Dy() != 640 {
		t.Fatalf("JPEG dimensions: %v", err)
	}
	for _, x := range []int{0, 320, 639} {
		r, g, _, _ := out.At(x, 50).RGBA()
		if g <= r {
			t.Fatal("picture was not centered")
		}
	}
	if _, err := squareGroupJPEG([]byte("invalid"), 96); err == nil {
		t.Fatal("invalid image accepted")
	}
}

func TestKnownChatsRequiresCompleteFullSyncAndSeparatesLinkedSessions(t *testing.T) {
	list := &nativeChatList{}
	makeSync := func(kind waHistorySync.HistorySync_HistorySyncType, order, progress uint32, id string, stamp uint64) *events.HistorySync {
		return &events.HistorySync{Data: &waHistorySync.HistorySync{SyncType: kind.Enum(), ChunkOrder: &order, Progress: &progress, Conversations: []*waHistorySync.Conversation{{ID: &id, DisplayName: proto.String("Test"), LastMsgTimestamp: &stamp}}}}
	}
	list.observe(makeSync(waHistorySync.HistorySync_ON_DEMAND, 0, 100, "77@g.us", 100))
	if list.complete || len(list.entries) != 0 {
		t.Fatal("on-demand history reported a complete directory")
	}
	list.observe(makeSync(waHistorySync.HistorySync_FULL, 1, 100, "22@g.us", 100))
	if list.complete {
		t.Fatal("missing first chunk")
	}
	list.observe(makeSync(waHistorySync.HistorySync_FULL, 0, 50, "11@s.whatsapp.net", 99))
	if !list.complete || len(list.entries) != 2 || list.entries["22@g.us"].Context != "group" || list.entries["11@c.us"].Context != "private" {
		t.Fatalf("directory %#v", list.entries)
	}
	list.observe(makeSync(waHistorySync.HistorySync_RECENT, 0, 100, "22@g.us", 40))
	if list.entries["22@g.us"].LastMessageAt.Unix() != 100 {
		t.Fatal("old data replaced a newer timestamp")
	}
	list.observe(&events.DeleteChat{JID: types.NewJID("22", types.GroupServer), Timestamp: time.Unix(100, 0)})
	if _, ok := list.entries["22@g.us"]; ok {
		t.Fatal("deleted chat remained")
	}
	list.observe(makeSync(waHistorySync.HistorySync_RECENT, 0, 100, "22@g.us", 40))
	if _, ok := list.entries["22@g.us"]; ok {
		t.Fatal("old data resurrected a deleted chat")
	}
	list.observe(&events.LoggedOut{})
	if list.complete || len(list.entries) != 0 {
		t.Fatal("linked account data survived logout")
	}
}
