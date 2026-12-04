// Adapted from github.com/aryanchoudharypro/whatsmeow (5469ed5f57ec), MPL-2.0.
package whatsmeow

import (
	"context"
	"fmt"

	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/proto/waSyncAction"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

// ReadChatOrganization reads a full versioned state before replacing any account-wide favorites or lists.
func (cli *Client) ReadChatOrganization(ctx context.Context, favorites bool) ([]*events.AppState, uint64, error) {
	collection := appstate.WAPatchRegular
	if favorites {
		collection = appstate.WAPatchRegularHigh
	}
	observations, err := cli.fetchAppState(ctx, collection, true, false)
	if err != nil {
		return nil, 0, err
	}
	var version uint64
	var states []*events.AppState
	for _, event := range observations {
		switch value := event.(type) {
		case *events.AppState:
			if len(value.Index) == 1 && value.Index[0] == "favorites" ||
				len(value.Index) >= 2 && (value.Index[0] == appstate.IndexLabelEdit || value.Index[0] == appstate.IndexLabelAssociationChat) {
				states = append(states, value)
			}
		case *events.AppStateSyncComplete:
			if value.Name == collection {
				version = value.Version
			}
		}
		cli.dispatchEvent(event)
	}
	if version == 0 {
		return nil, 0, fmt.Errorf("no complete chat organization snapshot received")
	}
	return states, version, nil
}

func (cli *Client) SetChatFavoritesAtVersion(ctx context.Context, favorites []types.JID, version uint64) error {
	items := make([]*waSyncAction.FavoritesAction_Favorite, 0, len(favorites))
	for _, jid := range favorites {
		items = append(items, &waSyncAction.FavoritesAction_Favorite{ID: proto.String(jid.String())})
	}
	return cli.SendAppStateAtVersion(ctx, appstate.PatchInfo{
		Type: appstate.WAPatchRegularHigh,
		Mutations: []appstate.MutationInfo{{
			Index: []string{"favorites"}, Version: 1,
			Value: &waSyncAction.SyncActionValue{FavoritesAction: &waSyncAction.FavoritesAction{Favorites: items}},
		}},
	}, version)
}

func (cli *Client) EditChatListAtVersion(ctx context.Context, id string, action *waSyncAction.LabelEditAction, version uint64) error {
	return cli.SendAppStateAtVersion(ctx, appstate.PatchInfo{
		Type: appstate.WAPatchRegular,
		Mutations: []appstate.MutationInfo{{
			Index: []string{appstate.IndexLabelEdit, id}, Version: 3,
			Value: &waSyncAction.SyncActionValue{LabelEditAction: action},
		}},
	}, version)
}
