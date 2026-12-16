package daemon

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"go.mau.fi/util/jsontime"
	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waServerSync"
	"go.mau.fi/whatsmeow/proto/waSyncAction"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
)

type nativeAccountRequest struct {
	Kind        string   `json:"kind"`
	Field       string   `json:"field"`
	Value       string   `json:"value"`
	Seconds     int      `json:"seconds"`
	Text        string   `json:"text"`
	Emoji       string   `json:"emoji"`
	Code        string   `json:"code"`
	Username    string   `json:"username"`
	Key         string   `json:"key"`
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Channel     string   `json:"channel"`
	PostID      string   `json:"postId"`
	ServerID    int      `json:"serverId"`
	Reaction    string   `json:"reaction"`
	Mode        string   `json:"mode"`
	Contacts    []string `json:"contacts"`
	Contact     string   `json:"contact"`
	Picture     string   `json:"picture"`
}

func (s *Server) handleNativeAccount(w http.ResponseWriter, r *http.Request) {
	var request nativeAccountRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, 400, "Invalid native account request")
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, 503, err.Error())
		return
	}
	value, err := s.nativeAccount(r.Context(), client, request)
	if err != nil {
		var iq *whatsmeow.IQError
		if errors.As(err, &iq) && iq.Code >= 400 && iq.Code < 500 {
			writeCodedError(w, iq.Code, "account_operation_declined", "WhatsApp declined this account operation.")
			return
		}
		writeError(w, http.StatusBadGateway, "The account operation could not be completed.")
		return
	}
	if value == nil {
		value = map[string]bool{"requested": true}
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, value)
}

func (s *Server) nativeAccount(ctx context.Context, client *whatsmeow.Client, op nativeAccountRequest) (any, error) {
	switch op.Kind {
	case "account.type":
		if client.Store.ID == nil {
			return nil, fmt.Errorf("unpaired account")
		}
		kind := "unknown"
		switch strings.ToLower(client.Store.Platform) {
		case "smb_android", "smb_ios", "smba", "smbi":
			kind = "business"
		case "android", "iphone", "ios":
			kind = "personal"
		}
		if client.Store.BusinessName != "" {
			kind = "business"
		}
		return map[string]string{"appType": kind, "phone": client.Store.ID.User}, nil
	case "privacy.read":
		return client.TryFetchPrivacySettings(ctx, true)
	case "privacy.set":
		allowed := map[string]string{"readreceipts": " all none ", "last": " all contacts none ", "profile": " all contacts none ", "status": " all contacts none ", "groupadd": " all contacts ", "online": " all match_last_seen ", "calladd": " all known ", "messages": " all contacts "}
		if op.Value == "" || strings.ContainsAny(op.Value, " \n\t") || !strings.Contains(allowed[op.Field], " "+op.Value+" ") {
			return nil, fmt.Errorf("unsupported privacy setting")
		}
		_, err := client.SetPrivacySetting(ctx, types.PrivacySettingType(op.Field), types.PrivacySetting(op.Value))
		return nil, err
	case "qr.read", "qr.rotate":
		url, err := client.GetContactQRLink(ctx, op.Kind == "qr.rotate")
		return map[string]string{"url": whatsmeow.ContactQRLinkPrefix + url}, err
	case "qr.resolve":
		return client.ResolveContactQRLink(ctx, op.Code)
	case "timer.read":
		seconds, err := client.GetOwnDefaultTimer(ctx)
		return map[string]int{"seconds": seconds}, err
	case "username.check":
		available, err := client.CheckUsernameAvailability(ctx, op.Username)
		return map[string]bool{"available": available}, err
	case "username.resolve":
		return client.ResolveNativeUsername(ctx, op.Username, op.Key)
	case "username.claim":
		if op.Username == "" {
			return nil, fmt.Errorf("a username is required")
		}
		return nil, client.SetOwnUsername(ctx, op.Username)
	case "username.release":
		return nil, client.SetOwnUsername(ctx, "")
	case "timer.set":
		switch op.Seconds {
		case 0, 86400, 604800, 7776000:
		default:
			return nil, fmt.Errorf("unsupported default timer")
		}
		return nil, client.SetDefaultDisappearingTimer(ctx, time.Duration(op.Seconds)*time.Second)
	case "about.set":
		if strings.TrimSpace(op.Emoji) == "" || utf8.RuneCountInString(op.Text) > 139 || op.Text == "" || op.Seconds < 1 || op.Seconds > 2592000 {
			return nil, fmt.Errorf("invalid profile About")
		}
		return nil, client.SetStatusMessage(ctx, types.SetStatusInput{Text: &op.Text, Emoji: &types.SetStatusEmoji{Content: op.Emoji}, Duration: jsontime.SInt(op.Seconds)})
	case "about.clear":
		return nil, client.SetStatusMessage(ctx, types.SetStatusInput{})
	case "profile.picture.set", "profile.picture.clear":
		if client.Store == nil || client.Store.ID == nil {
			return nil, fmt.Errorf("account identity unavailable")
		}
		var photo []byte
		if op.Kind == "profile.picture.set" {
			data, err := base64.StdEncoding.Strict().DecodeString(op.Picture)
			if err != nil || len(data) == 0 || len(data) > 375_000 {
				return nil, fmt.Errorf("invalid profile picture")
			}
			photo, err = squareGroupJPEG(data, 640)
			if err != nil {
				return nil, err
			}
		}
		// In the profile picture protocol an empty target means this companion's own account.
		_, err := client.SetGroupPhoto(ctx, types.EmptyJID, photo)
		return nil, err
	case "about.read", "username.read":
		if client.Store == nil || client.Store.ID == nil {
			return nil, fmt.Errorf("account identity unavailable")
		}
		own := client.Store.ID.ToNonAD()
		users, err := client.GetUserInfo(ctx, []types.JID{own})
		if err != nil {
			return nil, err
		}
		user, ok := users[own]
		if !ok {
			return nil, fmt.Errorf("account profile missing from response")
		}
		if op.Kind == "username.read" {
			return map[string]string{"username": user.Username}, nil
		}
		return map[string]string{"about": user.Status}, nil
	case "status.audience.inspect":
		lists, err := client.GetStatusPrivacy(ctx)
		return map[string]any{"source": "legacy-status-lists", "effectiveAudienceVerified": false, "lists": lists}, err
	case "status.audience.saved":
		lists, err := client.GetStatusPrivacy(ctx)
		if err != nil {
			return nil, err
		}
		for _, list := range lists {
			if list.IsDefault {
				return map[string]any{"savedMode": statusAudienceMode(list.Type), "effectiveAudienceVerified": false}, nil
			}
		}
		return map[string]any{"savedMode": "contact", "effectiveAudienceVerified": false}, nil
	case "status.audience.set":
		return s.setStatusAudience(ctx, client, op)
	case "about.legacySet":
		return nil, setLegacyAbout(ctx, client, op.Text)
	case "channel.list":
		return client.GetSubscribedNewsletters(ctx)
	case "channel.create":
		if strings.TrimSpace(op.Name) == "" || utf8.RuneCountInString(op.Name) > 100 {
			return nil, fmt.Errorf("invalid Channel name")
		}
		return client.CreateNewsletter(ctx, whatsmeow.CreateNewsletterParams{Name: op.Name, Description: op.Description})
	}
	channel, err := types.ParseJID(op.Channel)
	if err != nil || channel.Server != types.NewsletterServer || channel.User == "" {
		return nil, fmt.Errorf("a Channel ID is required")
	}
	switch op.Kind {
	case "channel.info":
		return client.GetNewsletterInfo(ctx, channel)
	case "channel.follow":
		return nil, client.FollowNewsletter(ctx, channel)
	case "channel.unfollow":
		return nil, client.UnfollowNewsletter(ctx, channel)
	case "channel.delete":
		return nil, channelMutation(ctx, client, queryDeleteNewsletter, map[string]any{"newsletter_id": channel.String()})
	case "channel.inviteAdmin", "channel.revokeAdminInvite", "channel.demoteAdmin":
		return s.channelAdmin(ctx, client, op, channel)
	case "channel.react":
		if op.ServerID <= 0 {
			return nil, fmt.Errorf("a numeric publication server ID is required")
		}
		return nil, client.NewsletterSendReaction(ctx, channel, types.MessageServerID(op.ServerID), op.Reaction, "")
	case "channel.edit", "channel.post", "channel.deletePost":
		if op.Kind != "channel.post" && op.PostID == "" {
			return nil, fmt.Errorf("a publication stanza ID is required")
		}
		if op.Kind != "channel.deletePost" && strings.TrimSpace(op.Text) == "" {
			return nil, fmt.Errorf("post text is required")
		}
		message := &waE2E.Message{Conversation: proto.String(op.Text)}
		if op.Kind == "channel.edit" {
			message = client.BuildEdit(channel, op.PostID, message)
		}
		if op.Kind == "channel.deletePost" {
			message = client.BuildRevoke(channel, types.EmptyJID, op.PostID)
		}
		receipt, err := client.SendMessage(ctx, channel, message)
		if err != nil {
			return nil, err
		}
		return map[string]any{"postId": receipt.ID, "serverId": receipt.ServerID, "channel": channel.String()}, nil
	}
	return nil, fmt.Errorf("unknown native account operation")
}

// WhatsApp Web's GraphQL documents for Channel administration.
const (
	queryCreateNewsletterAdminInvite = "9387141988078609"
	queryRevokeNewsletterAdminInvite = "9656078347839416"
	queryDemoteNewsletterAdmin       = "9880997548630971"
	queryDeleteNewsletter            = "30062808666639665"
)

func channelMutation(ctx context.Context, client *whatsmeow.Client, queryID string, variables map[string]any) error {
	_, err := client.DangerousInternals().SendMexIQ(ctx, queryID, variables)
	return err
}

// channelAdminLID is the LID WhatsApp addresses Channel admins by.
func channelAdminLID(ctx context.Context, client *whatsmeow.Client, raw string) (types.JID, error) {
	contact, err := types.ParseJID(raw)
	if err != nil || contact.User == "" {
		return types.EmptyJID, fmt.Errorf("a contact is required")
	}
	contact = contact.ToNonAD()
	if contact.Server == types.HiddenUserServer {
		return contact, nil
	}
	pn := pnLookupJID(contact)
	if pn.IsEmpty() {
		return types.EmptyJID, fmt.Errorf("a contact is required")
	}
	if lid, err := client.Store.LIDs.GetLIDForPN(ctx, pn); err == nil && !lid.IsEmpty() {
		return lid, nil
	}
	if users, err := client.GetUserInfo(ctx, []types.JID{pn}); err == nil && !users[pn].LID.IsEmpty() {
		return users[pn].LID.ToNonAD(), nil
	}
	return types.EmptyJID, fmt.Errorf("WhatsApp has no LID for this contact")
}

func (s *Server) channelAdmin(ctx context.Context, client *whatsmeow.Client, op nativeAccountRequest, channel types.JID) (any, error) {
	lid, err := channelAdminLID(ctx, client, op.Contact)
	if err != nil {
		return nil, err
	}
	variables := map[string]any{"newsletter_id": channel.String(), "user_id": lid.String()}
	switch op.Kind {
	case "channel.revokeAdminInvite":
		return nil, channelMutation(ctx, client, queryRevokeNewsletterAdminInvite, variables)
	case "channel.demoteAdmin":
		return nil, channelMutation(ctx, client, queryDemoteNewsletterAdmin, variables)
	}
	raw, err := client.DangerousInternals().SendMexIQ(ctx, queryCreateNewsletterAdminInvite, variables)
	if err != nil {
		return nil, err
	}
	var created struct {
		Invite struct {
			Expiration json.Number `json:"invite_expiration_time"`
		} `json:"xwa2_newsletter_admin_invite_create"`
	}
	if err := json.Unmarshal(raw, &created); err != nil {
		return nil, fmt.Errorf("unexpected Channel admin invite response: %w", err)
	}
	expiration, _ := created.Invite.Expiration.Int64()
	name := ""
	if info, err := client.GetNewsletterInfo(ctx, channel); err == nil && info != nil {
		name = info.ThreadMeta.Name.Text
	}
	// The invitee sees the invitation as a message from this account, as WhatsApp sends it.
	invite := &waE2E.NewsletterAdminInviteMessage{
		NewsletterJID: proto.String(channel.String()), NewsletterName: proto.String(name),
		Caption: proto.String(""),
	}
	if expiration > 0 {
		invite.InviteExpiration = proto.Int64(expiration)
	}
	if _, err := s.mutateTextSend(ctx, client, lid, &waE2E.Message{NewsletterAdminInviteMessage: invite}, whatsmeow.SendRequestExtra{}); err != nil {
		return nil, err
	}
	return map[string]any{"requested": true, "inviteExpiration": expiration}, nil
}

func statusAudienceMode(kind types.StatusPrivacyType) string {
	switch kind {
	case types.StatusPrivacyTypeWhitelist:
		return "allow-list"
	case types.StatusPrivacyTypeBlacklist:
		return "deny-list"
	}
	return "contact"
}

// setStatusAudience saves who this account's Status updates go to by default.
func (s *Server) setStatusAudience(ctx context.Context, client *whatsmeow.Client, op nativeAccountRequest) (any, error) {
	modes := map[string]waSyncAction.StatusPrivacyAction_StatusDistributionMode{
		"contact": waSyncAction.StatusPrivacyAction_CONTACTS, "allow-list": waSyncAction.StatusPrivacyAction_ALLOW_LIST,
		"deny-list": waSyncAction.StatusPrivacyAction_DENY_LIST,
	}
	mode, known := modes[op.Mode]
	if !known || (op.Mode == "contact") != (len(op.Contacts) == 0) || len(op.Contacts) > 256 {
		return nil, fmt.Errorf("choose contacts for a list, or none for all contacts")
	}
	users := make([]string, 0, len(op.Contacts))
	for _, raw := range op.Contacts {
		contact, err := types.ParseJID(raw)
		if err != nil || contact.User == "" {
			return nil, fmt.Errorf("invalid Status audience contact")
		}
		if pn := pnLookupJID(contact); !pn.IsEmpty() {
			contact = pn
		}
		users = append(users, contact.ToNonAD().String())
	}
	patch := appstate.PatchInfo{Type: appstate.WAPatchRegularHigh, Mutations: []appstate.MutationInfo{{
		Index:     []string{"status_privacy"},
		Version:   7,
		Operation: waServerSync.SyncdMutation_SET,
		Value:     &waSyncAction.SyncActionValue{StatusPrivacy: &waSyncAction.StatusPrivacyAction{Mode: mode.Enum(), UserJID: users}},
	}}}
	if err := client.SendAppState(ctx, patch); err != nil {
		return nil, err
	}
	return map[string]any{"requestedMode": op.Mode, "effectiveAudienceVerified": false}, nil
}

// setLegacyAbout sets the plain profile About text, which older WhatsApp versions show.
func setLegacyAbout(ctx context.Context, client *whatsmeow.Client, text string) error {
	text = strings.TrimSpace(text)
	if text == "" || utf8.RuneCountInString(text) > 139 {
		return fmt.Errorf("invalid profile About")
	}
	_, err := client.DangerousInternals().SendIQ(ctx, whatsmeow.DangerousInfoQuery{
		Namespace: "status",
		Type:      "set",
		To:        types.ServerJID,
		Content:   []waBinary.Node{{Tag: "status", Content: []byte(text)}},
	})
	return err
}
