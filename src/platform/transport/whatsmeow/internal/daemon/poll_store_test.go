package daemon

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

type memoryPollRegistry struct {
	creations         map[string]pollCreationRecord
	votes             map[string]map[string]rpc.PollVoteUpdate
	voteHistory       map[string][]memoryPollVoteRevision
	pollEvents        map[string]rpc.PollVoteUpdate
	objectEvents      map[string]rpc.ObjectStateUpdate
	outboundPollSends map[string]outboundPollSendAttempt
	historyOwnerMu    sync.Mutex
	historyOwnerFence map[string]bool
	now               func() time.Time
}

type memoryPollVoteRevision struct {
	vote       rpc.PollVoteUpdate
	receivedAt time.Time
}

func newMemoryPollRegistry() *memoryPollRegistry {
	return &memoryPollRegistry{
		creations:         map[string]pollCreationRecord{},
		votes:             map[string]map[string]rpc.PollVoteUpdate{},
		voteHistory:       map[string][]memoryPollVoteRevision{},
		pollEvents:        map[string]rpc.PollVoteUpdate{},
		objectEvents:      map[string]rpc.ObjectStateUpdate{},
		outboundPollSends: map[string]outboundPollSendAttempt{},
		historyOwnerFence: map[string]bool{},
		now:               func() time.Time { return time.Now().UTC() },
	}
}

func (m *memoryPollRegistry) ClaimOutboundPollSend(
	_ context.Context,
	accountID string,
	chatID string,
	idempotencyKey string,
	payloadSHA256 string,
	providerMessageID string,
	historyHoldOwner string,
	claimToken string,
) (outboundPollSendAttempt, error) {
	historyHoldOwner = strings.TrimSpace(historyHoldOwner)
	m.historyOwnerMu.Lock()
	defer m.historyOwnerMu.Unlock()
	if historyHoldOwner != "" && m.historyOwnerFence[accountID+"|"+historyHoldOwner] {
		return outboundPollSendAttempt{}, errOutboundPollHistoryOwnerFenced
	}
	for receiptKey, receipt := range m.outboundPollSends {
		if strings.HasPrefix(receiptKey, accountID+"|") && receipt.ReleasedAt != nil &&
			receipt.ProviderMessageID == providerMessageID {
			return outboundPollSendAttempt{}, errOutboundPollReceiptReleased
		}
	}
	key := accountID + "|" + chatID + "|" + idempotencyKey
	if existing, found := m.outboundPollSends[key]; found {
		if existing.ReleasedAt != nil {
			return outboundPollSendAttempt{}, errOutboundPollReceiptReleased
		}
		if existing.PayloadSHA256 != payloadSHA256 || existing.ProviderMessageID != providerMessageID ||
			existing.HistoryHoldOwner != historyHoldOwner {
			return outboundPollSendAttempt{}, errors.New("idempotency conflict")
		}
		existing.NewlyInserted = false
		return existing, nil
	}
	record := outboundPollSendAttempt{
		Status:            "pending",
		NewlyInserted:     true,
		ClaimToken:        claimToken,
		PayloadSHA256:     payloadSHA256,
		ProviderMessageID: providerMessageID,
		HistoryHoldOwner:  historyHoldOwner,
	}
	m.outboundPollSends[key] = record
	return record, nil
}

func (m *memoryPollRegistry) AcceptOutboundPollSend(
	_ context.Context,
	accountID string,
	chatID string,
	idempotencyKey string,
	claimToken string,
	messageID string,
	remoteChatID string,
	acceptedAt time.Time,
) (outboundPollSendAttempt, error) {
	key := accountID + "|" + chatID + "|" + idempotencyKey
	record, found := m.outboundPollSends[key]
	if !found || record.ClaimToken != claimToken {
		return outboundPollSendAttempt{}, errors.New("outbound poll send claim was lost")
	}
	record.Status = "accepted"
	record.ClaimToken = ""
	record.MessageID = messageID
	record.RemoteChatID = remoteChatID
	acceptedAt = acceptedAt.UTC()
	record.AcceptedAt = &acceptedAt
	m.outboundPollSends[key] = record
	return record, nil
}

func (m *memoryPollRegistry) ReadOutboundPollSend(
	_ context.Context,
	accountID string,
	chatID string,
	idempotencyKey string,
) (outboundPollSendAttempt, bool, error) {
	record, found := m.outboundPollSends[accountID+"|"+chatID+"|"+idempotencyKey]
	return record, found, nil
}

func (m *memoryPollRegistry) ReleaseOutboundPollSendClaim(
	_ context.Context,
	accountID string,
	chatID string,
	idempotencyKey string,
	claimToken string,
) error {
	key := accountID + "|" + chatID + "|" + idempotencyKey
	if record, found := m.outboundPollSends[key]; found && record.Status == "pending" && record.ClaimToken == claimToken {
		delete(m.outboundPollSends, key)
		for creationKey, creation := range m.creations {
			if creation.AccountID != accountID || creation.OutboundState != outboundPollCreationPending ||
				(record.ProviderMessageID != creation.StanzaID &&
					record.ProviderMessageID != creation.CanonicalMessageID) {
				continue
			}
			for eventKey, vote := range m.pollEvents {
				if strings.HasPrefix(eventKey, creation.AccountID+"|") &&
					(vote.PollWaMsgID == creation.CanonicalMessageID || vote.PollWaMsgID == creation.StanzaID) {
					delete(m.pollEvents, eventKey)
				}
			}
			m.deletePollCreation(creationKey, creation)
		}
	}
	return nil
}

func (m *memoryPollRegistry) ReleaseOutboundPollSendReceipt(
	_ context.Context,
	accountID string,
	chatID string,
	idempotencyKey string,
	historyHoldOwner string,
) (bool, error) {
	m.historyOwnerMu.Lock()
	defer m.historyOwnerMu.Unlock()
	key := accountID + "|" + chatID + "|" + idempotencyKey
	record, found := m.outboundPollSends[key]
	if !found || record.HistoryHoldOwner != historyHoldOwner || strings.TrimSpace(historyHoldOwner) == "" ||
		record.ReleasedAt != nil {
		return false, nil
	}
	releasedAt := m.now().UTC()
	record.ReleasedAt = &releasedAt
	record.ClaimToken = ""
	m.outboundPollSends[key] = record
	for creationKey, creation := range m.creations {
		if creation.AccountID != accountID ||
			(record.ProviderMessageID != creation.StanzaID && record.ProviderMessageID != creation.CanonicalMessageID) ||
			m.pollCreationHistoryHeld(creation) {
			continue
		}
		for eventKey, vote := range m.pollEvents {
			if strings.HasPrefix(eventKey, creation.AccountID+"|") &&
				(vote.PollWaMsgID == creation.CanonicalMessageID || vote.PollWaMsgID == creation.StanzaID) {
				delete(m.pollEvents, eventKey)
			}
		}
		m.deletePollCreation(creationKey, creation)
	}
	return true, nil
}

func (m *memoryPollRegistry) ReleaseOutboundPollSendReceiptsByOwner(
	_ context.Context,
	accountID string,
	historyHoldOwner string,
) (int64, error) {
	historyHoldOwner = strings.TrimSpace(historyHoldOwner)
	if historyHoldOwner == "" {
		return 0, errors.New("history hold owner is required")
	}
	m.historyOwnerMu.Lock()
	defer m.historyOwnerMu.Unlock()
	m.historyOwnerFence[accountID+"|"+historyHoldOwner] = true
	providerMessageIDs := map[string]struct{}{}
	var released int64
	for key, receipt := range m.outboundPollSends {
		if !strings.HasPrefix(key, accountID+"|") || receipt.HistoryHoldOwner != historyHoldOwner ||
			receipt.ReleasedAt != nil {
			continue
		}
		providerMessageIDs[receipt.ProviderMessageID] = struct{}{}
		releasedAt := m.now().UTC()
		receipt.ReleasedAt = &releasedAt
		receipt.ClaimToken = ""
		m.outboundPollSends[key] = receipt
		released++
	}
	for creationKey, creation := range m.creations {
		_, stanzaMatch := providerMessageIDs[creation.StanzaID]
		_, canonicalMatch := providerMessageIDs[creation.CanonicalMessageID]
		if creation.AccountID != accountID || (!stanzaMatch && !canonicalMatch) ||
			m.pollCreationHistoryHeld(creation) {
			continue
		}
		for eventKey, vote := range m.pollEvents {
			if strings.HasPrefix(eventKey, creation.AccountID+"|") &&
				(vote.PollWaMsgID == creation.CanonicalMessageID || vote.PollWaMsgID == creation.StanzaID) {
				delete(m.pollEvents, eventKey)
			}
		}
		m.deletePollCreation(creationKey, creation)
	}
	return released, nil
}

func (m *memoryPollRegistry) ReactivateOutboundPollSendHistoryOwner(
	_ context.Context,
	accountID string,
	historyHoldOwner string,
) (bool, error) {
	historyHoldOwner = strings.TrimSpace(historyHoldOwner)
	if historyHoldOwner == "" {
		return false, errors.New("history hold owner is required")
	}
	m.historyOwnerMu.Lock()
	defer m.historyOwnerMu.Unlock()
	key := accountID + "|" + historyHoldOwner
	if !m.historyOwnerFence[key] {
		return false, nil
	}
	delete(m.historyOwnerFence, key)
	return true, nil
}

func (m *memoryPollRegistry) WithOutboundPollSendHistoryOwner(
	_ context.Context,
	accountID string,
	chatID string,
	idempotencyKey string,
	historyHoldOwner string,
	claimToken string,
	operation func() error,
) error {
	if strings.TrimSpace(historyHoldOwner) == "" {
		return operation()
	}
	m.historyOwnerMu.Lock()
	defer m.historyOwnerMu.Unlock()
	if m.historyOwnerFence[accountID+"|"+historyHoldOwner] {
		return errOutboundPollHistoryOwnerFenced
	}
	receipt, found := m.outboundPollSends[accountID+"|"+chatID+"|"+idempotencyKey]
	if !found || receipt.HistoryHoldOwner != historyHoldOwner || receipt.Status != "pending" ||
		receipt.ClaimToken != claimToken || receipt.ReleasedAt != nil {
		return errors.New("outbound poll send claim disappeared before provider delivery")
	}
	return operation()
}

func (m *memoryPollRegistry) pollCreationHistoryHeld(creation pollCreationRecord) bool {
	for key, receipt := range m.outboundPollSends {
		if !strings.HasPrefix(key, creation.AccountID+"|") || strings.TrimSpace(receipt.HistoryHoldOwner) == "" ||
			receipt.ReleasedAt != nil {
			continue
		}
		if receipt.ProviderMessageID == creation.StanzaID || receipt.ProviderMessageID == creation.CanonicalMessageID {
			return true
		}
	}
	return false
}

func (m *memoryPollRegistry) deletePollCreation(key string, creation pollCreationRecord) {
	delete(m.creations, key)
	delete(m.votes, creation.AccountID+"|"+creation.CanonicalMessageID)
	delete(m.voteHistory, creation.AccountID+"|"+creation.CanonicalMessageID)
}

func (m *memoryPollRegistry) RegisterCreation(_ context.Context, creation pollCreationRecord) error {
	if m.outboundPollProviderMessageReleased(creation.AccountID, creation.StanzaID) {
		return nil
	}
	for key, existing := range m.creations {
		if existing.AccountID != creation.AccountID || existing.StanzaID != creation.StanzaID {
			continue
		}
		if existing.OutboundState != "" {
			return nil
		}
		m.creations[key] = creation
		return nil
	}
	m.creations[creation.AccountID+"|"+creation.CanonicalMessageID] = creation
	return nil
}

func (m *memoryPollRegistry) RegisterPendingOutboundCreation(
	_ context.Context,
	creation pollCreationRecord,
) error {
	if creation.VoteHistoryStartedAt == nil || creation.VoteReceiptHistoryStartedAt == nil {
		return errors.New("pending outbound poll creation requires vote history start markers")
	}
	if m.outboundPollProviderMessageReleased(creation.AccountID, creation.StanzaID) {
		return nil
	}
	for _, existing := range m.creations {
		if existing.AccountID != creation.AccountID || existing.StanzaID != creation.StanzaID {
			continue
		}
		if (existing.OutboundState != outboundPollCreationPending &&
			existing.OutboundState != outboundPollCreationAccepted) ||
			existing.ChatID != creation.ChatID || !pollOptionsEqual(existing.Options, creation.Options) {
			return errors.New("deterministic poll message id has incompatible content")
		}
		return nil
	}
	creation.OutboundState = outboundPollCreationPending
	m.creations[creation.AccountID+"|"+creation.CanonicalMessageID] = creation
	return nil
}

func (m *memoryPollRegistry) outboundPollProviderMessageReleased(
	accountID string,
	providerMessageID string,
) bool {
	providerMessageID = pollStanzaID(providerMessageID)
	for key, receipt := range m.outboundPollSends {
		if strings.HasPrefix(key, accountID+"|") && receipt.ReleasedAt != nil &&
			receipt.ProviderMessageID == providerMessageID {
			return true
		}
	}
	return false
}

func (m *memoryPollRegistry) PromotePendingOutboundCreation(
	_ context.Context,
	accountID string,
	messageID string,
	acceptedAt time.Time,
) error {
	for key, creation := range m.creations {
		if creation.AccountID != accountID ||
			(creation.CanonicalMessageID != messageID && creation.StanzaID != pollStanzaID(messageID)) {
			continue
		}
		if creation.OutboundState == outboundPollCreationAccepted {
			return nil
		}
		if creation.OutboundState != outboundPollCreationPending || creation.VoteHistoryStartedAt == nil ||
			creation.VoteReceiptHistoryStartedAt == nil {
			return errors.New("pending outbound poll creation is unavailable for promotion")
		}
		creation.OutboundState = outboundPollCreationAccepted
		creation.CreatedAt = acceptedAt.UTC()
		m.creations[key] = creation
		return nil
	}
	return errors.New("pending outbound poll creation was not found")
}

func (m *memoryPollRegistry) ResolveCreation(
	_ context.Context,
	accountID string,
	messageID string,
) (pollCreationRecord, bool, error) {
	for _, creation := range m.creations {
		if creation.AccountID != accountID {
			continue
		}
		if creation.CanonicalMessageID == messageID || creation.StanzaID == pollStanzaID(messageID) {
			return creation, true, nil
		}
	}
	return pollCreationRecord{}, false, nil
}

func (m *memoryPollRegistry) StorePollVote(ctx context.Context, accountID string, voteInput *rpc.PollVoteUpdate) error {
	if voteInput == nil {
		return errors.New("poll vote state event is unavailable")
	}
	vote := *voteInput
	if m.outboundPollProviderMessageReleased(accountID, vote.PollWaMsgID) {
		return errOutboundPollReceiptReleased
	}
	creation, found, err := m.ResolveCreation(ctx, accountID, vote.PollWaMsgID)
	if err != nil {
		return err
	}
	if found {
		vote.PollWaMsgID = creation.CanonicalMessageID
	}
	key := accountID + "|" + vote.PollWaMsgID
	if m.votes[key] == nil {
		m.votes[key] = map[string]rpc.PollVoteUpdate{}
	}
	receivedAt := m.now().UTC()
	interactionUsesReceiptFallback := vote.InteractedAt != "" && vote.InteractedAt == vote.ReceivedAt
	sourcePreviouslyStored := false
	for _, revision := range m.voteHistory[key] {
		if revision.vote.VoterWid == vote.VoterWid && revision.vote.SourceWaMsgID == vote.SourceWaMsgID {
			sourcePreviouslyStored = true
			vote.InteractedAt = revision.vote.InteractedAt
			receivedAt = revision.receivedAt
			break
		}
	}
	vote.ReceivedAt = receivedAt.Format(time.RFC3339Nano)
	if !sourcePreviouslyStored && interactionUsesReceiptFallback {
		vote.InteractedAt = vote.ReceivedAt
	}
	existing, found := m.votes[key][vote.VoterWid]
	sameSourceEnrichment := found && vote.SourceWaMsgID == existing.SourceWaMsgID &&
		pollVoteEventCompleteness(vote) > pollVoteEventCompleteness(existing)
	if !found || comparePollVoteOrder(vote, existing) > 0 || sameSourceEnrichment {
		m.votes[key][vote.VoterWid] = vote
	}
	m.voteHistory[key] = append(m.voteHistory[key], memoryPollVoteRevision{
		vote:       vote,
		receivedAt: receivedAt,
	})
	eventKey := accountID + "|" + vote.SourceWaMsgID
	if existingEvent, exists := m.pollEvents[eventKey]; !exists || pollVoteEventCompleteness(vote) > pollVoteEventCompleteness(existingEvent) {
		m.pollEvents[eventKey] = vote
	}
	*voteInput = vote
	return nil
}

func (m *memoryPollRegistry) ReadVotes(
	ctx context.Context,
	accountID string,
	messageID string,
	asOf *time.Time,
) (pollCreationRecord, []rpc.PollVoteUpdate, time.Time, bool, error) {
	completeThrough := m.now().UTC()
	creation, found, err := m.ResolveCreation(ctx, accountID, messageID)
	if err != nil || !found {
		return creation, nil, completeThrough, found, err
	}
	key := accountID + "|" + creation.CanonicalMessageID
	rows := m.votes[key]
	if asOf != nil {
		rows = map[string]rpc.PollVoteUpdate{}
		latestSourceRevisions := map[string]memoryPollVoteRevision{}
		for _, revision := range m.voteHistory[key] {
			vote := revision.vote
			interactedAt, parseErr := time.Parse(time.RFC3339Nano, vote.InteractedAt)
			if parseErr != nil || interactedAt.After(*asOf) || revision.receivedAt.After(*asOf) {
				continue
			}
			sourceKey := vote.VoterWid + "|" + vote.SourceWaMsgID
			existing, exists := latestSourceRevisions[sourceKey]
			if !exists || pollVoteEventCompleteness(vote) > pollVoteEventCompleteness(existing.vote) ||
				(pollVoteEventCompleteness(vote) == pollVoteEventCompleteness(existing.vote) &&
					revision.receivedAt.After(existing.receivedAt)) {
				latestSourceRevisions[sourceKey] = revision
			}
		}
		for _, revision := range latestSourceRevisions {
			vote := revision.vote
			existing, exists := rows[vote.VoterWid]
			if !exists || comparePollVoteOrder(vote, existing) > 0 {
				rows[vote.VoterWid] = vote
			}
		}
	}
	votes := make([]rpc.PollVoteUpdate, 0, len(rows))
	for _, vote := range rows {
		votes = append(votes, vote)
	}
	return creation, votes, completeThrough, true, nil
}

func (m *memoryPollRegistry) StoreObjectStateEvent(_ context.Context, accountID string, update rpc.ObjectStateUpdate) error {
	key := accountID + "|" + update.SourceWaMsgID
	if existing, exists := m.objectEvents[key]; !exists || objectStateEventCompleteness(update) > objectStateEventCompleteness(existing) {
		m.objectEvents[key] = update
	}
	return nil
}

func (m *memoryPollRegistry) ReadObjectStateEvents(
	_ context.Context,
	accountID string,
	chatID string,
	limit int,
) ([]rpc.PollVoteUpdate, []rpc.ObjectStateUpdate, error) {
	type pendingStateEvent struct {
		sourceWaMsgID string
		occurredAt    time.Time
		receivedAt    time.Time
		pollVote      *rpc.PollVoteUpdate
		objectUpdate  *rpc.ObjectStateUpdate
	}
	pending := make([]pendingStateEvent, 0)
	prefix := accountID + "|"
	for key, vote := range m.pollEvents {
		if strings.HasPrefix(key, prefix) && (chatID == "" || vote.PollChatID == chatID) {
			occurredAt, _ := time.Parse(time.RFC3339Nano, vote.InteractedAt)
			voteCopy := vote
			pending = append(pending, pendingStateEvent{
				sourceWaMsgID: vote.SourceWaMsgID,
				occurredAt:    occurredAt,
				receivedAt:    pollVoteOrderTime(vote.ReceivedAt),
				pollVote:      &voteCopy,
			})
		}
	}
	for key, update := range m.objectEvents {
		if strings.HasPrefix(key, prefix) && (chatID == "" || update.ChatID == chatID) {
			occurredAt, _ := time.Parse(time.RFC3339Nano, update.OccurredAt)
			updateCopy := update
			pending = append(pending, pendingStateEvent{
				sourceWaMsgID: update.SourceWaMsgID,
				occurredAt:    occurredAt,
				objectUpdate:  &updateCopy,
			})
		}
	}
	sort.Slice(pending, func(left, right int) bool {
		if pending[left].occurredAt.Equal(pending[right].occurredAt) {
			if !pending[left].receivedAt.Equal(pending[right].receivedAt) {
				return pending[left].receivedAt.Before(pending[right].receivedAt)
			}
			return pending[left].sourceWaMsgID < pending[right].sourceWaMsgID
		}
		return pending[left].occurredAt.Before(pending[right].occurredAt)
	})
	if len(pending) > limit {
		pending = pending[:limit]
	}
	pollVotes := make([]rpc.PollVoteUpdate, 0, len(pending))
	objectStateUpdates := make([]rpc.ObjectStateUpdate, 0, len(pending))
	for _, event := range pending {
		if event.pollVote != nil {
			pollVotes = append(pollVotes, *event.pollVote)
		}
		if event.objectUpdate != nil {
			objectStateUpdates = append(objectStateUpdates, *event.objectUpdate)
		}
	}
	return pollVotes, objectStateUpdates, nil
}

func (m *memoryPollRegistry) AcknowledgeObjectStateEvents(
	_ context.Context,
	accountID string,
	sourceWaMsgIDs []string,
) (int64, error) {
	if len(sourceWaMsgIDs) > maxArchiveShadowMutationBatch {
		return 0, errors.New("memory object state acknowledgement exceeds limit")
	}
	sourceSet := stringSet(sourceWaMsgIDs)
	prefix := accountID + "|"
	var deleted int64
	for key, vote := range m.pollEvents {
		if strings.HasPrefix(key, prefix) {
			if _, exists := sourceSet[vote.SourceWaMsgID]; exists {
				delete(m.pollEvents, key)
				deleted++
			}
		}
	}
	for key, update := range m.objectEvents {
		if strings.HasPrefix(key, prefix) {
			if _, exists := sourceSet[update.SourceWaMsgID]; exists {
				delete(m.objectEvents, key)
				deleted++
			}
		}
	}
	return deleted, nil
}

func (m *memoryPollRegistry) DeleteArchiveShadows(
	_ context.Context,
	accountID string,
	messageIDs []string,
	chatIDs []string,
) (archiveShadowMutation, error) {
	canonicalIDs, stanzaIDs, normalizedChatIDs, err := archiveShadowDeletionKeys(messageIDs, chatIDs)
	if err != nil {
		return archiveShadowMutation{}, err
	}
	messageSet := stringSet(canonicalIDs)
	stanzaSet := stringSet(stanzaIDs)
	chatSet := stringSet(normalizedChatIDs)
	prefix := accountID + "|"
	result := archiveShadowMutation{}
	for key, vote := range m.pollEvents {
		if !strings.HasPrefix(key, prefix) {
			continue
		}
		_, sourceMatch := messageSet[vote.SourceWaMsgID]
		_, targetMatch := messageSet[vote.PollWaMsgID]
		_, chatMatch := chatSet[vote.PollChatID]
		if sourceMatch || targetMatch || chatMatch {
			delete(m.pollEvents, key)
			result.ObjectStateEvents++
		}
	}
	for key, update := range m.objectEvents {
		if !strings.HasPrefix(key, prefix) {
			continue
		}
		_, sourceMatch := messageSet[update.SourceWaMsgID]
		_, targetMatch := messageSet[update.TargetWaMsgID]
		_, chatMatch := chatSet[update.ChatID]
		if sourceMatch || targetMatch || chatMatch {
			delete(m.objectEvents, key)
			result.ObjectStateEvents++
		}
	}
	for key, creation := range m.creations {
		if creation.AccountID != accountID {
			continue
		}
		_, canonicalMatch := messageSet[creation.CanonicalMessageID]
		_, stanzaMatch := stanzaSet[creation.StanzaID]
		_, chatMatch := chatSet[creation.ChatID]
		if (canonicalMatch || stanzaMatch || chatMatch) && !m.pollCreationHistoryHeld(creation) {
			m.deletePollCreation(key, creation)
			result.PollCreations++
		}
	}
	return result, nil
}

func (m *memoryPollRegistry) PruneArchiveShadows(
	ctx context.Context,
	accountID string,
	before time.Time,
	limit int,
) (archiveShadowMutation, error) {
	if limit <= 0 || limit > maxArchiveShadowMutationBatch {
		return archiveShadowMutation{}, errors.New("invalid memory archive shadow prune limit")
	}
	type candidate struct {
		kind string
		id   string
		at   time.Time
	}
	candidates := make([]candidate, 0)
	for _, creation := range m.creations {
		if creation.AccountID == accountID && !creation.CreatedAt.After(before) &&
			!m.pollCreationHistoryHeld(creation) {
			candidates = append(candidates, candidate{kind: "poll", id: creation.CanonicalMessageID, at: creation.CreatedAt})
		}
	}
	prefix := accountID + "|"
	for key, vote := range m.pollEvents {
		at, err := time.Parse(time.RFC3339Nano, vote.InteractedAt)
		if strings.HasPrefix(key, prefix) && err == nil && !at.After(before) {
			candidates = append(candidates, candidate{kind: "event", id: vote.SourceWaMsgID, at: at})
		}
	}
	for key, update := range m.objectEvents {
		at, err := time.Parse(time.RFC3339Nano, update.OccurredAt)
		if strings.HasPrefix(key, prefix) && err == nil && !at.After(before) {
			candidates = append(candidates, candidate{kind: "event", id: update.SourceWaMsgID, at: at})
		}
	}
	sort.Slice(candidates, func(left, right int) bool {
		if candidates[left].at.Equal(candidates[right].at) {
			if candidates[left].kind == candidates[right].kind {
				return candidates[left].id < candidates[right].id
			}
			return candidates[left].kind < candidates[right].kind
		}
		return candidates[left].at.Before(candidates[right].at)
	})
	if len(candidates) > limit {
		candidates = candidates[:limit]
	}
	messageIDs := make([]string, 0, len(candidates))
	for _, candidate := range candidates {
		messageIDs = append(messageIDs, candidate.id)
	}
	return m.DeleteArchiveShadows(ctx, accountID, messageIDs, nil)
}

func stringSet(values []string) map[string]struct{} {
	result := make(map[string]struct{}, len(values))
	for _, value := range values {
		result[value] = struct{}{}
	}
	return result
}

func TestRegisterPollCreationResolvesGroupAndPrivateVoteAliases(t *testing.T) {
	registry := newMemoryPollRegistry()
	server := NewServer(Config{})
	server.polls = registry
	server.pollAccountID = "351999000101@c.us"
	raw := pollCreationMessage("1) Going", "2) Not going")

	for _, test := range []struct {
		name      string
		canonical string
		alias     string
		chatID    string
	}{
		{
			name:      "group",
			canonical: "true_120363000000000016@g.us_3EB01DD143994E069007E2_100000000000021:42@lid",
			alias:     "false_120363000000000016@g.us_3EB01DD143994E069007E2_100000000000021@lid",
			chatID:    "120363000000000016@g.us",
		},
		{
			name:      "private",
			canonical: "true_100000000000001@lid_3EB0845184D79C1D68DDB2",
			alias:     "false_100000000000021@lid_3EB0845184D79C1D68DDB2",
			chatID:    "100000000000001@lid",
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			normalized := rpc.NormalizedMessage{
				ID:        test.canonical,
				ChatID:    test.chatID,
				AuthorWID: "351999000101@c.us",
				SenderWID: "351999000101@c.us",
				FromMe:    true,
				Timestamp: "2026-07-26T00:00:00Z",
			}
			if err := server.registerPollCreation(context.Background(), normalized, nil, raw); err != nil {
				t.Fatalf("registerPollCreation() error = %v", err)
			}
			got, found, err := registry.ResolveCreation(context.Background(), server.pollAccountID, test.alias)
			if err != nil {
				t.Fatalf("ResolveCreation() error = %v", err)
			}
			if !found {
				t.Fatal("ResolveCreation() found = false, want true")
			}
			if got.CanonicalMessageID != test.canonical {
				t.Fatalf("CanonicalMessageID = %q, want %q", got.CanonicalMessageID, test.canonical)
			}
			if len(got.Options) != 2 || got.Options[1].Name != "2) Not going" || got.Options[1].Number != 2 {
				t.Fatalf("Options = %#v, want numbered poll options", got.Options)
			}
		})
	}
}

func TestBuildPollVoteUpdateUsesCanonicalIdentityAndOptionMetadata(t *testing.T) {
	hashes := whatsmeow.HashPollOptions([]string{"1) Going", "2) Not going"})
	creation := pollCreationRecord{
		CanonicalMessageID: "true_120363000000000016@g.us_poll-1_100000000000021:42@lid",
		ChatID:             "120363000000000016@g.us",
		Options: []pollOptionRecord{
			{ID: hex.EncodeToString(hashes[0]), Name: "1) Going", Number: 1},
			{ID: hex.EncodeToString(hashes[1]), Name: "2) Not going", Number: 2},
		},
	}
	voter := platformUserWid(types.JID{
		User:   "100000000000001",
		Device: 11,
		Server: types.HiddenUserServer,
	})
	got := buildPollVoteUpdate(
		creation,
		"false_120363000000000016@g.us_vote-1_100000000000001:11@lid",
		voter,
		false,
		[][]byte{hashes[1]},
		time.Date(2026, 7, 26, 0, 0, 0, 0, time.UTC),
		time.Date(2026, 7, 26, 0, 0, 1, 0, time.UTC),
	)
	if got.PollWaMsgID != creation.CanonicalMessageID {
		t.Fatalf("PollWaMsgID = %q, want canonical %q", got.PollWaMsgID, creation.CanonicalMessageID)
	}
	if got.SourceWaMsgID != "false_120363000000000016@g.us_vote-1_100000000000001:11@lid" {
		t.Fatalf("SourceWaMsgID = %q, want canonical update message id", got.SourceWaMsgID)
	}
	if got.VoterWid != "100000000000001@lid" {
		t.Fatalf("VoterWid = %q, want device-free LID", got.VoterWid)
	}
	if len(got.SelectedOptionNames) != 1 || got.SelectedOptionNames[0] != "2) Not going" {
		t.Fatalf("SelectedOptionNames = %#v", got.SelectedOptionNames)
	}
	if len(got.SelectedOptionNumbers) != 1 || got.SelectedOptionNumbers[0] != 2 {
		t.Fatalf("SelectedOptionNumbers = %#v", got.SelectedOptionNumbers)
	}
}

func TestPollVoteInteractionTimeUsesSenderMillisecondsThenEnvelopeThenReceipt(t *testing.T) {
	receivedAt := time.Date(2026, 8, 27, 22, 59, 59, 999000000, time.UTC)
	envelopeAt := time.Date(2026, 8, 27, 22, 59, 58, 0, time.UTC)
	senderAt := time.Date(2026, 8, 27, 22, 59, 57, 321000000, time.UTC)

	withSender := pollVoteInteractionTime(&waE2E.PollUpdateMessage{
		SenderTimestampMS: proto.Int64(senderAt.UnixMilli()),
	}, envelopeAt, receivedAt)
	if !withSender.Equal(senderAt) {
		t.Fatalf("sender timestamp = %s, want millisecond value %s", withSender, senderAt)
	}

	withEnvelope := pollVoteInteractionTime(&waE2E.PollUpdateMessage{}, envelopeAt, receivedAt)
	if !withEnvelope.Equal(envelopeAt) {
		t.Fatalf("envelope fallback = %s, want %s", withEnvelope, envelopeAt)
	}

	withReceipt := pollVoteInteractionTime(&waE2E.PollUpdateMessage{}, time.Time{}, receivedAt)
	if !withReceipt.Equal(receivedAt) {
		t.Fatalf("receipt fallback = %s, want %s", withReceipt, receivedAt)
	}
}

func TestPollVoteSourceMessageIDUsesActualUpdateMessageKey(t *testing.T) {
	event := &events.Message{Info: types.MessageInfo{
		MessageSource: types.MessageSource{
			Chat:    types.NewJID("120363000000000016", types.GroupServer),
			Sender:  types.NewJID("100000000000001", types.HiddenUserServer),
			IsGroup: true,
		},
		ID: "vote-update-1",
	}}

	got := pollVoteSourceMessageID(event, "351999000101@c.us")
	if got != "false_120363000000000016@g.us_vote-update-1_100000000000001@lid" {
		t.Fatalf("pollVoteSourceMessageID() = %q", got)
	}

	event.Info.IsFromMe = true
	event.Info.Sender = types.EmptyJID
	got = pollVoteSourceMessageID(event, "351999000101@c.us")
	if got != "true_120363000000000016@g.us_vote-update-1_351999000101@c.us" {
		t.Fatalf("pollVoteSourceMessageID() from me = %q", got)
	}
}

func TestPollVotesEndpointDistinguishesCompleteEmptyFromUnknown(t *testing.T) {
	registry := newMemoryPollRegistry()
	server := NewServer(Config{})
	server.polls = registry
	server.pollAccountID = "351999000101@c.us"
	creation := pollCreationRecord{
		AccountID:          server.pollAccountID,
		CanonicalMessageID: "true_100000000000001@lid_poll-1",
		StanzaID:           "poll-1",
		ChatID:             "100000000000001@lid",
		CreatorWID:         server.pollAccountID,
		Options:            []pollOptionRecord{},
		CreatedAt:          time.Now(),
	}
	if err := registry.RegisterCreation(context.Background(), creation); err != nil {
		t.Fatalf("RegisterCreation() error = %v", err)
	}

	for _, test := range []struct {
		messageID string
		coverage  string
		reason    string
	}{
		{messageID: "false_100000000000021@lid_poll-1", coverage: "complete"},
		{messageID: "false_100000000000021@lid_missing", coverage: "incomplete", reason: "poll_not_registered"},
	} {
		request := httptest.NewRequest(http.MethodGet, "/v1/polls/"+test.messageID+"/votes", nil)
		request.SetPathValue("messageId", test.messageID)
		response := httptest.NewRecorder()
		server.handlePollVotes(response, request)
		if response.Code != http.StatusOK {
			t.Fatalf("status = %d, body = %s", response.Code, response.Body.String())
		}
		var readback rpc.PollVoteReadback
		if err := json.NewDecoder(response.Body).Decode(&readback); err != nil {
			t.Fatalf("decode response: %v", err)
		}
		if readback.Coverage != test.coverage || readback.Reason != test.reason {
			t.Fatalf("readback = %#v, want coverage %q reason %q", readback, test.coverage, test.reason)
		}
		if readback.Votes == nil || len(readback.Votes) != 0 {
			t.Fatalf("Votes = %#v, want non-nil empty slice", readback.Votes)
		}
	}
}

func TestPollVotesEndpointReadsLatestBallotAtExactCutoff(t *testing.T) {
	registry := newMemoryPollRegistry()
	server := NewServer(Config{})
	server.polls = registry
	server.pollAccountID = "account@c.us"
	base := time.Date(2026, 8, 1, 12, 0, 0, 0, time.UTC)
	registry.now = func() time.Time { return base }
	creation := pollCreationRecord{
		AccountID:                   server.pollAccountID,
		CanonicalMessageID:          "true_group@g.us_poll-1_account@c.us",
		StanzaID:                    "poll-1",
		ChatID:                      "group@g.us",
		CreatorWID:                  server.pollAccountID,
		CreatedAt:                   base,
		VoteHistoryStartedAt:        &base,
		VoteReceiptHistoryStartedAt: &base,
	}
	if err := registry.RegisterCreation(context.Background(), creation); err != nil {
		t.Fatalf("RegisterCreation() error = %v", err)
	}
	vote := func(source string, at time.Time, option string) rpc.PollVoteUpdate {
		selectedNames := []string{}
		if option != "" {
			selectedNames = []string{option}
		}
		return rpc.PollVoteUpdate{
			SourceWaMsgID:       source,
			PollWaMsgID:         creation.CanonicalMessageID,
			PollChatID:          creation.ChatID,
			VoterWid:            "member@lid",
			SelectedOptionNames: selectedNames,
			InteractedAt:        at.Format(time.RFC3339Nano),
		}
	}
	updates := []rpc.PollVoteUpdate{
		vote("vote-z", base.Add(2*time.Minute), "Beta"),
		vote("vote-a", base.Add(2*time.Minute), "Alpha at same timestamp"),
		vote("vote-first", base.Add(time.Minute), "Alpha"),
		vote("vote-clear", base.Add(3*time.Minute), ""),
	}
	for _, update := range updates {
		if err := registry.StorePollVote(context.Background(), creation.AccountID, &update); err != nil {
			t.Fatalf("StorePollVote(%q) error = %v", update.SourceWaMsgID, err)
		}
	}
	registry.now = func() time.Time { return base.Add(10 * time.Minute) }

	readAt := func(at time.Time) rpc.PollVoteReadback {
		t.Helper()
		request := httptest.NewRequest(
			http.MethodGet,
			"/v1/polls/poll-1/votes?asOf="+at.Format(time.RFC3339Nano),
			nil,
		)
		request.SetPathValue("messageId", "poll-1")
		response := httptest.NewRecorder()
		server.handlePollVotes(response, request)
		if response.Code != http.StatusOK {
			t.Fatalf("status = %d, body = %s", response.Code, response.Body.String())
		}
		var readback rpc.PollVoteReadback
		if err := json.NewDecoder(response.Body).Decode(&readback); err != nil {
			t.Fatalf("decode response: %v", err)
		}
		return readback
	}

	first := readAt(base.Add(time.Minute))
	if first.Coverage != "complete" || len(first.Votes) != 1 || first.Votes[0].SelectedOptionNames[0] != "Alpha" {
		t.Fatalf("first cutoff readback = %#v", first)
	}
	tied := readAt(base.Add(2 * time.Minute))
	if tied.Coverage != "complete" || len(tied.Votes) != 1 || tied.Votes[0].SourceWaMsgID != "vote-z" {
		t.Fatalf("same-time cutoff readback = %#v, want lexical source tie-break", tied)
	}
	cleared := readAt(base.Add(3 * time.Minute))
	if cleared.Coverage != "complete" || len(cleared.Votes) != 1 || len(cleared.Votes[0].SelectedOptionNames) != 0 {
		t.Fatalf("clear cutoff readback = %#v", cleared)
	}

	if _, err := registry.AcknowledgeObjectStateEvents(
		context.Background(),
		creation.AccountID,
		[]string{"vote-first", "vote-a", "vote-z", "vote-clear"},
	); err != nil {
		t.Fatalf("AcknowledgeObjectStateEvents() error = %v", err)
	}
	retained := readAt(base.Add(2 * time.Minute))
	if retained.Coverage != "complete" || len(retained.Votes) != 1 || retained.Votes[0].SourceWaMsgID != "vote-z" {
		t.Fatalf("history after archive acknowledgement = %#v", retained)
	}

	predates := readAt(base.Add(-time.Nanosecond))
	if predates.Coverage != "incomplete" || predates.Reason != "as_of_predates_poll_vote_history" || len(predates.Votes) != 0 {
		t.Fatalf("pre-history cutoff readback = %#v", predates)
	}
}

func TestPollVoteReceiptOrderMakesSameInteractionWithdrawalAuthoritative(t *testing.T) {
	registry := newMemoryPollRegistry()
	accountID := "account@c.us"
	base := time.Date(2026, 8, 27, 22, 59, 50, 0, time.UTC)
	creation := pollCreationRecord{
		AccountID:                   accountID,
		CanonicalMessageID:          "poll-same-interaction-withdrawal",
		StanzaID:                    "poll-same-interaction-withdrawal",
		ChatID:                      "group@g.us",
		CreatedAt:                   base,
		VoteHistoryStartedAt:        &base,
		VoteReceiptHistoryStartedAt: &base,
	}
	if err := registry.RegisterCreation(context.Background(), creation); err != nil {
		t.Fatalf("RegisterCreation() error = %v", err)
	}
	interaction := base
	registry.now = func() time.Time { return base.Add(time.Second) }
	selected := rpc.PollVoteUpdate{
		SourceWaMsgID:       "vote-z-selected",
		PollWaMsgID:         creation.CanonicalMessageID,
		PollChatID:          creation.ChatID,
		VoterWid:            "pedro@lid",
		SelectedOptionNames: []string{"1) Going"},
		InteractedAt:        interaction.Format(time.RFC3339Nano),
	}
	if err := registry.StorePollVote(context.Background(), accountID, &selected); err != nil {
		t.Fatalf("StorePollVote(selected) error = %v", err)
	}

	registry.now = func() time.Time { return base.Add(2 * time.Second) }
	withdrawn := selected
	withdrawn.SourceWaMsgID = "vote-a-withdrawn"
	withdrawn.SelectedOptionNames = []string{}
	if err := registry.StorePollVote(context.Background(), accountID, &withdrawn); err != nil {
		t.Fatalf("StorePollVote(withdrawn) error = %v", err)
	}

	cutoff := base.Add(3 * time.Second)
	_, votes, _, found, err := registry.ReadVotes(
		context.Background(), accountID, creation.CanonicalMessageID, &cutoff,
	)
	if err != nil || !found || len(votes) != 1 {
		t.Fatalf("ReadVotes() = %#v, found=%v, error=%v", votes, found, err)
	}
	if votes[0].SourceWaMsgID != withdrawn.SourceWaMsgID || len(votes[0].SelectedOptionNames) != 0 {
		t.Fatalf("same-interaction projection = %#v, want later-received withdrawal", votes[0])
	}
}

func TestPollVotesEndpointDoesNotBackdateLatePreCutoffArrival(t *testing.T) {
	registry := newMemoryPollRegistry()
	server := NewServer(Config{})
	server.polls = registry
	server.pollAccountID = "account@c.us"
	base := time.Date(2026, 8, 1, 12, 0, 0, 0, time.UTC)
	now := base.Add(15 * time.Minute)
	registry.now = func() time.Time { return now }
	creation := pollCreationRecord{
		AccountID:                   server.pollAccountID,
		CanonicalMessageID:          "poll-late-arrival",
		StanzaID:                    "poll-late-arrival",
		ChatID:                      "group@g.us",
		CreatedAt:                   base,
		VoteHistoryStartedAt:        &base,
		VoteReceiptHistoryStartedAt: &base,
	}
	if err := registry.RegisterCreation(context.Background(), creation); err != nil {
		t.Fatalf("RegisterCreation() error = %v", err)
	}
	cutoff := base.Add(10 * time.Minute)
	readAtCutoff := func() rpc.PollVoteReadback {
		t.Helper()
		request := httptest.NewRequest(
			http.MethodGet,
			"/v1/polls/poll-late-arrival/votes?asOf="+cutoff.Format(time.RFC3339Nano),
			nil,
		)
		request.SetPathValue("messageId", creation.CanonicalMessageID)
		response := httptest.NewRecorder()
		server.handlePollVotes(response, request)
		if response.Code != http.StatusOK {
			t.Fatalf("status = %d, body = %s", response.Code, response.Body.String())
		}
		var readback rpc.PollVoteReadback
		if err := json.NewDecoder(response.Body).Decode(&readback); err != nil {
			t.Fatalf("decode response: %v", err)
		}
		return readback
	}

	initial := readAtCutoff()
	if initial.Coverage != "complete" || len(initial.Votes) != 0 {
		t.Fatalf("initial cutoff readback = %#v", initial)
	}

	now = base.Add(20 * time.Minute)
	if err := registry.StorePollVote(context.Background(), creation.AccountID, &rpc.PollVoteUpdate{
		SourceWaMsgID:       "late-update",
		PollWaMsgID:         creation.CanonicalMessageID,
		PollChatID:          creation.ChatID,
		VoterWid:            "member@lid",
		SelectedOptionNames: []string{"Option A"},
		InteractedAt:        base.Add(5 * time.Minute).Format(time.RFC3339Nano),
	}); err != nil {
		t.Fatalf("StorePollVote() error = %v", err)
	}

	afterLateArrival := readAtCutoff()
	if afterLateArrival.Coverage != "complete" || len(afterLateArrival.Votes) != 0 {
		t.Fatalf("late pre-cutoff arrival changed finalized readback = %#v", afterLateArrival)
	}
}

func TestHistoricalPollVoteRevisionDoesNotMutateAnEarlierReceiptCutoff(t *testing.T) {
	registry := newMemoryPollRegistry()
	accountID := "account@c.us"
	base := time.Date(2026, 8, 1, 12, 0, 0, 0, time.UTC)
	creation := pollCreationRecord{
		AccountID:                   accountID,
		CanonicalMessageID:          "poll-revision-history",
		StanzaID:                    "poll-revision-history",
		ChatID:                      "group@g.us",
		CreatedAt:                   base,
		VoteHistoryStartedAt:        &base,
		VoteReceiptHistoryStartedAt: &base,
	}
	if err := registry.RegisterCreation(context.Background(), creation); err != nil {
		t.Fatalf("RegisterCreation() error = %v", err)
	}
	cutoff := base.Add(10 * time.Minute)
	registry.now = func() time.Time { return base.Add(5 * time.Minute) }
	initialVote := rpc.PollVoteUpdate{
		SourceWaMsgID:       "vote-source-1",
		PollWaMsgID:         creation.CanonicalMessageID,
		PollChatID:          creation.ChatID,
		VoterWid:            "member@lid",
		SelectedOptionNames: []string{"1) Option A"},
		InteractedAt:        base.Add(4 * time.Minute).Format(time.RFC3339Nano),
	}
	if err := registry.StorePollVote(context.Background(), accountID, &initialVote); err != nil {
		t.Fatalf("StorePollVote(initial) error = %v", err)
	}
	registry.now = func() time.Time { return cutoff.Add(time.Second) }
	_, before, _, found, err := registry.ReadVotes(
		context.Background(), accountID, creation.CanonicalMessageID, &cutoff,
	)
	if err != nil || !found || len(before) != 1 {
		t.Fatalf("initial historical read = %#v, found=%v, error=%v", before, found, err)
	}

	registry.now = func() time.Time { return cutoff.Add(5 * time.Minute) }
	richerVote := initialVote
	richerVote.SelectedOptions = []rpc.PollVoteSelection{{Name: "1) Option A", Number: 1}}
	richerVote.SelectedOptionIDs = []string{"provider-option-a"}
	richerVote.SelectedOptionNumbers = []int{1}
	if err := registry.StorePollVote(context.Background(), accountID, &richerVote); err != nil {
		t.Fatalf("StorePollVote(richer duplicate) error = %v", err)
	}
	_, after, _, found, err := registry.ReadVotes(
		context.Background(), accountID, creation.CanonicalMessageID, &cutoff,
	)
	if err != nil || !found {
		t.Fatalf("repeated historical read found=%v, error=%v", found, err)
	}
	if after[0].ReceivedAt != before[0].ReceivedAt || after[0].InteractedAt != before[0].InteractedAt {
		t.Fatalf("richer replay changed source ordering: before=%#v after=%#v", before[0], after[0])
	}
	if len(after[0].SelectedOptionIDs) != 1 || after[0].SelectedOptionIDs[0] != "provider-option-a" {
		beforeJSON, _ := json.Marshal(before)
		afterJSON, _ := json.Marshal(after)
		t.Fatalf("richer replay did not enrich payload: before=%s after=%s", beforeJSON, afterJSON)
	}
}

func TestPollSendReceiptEndpointDistinguishesAcceptedUnknownAndAbsent(t *testing.T) {
	registry := newMemoryPollRegistry()
	server := NewServer(Config{})
	server.polls = registry
	server.pollAccountID = "account@c.us"
	acceptedAt := time.Date(2026, 8, 10, 9, 30, 0, 0, time.UTC)
	registry.outboundPollSends["account@c.us|group@g.us|accepted-key"] = outboundPollSendAttempt{
		Status:       "accepted",
		MessageID:    "true_group@g.us_poll-1_account@c.us",
		RemoteChatID: "group@g.us",
		AcceptedAt:   &acceptedAt,
	}
	registry.outboundPollSends["account@c.us|group@g.us|unknown-key"] = outboundPollSendAttempt{
		Status:     "pending",
		ClaimToken: "claim-1",
	}
	registry.outboundPollSends["account@c.us|group@g.us|healed-key"] = outboundPollSendAttempt{
		Status:            "pending",
		ClaimToken:        "claim-healed",
		ProviderMessageID: "poll-healed",
	}
	registry.outboundPollSends["account@c.us|group@g.us|pending-key"] = outboundPollSendAttempt{
		Status:            "pending",
		ClaimToken:        "claim-pending",
		ProviderMessageID: "poll-pending",
	}
	if err := registry.RegisterCreation(context.Background(), pollCreationRecord{
		AccountID:          "account@c.us",
		CanonicalMessageID: "true_group@g.us_poll-healed_account@c.us",
		StanzaID:           "poll-healed",
		ChatID:             "group@g.us",
		CreatedAt:          acceptedAt,
		OutboundState:      outboundPollCreationAccepted,
	}); err != nil {
		t.Fatalf("RegisterCreation(healed receipt) error = %v", err)
	}
	historyStartedAt := acceptedAt.Add(-time.Second)
	if err := registry.RegisterPendingOutboundCreation(context.Background(), pollCreationRecord{
		AccountID:                   "account@c.us",
		CanonicalMessageID:          "true_group@g.us_poll-pending_account@c.us",
		StanzaID:                    "poll-pending",
		ChatID:                      "group@g.us",
		CreatedAt:                   historyStartedAt,
		VoteHistoryStartedAt:        &historyStartedAt,
		VoteReceiptHistoryStartedAt: &historyStartedAt,
	}); err != nil {
		t.Fatalf("RegisterPendingOutboundCreation(pending receipt) error = %v", err)
	}

	for _, test := range []struct {
		key           string
		status        string
		wantMessageID string
	}{
		{key: "accepted-key", status: "found", wantMessageID: "true_group@g.us_poll-1_account@c.us"},
		{key: "healed-key", status: "found", wantMessageID: "true_group@g.us_poll-healed_account@c.us"},
		{key: "unknown-key", status: "unknown"},
		{key: "pending-key", status: "unknown"},
		{key: "absent-key", status: "absent"},
	} {
		request := httptest.NewRequest(
			http.MethodGet,
			"/v1/send/poll/receipt?chatId=group%40g.us&idempotencyKey="+test.key,
			nil,
		)
		response := httptest.NewRecorder()
		server.handlePollSendReceipt(response, request)
		if response.Code != http.StatusOK {
			t.Fatalf("%s status = %d, body = %s", test.key, response.Code, response.Body.String())
		}
		var receipt rpc.OutboundSendReceiptResponse
		if err := json.NewDecoder(response.Body).Decode(&receipt); err != nil {
			t.Fatalf("decode %s receipt: %v", test.key, err)
		}
		if receipt.Status != test.status || receipt.ProviderID != providerID || receipt.MessageID != test.wantMessageID {
			t.Fatalf("%s receipt = %#v", test.key, receipt)
		}
		if test.status == "found" && receipt.AcceptedAt != acceptedAt.Format(time.RFC3339Nano) {
			t.Fatalf("acceptedAt = %q, want %q", receipt.AcceptedAt, acceptedAt.Format(time.RFC3339Nano))
		}
	}
}

func TestOutboundPollHistoryHoldSurvivesArchiveCleanupUntilOwnedReceiptRelease(t *testing.T) {
	registry := newMemoryPollRegistry()
	server := NewServer(Config{})
	server.polls = registry
	server.pollAccountID = "account@c.us"
	now := time.Date(2026, 8, 10, 12, 0, 0, 0, time.UTC)
	held := pollCreationRecord{
		AccountID:          server.pollAccountID,
		CanonicalMessageID: "true_group@g.us_held-poll_account@c.us",
		StanzaID:           "held-poll",
		ChatID:             "group@g.us",
		CreatedAt:          now.Add(-72 * time.Hour),
	}
	ordinary := pollCreationRecord{
		AccountID:          server.pollAccountID,
		CanonicalMessageID: "true_group@g.us_ordinary-poll_account@c.us",
		StanzaID:           "ordinary-poll",
		ChatID:             "group@g.us",
		CreatedAt:          now.Add(-48 * time.Hour),
	}
	for _, creation := range []pollCreationRecord{held, ordinary} {
		if err := registry.RegisterCreation(context.Background(), creation); err != nil {
			t.Fatalf("RegisterCreation(%s) error = %v", creation.StanzaID, err)
		}
	}
	registry.outboundPollSends[server.pollAccountID+"|group@g.us|held-key"] = outboundPollSendAttempt{
		Status:            "accepted",
		ProviderMessageID: held.StanzaID,
		HistoryHoldOwner:  "official.poll-assistant",
	}
	registry.outboundPollSends[server.pollAccountID+"|group@g.us|ordinary-key"] = outboundPollSendAttempt{
		Status:            "accepted",
		ProviderMessageID: ordinary.StanzaID,
	}
	heldRegistryKey := server.pollAccountID + "|" + held.CanonicalMessageID
	registry.votes[heldRegistryKey] = map[string]rpc.PollVoteUpdate{
		"member@lid": {
			SourceWaMsgID: "held-vote",
			PollWaMsgID:   held.CanonicalMessageID,
			PollChatID:    held.ChatID,
			VoterWid:      "member@lid",
			InteractedAt:  now.Add(-60 * time.Hour).Format(time.RFC3339Nano),
		},
	}
	registry.voteHistory[heldRegistryKey] = []memoryPollVoteRevision{{
		vote:       registry.votes[heldRegistryKey]["member@lid"],
		receivedAt: now.Add(-60 * time.Hour),
	}}
	deleted, err := registry.DeleteArchiveShadows(
		context.Background(), server.pollAccountID, []string{held.CanonicalMessageID}, nil,
	)
	if err != nil || deleted.PollCreations != 0 {
		t.Fatalf("held exact deletion = %#v, error %v", deleted, err)
	}
	if _, found, _ := registry.ResolveCreation(context.Background(), server.pollAccountID, held.StanzaID); !found {
		t.Fatal("history-held poll was removed by exact archive deletion")
	}

	pruned, err := registry.PruneArchiveShadows(context.Background(), server.pollAccountID, now, 1)
	if err != nil || pruned.PollCreations != 1 {
		t.Fatalf("bounded prune around held poll = %#v, error %v", pruned, err)
	}
	if _, found, _ := registry.ResolveCreation(context.Background(), server.pollAccountID, held.StanzaID); !found {
		t.Fatal("history-held poll was removed by archive pruning")
	}
	if _, found, _ := registry.ResolveCreation(context.Background(), server.pollAccountID, ordinary.StanzaID); found {
		t.Fatal("ordinary idempotent poll incorrectly inherited a history hold")
	}
	registry.pollEvents[server.pollAccountID+"|held-vote"] = registry.votes[heldRegistryKey]["member@lid"]
	registry.objectEvents[server.pollAccountID+"|unrelated-event"] = rpc.ObjectStateUpdate{
		SourceWaMsgID: "unrelated-event",
		TargetWaMsgID: held.CanonicalMessageID,
		ChatID:        held.ChatID,
		OccurredAt:    now.Add(-59 * time.Hour).Format(time.RFC3339Nano),
		Payload: rpc.ObjectStateUpdatePayload{
			Version:  1,
			Kind:     "event_response",
			Response: "going",
		},
	}

	wrongOwnerRequest := httptest.NewRequest(
		http.MethodDelete,
		"/v1/send/poll/receipt?chatId=group%40g.us&idempotencyKey=held-key&historyHoldOwner=another-plugin",
		nil,
	)
	wrongOwnerResponse := httptest.NewRecorder()
	server.Handler().ServeHTTP(wrongOwnerResponse, wrongOwnerRequest)
	if wrongOwnerResponse.Code != http.StatusOK || wrongOwnerResponse.Body.String() != "{\"released\":false}\n" {
		t.Fatalf("wrong-owner release = %d %s", wrongOwnerResponse.Code, wrongOwnerResponse.Body.String())
	}
	if _, found, _ := registry.ResolveCreation(context.Background(), server.pollAccountID, held.StanzaID); !found {
		t.Fatal("wrong-owner release removed held poll history")
	}

	releaseRequest := httptest.NewRequest(
		http.MethodDelete,
		"/v1/send/poll/receipt?chatId=group%40g.us&idempotencyKey=held-key&historyHoldOwner=official.poll-assistant",
		nil,
	)
	releaseResponse := httptest.NewRecorder()
	server.Handler().ServeHTTP(releaseResponse, releaseRequest)
	if releaseResponse.Code != http.StatusOK || releaseResponse.Body.String() != "{\"released\":true}\n" {
		t.Fatalf("owned release = %d %s", releaseResponse.Code, releaseResponse.Body.String())
	}
	if _, found, _ := registry.ResolveCreation(context.Background(), server.pollAccountID, held.StanzaID); found {
		t.Fatal("released poll creation still exists")
	}
	releasedReceipt, found := registry.outboundPollSends[server.pollAccountID+"|group@g.us|held-key"]
	if !found || releasedReceipt.ReleasedAt == nil {
		t.Fatal("released outbound receipt tombstone was not retained")
	}
	receiptResponse := httptest.NewRecorder()
	server.Handler().ServeHTTP(receiptResponse, httptest.NewRequest(
		http.MethodGet,
		"/v1/send/poll/receipt?chatId=group%40g.us&idempotencyKey=held-key",
		nil,
	))
	if receiptResponse.Code != http.StatusOK ||
		receiptResponse.Body.String() != "{\"status\":\"absent\",\"providerId\":\"whatsmeow\"}\n" {
		t.Fatalf("released receipt reconciliation = %d %s", receiptResponse.Code, receiptResponse.Body.String())
	}
	if _, found := registry.votes[heldRegistryKey]; found {
		t.Fatal("released poll current votes still exist")
	}
	if _, found := registry.voteHistory[heldRegistryKey]; found {
		t.Fatal("released poll immutable vote history still exists")
	}
	if _, found := registry.pollEvents[server.pollAccountID+"|held-vote"]; found {
		t.Fatal("released poll pending vote shadow still exists")
	}
	if _, found := registry.objectEvents[server.pollAccountID+"|unrelated-event"]; !found {
		t.Fatal("release removed an unrelated non-poll object-state row")
	}

	if err := registry.RegisterCreation(context.Background(), held); err != nil {
		t.Fatalf("register delayed released poll replay: %v", err)
	}
	if _, found, _ := registry.ResolveCreation(context.Background(), server.pollAccountID, held.StanzaID); found {
		t.Fatal("delayed poll creation replay resurrected released history")
	}
	historyStartedAt := now.Add(-61 * time.Hour)
	pendingReplay := held
	pendingReplay.VoteHistoryStartedAt = &historyStartedAt
	pendingReplay.VoteReceiptHistoryStartedAt = &historyStartedAt
	if err := registry.RegisterPendingOutboundCreation(context.Background(), pendingReplay); err != nil {
		t.Fatalf("register delayed pending released poll replay: %v", err)
	}
	if _, found, _ := registry.ResolveCreation(context.Background(), server.pollAccountID, held.StanzaID); found {
		t.Fatal("delayed pending poll replay resurrected released history")
	}
	lateVote := rpc.PollVoteUpdate{
		SourceWaMsgID: "held-vote-after-release",
		PollWaMsgID:   held.CanonicalMessageID,
		PollChatID:    held.ChatID,
		VoterWid:      "member@lid",
		InteractedAt:  now.Format(time.RFC3339Nano),
	}
	if err := registry.StorePollVote(context.Background(), server.pollAccountID, &lateVote); !errors.Is(
		err, errOutboundPollReceiptReleased,
	) {
		t.Fatalf("delayed vote after release error = %v", err)
	}
	if _, found := registry.votes[heldRegistryKey]; found {
		t.Fatal("delayed vote resurrected released current ballots")
	}
	if _, found := registry.voteHistory[heldRegistryKey]; found {
		t.Fatal("delayed vote resurrected released ballot history")
	}
	if _, found := registry.pollEvents[server.pollAccountID+"|"+lateVote.SourceWaMsgID]; found {
		t.Fatal("delayed vote resurrected a released poll-vote shadow")
	}
}

func TestOwnerWidePollHistoryReleaseIsAtomicScopedAndIdempotent(t *testing.T) {
	registry := newMemoryPollRegistry()
	server := NewServer(Config{})
	server.polls = registry
	server.pollAccountID = "account@c.us"
	now := time.Date(2026, 8, 10, 12, 0, 0, 0, time.UTC)
	seed := func(stanzaID string, key string, owner string) pollCreationRecord {
		t.Helper()
		creation := pollCreationRecord{
			AccountID:          server.pollAccountID,
			CanonicalMessageID: "true_group@g.us_" + stanzaID + "_account@c.us",
			StanzaID:           stanzaID,
			ChatID:             "group@g.us",
			CreatedAt:          now.Add(-time.Hour),
		}
		if err := registry.RegisterCreation(context.Background(), creation); err != nil {
			t.Fatalf("register %s: %v", stanzaID, err)
		}
		registry.outboundPollSends[server.pollAccountID+"|group@g.us|"+key] = outboundPollSendAttempt{
			Status:            "accepted",
			ProviderMessageID: stanzaID,
			HistoryHoldOwner:  owner,
		}
		registryKey := server.pollAccountID + "|" + creation.CanonicalMessageID
		vote := rpc.PollVoteUpdate{
			SourceWaMsgID: stanzaID + "-vote",
			PollWaMsgID:   creation.CanonicalMessageID,
			PollChatID:    creation.ChatID,
			VoterWid:      stanzaID + "-member@lid",
			InteractedAt:  now.Format(time.RFC3339Nano),
		}
		registry.votes[registryKey] = map[string]rpc.PollVoteUpdate{vote.VoterWid: vote}
		registry.voteHistory[registryKey] = []memoryPollVoteRevision{{vote: vote, receivedAt: now}}
		registry.pollEvents[server.pollAccountID+"|"+vote.SourceWaMsgID] = vote
		return creation
	}
	ownedOne := seed("owned-one", "owned-key-1", "official.poll-assistant")
	ownedTwo := seed("owned-two", "owned-key-2", "official.poll-assistant")
	otherOwner := seed("other-owner", "other-owner-key", "official.another-plugin")
	ordinary := seed("ordinary", "ordinary-key", "")
	registry.objectEvents[server.pollAccountID+"|unrelated-event"] = rpc.ObjectStateUpdate{
		SourceWaMsgID: "unrelated-event",
		TargetWaMsgID: ownedOne.CanonicalMessageID,
		ChatID:        ownedOne.ChatID,
		OccurredAt:    now.Format(time.RFC3339Nano),
		Payload: rpc.ObjectStateUpdatePayload{
			Version: 1,
			Kind:    "live_location",
		},
	}

	request := httptest.NewRequest(
		http.MethodDelete,
		"/v1/send/poll/receipts?historyHoldOwner=official.poll-assistant",
		nil,
	)
	response := httptest.NewRecorder()
	server.Handler().ServeHTTP(response, request)
	if response.Code != http.StatusOK || response.Body.String() != "{\"released\":2}\n" {
		t.Fatalf("owner-wide release = %d %s", response.Code, response.Body.String())
	}
	for _, removed := range []pollCreationRecord{ownedOne, ownedTwo} {
		if _, found, _ := registry.ResolveCreation(
			context.Background(), server.pollAccountID, removed.StanzaID,
		); found {
			t.Fatalf("owned creation %s still exists", removed.StanzaID)
		}
		registryKey := server.pollAccountID + "|" + removed.CanonicalMessageID
		if _, found := registry.votes[registryKey]; found {
			t.Fatalf("owned current votes %s still exist", removed.StanzaID)
		}
		if _, found := registry.voteHistory[registryKey]; found {
			t.Fatalf("owned vote history %s still exists", removed.StanzaID)
		}
		if _, found := registry.pollEvents[server.pollAccountID+"|"+removed.StanzaID+"-vote"]; found {
			t.Fatalf("owned poll-vote shadow %s still exists", removed.StanzaID)
		}
	}
	for _, key := range []string{"owned-key-1", "owned-key-2"} {
		receipt, found := registry.outboundPollSends[server.pollAccountID+"|group@g.us|"+key]
		if !found || receipt.ReleasedAt == nil {
			t.Fatalf("owner-wide release did not retain tombstone for %s", key)
		}
	}
	for _, preserved := range []pollCreationRecord{otherOwner, ordinary} {
		if _, found, _ := registry.ResolveCreation(
			context.Background(), server.pollAccountID, preserved.StanzaID,
		); !found {
			t.Fatalf("unrelated creation %s was deleted", preserved.StanzaID)
		}
	}
	if _, found := registry.outboundPollSends[server.pollAccountID+"|group@g.us|other-owner-key"]; !found {
		t.Fatal("another owner's receipt was deleted")
	}
	if _, found := registry.outboundPollSends[server.pollAccountID+"|group@g.us|ordinary-key"]; !found {
		t.Fatal("ordinary idempotent receipt was deleted")
	}
	if _, found := registry.objectEvents[server.pollAccountID+"|unrelated-event"]; !found {
		t.Fatal("owner-wide release removed an unrelated object-state row")
	}

	repeated := httptest.NewRecorder()
	server.Handler().ServeHTTP(repeated, request.Clone(context.Background()))
	if repeated.Code != http.StatusOK || repeated.Body.String() != "{\"released\":0}\n" {
		t.Fatalf("repeated owner-wide release = %d %s", repeated.Code, repeated.Body.String())
	}
	if _, err := registry.ClaimOutboundPollSend(
		context.Background(), server.pollAccountID, "group@g.us", "fenced-key", "payload", "fenced-stanza",
		"official.poll-assistant", "fenced-claim",
	); !errors.Is(err, errOutboundPollHistoryOwnerFenced) {
		t.Fatalf("held claim after owner purge error = %v", err)
	}
	if _, err := registry.ClaimOutboundPollSend(
		context.Background(), server.pollAccountID, "group@g.us", "ordinary-after-purge", "payload", "ordinary-after-purge",
		"", "ordinary-claim",
	); err != nil {
		t.Fatalf("ordinary idempotent claim after owner purge: %v", err)
	}

	reactivateBody := bytes.NewBufferString(`{"historyHoldOwner":"official.poll-assistant"}`)
	reactivate := httptest.NewRequest(
		http.MethodPost, "/v1/send/poll/history-owner/reactivate", reactivateBody,
	)
	reactivate.Header.Set("Content-Type", "application/json")
	reactivateResponse := httptest.NewRecorder()
	server.Handler().ServeHTTP(reactivateResponse, reactivate)
	if reactivateResponse.Code != http.StatusOK ||
		reactivateResponse.Body.String() != "{\"reactivated\":true}\n" {
		t.Fatalf("owner reactivation = %d %s", reactivateResponse.Code, reactivateResponse.Body.String())
	}
	repeatedReactivate := httptest.NewRequest(
		http.MethodPost,
		"/v1/send/poll/history-owner/reactivate",
		bytes.NewBufferString(`{"historyHoldOwner":"official.poll-assistant"}`),
	)
	repeatedReactivate.Header.Set("Content-Type", "application/json")
	repeatedReactivateResponse := httptest.NewRecorder()
	server.Handler().ServeHTTP(repeatedReactivateResponse, repeatedReactivate)
	if repeatedReactivateResponse.Code != http.StatusOK ||
		repeatedReactivateResponse.Body.String() != "{\"reactivated\":false}\n" {
		t.Fatalf(
			"repeated owner reactivation = %d %s",
			repeatedReactivateResponse.Code,
			repeatedReactivateResponse.Body.String(),
		)
	}
	if _, err := registry.ClaimOutboundPollSend(
		context.Background(), server.pollAccountID, "group@g.us", "reactivated-key", "payload", "reactivated-stanza",
		"official.poll-assistant", "reactivated-claim",
	); err != nil {
		t.Fatalf("held claim after explicit owner reactivation: %v", err)
	}
	if _, err := registry.ClaimOutboundPollSend(
		context.Background(), server.pollAccountID, "group@g.us", "owned-key-1", "payload", ownedOne.StanzaID,
		"official.poll-assistant", "released-key-claim",
	); !errors.Is(err, errOutboundPollReceiptReleased) {
		t.Fatalf("released key claim after reactivation error = %v", err)
	}
	if _, err := registry.ClaimOutboundPollSend(
		context.Background(), server.pollAccountID, "group@g.us", "new-key-for-released-provider", "payload", ownedOne.StanzaID,
		"official.poll-assistant", "released-provider-claim",
	); !errors.Is(err, errOutboundPollReceiptReleased) {
		t.Fatalf("released provider claim after reactivation error = %v", err)
	}

	historyStartedAt := now.Add(-time.Second)
	replayed := ownedOne
	replayed.VoteHistoryStartedAt = &historyStartedAt
	replayed.VoteReceiptHistoryStartedAt = &historyStartedAt
	if err := registry.RegisterCreation(context.Background(), replayed); err != nil {
		t.Fatalf("register owner-purged creation replay: %v", err)
	}
	if err := registry.RegisterPendingOutboundCreation(context.Background(), replayed); err != nil {
		t.Fatalf("register owner-purged pending replay: %v", err)
	}
	if _, found, _ := registry.ResolveCreation(
		context.Background(), server.pollAccountID, replayed.StanzaID,
	); found {
		t.Fatal("owner-purged poll replay resurrected history after owner reactivation")
	}
	lateVote := rpc.PollVoteUpdate{
		SourceWaMsgID: "owned-one-late-vote",
		PollWaMsgID:   replayed.CanonicalMessageID,
		PollChatID:    replayed.ChatID,
		VoterWid:      "member@lid",
		InteractedAt:  now.Format(time.RFC3339Nano),
	}
	if err := registry.StorePollVote(context.Background(), server.pollAccountID, &lateVote); !errors.Is(
		err, errOutboundPollReceiptReleased,
	) {
		t.Fatalf("late vote for owner-purged poll error = %v", err)
	}
	registryKey := server.pollAccountID + "|" + replayed.CanonicalMessageID
	if _, found := registry.votes[registryKey]; found {
		t.Fatal("late vote resurrected owner-purged current ballots")
	}
	if _, found := registry.voteHistory[registryKey]; found {
		t.Fatal("late vote resurrected owner-purged ballot history")
	}
	if _, found := registry.pollEvents[server.pollAccountID+"|"+lateVote.SourceWaMsgID]; found {
		t.Fatal("late vote resurrected owner-purged poll-vote shadow")
	}
}

func TestOwnerPurgeWaitsForRunningHeldSendGuardThenFencesFutureClaims(t *testing.T) {
	registry := newMemoryPollRegistry()
	const (
		accountID = "account@c.us"
		chatID    = "group@g.us"
		key       = "running-key"
		owner     = "official.poll-assistant"
		claim     = "running-claim"
	)
	if _, err := registry.ClaimOutboundPollSend(
		context.Background(), accountID, chatID, key, "payload", "running-stanza", owner, claim,
	); err != nil {
		t.Fatalf("claim running held send: %v", err)
	}
	operationStarted := make(chan struct{})
	finishOperation := make(chan struct{})
	guardDone := make(chan error, 1)
	go func() {
		guardDone <- registry.WithOutboundPollSendHistoryOwner(
			context.Background(), accountID, chatID, key, owner, claim,
			func() error {
				close(operationStarted)
				<-finishOperation
				return nil
			},
		)
	}()
	<-operationStarted
	purgeStarted := make(chan struct{})
	purgeDone := make(chan struct {
		released int64
		err      error
	}, 1)
	go func() {
		close(purgeStarted)
		released, err := registry.ReleaseOutboundPollSendReceiptsByOwner(
			context.Background(), accountID, owner,
		)
		purgeDone <- struct {
			released int64
			err      error
		}{released: released, err: err}
	}()
	<-purgeStarted
	select {
	case result := <-purgeDone:
		t.Fatalf("owner purge crossed active send guard: %#v", result)
	case <-time.After(20 * time.Millisecond):
	}
	close(finishOperation)
	if err := <-guardDone; err != nil {
		t.Fatalf("running held send guard: %v", err)
	}
	result := <-purgeDone
	if result.err != nil || result.released != 1 {
		t.Fatalf("owner purge after send guard = %#v", result)
	}
	if _, err := registry.ClaimOutboundPollSend(
		context.Background(), accountID, chatID, "after-fence", "payload", "after-fence", owner, "claim-2",
	); !errors.Is(err, errOutboundPollHistoryOwnerFenced) {
		t.Fatalf("claim after concurrent owner fence error = %v", err)
	}
}

func TestOutboundPollHistoryHoldOwnerIsFencedOnSameKeyReuse(t *testing.T) {
	registry := newMemoryPollRegistry()
	first, err := registry.ClaimOutboundPollSend(
		context.Background(), "account@c.us", "group@g.us", "poll-key", "payload", "poll-stanza",
		"official.poll-assistant", "claim-1",
	)
	if err != nil {
		t.Fatalf("initial owned claim error = %v", err)
	}
	if !first.NewlyInserted {
		t.Fatal("initial claim was not marked as a fresh never-invoked attempt")
	}
	reused, err := registry.ClaimOutboundPollSend(
		context.Background(), "account@c.us", "group@g.us", "poll-key", "payload", "poll-stanza",
		"official.poll-assistant", "claim-2",
	)
	if err != nil || reused.NewlyInserted {
		t.Fatalf("same-key retry freshness = %v, error %v", reused.NewlyInserted, err)
	}
	if _, err := registry.ClaimOutboundPollSend(
		context.Background(), "account@c.us", "group@g.us", "poll-key", "payload", "poll-stanza",
		"", "claim-2",
	); err == nil {
		t.Fatal("same idempotency key reused without immutable history hold owner")
	}
}

func TestExpiredReclaimedPollClaimRetainsAmbiguousReceiptAndHistoryHold(t *testing.T) {
	registry := newMemoryPollRegistry()
	key := "account@c.us|group@g.us|poll-key"
	historyStartedAt := time.Date(2026, 8, 10, 11, 59, 0, 0, time.UTC)
	creation := pollCreationRecord{
		AccountID:                   "account@c.us",
		CanonicalMessageID:          "true_group@g.us_poll-stanza_account@c.us",
		StanzaID:                    "poll-stanza",
		ChatID:                      "group@g.us",
		CreatedAt:                   historyStartedAt,
		VoteHistoryStartedAt:        &historyStartedAt,
		VoteReceiptHistoryStartedAt: &historyStartedAt,
	}
	if err := registry.RegisterPendingOutboundCreation(context.Background(), creation); err != nil {
		t.Fatalf("register pending creation: %v", err)
	}
	registry.outboundPollSends[key] = outboundPollSendAttempt{
		Status:            "pending",
		ClaimToken:        "reclaimed-claim",
		ProviderMessageID: "poll-stanza",
		HistoryHoldOwner:  "official.poll-assistant",
	}
	definitelyNotSent, err := releaseExpiredOutboundPollSendClaim(
		context.Background(), registry, "account@c.us", "group@g.us", "poll-key", "reclaimed-claim", false,
	)
	if err != nil || definitelyNotSent {
		t.Fatalf("reclaimed expired claim certainty = %v, error %v", definitelyNotSent, err)
	}
	if _, found := registry.outboundPollSends[key]; !found {
		t.Fatal("expired reclaimed attempt lost its ambiguous receipt/history hold")
	}
	if _, found, _ := registry.ResolveCreation(context.Background(), "account@c.us", "poll-stanza"); !found {
		t.Fatal("expired reclaimed attempt lost its pending poll creation")
	}

	definitelyNotSent, err = releaseExpiredOutboundPollSendClaim(
		context.Background(), registry, "account@c.us", "group@g.us", "poll-key", "reclaimed-claim", true,
	)
	if err != nil || !definitelyNotSent {
		t.Fatalf("fresh expired claim certainty = %v, error %v", definitelyNotSent, err)
	}
	if _, found := registry.outboundPollSends[key]; found {
		t.Fatal("fresh never-invoked expired claim was not released")
	}
	if _, found, _ := registry.ResolveCreation(context.Background(), "account@c.us", "poll-stanza"); found {
		t.Fatal("fresh never-invoked expired claim retained its pending poll creation")
	}
}

func TestPendingOutboundPollCreationCapturesVoteBeforeProviderPromotion(t *testing.T) {
	registry := newMemoryPollRegistry()
	server := NewServer(Config{})
	server.polls = registry
	server.pollAccountID = "account@c.us"
	historyStartedAt := time.Date(2026, 8, 10, 9, 29, 59, 0, time.UTC)
	creation := pollCreationRecord{
		AccountID:                   server.pollAccountID,
		CanonicalMessageID:          "true_group@g.us_pending-vote-poll_account@c.us",
		StanzaID:                    "pending-vote-poll",
		ChatID:                      "group@g.us",
		CreatorWID:                  server.pollAccountID,
		Options:                     []pollOptionRecord{{ID: "option-a", Name: "A"}, {ID: "option-b", Name: "B"}},
		CreatedAt:                   historyStartedAt,
		VoteHistoryStartedAt:        &historyStartedAt,
		VoteReceiptHistoryStartedAt: &historyStartedAt,
	}
	if err := registry.RegisterPendingOutboundCreation(context.Background(), creation); err != nil {
		t.Fatalf("register pending creation: %v", err)
	}
	registry.outboundPollSends[server.pollAccountID+"|group@g.us|pending-vote-key"] = outboundPollSendAttempt{
		Status:            "pending",
		ClaimToken:        "pending-vote-claim",
		ProviderMessageID: creation.StanzaID,
		HistoryHoldOwner:  "official.poll-assistant",
	}
	vote := rpc.PollVoteUpdate{
		SourceWaMsgID:       "pending-vote-update",
		PollWaMsgID:         creation.StanzaID,
		PollChatID:          creation.ChatID,
		VoterWid:            "member@lid",
		SelectedOptionIDs:   []string{"option-a"},
		SelectedOptionNames: []string{"A"},
		InteractedAt:        historyStartedAt.Add(2 * time.Second).Format(time.RFC3339Nano),
	}
	if err := registry.StorePollVote(context.Background(), server.pollAccountID, &vote); err != nil {
		t.Fatalf("store vote during pending send: %v", err)
	}
	_, votes, _, found, err := registry.ReadVotes(
		context.Background(), server.pollAccountID, creation.StanzaID, nil,
	)
	if err != nil || !found || len(votes) != 1 || votes[0].SourceWaMsgID != vote.SourceWaMsgID {
		t.Fatalf("pending creation vote readback = %#v, found %v, error %v", votes, found, err)
	}

	pendingRequest := httptest.NewRequest(
		http.MethodGet,
		"/v1/send/poll/receipt?chatId=group%40g.us&idempotencyKey=pending-vote-key",
		nil,
	)
	pendingResponse := httptest.NewRecorder()
	server.Handler().ServeHTTP(pendingResponse, pendingRequest)
	if pendingResponse.Code != http.StatusOK || !strings.Contains(pendingResponse.Body.String(), `"status":"unknown"`) {
		t.Fatalf("pending-only receipt = %d %s", pendingResponse.Code, pendingResponse.Body.String())
	}
	acceptedAt := historyStartedAt.Add(3 * time.Second)
	if err := registry.PromotePendingOutboundCreation(
		context.Background(), server.pollAccountID, creation.StanzaID, acceptedAt,
	); err != nil {
		t.Fatalf("promote pending creation: %v", err)
	}
	acceptedResponse := httptest.NewRecorder()
	server.Handler().ServeHTTP(acceptedResponse, pendingRequest.Clone(context.Background()))
	if acceptedResponse.Code != http.StatusOK ||
		!strings.Contains(acceptedResponse.Body.String(), `"status":"found"`) ||
		!strings.Contains(acceptedResponse.Body.String(), acceptedAt.Format(time.RFC3339Nano)) {
		t.Fatalf("promoted receipt healing = %d %s", acceptedResponse.Code, acceptedResponse.Body.String())
	}
	_, votes, _, found, err = registry.ReadVotes(
		context.Background(), server.pollAccountID, creation.StanzaID, nil,
	)
	if err != nil || !found || len(votes) != 1 {
		t.Fatalf("promoted creation lost pending vote = %#v, found %v, error %v", votes, found, err)
	}
}

func TestPollVotesEndpointRejectsInvalidFutureAndUnavailableCutoffs(t *testing.T) {
	registry := newMemoryPollRegistry()
	server := NewServer(Config{})
	server.polls = registry
	server.pollAccountID = "account@c.us"
	now := time.Now().UTC()
	creation := pollCreationRecord{
		AccountID:          server.pollAccountID,
		CanonicalMessageID: "poll-1",
		StanzaID:           "poll-1",
		ChatID:             "group@g.us",
		CreatedAt:          now.Add(-time.Hour),
	}
	if err := registry.RegisterCreation(context.Background(), creation); err != nil {
		t.Fatalf("RegisterCreation() error = %v", err)
	}

	invalid := httptest.NewRequest(http.MethodGet, "/v1/polls/poll-1/votes?asOf=tomorrow", nil)
	invalid.SetPathValue("messageId", "poll-1")
	invalidResponse := httptest.NewRecorder()
	server.handlePollVotes(invalidResponse, invalid)
	if invalidResponse.Code != http.StatusBadRequest {
		t.Fatalf("invalid asOf status = %d, body = %s", invalidResponse.Code, invalidResponse.Body.String())
	}

	unavailable := httptest.NewRequest(
		http.MethodGet,
		"/v1/polls/poll-1/votes?asOf="+now.Add(-30*time.Minute).Format(time.RFC3339Nano),
		nil,
	)
	unavailable.SetPathValue("messageId", "poll-1")
	unavailableResponse := httptest.NewRecorder()
	server.handlePollVotes(unavailableResponse, unavailable)
	var unavailableReadback rpc.PollVoteReadback
	if err := json.NewDecoder(unavailableResponse.Body).Decode(&unavailableReadback); err != nil {
		t.Fatalf("decode unavailable response: %v", err)
	}
	if unavailableResponse.Code != http.StatusOK || unavailableReadback.Coverage != "incomplete" ||
		unavailableReadback.Reason != "poll_vote_history_unavailable" {
		t.Fatalf("unavailable asOf response = %d %#v", unavailableResponse.Code, unavailableReadback)
	}

	future := httptest.NewRequest(
		http.MethodGet,
		"/v1/polls/poll-1/votes?asOf="+now.Add(time.Hour).Format(time.RFC3339Nano),
		nil,
	)
	future.SetPathValue("messageId", "poll-1")
	futureResponse := httptest.NewRecorder()
	server.handlePollVotes(futureResponse, future)
	var readback rpc.PollVoteReadback
	if err := json.NewDecoder(futureResponse.Body).Decode(&readback); err != nil {
		t.Fatalf("decode future response: %v", err)
	}
	if futureResponse.Code != http.StatusOK || readback.Coverage != "incomplete" || readback.Reason != "as_of_in_future" {
		t.Fatalf("future asOf response = %d %#v", futureResponse.Code, readback)
	}
}

func TestPollVoteRegistryReadbackRetainsSourceUpdateMessageID(t *testing.T) {
	registry := newMemoryPollRegistry()
	creation := pollCreationRecord{
		AccountID:          "351999000101@c.us",
		CanonicalMessageID: "true_120363000000000016@g.us_poll-1_351999000101@c.us",
		StanzaID:           "poll-1",
		ChatID:             "120363000000000016@g.us",
		CreatorWID:         "351999000101@c.us",
		CreatedAt:          time.Now(),
	}
	if err := registry.RegisterCreation(context.Background(), creation); err != nil {
		t.Fatalf("RegisterCreation() error = %v", err)
	}
	vote := rpc.PollVoteUpdate{
		SourceWaMsgID: "false_120363000000000016@g.us_vote-1_member@lid",
		PollWaMsgID:   creation.CanonicalMessageID,
		PollChatID:    creation.ChatID,
		VoterWid:      "member@lid",
		InteractedAt:  time.Now().UTC().Format(time.RFC3339Nano),
	}
	if err := registry.StorePollVote(context.Background(), creation.AccountID, &vote); err != nil {
		t.Fatalf("StorePollVote() error = %v", err)
	}
	_, votes, _, found, err := registry.ReadVotes(context.Background(), creation.AccountID, creation.CanonicalMessageID, nil)
	if err != nil || !found || len(votes) != 1 {
		t.Fatalf("ReadVotes() = %#v, found %t, error %v", votes, found, err)
	}
	if votes[0].SourceWaMsgID != vote.SourceWaMsgID {
		t.Fatalf("SourceWaMsgID = %q, want %q", votes[0].SourceWaMsgID, vote.SourceWaMsgID)
	}
}

func TestSQLPollRegistryOrdersReceiptsEnrichesSourcesAndReadsImmutableCutoff(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("WABP_TEST_POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("WABP_TEST_POSTGRES_DSN is not configured")
	}
	ctx := context.Background()
	registry, err := openSQLPollRegistry(ctx, "postgres", dsn)
	if err != nil {
		t.Fatalf("openSQLPollRegistry() error = %v", err)
	}
	t.Cleanup(func() { _ = registry.db.Close() })

	seedTime := time.Now().UTC().Truncate(time.Millisecond)
	historyStartedAt := seedTime.Add(-time.Hour)
	interaction := seedTime.Add(-10 * time.Second)
	creation := pollCreationRecord{
		AccountID:                   "sql-ordering-account@c.us",
		CanonicalMessageID:          "poll-sql-ordering",
		StanzaID:                    "poll-sql-ordering",
		ChatID:                      "group@g.us",
		CreatorWID:                  "sql-ordering-account@c.us",
		Options:                     []pollOptionRecord{{ID: "going", Name: "Going", Number: 1}},
		CreatedAt:                   historyStartedAt,
		VoteHistoryStartedAt:        &historyStartedAt,
		VoteReceiptHistoryStartedAt: &historyStartedAt,
	}
	if err := registry.RegisterCreation(ctx, creation); err != nil {
		t.Fatalf("RegisterCreation() error = %v", err)
	}

	selected := rpc.PollVoteUpdate{
		SourceWaMsgID:         "vote-z-selected",
		PollWaMsgID:           creation.CanonicalMessageID,
		PollChatID:            creation.ChatID,
		VoterWid:              "pedro@lid",
		SelectedOptions:       []rpc.PollVoteSelection{{ID: "going", Name: "Going", Number: 1}},
		SelectedOptionIDs:     []string{"going"},
		SelectedOptionNames:   []string{"Going"},
		SelectedOptionNumbers: []int{1},
		InteractedAt:          interaction.Format(time.RFC3339Nano),
		ReceivedAt:            interaction.Add(500 * time.Millisecond).Format(time.RFC3339Nano),
	}
	withdrawn := rpc.PollVoteUpdate{
		SourceWaMsgID: "vote-a-withdrawn",
		PollWaMsgID:   creation.CanonicalMessageID,
		PollChatID:    creation.ChatID,
		VoterWid:      "pedro@lid",
		InteractedAt:  interaction.Format(time.RFC3339Nano),
		ReceivedAt:    interaction.Add(700 * time.Millisecond).Format(time.RFC3339Nano),
	}
	partial := rpc.PollVoteUpdate{
		SourceWaMsgID:     "vote-enriched",
		PollWaMsgID:       creation.CanonicalMessageID,
		PollChatID:        creation.ChatID,
		VoterWid:          "enriched@lid",
		SelectedOptions:   []rpc.PollVoteSelection{{ID: "going"}},
		SelectedOptionIDs: []string{"going"},
		InteractedAt:      interaction.Add(time.Second).Format(time.RFC3339Nano),
		ReceivedAt:        interaction.Add(1100 * time.Millisecond).Format(time.RFC3339Nano),
	}
	richerReplay := partial
	richerReplay.SelectedOptions = []rpc.PollVoteSelection{{ID: "going", Name: "Going", Number: 1}}
	richerReplay.SelectedOptionNames = []string{"Going"}
	richerReplay.SelectedOptionNumbers = []int{1}
	richerReplay.InteractedAt = interaction.Add(30 * time.Second).Format(time.RFC3339Nano)
	richerReplay.ReceivedAt = interaction.Add(31 * time.Second).Format(time.RFC3339Nano)
	for _, vote := range []*rpc.PollVoteUpdate{&selected, &withdrawn, &partial, &richerReplay} {
		if err := registry.StorePollVote(ctx, creation.AccountID, vote); err != nil {
			t.Fatalf("StorePollVote(%q) error = %v", vote.SourceWaMsgID, err)
		}
	}
	if _, err := registry.db.ExecContext(ctx, `
		UPDATE wabp_poll_votes
		SET source_wa_msg_id = $3,
			selected_options_json = $4,
			selected_option_ids_json = $5,
			selected_option_names_json = $6,
			selected_option_numbers_json = $7,
			interacted_at = $8,
			received_at = $9,
			payload_completeness = $10
		WHERE account_id = $1 AND canonical_message_id = $2 AND voter_wid = 'pedro@lid'
	`, creation.AccountID, creation.CanonicalMessageID, selected.SourceWaMsgID,
		mustMarshalJSON(t, selected.SelectedOptions), mustMarshalJSON(t, selected.SelectedOptionIDs),
		mustMarshalJSON(t, selected.SelectedOptionNames), mustMarshalJSON(t, selected.SelectedOptionNumbers),
		interaction, interaction.Add(500*time.Millisecond), pollVoteEventCompleteness(selected)); err != nil {
		t.Fatalf("seed legacy receipt-misordered current vote: %v", err)
	}
	if err := registry.migrate(ctx); err != nil {
		t.Fatalf("reconstruct receipt-ordered current vote: %v", err)
	}
	_, reconstructed, _, found, err := registry.ReadVotes(
		ctx, creation.AccountID, creation.CanonicalMessageID, nil,
	)
	if err != nil || !found {
		t.Fatalf("reconstructed ReadVotes() found=%t error=%v", found, err)
	}
	reconstructedPedro := requirePollVoteForVoter(t, reconstructed, "pedro@lid")
	if reconstructedPedro.SourceWaMsgID != withdrawn.SourceWaMsgID ||
		len(reconstructedPedro.SelectedOptionIDs) != 0 {
		t.Fatalf("receipt-ordered current reconstruction = %#v", reconstructedPedro)
	}
	legacyInteraction := interaction.Add(2 * time.Second)
	if _, err := registry.db.ExecContext(ctx, `
		INSERT INTO wabp_poll_votes (
			account_id, canonical_message_id, source_wa_msg_id, voter_wid, poll_chat_id,
			selected_options_json, selected_option_ids_json, selected_option_names_json,
			selected_option_numbers_json, interacted_at, received_at, payload_completeness
		) VALUES ($1, $2, 'vote-z-legacy-current', 'legacy@lid', $3,
			'[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, $4, NULL, 0)
	`, creation.AccountID, creation.CanonicalMessageID, creation.ChatID, legacyInteraction); err != nil {
		t.Fatalf("seed legacy current vote: %v", err)
	}
	legacySuccessor := rpc.PollVoteUpdate{
		SourceWaMsgID: "vote-a-trustworthy-receipt",
		PollWaMsgID:   creation.CanonicalMessageID,
		PollChatID:    creation.ChatID,
		VoterWid:      "legacy@lid",
		InteractedAt:  legacyInteraction.Format(time.RFC3339Nano),
	}
	if err := registry.StorePollVote(ctx, creation.AccountID, &legacySuccessor); err != nil {
		t.Fatalf("StorePollVote(legacy successor) error = %v", err)
	}
	var cutoff time.Time
	if err := registry.db.QueryRowContext(ctx, `SELECT clock_timestamp()`).Scan(&cutoff); err != nil {
		t.Fatalf("read SQL cutoff: %v", err)
	}
	cutoff = cutoff.UTC()
	postCutoff := selected
	postCutoff.SourceWaMsgID = "vote-post-cutoff"
	postCutoff.InteractedAt = cutoff.Add(time.Millisecond).Format(time.RFC3339Nano)
	postCutoff.ReceivedAt = ""
	if err := registry.StorePollVote(ctx, creation.AccountID, &postCutoff); err != nil {
		t.Fatalf("StorePollVote(%q) error = %v", postCutoff.SourceWaMsgID, err)
	}

	_, current, _, found, err := registry.ReadVotes(ctx, creation.AccountID, creation.CanonicalMessageID, nil)
	if err != nil || !found {
		t.Fatalf("current ReadVotes() found=%t error=%v", found, err)
	}
	currentPedro := requirePollVoteForVoter(t, current, "pedro@lid")
	if currentPedro.SourceWaMsgID != postCutoff.SourceWaMsgID || len(currentPedro.SelectedOptionIDs) != 1 {
		t.Fatalf("current Afonso vote = %#v", currentPedro)
	}
	currentEnriched := requirePollVoteForVoter(t, current, "enriched@lid")
	if currentEnriched.InteractedAt != partial.InteractedAt || currentEnriched.ReceivedAt != partial.ReceivedAt ||
		len(currentEnriched.SelectedOptionNames) != 1 || currentEnriched.SelectedOptionNames[0] != "Going" {
		t.Fatalf("same-source enriched vote = %#v", currentEnriched)
	}
	currentLegacy := requirePollVoteForVoter(t, current, "legacy@lid")
	if currentLegacy.SourceWaMsgID != legacySuccessor.SourceWaMsgID {
		t.Fatalf("legacy current reconstruction = %#v, want trustworthy receipt revision", currentLegacy)
	}
	var reviewCount int
	if err := registry.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM wabp_poll_vote_ordering_review
		WHERE account_id = $1 AND canonical_message_id = $2 AND voter_wid = 'legacy@lid'
	`, creation.AccountID, creation.CanonicalMessageID).Scan(&reviewCount); err != nil || reviewCount != 1 {
		t.Fatalf("legacy ordering review count = %d, error=%v", reviewCount, err)
	}

	_, historical, completeThrough, found, err := registry.ReadVotes(
		ctx,
		creation.AccountID,
		creation.CanonicalMessageID,
		&cutoff,
	)
	if err != nil || !found || completeThrough.Before(cutoff) {
		t.Fatalf("historical ReadVotes() found=%t completeThrough=%s error=%v", found, completeThrough, err)
	}
	historicalPedro := requirePollVoteForVoter(t, historical, "pedro@lid")
	if historicalPedro.SourceWaMsgID != withdrawn.SourceWaMsgID || len(historicalPedro.SelectedOptions) != 0 {
		t.Fatalf("historical Afonso vote = %#v", historicalPedro)
	}
	historicalEnriched := requirePollVoteForVoter(t, historical, "enriched@lid")
	if historicalEnriched.InteractedAt != partial.InteractedAt || historicalEnriched.ReceivedAt != partial.ReceivedAt ||
		len(historicalEnriched.SelectedOptionNames) != 1 || historicalEnriched.SelectedOptionNames[0] != "Going" {
		t.Fatalf("historical same-source enriched vote = %#v", historicalEnriched)
	}
}

func requirePollVoteForVoter(
	t *testing.T,
	votes []rpc.PollVoteUpdate,
	voterWid string,
) rpc.PollVoteUpdate {
	t.Helper()
	for _, vote := range votes {
		if vote.VoterWid == voterWid {
			return vote
		}
	}
	t.Fatalf("poll vote for %q was not found in %#v", voterWid, votes)
	return rpc.PollVoteUpdate{}
}

func TestPendingObjectStateEndpointSurvivesServerRestartAndAcknowledgesExactSources(t *testing.T) {
	registry := newMemoryPollRegistry()
	accountID := "account-a@c.us"
	when := time.Date(2026, 8, 4, 12, 0, 0, 0, time.UTC).Format(time.RFC3339Nano)
	vote := rpc.PollVoteUpdate{
		SourceWaMsgID: "vote-update-1",
		PollWaMsgID:   "poll-origin-1",
		PollChatID:    "group@g.us",
		VoterWid:      "member@lid",
		InteractedAt:  when,
	}
	location := rpc.ObjectStateUpdate{
		SourceWaMsgID: "location-update-1",
		TargetWaMsgID: vote.SourceWaMsgID,
		ChatID:        "group@g.us",
		ActorWid:      "member@lid",
		OccurredAt:    when,
		Payload: rpc.ObjectStateUpdatePayload{
			Version:  1,
			Kind:     "live_location",
			Location: &rpc.ObjectStateLiveLocation{Latitude: 38.7223, Longitude: -9.1393},
		},
	}
	if err := registry.StorePollVote(context.Background(), accountID, &vote); err != nil {
		t.Fatalf("StorePollVote() error = %v", err)
	}
	if err := registry.StoreObjectStateEvent(context.Background(), accountID, location); err != nil {
		t.Fatalf("StoreObjectStateEvent() error = %v", err)
	}
	if err := registry.StorePollVote(context.Background(), "account-b@c.us", &vote); err != nil {
		t.Fatalf("StorePollVote(account B) error = %v", err)
	}

	// A new server instance shares the durable registry used by the previous
	// daemon lifecycle and can recover the staged events.
	restarted := NewServer(Config{})
	restarted.polls = registry
	restarted.pollAccountID = accountID
	readResponse := httptest.NewRecorder()
	restarted.Handler().ServeHTTP(readResponse, httptest.NewRequest(http.MethodGet, "/v1/object-state/pending?limit=10", nil))
	if readResponse.Code != http.StatusOK {
		t.Fatalf("pending response = %d %s", readResponse.Code, readResponse.Body.String())
	}
	var readback rpc.ObjectStateEventsResponse
	if err := json.NewDecoder(readResponse.Body).Decode(&readback); err != nil {
		t.Fatalf("decode pending response: %v", err)
	}
	if len(readback.PollVotes) != 1 || len(readback.ObjectStateUpdates) != 1 {
		t.Fatalf("pending readback = %#v", readback)
	}

	ackBody, err := json.Marshal(rpc.AcknowledgeObjectStateEventsRequest{SourceWaMsgIDs: []string{vote.SourceWaMsgID}})
	if err != nil {
		t.Fatalf("marshal acknowledgement: %v", err)
	}
	ackResponse := httptest.NewRecorder()
	restarted.Handler().ServeHTTP(ackResponse, httptest.NewRequest(http.MethodPost, "/v1/object-state/ack", bytes.NewReader(ackBody)))
	if ackResponse.Code != http.StatusOK || ackResponse.Body.String() != "{\"deleted\":1}\n" {
		t.Fatalf("ack response = %d %s", ackResponse.Code, ackResponse.Body.String())
	}
	remainingVotes, remainingUpdates, err := registry.ReadObjectStateEvents(context.Background(), accountID, "", 10)
	if err != nil {
		t.Fatalf("ReadObjectStateEvents() error = %v", err)
	}
	if len(remainingVotes) != 0 || len(remainingUpdates) != 1 || remainingUpdates[0].SourceWaMsgID != location.SourceWaMsgID {
		t.Fatalf("exact-source acknowledgement left votes %#v updates %#v", remainingVotes, remainingUpdates)
	}
	otherVotes, _, err := registry.ReadObjectStateEvents(context.Background(), "account-b@c.us", "", 10)
	if err != nil || len(otherVotes) != 1 {
		t.Fatalf("account B pending events = %#v, error %v", otherVotes, err)
	}
}

func TestPendingObjectStateReadbackReturnsOldestRowsSoTerminalHeadCannotStarveQueue(t *testing.T) {
	registry := newMemoryPollRegistry()
	accountID := "account-a@c.us"
	chatID := "group@g.us"
	base := time.Date(2026, 8, 4, 12, 0, 0, 0, time.UTC)
	for index, sourceWaMsgID := range []string{
		"false_group@g.us_vote-update-oldest_member@lid",
		"false_group@g.us_vote-update-middle_member@lid",
		"false_group@g.us_vote-update-newest_member@lid",
	} {
		if err := registry.StorePollVote(context.Background(), accountID, &rpc.PollVoteUpdate{
			SourceWaMsgID: sourceWaMsgID,
			PollWaMsgID:   "false_group@g.us_poll-origin_owner@lid",
			PollChatID:    chatID,
			VoterWid:      "member@lid",
			InteractedAt:  base.Add(time.Duration(index) * time.Minute).Format(time.RFC3339Nano),
		}); err != nil {
			t.Fatalf("StorePollVote(%q) error = %v", sourceWaMsgID, err)
		}
	}

	oldest, _, err := registry.ReadObjectStateEvents(context.Background(), accountID, chatID, 1)
	if err != nil || len(oldest) != 1 || oldest[0].SourceWaMsgID != "false_group@g.us_vote-update-oldest_member@lid" {
		t.Fatalf("first bounded readback = %#v, error %v", oldest, err)
	}
	if _, err := registry.AcknowledgeObjectStateEvents(
		context.Background(),
		accountID,
		[]string{oldest[0].SourceWaMsgID},
	); err != nil {
		t.Fatalf("AcknowledgeObjectStateEvents() error = %v", err)
	}

	next, _, err := registry.ReadObjectStateEvents(context.Background(), accountID, chatID, 1)
	if err != nil || len(next) != 1 || next[0].SourceWaMsgID != "false_group@g.us_vote-update-middle_member@lid" {
		t.Fatalf("second bounded readback = %#v, error %v", next, err)
	}
}

func TestObjectStateStagingEnrichesButNeverDowngradesSameSource(t *testing.T) {
	registry := newMemoryPollRegistry()
	guestCount := int32(2)
	sparse := rpc.ObjectStateUpdate{
		SourceWaMsgID: "response-update-1",
		TargetWaMsgID: "event-origin-1",
		ChatID:        "group@g.us",
		ActorWid:      "member@lid",
		OccurredAt:    time.Date(2026, 8, 4, 12, 0, 0, 0, time.UTC).Format(time.RFC3339Nano),
		Payload: rpc.ObjectStateUpdatePayload{
			Version:  1,
			Kind:     "event_response",
			Response: "going",
		},
	}
	rich := sparse
	rich.Payload.GuestCount = &guestCount
	if err := registry.StoreObjectStateEvent(context.Background(), "account@c.us", sparse); err != nil {
		t.Fatalf("store sparse event: %v", err)
	}
	if err := registry.StoreObjectStateEvent(context.Background(), "account@c.us", rich); err != nil {
		t.Fatalf("store rich event: %v", err)
	}
	if err := registry.StoreObjectStateEvent(context.Background(), "account@c.us", sparse); err != nil {
		t.Fatalf("restore sparse event: %v", err)
	}
	_, updates, err := registry.ReadObjectStateEvents(context.Background(), "account@c.us", "", 10)
	if err != nil || len(updates) != 1 || updates[0].Payload.GuestCount == nil || *updates[0].Payload.GuestCount != guestCount {
		t.Fatalf("monotonic staged update = %#v, error %v", updates, err)
	}
}

func TestArchiveShadowMutationEndpointsAreAccountScopedGenericAndBounded(t *testing.T) {
	registry := newMemoryPollRegistry()
	server := NewServer(Config{})
	server.polls = registry
	server.pollAccountID = "account-a@c.us"
	now := time.Now().UTC()
	oldPollID := "true_group@g.us_old-1_account-a@c.us"
	for _, creation := range []pollCreationRecord{
		{
			AccountID:          server.pollAccountID,
			CanonicalMessageID: oldPollID,
			StanzaID:           "old-1",
			ChatID:             "group@g.us",
			CreatedAt:          now.Add(-72 * time.Hour),
		},
		{
			AccountID:          server.pollAccountID,
			CanonicalMessageID: "true_group@g.us_old-2_account-a@c.us",
			StanzaID:           "old-2",
			ChatID:             "group@g.us",
			CreatedAt:          now.Add(-48 * time.Hour),
		},
		{
			AccountID:          server.pollAccountID,
			CanonicalMessageID: "true_group@g.us_current_account-a@c.us",
			StanzaID:           "current",
			ChatID:             "current@g.us",
			CreatedAt:          now,
		},
		{
			AccountID:          "account-b@c.us",
			CanonicalMessageID: oldPollID,
			StanzaID:           "old-1",
			ChatID:             "group@g.us",
			CreatedAt:          now.Add(-96 * time.Hour),
		},
	} {
		if err := registry.RegisterCreation(context.Background(), creation); err != nil {
			t.Fatalf("RegisterCreation() error = %v", err)
		}
	}
	oldEventTime := now.Add(-60 * time.Hour).Format(time.RFC3339Nano)
	for _, accountID := range []string{server.pollAccountID, "account-b@c.us"} {
		if err := registry.StorePollVote(context.Background(), accountID, &rpc.PollVoteUpdate{
			SourceWaMsgID: "vote-update-1",
			PollWaMsgID:   oldPollID,
			PollChatID:    "group@g.us",
			VoterWid:      "member@lid",
			InteractedAt:  oldEventTime,
		}); err != nil {
			t.Fatalf("StorePollVote(%s) error = %v", accountID, err)
		}
	}
	if err := registry.StoreObjectStateEvent(context.Background(), server.pollAccountID, rpc.ObjectStateUpdate{
		SourceWaMsgID: "event-response-1",
		TargetWaMsgID: oldPollID,
		ChatID:        "group@g.us",
		ActorWid:      "member@lid",
		OccurredAt:    oldEventTime,
		Payload: rpc.ObjectStateUpdatePayload{
			Version:  1,
			Kind:     "event_response",
			Response: "going",
		},
	}); err != nil {
		t.Fatalf("StoreObjectStateEvent() error = %v", err)
	}

	deleteResponse := performArchiveShadowMutationRequest(t, server, "/v1/archive-shadows/delete", map[string]any{
		"messageIds": []string{oldPollID},
	})
	if deleteResponse.Code != http.StatusOK || deleteResponse.Body.String() != "{\"deleted\":3,\"pollCreations\":1,\"objectStateEvents\":2}\n" {
		t.Fatalf("delete response = %d %s", deleteResponse.Code, deleteResponse.Body.String())
	}
	if _, found, _ := registry.ResolveCreation(context.Background(), server.pollAccountID, "old-1"); found {
		t.Fatal("account A poll shadow still exists after exact deletion")
	}
	if _, found, _ := registry.ResolveCreation(context.Background(), "account-b@c.us", "old-1"); !found {
		t.Fatal("account B poll shadow was deleted by account A request")
	}
	accountAVotes, accountAUpdates, err := registry.ReadObjectStateEvents(context.Background(), server.pollAccountID, "", 10)
	if err != nil || len(accountAVotes) != 0 || len(accountAUpdates) != 0 {
		t.Fatalf("account A staged state after exact delete = votes %#v updates %#v, error %v", accountAVotes, accountAUpdates, err)
	}
	accountBVotes, _, err := registry.ReadObjectStateEvents(context.Background(), "account-b@c.us", "", 10)
	if err != nil || len(accountBVotes) != 1 {
		t.Fatalf("account B staged state after account A delete = %#v, error %v", accountBVotes, err)
	}

	pruneResponse := performArchiveShadowMutationRequest(t, server, "/v1/archive-shadows/prune", map[string]any{
		"before": now.Add(-24 * time.Hour).Format(time.RFC3339Nano),
		"limit":  1,
	})
	if pruneResponse.Code != http.StatusOK || pruneResponse.Body.String() != "{\"deleted\":1,\"pollCreations\":1,\"objectStateEvents\":0}\n" {
		t.Fatalf("prune response = %d %s", pruneResponse.Code, pruneResponse.Body.String())
	}
	if _, found, _ := registry.ResolveCreation(context.Background(), server.pollAccountID, "old-2"); found {
		t.Fatal("old account A poll shadow still exists after prune")
	}
	if _, found, _ := registry.ResolveCreation(context.Background(), server.pollAccountID, "current"); !found {
		t.Fatal("current account A poll shadow was pruned")
	}
	chatDeleteResponse := performArchiveShadowMutationRequest(t, server, "/v1/archive-shadows/delete", map[string]any{
		"chatIds": []string{"current@g.us"},
	})
	if chatDeleteResponse.Code != http.StatusOK || chatDeleteResponse.Body.String() != "{\"deleted\":1,\"pollCreations\":1,\"objectStateEvents\":0}\n" {
		t.Fatalf("chat delete response = %d %s", chatDeleteResponse.Code, chatDeleteResponse.Body.String())
	}
	if _, found, _ := registry.ResolveCreation(context.Background(), server.pollAccountID, "current"); found {
		t.Fatal("chat-selected poll shadow still exists after exact deletion")
	}

	oversized := performArchiveShadowMutationRequest(t, server, "/v1/archive-shadows/prune", map[string]any{
		"before": now.Format(time.RFC3339Nano),
		"limit":  maxArchiveShadowMutationBatch + 1,
	})
	if oversized.Code != http.StatusBadRequest {
		t.Fatalf("oversized prune status = %d, want %d", oversized.Code, http.StatusBadRequest)
	}
	future := performArchiveShadowMutationRequest(t, server, "/v1/archive-shadows/prune", map[string]any{
		"before": now.Add(2 * time.Hour).Format(time.RFC3339Nano),
		"limit":  1,
	})
	if future.Code != http.StatusBadRequest {
		t.Fatalf("future prune status = %d, want %d", future.Code, http.StatusBadRequest)
	}
}

func performArchiveShadowMutationRequest(
	t *testing.T,
	server *Server,
	path string,
	body any,
) *httptest.ResponseRecorder {
	t.Helper()
	encoded, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("encode request: %v", err)
	}
	request := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(encoded))
	request.Header.Set("Content-Type", "application/json")
	response := httptest.NewRecorder()
	server.Handler().ServeHTTP(response, request)
	return response
}

func mustMarshalJSON(t *testing.T, value any) []byte {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("encode JSON fixture: %v", err)
	}
	return encoded
}

func pollCreationMessage(options ...string) *waE2E.Message {
	rows := make([]*waE2E.PollCreationMessage_Option, 0, len(options))
	for _, option := range options {
		rows = append(rows, &waE2E.PollCreationMessage_Option{OptionName: proto.String(option)})
	}
	return &waE2E.Message{PollCreationMessage: &waE2E.PollCreationMessage{
		Name:    proto.String("Attendance"),
		Options: rows,
	}}
}
