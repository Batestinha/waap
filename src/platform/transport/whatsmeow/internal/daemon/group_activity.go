package daemon

import (
	"maps"
	"slices"
	"time"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

type groupDeparture struct {
	WID    string    `json:"wid"`
	At     time.Time `json:"at"`
	Reason string    `json:"reason"`
}

type groupMemberTag struct {
	Tag string
	At  int64
}

type observedGroupActivity struct {
	Departures []groupDeparture
	Tags       map[types.JID]groupMemberTag
}

func (s *Server) updateGroupActivity(group types.JID, update func(*observedGroupActivity)) {
	owner := s.currentBotWid()
	if owner == "" || group.Server != types.GroupServer {
		return
	}
	s.groupActivityMu.Lock()
	defer s.groupActivityMu.Unlock()
	if owner != s.groupActivityOwner || s.groupActivity == nil {
		s.groupActivityOwner = owner
		s.groupActivity = make(map[types.JID]*observedGroupActivity)
	}
	activity := s.groupActivity[group]
	if activity == nil {
		if len(s.groupActivity) == 1_024 {
			return
		}
		activity = &observedGroupActivity{Tags: make(map[types.JID]groupMemberTag)}
		s.groupActivity[group] = activity
	}
	update(activity)
}

func (s *Server) observeGroupHistory(event *events.HistorySync) {
	for _, raw := range event.Data.GetPastParticipants() {
		group, err := types.ParseJID(raw.GetGroupJID())
		if err != nil {
			continue
		}
		departures := make([]groupDeparture, 0, len(raw.GetPastParticipants()))
		for _, member := range raw.GetPastParticipants() {
			if member.GetUserJID() == "" || member.GetLeaveTS() == 0 {
				continue
			}
			departures = append(departures, groupDeparture{
				WID: member.GetUserJID(), At: time.Unix(int64(member.GetLeaveTS()), 0),
				Reason: member.GetLeaveReason().String(),
			})
		}
		if len(departures) != 0 {
			s.appendGroupDepartures(group, departures)
		}
	}
}

func (s *Server) observeGroupDepartures(event *events.GroupInfo) {
	if len(event.Leave) == 0 || event.Timestamp.IsZero() {
		return
	}
	departures := make([]groupDeparture, 0, len(event.Leave))
	for _, jid := range event.Leave {
		reason := "UNKNOWN"
		if event.Sender != nil {
			if event.Sender.ToNonAD() == jid.ToNonAD() || (event.SenderPN != nil && event.SenderPN.ToNonAD() == jid.ToNonAD()) {
				reason = "LEFT"
			} else if event.Sender.Server == jid.Server {
				reason = "REMOVED"
			}
		}
		departures = append(departures, groupDeparture{WID: jid.ToNonAD().String(), At: event.Timestamp, Reason: reason})
	}
	s.appendGroupDepartures(event.JID, departures)
}

func (s *Server) appendGroupDepartures(group types.JID, rows []groupDeparture) {
	s.updateGroupActivity(group, func(activity *observedGroupActivity) {
		cutoff := time.Now().AddDate(0, 0, -60)
		type key struct {
			WID string
			At  int64
		}
		seen := make(map[key]struct{})
		latest := make([]groupDeparture, 0, len(activity.Departures))
		for _, group := range [][]groupDeparture{rows, activity.Departures} {
			for _, row := range group {
				if row.At.Before(cutoff) || row.At.After(time.Now()) {
					continue
				}
				id := key{row.WID, row.At.Unix()}
				if _, exists := seen[id]; exists {
					continue
				}
				seen[id] = struct{}{}
				latest = append(latest, row)
			}
		}
		slices.SortFunc(latest, func(left, right groupDeparture) int { return right.At.Compare(left.At) })
		if len(latest) > 500 {
			latest = latest[:500]
		}
		activity.Departures = latest
	})
}

func (s *Server) pastGroupMembers(group types.JID) []groupDeparture {
	owner := s.currentBotWid()
	s.groupActivityMu.Lock()
	defer s.groupActivityMu.Unlock()
	rows := make([]groupDeparture, 0)
	if activity := s.groupActivity[group]; owner == s.groupActivityOwner && activity != nil {
		cutoff := time.Now().AddDate(0, 0, -60)
		for _, row := range activity.Departures {
			if !row.At.Before(cutoff) {
				rows = append(rows, row)
			}
		}
	}
	return rows
}

func (s *Server) observeGroupMemberTag(event *events.Message) {
	if event.Info.Chat.Server != types.GroupServer || event.Info.Sender.IsEmpty() {
		return
	}
	p := event.Message.GetProtocolMessage()
	if p == nil || p.GetType() != waE2E.ProtocolMessage_GROUP_MEMBER_LABEL_CHANGE {
		return
	}
	label := p.GetMemberLabel()
	if label == nil {
		return
	}
	at := label.GetLabelTimestamp()
	if at == 0 {
		at = event.Info.Timestamp.Unix()
	}
	s.updateGroupActivity(event.Info.Chat, func(activity *observedGroupActivity) {
		member := event.Info.Sender.ToNonAD()
		tag, exists := activity.Tags[member]
		if (!exists && len(activity.Tags) < 2_048) || (exists && tag.At < at) {
			activity.Tags[member] = groupMemberTag{Tag: label.GetLabel(), At: at}
		}
	})
}

func (s *Server) groupMemberTags(group types.JID) map[types.JID]groupMemberTag {
	owner := s.currentBotWid()
	s.groupActivityMu.Lock()
	defer s.groupActivityMu.Unlock()
	if activity := s.groupActivity[group]; owner == s.groupActivityOwner && activity != nil {
		return maps.Clone(activity.Tags)
	}
	return nil
}
