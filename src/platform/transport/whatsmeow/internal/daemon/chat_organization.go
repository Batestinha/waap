package daemon

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/proto/waSyncAction"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
)

type nativeOrganizationSnapshot struct {
	version   uint64
	favorites []types.JID
	lists     map[string]*waSyncAction.LabelEditAction
	members   map[string]map[types.JID]bool
}

type nativeOrganizationRequest struct {
	ChatID  string
	Kind    string
	ListID  string
	Name    string
	Enabled *bool
}

func (s *Server) handleChatOrganization(w http.ResponseWriter, r *http.Request, client *whatsmeow.Client, jid types.JID, request nativeOrganizationRequest) {
	s.chatOrganizationMu.Lock()
	defer s.chatOrganizationMu.Unlock()
	owner := s.currentBotWid()
	if owner == "" {
		writeError(w, http.StatusServiceUnavailable, "linked account identity is unavailable")
		return
	}
	if owner != s.chatOrganizationOwner {
		s.chatOrganizationOwner = owner
		s.chatFavoritesSnapshot, s.chatListsSnapshot = nil, nil
	}
	ctx := r.Context()
	favorite := request.Kind == "chat-favorites" || request.Kind == "set-chat-favorite"
	snapshot, err := s.readNativeOrganization(ctx, client, favorite)
	if err != nil {
		writeProviderError(w, err)
		return
	}

	switch request.Kind {
	case "chat-favorites":
		writeJSON(w, http.StatusOK, map[string]any{"favorite": slices.Contains(snapshot.favorites, jid), "complete": true, "organization": organizationSnapshot(snapshot, true)})
	case "set-chat-favorite":
		if request.Enabled == nil {
			writeError(w, http.StatusBadRequest, "a favorite selection is required")
			return
		}
		exists := slices.Contains(snapshot.favorites, jid)
		if exists != *request.Enabled {
			favorites := slices.Clone(snapshot.favorites)
			if *request.Enabled {
				favorites = append(favorites, jid)
			} else {
				favorites = slices.DeleteFunc(favorites, func(item types.JID) bool { return item == jid })
			}
			s.chatFavoritesSnapshot = nil
			if err := client.SetChatFavoritesAtVersion(ctx, favorites, snapshot.version); err != nil {
				writeProviderError(w, err)
				return
			}
			fresh, err := s.readNativeOrganization(ctx, client, true)
			if err != nil || !slices.Equal(fresh.favorites, favorites) {
				writeError(w, http.StatusConflict, "WhatsApp did not return the expected favorites order")
				return
			}
			snapshot = fresh
		}
		writeJSON(w, http.StatusOK, map[string]any{"favorite": *request.Enabled, "complete": true, "organization": organizationSnapshot(snapshot, true)})
	case "chat-lists":
		writeJSON(w, http.StatusOK, map[string]any{"items": organizationListsForChat(snapshot, jid), "complete": true, "organization": organizationSnapshot(snapshot, false)})
	case "set-chat-list-member":
		if request.Enabled == nil || !isPersonalChatList(snapshot.lists[request.ListID]) {
			writeError(w, http.StatusBadRequest, "choose a current personal chat list and membership")
			return
		}
		if snapshot.members[request.ListID][jid] != *request.Enabled {
			s.chatListsSnapshot = nil
			if err := client.SendAppStateAtVersion(ctx, appstate.BuildLabelChat(jid, request.ListID, *request.Enabled), snapshot.version); err != nil {
				writeProviderError(w, err)
				return
			}
			fresh, err := s.readNativeOrganization(ctx, client, false)
			if err != nil || fresh.members[request.ListID][jid] != *request.Enabled {
				writeError(w, http.StatusConflict, "WhatsApp did not confirm the requested list membership")
				return
			}
			snapshot = fresh
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "organization": organizationSnapshot(snapshot, false)})
	case "create-chat-list", "rename-chat-list", "delete-chat-list":
		id, action, err := prepareChatListEdit(snapshot, request)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		s.chatListsSnapshot = nil
		if err := client.EditChatListAtVersion(ctx, id, action, snapshot.version); err != nil {
			writeProviderError(w, err)
			return
		}
		fresh, err := s.readNativeOrganization(ctx, client, false)
		if err != nil || (action.GetDeleted() && isPersonalChatList(fresh.lists[id])) ||
			(!action.GetDeleted() && (!isPersonalChatList(fresh.lists[id]) || fresh.lists[id].GetName() != action.GetName())) {
			writeError(w, http.StatusConflict, "WhatsApp did not confirm the requested list change")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "organization": organizationSnapshot(fresh, false)})
	}
}

func (s *Server) readNativeOrganization(ctx context.Context, client *whatsmeow.Client, favorites bool) (*nativeOrganizationSnapshot, error) {
	cache := &s.chatListsSnapshot
	collection := appstate.WAPatchRegular
	if favorites {
		cache, collection = &s.chatFavoritesSnapshot, appstate.WAPatchRegularHigh
	}
	version, _, err := client.Store.AppState.GetAppStateVersion(ctx, string(collection))
	if err != nil {
		return nil, err
	}
	if *cache != nil && (*cache).version == version {
		return *cache, nil
	}

	events, version, err := client.ReadChatOrganization(ctx, favorites)
	if err != nil {
		return nil, err
	}
	state := &nativeOrganizationSnapshot{
		version: version, lists: make(map[string]*waSyncAction.LabelEditAction),
		members: make(map[string]map[types.JID]bool),
	}
	for _, event := range events {
		switch {
		case len(event.Index) == 1 && event.Index[0] == "favorites" && event.GetFavoritesAction() != nil:
			state.favorites = nil
			for _, favorite := range event.GetFavoritesAction().GetFavorites() {
				jid, err := types.ParseJID(favorite.GetID())
				if err != nil || jid.IsEmpty() || slices.Contains(state.favorites, jid) {
					return nil, fmt.Errorf("WhatsApp favorites contain an ambiguous chat identity")
				}
				state.favorites = append(state.favorites, jid)
			}
		case len(event.Index) == 2 && event.Index[0] == appstate.IndexLabelEdit && event.GetLabelEditAction() != nil:
			state.lists[event.Index[1]] = event.GetLabelEditAction()
		case len(event.Index) >= 3 && event.Index[0] == appstate.IndexLabelAssociationChat && event.GetLabelAssociationAction() != nil:
			id := event.Index[1]
			jid, err := types.ParseJID(event.Index[2])
			if err != nil {
				continue
			}
			if state.members[id] == nil {
				state.members[id] = make(map[types.JID]bool)
			}
			state.members[id][jid] = event.GetLabelAssociationAction().GetLabeled()
		}
	}
	*cache = state
	return state, nil
}

// The console can filter its inbox from this verified snapshot after an explicit organization operation.
func organizationSnapshot(snapshot *nativeOrganizationSnapshot, favorites bool) map[string]any {
	version := strconv.FormatUint(snapshot.version, 10)
	if favorites {
		chats := make([]string, 0, len(snapshot.favorites))
		for _, chat := range snapshot.favorites {
			chats = append(chats, chat.String())
		}
		return map[string]any{"version": version, "favorites": chats}
	}
	lists := make([]map[string]any, 0)
	for id, action := range snapshot.lists {
		if !isPersonalChatList(action) {
			continue
		}
		chats := make([]string, 0, len(snapshot.members[id]))
		for chat, member := range snapshot.members[id] {
			if member {
				chats = append(chats, chat.String())
			}
		}
		lists = append(lists, map[string]any{"id": id, "name": action.GetName(), "chats": chats})
	}
	return map[string]any{"version": version, "lists": lists}
}

func organizationListsForChat(snapshot *nativeOrganizationSnapshot, chat types.JID) []map[string]any {
	rows := make([]map[string]any, 0)
	for id, action := range snapshot.lists {
		if isPersonalChatList(action) {
			rows = append(rows, map[string]any{"id": id, "name": action.GetName(), "member": snapshot.members[id][chat]})
		}
	}
	slices.SortFunc(rows, func(left, right map[string]any) int {
		return strings.Compare(left["name"].(string), right["name"].(string))
	})
	return rows
}

func isPersonalChatList(action *waSyncAction.LabelEditAction) bool {
	return action != nil && !action.GetDeleted() && action.GetType() == waSyncAction.LabelEditAction_CUSTOM
}

func prepareChatListEdit(snapshot *nativeOrganizationSnapshot, request nativeOrganizationRequest) (string, *waSyncAction.LabelEditAction, error) {
	name := strings.TrimSpace(request.Name)
	if request.Kind != "delete-chat-list" && (len(name) == 0 || len(name) > 100) {
		return "", nil, fmt.Errorf("enter a list name up to 100 bytes")
	}
	if request.Kind != "create-chat-list" {
		list := snapshot.lists[request.ListID]
		if !isPersonalChatList(list) {
			return "", nil, fmt.Errorf("choose a current personal chat list")
		}
		action := proto.Clone(list).(*waSyncAction.LabelEditAction)
		if request.Kind == "delete-chat-list" {
			action.Deleted = proto.Bool(true)
		} else {
			action.Name = proto.String(name)
		}
		return request.ListID, action, nil
	}

	var maxID int64
	var maxOrder int32
	for id, list := range snapshot.lists {
		if number, err := strconv.ParseInt(id, 10, 32); err == nil && number > maxID {
			maxID = number
		}
		if list.GetOrderIndex() > maxOrder {
			maxOrder = list.GetOrderIndex()
		}
	}
	return strconv.FormatInt(maxID+1, 10), &waSyncAction.LabelEditAction{
		Name: proto.String(name), Type: waSyncAction.LabelEditAction_CUSTOM.Enum(),
		OrderIndex: proto.Int32(maxOrder + 1), IsActive: proto.Bool(true), Deleted: proto.Bool(false),
	}, nil
}
