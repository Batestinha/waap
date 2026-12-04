package daemon

import (
	"net/http"
	"sort"
	"sync"
	"time"

	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

type knownChat struct {
	ChatID        string     `json:"chatId"`
	Context       string     `json:"context"`
	DisplayName   string     `json:"displayName,omitempty"`
	LastMessageAt *time.Time `json:"lastMessageAt,omitempty"`
}

// One catalog belongs to one linked client. A cold or partial copy defers to the Web provider.
type nativeChatList struct {
	mu        sync.Mutex
	entries   map[string]knownChat
	deleted   map[string]time.Time
	chunks    map[uint32]bool
	lastChunk *uint32
	complete  bool
	omitted   bool
}

func (list *nativeChatList) reset() {
	list.entries = make(map[string]knownChat)
	list.deleted = make(map[string]time.Time)
	list.chunks = make(map[uint32]bool)
	list.lastChunk = nil
	list.complete = false
	list.omitted = false
}

func chatListID(jid types.JID) (string, string) {
	if jid.User == "" {
		return "", ""
	}
	switch jid.Server {
	case types.GroupServer:
		return jid.ToNonAD().String(), "group"
	case types.DefaultUserServer, types.LegacyUserServer, types.HiddenUserServer:
		return platformUserWid(jid), "private"
	default:
		return "", ""
	}
}

func (list *nativeChatList) add(jid types.JID, name string, stamp time.Time) {
	id, kind := chatListID(jid)
	if id == "" {
		return
	}
	if cutoff, ok := list.deleted[id]; ok {
		if !stamp.After(cutoff) {
			return
		}
		delete(list.deleted, id)
	}
	chat := list.entries[id]
	if chat.ChatID == "" && len(list.entries)+len(list.deleted) >= 50_000 {
		list.omitted = true
		list.complete = false
		return
	}
	chat.ChatID = id
	chat.Context = kind
	if name != "" && (chat.DisplayName == "" || chat.LastMessageAt == nil || !stamp.Before(*chat.LastMessageAt)) {
		chat.DisplayName = name
	}
	if !stamp.IsZero() && (chat.LastMessageAt == nil || stamp.After(*chat.LastMessageAt)) {
		t := stamp.UTC()
		chat.LastMessageAt = &t
	}
	list.entries[id] = chat
}

func (list *nativeChatList) observe(event any) {
	switch event.(type) {
	case *events.HistorySync, *events.Message, *events.DeleteChat, *events.LoggedOut, *events.PairSuccess:
	default:
		return
	}
	list.mu.Lock()
	defer list.mu.Unlock()
	if list.entries == nil {
		list.reset()
	}
	switch e := event.(type) {
	case *events.PairSuccess, *events.LoggedOut:
		list.reset()
	case *events.DeleteChat:
		id, _ := chatListID(e.JID)
		if id == "" || e.Timestamp.IsZero() {
			return
		}
		if chat := list.entries[id]; chat.LastMessageAt != nil && chat.LastMessageAt.After(e.Timestamp) {
			return
		}
		delete(list.entries, id)
		if previous, ok := list.deleted[id]; !ok && len(list.entries)+len(list.deleted) >= 50_000 {
			list.omitted = true
			list.complete = false
		} else if e.Timestamp.After(previous) {
			list.deleted[id] = e.Timestamp
		}
	case *events.Message:
		if e.Message != nil && !e.Info.Timestamp.IsZero() {
			list.add(e.Info.Chat, "", e.Info.Timestamp)
		}
	case *events.HistorySync:
		data := e.Data
		if data == nil || data.SyncType == nil {
			return
		}
		switch data.GetSyncType() {
		case waHistorySync.HistorySync_FULL, waHistorySync.HistorySync_INITIAL_BOOTSTRAP, waHistorySync.HistorySync_RECENT:
		default:
			return
		}
		for _, conv := range data.GetConversations() {
			jid, err := types.ParseJID(conv.GetID())
			if err != nil {
				continue
			}
			var at time.Time
			if ts := max(conv.GetConversationTimestamp(), conv.GetLastMsgTimestamp()); ts > 0 && ts <= 253402300799 {
				at = time.Unix(int64(ts), 0).UTC()
			}
			list.add(jid, firstNonEmptyString(conv.GetDisplayName(), conv.GetName()), at)
		}
		// Bootstrap, recent and on-demand history can all omit chats even at 100%.
		if data.GetSyncType() != waHistorySync.HistorySync_FULL {
			return
		}
		if data.OmittedConversationMetadata != nil || data.OmittedConversationMetadataSnapshotID != nil || data.GetChunkOrder() > 10_000 {
			list.omitted = true
			list.complete = false
			return
		}
		order := data.GetChunkOrder()
		list.chunks[order] = true
		if data.GetProgress() == 100 {
			list.lastChunk = &order
		}
		if list.lastChunk != nil && !list.omitted {
			for i := uint32(0); i <= *list.lastChunk; i++ {
				if !list.chunks[i] {
					return
				}
			}
			list.complete = true
		}
	}
}

func (s *Server) handleKnownChats(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	client, catalog := s.client, s.knownChats
	paired := client != nil && client.Store != nil && client.Store.ID != nil
	s.mu.Unlock()
	ready := false
	chats := make([]knownChat, 0)
	if paired && catalog != nil {
		catalog.mu.Lock()
		ready = catalog.complete
		if ready {
			for _, chat := range catalog.entries {
				chats = append(chats, chat)
			}
		}
		catalog.mu.Unlock()
	}
	sort.Slice(chats, func(i, j int) bool { return chats[i].ChatID < chats[j].ChatID })
	writeJSON(w, http.StatusOK, map[string]any{"ready": ready, "chats": chats})
}
