package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"sort"
	"strings"
	"time"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/reflect/protoreflect"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

const (
	messageEnrichmentRequestInterval = 2 * time.Minute
	messageObservationRetention      = 2 * time.Hour
	maxMessageObservationStates      = 4000
	maxInflightMessageRevisions      = 8
)

type messageObservationOrigin uint8

const (
	messageObservationLive messageObservationOrigin = iota
	messageObservationHistory
	messageObservationOutbound
	messageObservationAccepted
)

func (origin messageObservationOrigin) emits() bool {
	return origin == messageObservationLive || origin == messageObservationAccepted
}

type messageDecodeClass uint8

const (
	messageDecodeComplete messageDecodeClass = iota
	messageDecodeIncomplete
	messageDecodeIgnorable
)

type messageMutationKind uint8

const (
	messageMutationOrdinary messageMutationKind = iota
	messageMutationEdit
	messageMutationSystem
)

type messageIngestAction uint8

const (
	messageIngestIgnore messageIngestAction = iota
	messageIngestAwaitEnrichment
	messageIngestStoreOnly
	messageIngestEmit
)

type messageObservationProjection struct {
	sourceEventID string
	message       rpc.NormalizedMessage
	decodeClass   messageDecodeClass
	mutation      messageMutationKind
	mutationAt    time.Time
	messageKind   rpc.MessageKind
}

type messageObservationState struct {
	pending             bool
	lastRequestAt       time.Time
	bestMessage         rpc.NormalizedMessage
	bestRevision        string
	bestQuality         int
	bestMutation        messageMutationKind
	bestMutationAt      time.Time
	bestMessageKind     rpc.MessageKind
	hasBest             bool
	hasLiveEmission     bool
	lastSeenAt          time.Time
	lastStoredRevision  string
	lastEmittedRevision string
	inflightRevisions   map[string]struct{}
}

type messageIngestResult struct {
	action        messageIngestAction
	message       rpc.NormalizedMessage
	sourceEventID string
	messageKind   rpc.MessageKind
	stored        bool
	revision      string
}

// A decrypted live group or self-chat envelope identifies the sender device. The outbox and
// history projections normalize the same account address and cannot prove manual origin.
func primaryPhoneObservation(event *events.Message, origin messageObservationOrigin, decoded messageDecodeClass, ownAliases func() []types.JID) bool {
	if origin != messageObservationLive || decoded != messageDecodeComplete {
		return false
	}
	self, ok := ownPrimaryPhoneEnvelope(event, ownAliases)
	return ok && (event.Info.Chat.Server == types.GroupServer || event.Info.Chat == self)
}

func ownPrimaryPhoneEnvelope(event *events.Message, ownAliases func() []types.JID) (types.JID, bool) {
	if !event.Info.IsFromMe || event.Info.Sender.IsEmpty() || event.Info.Sender.Device != 0 {
		return types.EmptyJID, false
	}
	for _, own := range ownAliases() {
		if event.Info.Sender == own.ToNonAD() {
			return own.ToNonAD(), true
		}
	}
	return types.EmptyJID, false
}

func (s *Server) ingestMessageObservation(event *events.Message, origin messageObservationOrigin) messageIngestResult {
	if s.sensitiveObservationExcluded(event) {
		return messageIngestResult{action: messageIngestIgnore}
	}
	projection := s.projectMessageObservation(event, origin == messageObservationHistory)
	projection.message.FromPrimaryPhone = primaryPhoneObservation(event, origin, projection.decodeClass, s.currentBotAliasJIDs)
	if projection.sourceEventID == "" || projection.message.ID == "" || projection.message.ChatID == "" {
		return messageIngestResult{action: messageIngestIgnore}
	}

	now := time.Now()
	requestEnrichment := false
	s.mu.Lock()
	s.pruneMessageObservationsLocked(now)
	state := s.messageObservations[projection.sourceEventID]
	if state == nil {
		if len(s.messageObservations) >= maxMessageObservationStates {
			s.mu.Unlock()
			return messageIngestResult{action: messageIngestIgnore, sourceEventID: projection.sourceEventID}
		}
		state = &messageObservationState{inflightRevisions: map[string]struct{}{}}
		s.messageObservations[projection.sourceEventID] = state
	}
	if state.inflightRevisions == nil {
		state.inflightRevisions = map[string]struct{}{}
	}
	state.lastSeenAt = now

	if projection.decodeClass != messageDecodeComplete {
		awaitingEnrichment := false
		if projection.decodeClass == messageDecodeIncomplete && (!state.hasBest || (origin.emits() && !state.hasLiveEmission)) {
			state.pending = true
			awaitingEnrichment = true
			if origin == messageObservationLive && !projection.message.FromMe && s.client != nil && now.Sub(state.lastRequestAt) >= messageEnrichmentRequestInterval {
				state.lastRequestAt = now
				requestEnrichment = true
			}
		}
		s.mu.Unlock()
		if requestEnrichment {
			s.requestMessageEnrichment(event)
		}
		if awaitingEnrichment {
			return messageIngestResult{action: messageIngestAwaitEnrichment, sourceEventID: projection.sourceEventID}
		}
		return messageIngestResult{action: messageIngestIgnore, sourceEventID: projection.sourceEventID}
	}

	if state.bestMessage.AlbumAssociation != nil && projection.message.AlbumAssociation == nil {
		projection.message.AlbumAssociation = state.bestMessage.AlbumAssociation
	}
	revision := semanticMessageRevision(projection.message)
	if ownImmutableMessageMutation(projection.message) {
		// A receipt and its echo can use different account/device addresses and display names.
		// A reaction or revoke stanza represents one immutable mutation in either envelope.
		revision = stringHash([]byte(projection.sourceEventID))
	}
	quality := normalizedMessageQuality(projection.message)
	candidate := projection.message
	mutation := projection.mutation
	mutationAt := projection.mutationAt
	messageKind := projection.messageKind
	if state.hasBest {
		keepBest := false
		switch {
		case revision == state.bestRevision:
			keepBest = true
		case state.bestMutation == messageMutationEdit && projection.mutation != messageMutationEdit:
			keepBest = true
		case state.bestMutation == messageMutationEdit && projection.mutation == messageMutationEdit &&
			!state.bestMutationAt.IsZero() && !projection.mutationAt.IsZero() && projection.mutationAt.Before(state.bestMutationAt):
			keepBest = true
		case state.bestMutation != messageMutationEdit && projection.mutation != messageMutationEdit && quality < state.bestQuality:
			keepBest = true
		}
		if keepBest {
			candidate = state.bestMessage
			revision = state.bestRevision
			if candidate.AlbumAssociation == nil && projection.message.AlbumAssociation != nil {
				candidate.AlbumAssociation = projection.message.AlbumAssociation
				revision = semanticMessageRevision(candidate)
				state.bestMessage = candidate
				state.bestRevision = revision
			}
			quality = state.bestQuality
			mutation = state.bestMutation
			mutationAt = state.bestMutationAt
			messageKind = state.bestMessageKind
		} else {
			state.bestMessage = candidate
			state.bestRevision = revision
			state.bestQuality = quality
			state.bestMutation = mutation
			state.bestMutationAt = mutationAt
			state.bestMessageKind = messageKind
		}
	} else {
		state.bestMessage = candidate
		state.bestRevision = revision
		state.bestQuality = quality
		state.bestMutation = mutation
		state.bestMutationAt = mutationAt
		state.bestMessageKind = messageKind
		state.hasBest = true
	}
	// A historical copy of the same message may have populated the journal first.
	if projection.message.FromPrimaryPhone {
		candidate.FromPrimaryPhone = true
		state.bestMessage.FromPrimaryPhone = true
	}
	state.pending = false

	if origin.emits() {
		candidate.IsHistoryMessage = false
		if state.lastEmittedRevision == revision {
			s.mu.Unlock()
			return messageIngestResult{action: messageIngestIgnore, sourceEventID: projection.sourceEventID}
		}
		if _, inflight := state.inflightRevisions[revision]; inflight {
			s.mu.Unlock()
			return messageIngestResult{action: messageIngestIgnore, sourceEventID: projection.sourceEventID}
		}
		if len(state.inflightRevisions) >= maxInflightMessageRevisions {
			s.mu.Unlock()
			return messageIngestResult{action: messageIngestIgnore, sourceEventID: projection.sourceEventID}
		}
	} else if state.lastStoredRevision == revision {
		s.mu.Unlock()
		return messageIngestResult{action: messageIngestIgnore, sourceEventID: projection.sourceEventID}
	}
	stored, previouslyLiveEmitted := s.upsertJournalMessageLocked(candidate, event, projection.sourceEventID, revision, mutation, mutationAt, quality, origin)
	if previouslyLiveEmitted {
		state.hasLiveEmission = true
	}
	if !stored {
		s.mu.Unlock()
		return messageIngestResult{action: messageIngestIgnore, sourceEventID: projection.sourceEventID}
	}
	state.lastStoredRevision = revision

	if !origin.emits() {
		s.mu.Unlock()
		return messageIngestResult{
			action:        messageIngestStoreOnly,
			message:       candidate,
			sourceEventID: projection.sourceEventID,
			messageKind:   projection.messageKind,
			stored:        true,
			revision:      revision,
		}
	}
	if messageKind == rpc.MessageKindContent && state.hasLiveEmission {
		messageKind = rpc.MessageKindUpdate
	}
	state.inflightRevisions[revision] = struct{}{}
	s.mu.Unlock()
	return messageIngestResult{
		action:        messageIngestEmit,
		message:       candidate,
		sourceEventID: projection.sourceEventID,
		messageKind:   messageKind,
		stored:        true,
		revision:      revision,
	}
}

func (s *Server) acknowledgeMessageEmission(result messageIngestResult) {
	if result.action != messageIngestEmit || result.sourceEventID == "" || result.revision == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if state := s.messageObservations[result.sourceEventID]; state != nil {
		if _, reserved := state.inflightRevisions[result.revision]; reserved {
			delete(state.inflightRevisions, result.revision)
			state.lastEmittedRevision = result.revision
			state.hasLiveEmission = true
		}
	}
	for idx, entry := range s.messages[result.message.ChatID] {
		if entry.sourceEventID == result.sourceEventID && entry.revision == result.revision {
			entry.liveEmitted = true
			entry.everLiveEmitted = true
			s.messages[result.message.ChatID][idx] = entry
			break
		}
	}
}

func (s *Server) releaseMessageEmission(result messageIngestResult) {
	if result.action != messageIngestEmit || result.sourceEventID == "" || result.revision == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if state := s.messageObservations[result.sourceEventID]; state != nil {
		delete(state.inflightRevisions, result.revision)
	}
}

func (s *Server) pruneMessageObservationsLocked(now time.Time) {
	if len(s.messageObservations) < maxMessageObservationStates {
		return
	}
	for sourceEventID, state := range s.messageObservations {
		if len(state.inflightRevisions) == 0 && now.Sub(state.lastSeenAt) > messageObservationRetention {
			delete(s.messageObservations, sourceEventID)
		}
	}
	for len(s.messageObservations) >= maxMessageObservationStates {
		oldestID := ""
		var oldestAt time.Time
		for sourceEventID, state := range s.messageObservations {
			if len(state.inflightRevisions) > 0 {
				continue
			}
			if oldestID == "" || state.lastSeenAt.Before(oldestAt) {
				oldestID = sourceEventID
				oldestAt = state.lastSeenAt
			}
		}
		if oldestID == "" {
			return
		}
		delete(s.messageObservations, oldestID)
	}
}

func (s *Server) projectMessageObservation(event *events.Message, history bool) messageObservationProjection {
	normalized := s.normalizeMessage(event, history)
	sourceEventID := sourceMessageEventID(event, normalized)
	mutation := messageMutationOrdinary
	messageKind := rpc.MessageKindContent

	if pin := firstPinInChatMessage(event); pin != nil {
		targetID := s.resolveMessageKeyTargetID(event, pin.GetKey(), normalized.ChatID)
		action := ""
		switch pin.GetType() {
		case waE2E.PinInChatMessage_PIN_FOR_ALL:
			action = "pin"
		case waE2E.PinInChatMessage_UNPIN_FOR_ALL:
			action = "unpin"
		}
		if targetID == "" || action == "" {
			return messageObservationProjection{
				sourceEventID: sourceEventID,
				message:       normalized,
				decodeClass:   messageDecodeIgnorable,
				mutation:      messageMutationSystem,
				messageKind:   rpc.MessageKindSystem,
			}
		}
		normalized.Type = "pin_in_chat"
		if action == "pin" {
			normalized.Body = "Pinned a message"
		} else {
			normalized.Body = "Unpinned a message"
		}
		normalized.Payload = nil
		normalized.HasMedia = false
		normalized.Media = nil
		normalized.MediaMimeType = ""
		normalized.Links = []rpc.NormalizedMessageLink{}
		normalized.ReplyTo = &rpc.NormalizedMessageReply{MessageID: targetID}
		normalized.Reaction = nil
		mutation = messageMutationSystem
		messageKind = rpc.MessageKindSystem
	}

	if keep := firstKeepInChatMessage(event); keep != nil {
		targetID := s.resolveMessageKeyTargetID(event, keep.GetKey(), normalized.ChatID)
		switch keep.GetKeepType() {
		case waE2E.KeepType_KEEP_FOR_ALL:
			normalized.Type, normalized.Body = "keep_in_chat", "Kept a message"
		case waE2E.KeepType_UNDO_KEEP_FOR_ALL:
			normalized.Type, normalized.Body = "unkeep_in_chat", "Stopped keeping a message"
		}
		if targetID != "" && (normalized.Type == "keep_in_chat" || normalized.Type == "unkeep_in_chat") {
			normalized.ReplyTo = &rpc.NormalizedMessageReply{MessageID: targetID}
			mutation = messageMutationSystem
			messageKind = rpc.MessageKindSystem
		}
	}

	if protocol := firstProtocolMessage(event); protocol != nil {
		switch protocol.GetType() {
		case waE2E.ProtocolMessage_MESSAGE_EDIT:
			if protocol.GetEditedMessage() != nil && normalized.Type != "protocol" {
				mutation = messageMutationEdit
				messageKind = rpc.MessageKindUpdate
			}
		case waE2E.ProtocolMessage_REVOKE, waE2E.ProtocolMessage_EPHEMERAL_SETTING:
			if normalized.Type != "protocol" {
				mutation = messageMutationSystem
				messageKind = rpc.MessageKindSystem
			}
		}
	}
	if event != nil && event.NewsletterMeta != nil && !event.NewsletterMeta.EditTS.IsZero() {
		mutation = messageMutationEdit
		messageKind = rpc.MessageKindUpdate
	}
	if mutation == messageMutationOrdinary && isKnownSystemMessageType(normalized.Type) {
		mutation = messageMutationSystem
		messageKind = rpc.MessageKindSystem
	}
	mutationAt := authoritativeMessageMutationTimestamp(event, mutation)
	normalized.Archive = normalizedMessageArchiveMetadata(
		event,
		normalized,
		messageKind,
		sourceEventID,
		mutation,
		mutationAt,
	)

	if pin := firstPinInChatMessage(event); normalized.Type == "pin_in_chat" && pin.GetType() == waE2E.PinInChatMessage_PIN_FOR_ALL {
		for _, message := range eventMessageCandidates(event) {
			if duration := pinDurationSeconds(message); duration > 0 && duration <= 30*86400 {
				if at, err := time.Parse(time.RFC3339Nano, normalized.Timestamp); err == nil {
					normalized.Archive.PinExpiresAt = stateTime(at.Add(time.Duration(duration) * time.Second))
				}
				break
			}
		}
	}

	return messageObservationProjection{
		sourceEventID: sourceEventID,
		message:       normalized,
		decodeClass:   classifyMessageProjection(event, normalized),
		mutation:      mutation,
		mutationAt:    mutationAt,
		messageKind:   messageKind,
	}
}

func normalizedMessageArchiveMetadata(
	event *events.Message,
	message rpc.NormalizedMessage,
	observationKind rpc.MessageKind,
	sourceEventID string,
	mutation messageMutationKind,
	mutationAt time.Time,
) *rpc.NormalizedMessageArchiveMetadata {
	metadata := &rpc.NormalizedMessageArchiveMetadata{
		Version:         1,
		Disposition:     "user_content",
		ProviderID:      "whatsmeow",
		ObservationKind: observationKind,
		SourceEventID:   sourceEventID,
	}
	if mutation == messageMutationEdit && !mutationAt.IsZero() {
		metadata.Mutation = &rpc.NormalizedMessageArchiveMutation{
			Kind:       "edit",
			OccurredAt: mutationAt.UTC().Format(time.RFC3339Nano),
		}
	}
	messageType := normalizeArchiveMessageType(message.Type)
	switch {
	case isSemanticArchiveSystemMessageType(messageType):
		metadata.Disposition = "semantic_system"
	case isTechnicalArchiveMessageType(messageType):
		metadata.Disposition = "technical_hidden"
		metadata.Reason = "technical_message_type:" + messageType
	case messageType == "album" && !normalizedMessageHasArchiveContent(message):
		metadata.Disposition = "technical_hidden"
		metadata.Reason = "album_envelope"
	case messageType == "poll_update":
		metadata.Disposition = "technical_hidden"
		metadata.Reason = "object_update_shell"
	case messageType == "unknown" && !normalizedMessageHasArchiveContent(message):
		metadata.Disposition = "unsupported_diagnostic"
		metadata.Reason = "unsupported_provider_object"
		metadata.DetectedObjectTypes = archiveDetectedObjectTypes(event)
	case archiveStructuredMessageType(messageType) && message.Payload == nil && strings.TrimSpace(message.Body) == "":
		metadata.Disposition = "unsupported_diagnostic"
		metadata.Reason = "incomplete_structured_object"
	}
	return metadata
}

func normalizeArchiveMessageType(value string) string {
	normalized := strings.ToLower(strings.TrimSpace(value))
	normalized = strings.NewReplacer("-", "_", " ", "_").Replace(normalized)
	return normalized
}

func isSemanticArchiveSystemMessageType(messageType string) bool {
	switch messageType {
	case "disappearing",
		"disappearing_message",
		"disappearing_messages",
		"ephemeral_setting",
		"ephemeral_setting_change",
		"message_deleted",
		"pin",
		"keep_in_chat",
		"unkeep_in_chat",
		"pin_in_chat",
		"pin_in_chat_message",
		"pin_message",
		"reaction",
		"revoked",
		"unpin",
		"unpin_in_chat",
		"unpin_message":
		return true
	default:
		return false
	}
}

func isTechnicalArchiveMessageType(messageType string) bool {
	switch messageType {
	case "app_state_sync_key_share",
		"ciphertext",
		"debug",
		"device_sent",
		"device_sent_message",
		"e2e_notification",
		"gp2",
		"history_sync_notification",
		"initial_security_notification_setting_sync",
		"medianotify",
		"message_history_bundle",
		"multi_device_sync",
		"notification",
		"protocol",
		"protocol_message",
		"sender_key_distribution",
		"sender_key_distribution_message",
		"system":
		return true
	default:
		return false
	}
}

func archiveStructuredMessageType(messageType string) bool {
	return strings.Contains(messageType, "poll") ||
		strings.Contains(messageType, "event") ||
		strings.Contains(messageType, "location") ||
		strings.Contains(messageType, "contact") ||
		strings.Contains(messageType, "vcard") ||
		strings.Contains(messageType, "interactive") ||
		strings.Contains(messageType, "button_response") ||
		strings.Contains(messageType, "list_response") ||
		strings.Contains(messageType, "template_response")
}

func normalizedMessageHasArchiveContent(message rpc.NormalizedMessage) bool {
	return strings.TrimSpace(message.Body) != "" ||
		message.Payload != nil ||
		message.HasMedia ||
		message.Media != nil ||
		message.Reaction != nil
}

func archiveDetectedObjectTypes(event *events.Message) []string {
	detected := map[string]struct{}{}
	for _, message := range eventMessageCandidates(event) {
		collectArchiveDetectedObjectTypes(message, detected)
	}
	result := make([]string, 0, len(detected))
	for name := range detected {
		result = append(result, name)
	}
	sort.Strings(result)
	if len(result) > 32 {
		result = result[:32]
	}
	return result
}

func collectArchiveDetectedObjectTypes(message *waE2E.Message, detected map[string]struct{}) {
	if message == nil {
		return
	}
	for _, wrapped := range wrappedMessages(message) {
		collectArchiveDetectedObjectTypes(wrapped, detected)
	}
	message.ProtoReflect().Range(func(field protoreflect.FieldDescriptor, _ protoreflect.Value) bool {
		name := string(field.Name())
		switch name {
		case "conversation",
			"extendedTextMessage",
			"messageContextInfo",
			"protocolMessage",
			"pinInChatMessage",
			"placeholderMessage",
			"deviceSentMessage",
			"botInvokeMessage",
			"ephemeralMessage",
			"viewOnceMessage",
			"viewOnceMessageV2",
			"viewOnceMessageV2Extension",
			"documentWithCaptionMessage",
			"editedMessage":
			return true
		default:
			detected[name] = struct{}{}
			return true
		}
	})
}

func classifyMessageProjection(event *events.Message, normalized rpc.NormalizedMessage) messageDecodeClass {
	if event == nil {
		return messageDecodeIgnorable
	}
	if firstPlaceholderMessage(event) != nil {
		return messageDecodeIncomplete
	}
	if firstPinInChatMessage(event) != nil {
		if normalized.Type == "pin_in_chat" && normalized.ReplyTo != nil {
			return messageDecodeComplete
		}
		return messageDecodeIgnorable
	}
	if firstProtocolMessage(event) != nil {
		if normalized.Type != "protocol" {
			return messageDecodeComplete
		}
		return messageDecodeIgnorable
	}
	if isKnownSystemMessageType(normalized.Type) {
		return messageDecodeComplete
	}
	if normalized.HasMedia || normalized.Reaction != nil || normalized.Payload != nil {
		return messageDecodeComplete
	}
	if strings.TrimSpace(normalized.Body) != "" {
		return messageDecodeComplete
	}
	if isTextMessageType(normalized.Type) {
		// Opaque protobuf fields do not substitute for a decoded text body. Keep
		// the projection pending so a richer revision owns the live emission.
		return messageDecodeIncomplete
	}
	for _, message := range eventMessageCandidates(event) {
		if messageHasStructuredSemanticContent(message) {
			return messageDecodeComplete
		}
	}
	return messageDecodeIncomplete
}

func isTextMessageType(messageType string) bool {
	switch strings.ToLower(strings.TrimSpace(messageType)) {
	case "chat", "text":
		return true
	default:
		return false
	}
}

func isKnownSystemMessageType(messageType string) bool {
	normalized := strings.ToLower(strings.TrimSpace(messageType))
	normalized = strings.ReplaceAll(normalized, "-", "_")
	if strings.HasSuffix(normalized, "_notification") {
		return true
	}
	switch normalized {
	case "call_log",
		"ciphertext",
		"debug",
		"gp2",
		"keep_in_chat",
		"keep_in_chat_message",
		"message_history_bundle",
		"multi_device_sync",
		"notification",
		"pin_in_chat",
		"pin_in_chat_message",
		"protocol",
		"protocol_message",
		"protocolmessage",
		"revoked",
		"sender_key_distribution",
		"sender_key_distribution_message",
		"senderkeydistributionmessage",
		"system":
		return true
	default:
		return false
	}
}

func ownImmutableMessageMutation(message rpc.NormalizedMessage) bool {
	return message.FromMe && (message.Reaction != nil || message.Type == "message_deleted")
}

func sourceMessageEventID(event *events.Message, normalized rpc.NormalizedMessage) string {
	if event == nil {
		return ""
	}
	if ownImmutableMessageMutation(normalized) {
		if id := firstNonEmpty(event.SourceWebMsg.GetKey().GetID(), string(event.Info.ID)); id != "" {
			return "own-mutation:" + id
		}
	}
	if key := event.SourceWebMsg.GetKey(); key != nil && strings.TrimSpace(key.GetID()) != "" {
		return serializeMessageID(
			key.GetFromMe(),
			firstNonEmpty(key.GetRemoteJID(), normalized.ChatID),
			key.GetID(),
			firstNonEmpty(key.GetParticipant(), normalized.SenderWID),
		)
	}
	return serializeMessageID(event.Info.IsFromMe, normalized.ChatID, string(event.Info.ID), normalized.SenderWID)
}

func (s *Server) requestMessageEnrichment(event *events.Message) {
	if event == nil {
		return
	}
	s.mu.Lock()
	client := s.client
	s.mu.Unlock()
	if client == nil {
		return
	}
	info := event.Info
	go client.DangerousInternals().ImmediateRequestMessageFromPhone(context.Background(), &info)
}

func (s *Server) upsertJournalMessageLocked(
	message rpc.NormalizedMessage,
	event *events.Message,
	sourceEventID string,
	revision string,
	mutation messageMutationKind,
	mutationAt time.Time,
	quality int,
	origin messageObservationOrigin,
) (stored bool, previouslyLiveEmitted bool) {
	existing := s.messages[message.ChatID]
	for idx, entry := range existing {
		if entry.message.ID != message.ID {
			continue
		}
		if entry.sourceEventID == sourceEventID && entry.revision == revision {
			if message.FromPrimaryPhone {
				existing[idx].message.FromPrimaryPhone = true
			}
			if origin.emits() && !entry.liveEmitted {
				return true, entry.everLiveEmitted
			}
			return false, entry.everLiveEmitted
		}
		if entry.mutation == messageMutationEdit && mutation != messageMutationEdit {
			return false, entry.everLiveEmitted
		}
		if entry.mutation == messageMutationEdit && mutation == messageMutationEdit &&
			!mutationAt.IsZero() && !entry.mutationAt.IsZero() && mutationAt.Before(entry.mutationAt) {
			return false, entry.everLiveEmitted
		}
		if mutation != messageMutationEdit && entry.mutation == mutation && quality < entry.quality {
			return false, entry.everLiveEmitted
		}
		previouslyLiveEmitted = entry.everLiveEmitted
		existing[idx] = journalMessage{
			message:         message,
			info:            event.Info,
			raw:             event.Message,
			wire:            groupHistoryWire(event),
			source:          event.SourceWebMsg,
			sourceEventID:   sourceEventID,
			revision:        revision,
			mutation:        mutation,
			mutationAt:      mutationAt,
			quality:         quality,
			everLiveEmitted: entry.everLiveEmitted,
		}
		s.messages[message.ChatID] = existing
		return true, previouslyLiveEmitted
	}
	existing = append(existing, journalMessage{
		message:       message,
		info:          event.Info,
		raw:           event.Message,
		wire:          groupHistoryWire(event),
		source:        event.SourceWebMsg,
		sourceEventID: sourceEventID,
		revision:      revision,
		mutation:      mutation,
		mutationAt:    mutationAt,
		quality:       quality,
	})
	if len(existing) > 2000 {
		existing = existing[len(existing)-2000:]
	}
	s.messages[message.ChatID] = existing
	return true, false
}

func semanticMessageRevision(message rpc.NormalizedMessage) string {
	semantic := struct {
		AlbumAssociation  *rpc.AlbumAssociation         `json:",omitempty"`
		ArchiveContent    *rpc.NormalizedMessageContent `json:",omitempty"`
		PinExpiresAt      string                        `json:",omitempty"`
		ID                string
		ChatID            string
		AuthorWID         string
		SenderWID         string
		SenderDisplayName string
		FromMe            bool
		Type              string
		Body              string
		Payload           *rpc.NormalizedMessagePayload
		HasMedia          bool
		Media             *rpc.NormalizedMessageMediaMetadata
		MediaMimeType     string
		ReplyTo           *rpc.NormalizedMessageReply
		Mentions          []rpc.NormalizedMessageMention
		Reaction          *rpc.NormalizedMessageReaction
		Context           string
	}{
		AlbumAssociation:  message.AlbumAssociation,
		ArchiveContent:    message.ArchiveContent,
		ID:                message.ID,
		ChatID:            message.ChatID,
		AuthorWID:         message.AuthorWID,
		SenderWID:         message.SenderWID,
		SenderDisplayName: message.SenderDisplayName,
		FromMe:            message.FromMe,
		Type:              message.Type,
		Body:              message.Body,
		Payload:           message.Payload,
		HasMedia:          message.HasMedia,
		Media:             message.Media,
		MediaMimeType:     message.MediaMimeType,
		ReplyTo:           message.ReplyTo,
		Mentions:          message.Mentions,
		Reaction:          message.Reaction,
		Context:           message.Context,
	}
	if message.Archive != nil {
		semantic.PinExpiresAt = message.Archive.PinExpiresAt
	}
	encoded, _ := json.Marshal(semantic)
	return stringHash(encoded)
}

func stringHash(value []byte) string {
	hash := sha256.Sum256(value)
	return hex.EncodeToString(hash[:])
}

func normalizedMessageQuality(message rpc.NormalizedMessage) int {
	quality := 1
	if strings.TrimSpace(message.Body) != "" {
		quality += 100
	}
	if strings.TrimSpace(message.SenderDisplayName) != "" {
		quality += 5
	}
	if message.Payload != nil {
		quality += 80
	}
	if message.ArchiveContent != nil {
		quality += 5
	}
	if message.HasMedia || message.Media != nil {
		quality += 80
	}
	if message.Reaction != nil {
		quality += 80
	}
	if message.ReplyTo != nil {
		quality += 20
		if message.ReplyTo.Snapshot != nil {
			quality += 10
		}
	}
	quality += min(len(message.Mentions), 10)
	return quality
}

func eventMessageCandidates(event *events.Message) []*waE2E.Message {
	if event == nil {
		return nil
	}
	return []*waE2E.Message{event.Message, event.RawMessage, event.SourceWebMsg.GetMessage()}
}

func messageHasStructuredSemanticContent(message *waE2E.Message) bool {
	if message == nil {
		return false
	}
	for _, wrapped := range wrappedMessages(message) {
		if messageHasStructuredSemanticContent(wrapped) {
			return true
		}
	}
	if message.GetImageMessage() != nil ||
		message.GetVideoMessage() != nil ||
		message.GetAudioMessage() != nil ||
		message.GetDocumentMessage() != nil ||
		message.GetStickerMessage() != nil ||
		message.GetContactMessage() != nil ||
		message.GetContactsArrayMessage() != nil ||
		message.GetLocationMessage() != nil ||
		message.GetLiveLocationMessage() != nil ||
		message.GetReactionMessage() != nil ||
		pollCreation(message) != nil ||
		pollUpdateMessage(message) != nil ||
		message.GetEventMessage() != nil ||
		message.GetButtonsResponseMessage() != nil ||
		message.GetListResponseMessage() != nil ||
		message.GetTemplateButtonReplyMessage() != nil ||
		message.GetAlbumMessage() != nil ||
		message.GetMessageHistoryBundle() != nil ||
		message.GetKeepInChatMessage() != nil ||
		message.GetInteractiveMessage() != nil ||
		message.GetInteractiveResponseMessage() != nil ||
		message.GetScheduledCallCreationMessage() != nil ||
		message.GetScheduledCallEditMessage() != nil {
		return true
	}
	return messageHasOpaqueSemanticContent(message)
}

func messageHasOpaqueSemanticContent(message *waE2E.Message) bool {
	if message == nil {
		return false
	}
	opaque := false
	message.ProtoReflect().Range(func(field protoreflect.FieldDescriptor, _ protoreflect.Value) bool {
		switch field.Name() {
		case "conversation",
			"extendedTextMessage",
			"messageContextInfo",
			"protocolMessage",
			"pinInChatMessage",
			"placeholderMessage",
			"deviceSentMessage",
			"botInvokeMessage",
			"ephemeralMessage",
			"viewOnceMessage",
			"viewOnceMessageV2",
			"viewOnceMessageV2Extension",
			"documentWithCaptionMessage",
			"editedMessage":
			return true
		default:
			opaque = true
			return false
		}
	})
	return opaque
}

func firstPlaceholderMessage(event *events.Message) *waE2E.PlaceholderMessage {
	for _, message := range eventMessageCandidates(event) {
		if placeholder := placeholderMessage(message); placeholder != nil {
			return placeholder
		}
	}
	return nil
}

func placeholderMessage(message *waE2E.Message) *waE2E.PlaceholderMessage {
	if message == nil {
		return nil
	}
	if placeholder := message.GetPlaceholderMessage(); placeholder != nil {
		return placeholder
	}
	for _, wrapped := range wrappedMessages(message) {
		if placeholder := placeholderMessage(wrapped); placeholder != nil {
			return placeholder
		}
	}
	return nil
}

func firstPinInChatMessage(event *events.Message) *waE2E.PinInChatMessage {
	for _, message := range eventMessageCandidates(event) {
		if pin := pinInChatMessage(message); pin != nil {
			return pin
		}
	}
	return nil
}

func pinInChatMessage(message *waE2E.Message) *waE2E.PinInChatMessage {
	if message == nil {
		return nil
	}
	for _, wrapped := range wrappedMessages(message) {
		if pin := pinInChatMessage(wrapped); pin != nil {
			return pin
		}
	}
	return message.GetPinInChatMessage()
}

func pinDurationSeconds(message *waE2E.Message) uint32 {
	if message == nil {
		return 0
	}
	if message.GetPinInChatMessage() != nil {
		return message.GetMessageContextInfo().GetMessageAddOnDurationInSecs()
	}
	for _, wrapped := range wrappedMessages(message) {
		if duration := pinDurationSeconds(wrapped); duration != 0 {
			return duration
		}
	}
	return 0
}

func firstKeepInChatMessage(event *events.Message) *waE2E.KeepInChatMessage {
	for _, message := range eventMessageCandidates(event) {
		if keep := keepInChatMessage(message); keep != nil {
			return keep
		}
	}
	return nil
}

func keepInChatMessage(message *waE2E.Message) *waE2E.KeepInChatMessage {
	if message == nil {
		return nil
	}
	for _, wrapped := range wrappedMessages(message) {
		if keep := keepInChatMessage(wrapped); keep != nil {
			return keep
		}
	}
	return message.GetKeepInChatMessage()
}

func authoritativeMessageMutationTimestamp(event *events.Message, mutation messageMutationKind) time.Time {
	if event == nil {
		return time.Time{}
	}
	if event.NewsletterMeta != nil && !event.NewsletterMeta.EditTS.IsZero() {
		return event.NewsletterMeta.EditTS.UTC()
	}
	if mutation == messageMutationEdit {
		if protocol := firstProtocolMessage(event); protocol != nil && protocol.GetTimestampMS() > 0 {
			return time.UnixMilli(protocol.GetTimestampMS()).UTC()
		}
	}
	return messageInfoTimestamp(event.Info)
}

func messageInfoTimestamp(info types.MessageInfo) time.Time {
	if info.Timestamp.IsZero() {
		return time.Time{}
	}
	return info.Timestamp.UTC()
}
