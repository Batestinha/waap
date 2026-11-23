package daemon

import (
	"errors"
	"net/http"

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
	if err != nil || chatErr != nil || !sameNonADJID(pollWireJID(chat), pollWireJID(target.chat)) {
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
	if !found || creation.CanonicalMessageID != request.MessageID {
		writeJSON(w, http.StatusOK, map[string]bool{"completed": false})
		return
	}
	info, err := originalPollInfo(creation, target)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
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
	vote, err := client.BuildPollVote(r.Context(), &info, request.Options)
	if errors.Is(err, whatsmeow.ErrOriginalMessageSecretNotFound) {
		// A different linked device may still have the original poll.
		writeJSON(w, http.StatusOK, map[string]bool{"completed": false})
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if _, err = client.SendMessage(r.Context(), info.Chat, vote); err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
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
	if maximum == nil || *maximum < 0 || len(request.Options) == 0 || len(request.Options) > len(offered) ||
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
