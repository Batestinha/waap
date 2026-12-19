package daemon

import (
	"errors"
	"fmt"
	"os"
	"time"

	"net/http"
	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/types"
)

type pollVoteRequest struct {
	ChatID            string   `json:"chatId"`
	MessageID         string   `json:"messageId"`
	Options           []string `json:"options"`
	MaximumSelections *int     `json:"maximumSelections"`
}

func (s *Server) handleVoteInPoll(w http.ResponseWriter, r *http.Request) {
	var request pollVoteRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	target, err := parseSerializedMessageID(request.MessageID)
	chat, chatErr := parseJID(request.ChatID)
	if err != nil || chatErr != nil {
		writeError(w, http.StatusBadRequest, "select a poll recorded in this conversation")
		return
	}
	registry, accountID, err := s.pollRegistryAndAccount()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	creation, found, err := registry.ResolveCreation(r.Context(), accountID, request.MessageID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if !found {
		writeJSON(w, http.StatusOK, map[string]bool{"completed": false})
		return
	}
	if err = validatePollVoteOptions(creation.Options, request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	ctx := r.Context()
	sameChat := func(a, b types.JID) bool {
		if sameNonADJID(pollWireJID(a), pollWireJID(b)) {
			return true
		}
		return client.Store.LIDs != nil && isSaveableContactJID(a) && isSaveableContactJID(b) &&
			sameNonADJID(appStateChatAddress(ctx, client, a), appStateChatAddress(ctx, client, b))
	}
	canonical, canonicalErr := parseSerializedMessageID(creation.CanonicalMessageID)
	if canonicalErr != nil || target.fromMe != canonical.fromMe || target.stanzaID != canonical.stanzaID ||
		!sameChat(chat, target.chat) || !sameChat(target.chat, canonical.chat) {
		writeError(w, http.StatusBadRequest, "select a poll recorded in this conversation")
		return
	}
	info, err := originalPollInfo(creation, canonical)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if !info.IsGroup {
		// whatsmeow sends private messages as a LID. Build the vote with the
		// same address mode, using only the device's saved mappings.
		if client.Store.LIDs != nil {
			info.Chat = appStateChatAddress(ctx, client, info.Chat)
			info.Sender = appStateChatAddress(ctx, client, info.Sender)
		}
		if info.IsFromMe && !client.Store.LID.IsEmpty() {
			info.Sender = client.Store.LID.ToNonAD()
		}
		if info.Chat.Server != types.HiddenUserServer || info.Sender.Server != types.HiddenUserServer {
			writeJSON(w, http.StatusOK, map[string]bool{"completed": false})
			return
		}
	}
	vote, err := client.BuildPollVote(ctx, &info, request.Options)
	if errors.Is(err, whatsmeow.ErrOriginalMessageSecretNotFound) {
		// A different linked device may still have the original poll.
		writeJSON(w, http.StatusOK, map[string]bool{"completed": false})
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	receipt, err := s.mutateTextSend(ctx, client, info.Chat, vote, whatsmeow.SendRequestExtra{})
	if err != nil {
		writeSendError(w, err)
		return
	}
	if receipt.ID != "" && !receipt.Timestamp.IsZero() {
		voter := platformUserWid(receipt.Sender)
		if voter == "" {
			voter = s.currentBotWid()
		}
		source := serializeMessageID(true, creation.ChatID, string(receipt.ID), voter)
		receivedAt := time.Now()
		update := buildPollVoteUpdate(creation, source, voter, true, whatsmeow.HashPollOptions(request.Options),
			pollVoteInteractionTime(vote.GetPollUpdateMessage(), receipt.Timestamp, receivedAt), receivedAt)
		if err := s.storeDurablePollVote(update); err != nil {
			fmt.Fprintf(os.Stderr, "persist accepted poll vote event: %v\n", err)
		}
		s.publish(rpc.Event{Type: "poll_vote", RawType: "poll_vote", ChatID: update.PollChatID,
			MessageID: update.PollWaMsgID, PollVote: update})
	}
	writeJSON(w, http.StatusOK, map[string]bool{"completed": true})
}

func pollWireJID(jid types.JID) types.JID {
	if pn := pnLookupJID(jid); !pn.IsEmpty() {
		return pn
	}
	return jid.ToNonAD()
}

func originalPollInfo(creation pollCreationRecord, target parsedSerializedMessageID) (types.MessageInfo, error) {
	chat, err := parseJID(creation.ChatID)
	creator, creatorErr := parseJID(creation.CreatorWID)
	chat, creator = pollWireJID(chat), pollWireJID(creator)
	if chat.Server == types.GroupServer && !target.sender.IsEmpty() {
		creator = pollWireJID(target.sender)
	}
	if err != nil || creatorErr != nil || !isSaveableContactJID(creator) || creation.StanzaID != target.stanzaID ||
		!sameNonADJID(chat, pollWireJID(target.chat)) || (chat.Server != types.GroupServer && !isSaveableContactJID(chat)) {
		return types.MessageInfo{}, errors.New("the original poll identity is unavailable")
	}
	return types.MessageInfo{
		MessageSource: types.MessageSource{Chat: chat, Sender: creator, IsGroup: chat.Server == types.GroupServer, IsFromMe: target.fromMe},
		ID:            types.MessageID(creation.StanzaID), Timestamp: creation.CreatedAt,
	}, nil
}

func validatePollVoteOptions(offered []pollOptionRecord, request pollVoteRequest) error {
	maximum := request.MaximumSelections
	if maximum == nil || *maximum < 0 || request.Options == nil || len(request.Options) > len(offered) ||
		(*maximum > 0 && len(request.Options) > *maximum) {
		return errors.New("invalid number of poll selections")
	}
	remaining := make(map[string]bool, len(offered))
	for _, option := range offered {
		remaining[option.Name] = true
	}
	for _, selected := range request.Options {
		if !remaining[selected] {
			return errors.New("choose distinct options offered by this poll")
		}
		delete(remaining, selected)
	}
	return nil
}
