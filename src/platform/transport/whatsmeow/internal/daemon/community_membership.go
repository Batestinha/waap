package daemon

import (
	"context"
	"fmt"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/types"
)

type communityMembershipReader interface {
	GetGroupInfo(context.Context, types.JID) (*types.GroupInfo, error)
	GetSubGroups(context.Context, types.JID) ([]*types.GroupLinkTarget, error)
}

func participantChangeTarget(ctx context.Context, reader communityMembershipReader, chat types.JID, action whatsmeow.ParticipantChange) (types.JID, error) {
	target, _, err := participantChangeTargetInfo(ctx, reader, chat, action)
	return target, err
}

// participantChangeTargetInfo also returns the target group's name when the read already has it
// (adds and removes), so an invitation card can carry the group's real name.
func participantChangeTargetInfo(ctx context.Context, reader communityMembershipReader, chat types.JID, action whatsmeow.ParticipantChange) (types.JID, string, error) {
	if action != whatsmeow.ParticipantChangeAdd && action != whatsmeow.ParticipantChangeRemove {
		return chat, "", nil
	}
	info, err := reader.GetGroupInfo(ctx, chat)
	if err != nil {
		return types.EmptyJID, "", err
	}
	if !info.IsParent {
		return chat, info.Name, nil
	}
	announcement, err := communityAnnouncementGroup(ctx, reader, chat)
	if err != nil {
		return types.EmptyJID, "", err
	}
	return announcement.JID, announcement.Name, nil
}

// The parent holds community administrators. Membership additions and removals belong to
// its default announcements group, which WhatsApp creates with the parent.
func communityAnnouncementGroup(ctx context.Context, reader communityMembershipReader, parent types.JID) (*types.GroupInfo, error) {
	links, err := reader.GetSubGroups(ctx, parent)
	if err != nil {
		return nil, err
	}
	var target types.JID
	for _, link := range links {
		if link != nil && link.IsDefaultSubGroup {
			if !target.IsEmpty() && target != link.JID {
				return nil, fmt.Errorf("community has multiple default announcements groups")
			}
			target = link.JID
		}
	}
	if target.IsEmpty() || target == parent {
		return nil, fmt.Errorf("community announcements group is unavailable")
	}
	info, err := reader.GetGroupInfo(ctx, target)
	if err != nil {
		return nil, err
	}
	if info.LinkedParentJID != parent || !info.IsDefaultSubGroup || !info.IsAnnounce {
		return nil, fmt.Errorf("community announcements group membership could not be verified")
	}
	return info, nil
}

func communityParticipantInfo(ctx context.Context, reader communityMembershipReader, parent *types.GroupInfo) (*types.GroupInfo, error) {
	if !parent.IsParent {
		return parent, nil
	}
	announcement, err := communityAnnouncementGroup(ctx, reader, parent.JID)
	if err != nil {
		return nil, err
	}
	merged := *parent
	merged.Participants = append([]types.GroupParticipant(nil), parent.Participants...)
	known := map[types.JID]bool{}
	remember := func(p types.GroupParticipant) {
		for _, jid := range []types.JID{p.JID, p.LID, p.PhoneNumber} {
			if !jid.IsEmpty() {
				known[jid.ToNonAD()] = true
			}
		}
	}
	for _, p := range parent.Participants {
		remember(p)
	}
	for _, p := range announcement.Participants {
		if known[p.JID.ToNonAD()] || (!p.LID.IsEmpty() && known[p.LID.ToNonAD()]) || (!p.PhoneNumber.IsEmpty() && known[p.PhoneNumber.ToNonAD()]) {
			continue
		}
		// An announcements-group role does not grant community administrator rights.
		p.IsAdmin, p.IsSuperAdmin = false, false
		merged.Participants = append(merged.Participants, p)
		remember(p)
	}
	return &merged, nil
}
