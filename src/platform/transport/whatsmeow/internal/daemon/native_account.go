package daemon

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"go.mau.fi/util/jsontime"
	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
)

type nativeAccountRequest struct {
	Kind        string `json:"kind"`
	Field       string `json:"field"`
	Value       string `json:"value"`
	Seconds     int    `json:"seconds"`
	Text        string `json:"text"`
	Emoji       string `json:"emoji"`
	Code        string `json:"code"`
	Username    string `json:"username"`
	Key         string `json:"key"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Channel     string `json:"channel"`
	PostID      string `json:"postId"`
	ServerID    int    `json:"serverId"`
	Reaction    string `json:"reaction"`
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
