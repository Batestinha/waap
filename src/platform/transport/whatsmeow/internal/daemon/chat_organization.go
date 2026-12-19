package daemon

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/proto/waSyncAction"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

type chatOrganizationBatch struct {
	mu      sync.Mutex
	pending []rpc.ChatOrganizationAction
	timer   *time.Timer
}

func (s *Server) queueChatOrganization(action rpc.ChatOrganizationAction) {
	batch := &s.chatOrganizationBatch
	batch.mu.Lock()
	defer batch.mu.Unlock()
	batch.pending = append(batch.pending, action)
	if len(batch.pending) >= chatObservationBatchSize {
		s.flushChatOrganizationLocked()
	} else if batch.timer == nil {
		batch.timer = time.AfterFunc(50*time.Millisecond, s.flushChatOrganization)
	}
}

func (s *Server) flushChatOrganization() {
	batch := &s.chatOrganizationBatch
	batch.mu.Lock()
	defer batch.mu.Unlock()
	s.flushChatOrganizationLocked()
}

func (s *Server) flushChatOrganizationLocked() {
	batch := &s.chatOrganizationBatch
	if batch.timer != nil {
		batch.timer.Stop()
		batch.timer = nil
	}
	if len(batch.pending) != 0 {
		s.publish(rpc.Event{Type: "chat_organization", ChatOrganization: batch.pending})
		batch.pending = nil
	}
}

type nativeOrganizationSnapshot struct {
	businessLabels *bool
	version        uint64
	startedAt      int64
	actions        []rpc.ChatOrganizationAction
	favorites      []types.JID
	lists          map[string]*waSyncAction.LabelEditAction
	members        map[string]map[types.JID]bool
}

type nativeOrganizationRequest struct {
	ChatID  string
	Kind    string
	ListID  string
	Name    string
	Enabled *bool
}

func writeOrganizationError(w http.ResponseWriter, err error) {
	if errors.Is(err, whatsmeow.ErrAppStateRateLimited) {
		writeJSON(w, http.StatusTooManyRequests, rpc.ErrorResponse{
			Message: err.Error(), Code: "rate_overlimit", Outcome: "not_attempted",
		})
		return
	}
	writeProviderError(w, err)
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
		writeOrganizationError(w, err)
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
				writeOrganizationError(w, err)
				return
			}
			fresh, err := s.readNativeOrganization(ctx, client, true)
			if err != nil {
				writeOrganizationError(w, err)
				return
			}
			if !slices.Equal(fresh.favorites, favorites) {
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
				writeOrganizationError(w, err)
				return
			}
			fresh, err := s.readNativeOrganization(ctx, client, false)
			if err != nil {
				writeOrganizationError(w, err)
				return
			}
			if fresh.members[request.ListID][jid] != *request.Enabled {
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
			writeOrganizationError(w, err)
			return
		}
		fresh, err := s.readNativeOrganization(ctx, client, false)
		if err != nil {
			writeOrganizationError(w, err)
			return
		}
		if (action.GetDeleted() && isPersonalChatList(fresh.lists[id])) ||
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

	startedAt := time.Now().UnixMilli()
	events, version, err := client.ReadChatOrganization(ctx, favorites)
	if err != nil {
		return nil, err
	}
	state := &nativeOrganizationSnapshot{
		version: version, startedAt: startedAt, actions: make([]rpc.ChatOrganizationAction, 0), lists: make(map[string]*waSyncAction.LabelEditAction),
		members: make(map[string]map[types.JID]bool),
	}
	if !favorites {
		state.businessLabels = proto.Bool(isBusinessAccount(client))
	}
	for _, event := range events {
		if action := mapChatOrganizationAction(event); action != nil && (action.Kind == "favorites") == favorites {
			if !isBusinessAccount(client) {
				action.BusinessLabel = nil
			}
			state.actions = append(state.actions, *action)
		}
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

func mapChatOrganizationAction(event *events.AppState) *rpc.ChatOrganizationAction {
	action := &rpc.ChatOrganizationAction{At: max(event.GetTimestamp(), 0)}
	switch {
	case len(event.Index) == 1 && event.Index[0] == "favorites" && event.GetFavoritesAction() != nil:
		chats := make([]string, 0, len(event.GetFavoritesAction().GetFavorites()))
		for _, favorite := range event.GetFavoritesAction().GetFavorites() {
			jid, err := types.ParseJID(favorite.GetID())
			if err != nil || jid.IsEmpty() {
				return nil
			}
			chats = append(chats, jid.ToNonAD().String())
		}
		action.Kind, action.Chats = "favorites", &chats
	case len(event.Index) == 2 && event.Index[0] == appstate.IndexLabelEdit && event.GetLabelEditAction() != nil:
		action.Kind, action.ID = "list", event.Index[1]
		label := event.GetLabelEditAction()
		if isPersonalChatList(label) {
			action.Name = proto.String(label.GetName())
		} else if isBusinessChatLabel(label) {
			action.BusinessLabel = &rpc.ChatOrganizationBusinessLabel{Name: label.GetName(), Color: label.Color}
		}
	case len(event.Index) >= 3 && event.Index[0] == appstate.IndexLabelAssociationChat && event.GetLabelAssociationAction() != nil:
		jid, err := types.ParseJID(event.Index[2])
		if err != nil || jid.IsEmpty() || event.GetLabelAssociationAction().Labeled == nil {
			return nil
		}
		action.Kind, action.ID, action.ChatID = "membership", event.Index[1], jid.ToNonAD().String()
		action.Member = event.GetLabelAssociationAction().Labeled
	default:
		return nil
	}
	return action
}

func organizationSnapshot(snapshot *nativeOrganizationSnapshot, favorites bool) map[string]any {
	collection := "lists"
	if favorites {
		collection = "favorites"
	}
	result := map[string]any{
		"collection": collection, "version": strconv.FormatUint(snapshot.version, 10),
		"startedAt": snapshot.startedAt, "actions": snapshot.actions,
	}
	if snapshot.businessLabels != nil {
		result["businessLabels"] = *snapshot.businessLabels
	}
	return result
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

func isBusinessChatLabel(action *waSyncAction.LabelEditAction) bool {
	if action == nil || action.GetDeleted() || strings.TrimSpace(action.GetName()) == "" {
		return false
	}
	switch action.GetType() {
	case waSyncAction.LabelEditAction_BUSINESS:
		return true
	case waSyncAction.LabelEditAction_NONE, waSyncAction.LabelEditAction_PREDEFINED:
		return action.Color != nil || action.PredefinedID != nil
	default:
		return false
	}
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
