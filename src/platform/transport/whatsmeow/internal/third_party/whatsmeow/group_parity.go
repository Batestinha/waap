// Adapted from github.com/aryanchoudharypro/whatsmeow (5469ed5f57ec), MPL-2.0.
// The ownership transfer query is also implemented by github.com/vinikjkkj/zapo (702fefc7de5c).
package whatsmeow

import (
	"context"
	"fmt"

	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/types"
)

func (cli *Client) SetGroupAdvancedChatPrivacy(ctx context.Context, group types.JID, enabled bool) error {
	data, err := cli.sendMexIQ(ctx, mutationUpdateGroupProperty, map[string]any{
		"group_id": group.String(),
		"update": map[string]any{
			"limit_sharing": map[string]any{
				"limit_sharing_enabled": enabled,
				"limit_sharing_trigger": "CHAT_SETTING",
			},
		},
	})
	if err != nil {
		return err
	}
	return groupPropertyUpdateResult(data)
}

func (cli *Client) TransferCommunityOwnership(ctx context.Context, community, successor types.JID) error {
	const transferCommunityOwnershipQuery = "24781435194845316"
	_, err := cli.sendMexIQ(ctx, transferCommunityOwnershipQuery, map[string]any{
		"input": map[string]any{
			"group_id": community.String(),
			"role_updates": []map[string]string{
				{"new_role": "SUPERADMIN_MEMBER", "user_jid": successor.ToNonAD().String()},
			},
		},
	})
	return err
}

func (cli *Client) JoinLinkedGroup(ctx context.Context, community, group types.JID) (bool, error) {
	resp, err := cli.sendGroupIQ(ctx, iqSet, community, waBinary.Node{
		Tag: "join_linked_group", Attrs: waBinary.Attrs{"jid": group},
	})
	if err != nil {
		return false, err
	}
	_, pending := resp.GetOptionalChildByTag("membership_approval_request")
	return pending, nil
}

func (cli *Client) ReportGroupMessageToAdmins(ctx context.Context, group types.JID, messageID types.MessageID) error {
	_, err := cli.sendGroupIQ(ctx, iqSet, group, waBinary.Node{
		Tag: "reports",
		Content: []waBinary.Node{{
			Tag: "report", Attrs: waBinary.Attrs{"message_id": messageID},
		}},
	})
	return err
}

// GetReportedGroupMessageIDs gets messages reported to admins of this group.
func (cli *Client) GetReportedGroupMessageIDs(ctx context.Context, group types.JID) ([]types.MessageID, error) {
	resp, err := cli.sendGroupIQ(ctx, iqGet, group, waBinary.Node{Tag: "reports"})
	if err != nil {
		return nil, err
	}
	reports, found := resp.GetOptionalChildByTag("reports")
	if !found {
		return nil, &ElementMissingError{Tag: "reports", In: "reported group messages response"}
	}
	ids := make([]types.MessageID, 0)
	for _, node := range reports.GetChildrenByTag("report") {
		attrs := node.AttrGetter()
		id := attrs.String("message_id")
		if !attrs.OK() || id == "" {
			return nil, fmt.Errorf("reported group message has no valid identifier")
		}
		ids = append(ids, id)
	}
	return ids, nil
}
