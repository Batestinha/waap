package daemon

import (
	"context"
	"errors"
	"testing"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/types"
)

type communityMembershipFixture struct {
	groups map[types.JID]*types.GroupInfo
	links  []*types.GroupLinkTarget
}

func (f communityMembershipFixture) GetGroupInfo(_ context.Context, jid types.JID) (*types.GroupInfo, error) {
	if info := f.groups[jid]; info != nil {
		return info, nil
	}
	return nil, errors.New("missing group")
}

func (f communityMembershipFixture) GetSubGroups(context.Context, types.JID) ([]*types.GroupLinkTarget, error) {
	return f.links, nil
}

func membershipFixture() (communityMembershipFixture, *types.GroupInfo, *types.GroupInfo) {
	parent := &types.GroupInfo{JID: types.NewJID("100", types.GroupServer), GroupParent: types.GroupParent{IsParent: true}}
	announcement := &types.GroupInfo{
		JID:               types.NewJID("101", types.GroupServer),
		GroupLinkedParent: types.GroupLinkedParent{LinkedParentJID: parent.JID},
		GroupIsDefaultSub: types.GroupIsDefaultSub{IsDefaultSubGroup: true},
		GroupAnnounce:     types.GroupAnnounce{IsAnnounce: true},
	}
	return communityMembershipFixture{
		groups: map[types.JID]*types.GroupInfo{parent.JID: parent, announcement.JID: announcement},
		links:  []*types.GroupLinkTarget{{JID: announcement.JID, GroupIsDefaultSub: types.GroupIsDefaultSub{IsDefaultSubGroup: true}}},
	}, parent, announcement
}

func TestCommunityParticipantAddTargetsVerifiedAnnouncements(t *testing.T) {
	f, parent, announcement := membershipFixture()
	target, err := participantChangeTarget(context.Background(), f, parent.JID, whatsmeow.ParticipantChangeAdd)
	if err != nil || target != announcement.JID {
		t.Fatalf("community add target = %v, %v", target, err)
	}
	target, err = participantChangeTarget(context.Background(), f, announcement.JID, whatsmeow.ParticipantChangeAdd)
	if err != nil || target != announcement.JID {
		t.Fatalf("ordinary group add target = %v, %v", target, err)
	}
	announcement.LinkedParentJID = types.NewJID("other", types.GroupServer)
	if _, err = participantChangeTarget(context.Background(), f, parent.JID, whatsmeow.ParticipantChangeAdd); err == nil {
		t.Fatal("accepted an announcements group belonging to another community")
	}
}

func TestCommunityMembershipRejectsMissingOrAmbiguousAnnouncements(t *testing.T) {
	f, parent, _ := membershipFixture()
	f.links = nil
	if _, err := participantChangeTarget(context.Background(), f, parent.JID, whatsmeow.ParticipantChangeAdd); err == nil {
		t.Fatal("accepted missing announcements group")
	}
	f, parent, _ = membershipFixture()
	f.links = append(f.links, &types.GroupLinkTarget{JID: types.NewJID("102", types.GroupServer), GroupIsDefaultSub: types.GroupIsDefaultSub{IsDefaultSubGroup: true}})
	if _, err := participantChangeTarget(context.Background(), f, parent.JID, whatsmeow.ParticipantChangeAdd); err == nil {
		t.Fatal("accepted ambiguous announcements group")
	}
}

func TestCommunityMembershipPreservesOnlyParentAdminRoles(t *testing.T) {
	f, parent, announcement := membershipFixture()
	ownerPN, ownerLID := types.NewJID("351900000001", types.DefaultUserServer), types.NewJID("123", types.HiddenUserServer)
	member := types.NewJID("456", types.HiddenUserServer)
	parent.Participants = []types.GroupParticipant{{JID: ownerLID, PhoneNumber: ownerPN, IsAdmin: true, IsSuperAdmin: true}}
	announcement.Participants = []types.GroupParticipant{
		{JID: ownerPN, LID: ownerLID, IsAdmin: true},
		{JID: member, IsAdmin: true, IsSuperAdmin: true},
	}
	merged, err := communityParticipantInfo(context.Background(), f, parent)
	if err != nil || len(merged.Participants) != 2 {
		t.Fatalf("merged community members = %#v, %v", merged, err)
	}
	if !merged.Participants[0].IsSuperAdmin || merged.Participants[1].IsAdmin || merged.Participants[1].IsSuperAdmin {
		t.Fatalf("incorrect community roles: %#v", merged.Participants)
	}
	if len(parent.Participants) != 1 || !announcement.Participants[1].IsAdmin {
		t.Fatal("mutated provider evidence while composing community members")
	}
}

func TestCommunityMemberRemovalUsesAnnouncementsButAdminRolesUseParent(t *testing.T) {
	f, parent, announcement := membershipFixture()
	for _, action := range []whatsmeow.ParticipantChange{whatsmeow.ParticipantChangeRemove, whatsmeow.ParticipantChangePromote, whatsmeow.ParticipantChangeDemote} {
		target, err := participantChangeTarget(context.Background(), f, parent.JID, action)
		expected := parent.JID
		if action == whatsmeow.ParticipantChangeRemove {
			expected = announcement.JID
		}
		if err != nil || target != expected {
			t.Fatalf("%s target = %v, %v; want %v", action, target, err, expected)
		}
	}
}

func TestParticipantAddTargetCarriesTheGroupNameForInvitations(t *testing.T) {
	f, parent, announcement := membershipFixture()
	parent.Name = "Climbing club"
	announcement.Name = "Climbing club announcements"
	target, name, err := participantChangeTargetInfo(context.Background(), f, parent.JID, whatsmeow.ParticipantChangeAdd)
	if err != nil || target != announcement.JID || name != "Climbing club announcements" {
		t.Fatalf("community add target = %v %q %v", target, name, err)
	}
	target, name, err = participantChangeTargetInfo(context.Background(), f, announcement.JID, whatsmeow.ParticipantChangeAdd)
	if err != nil || target != announcement.JID || name != "Climbing club announcements" {
		t.Fatalf("group add target = %v %q %v", target, name, err)
	}
	if _, name, _ = participantChangeTargetInfo(context.Background(), f, parent.JID, whatsmeow.ParticipantChangePromote); name != "" {
		t.Fatalf("a promotion reads no group: %q", name)
	}
}
