package daemon

import (
	"context"
	cryptorand "crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/lib/pq"
	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waSyncAction"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/proto"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

const providerID = "whatsmeow"
const pairingCodeConnectTimeout = 10 * time.Second
const pairingCodeConnectSettleDelay = time.Second
const pollMinOptions = 2
const pollMaxOptions = 12
const pollMaxTitleCodepoints = 255
const pollMaxOptionCodepoints = 100

var messageLinkPattern = regexp.MustCompile(`\b(?:https?://|www\.)[^\s<>"']+`)
var pollOptionNumberPattern = regexp.MustCompile(`^\s*(\d+)[).:-]\s+`)

var supportedMethods = []string{
	"start",
	"stop",
	"requestPairingCode",
	"unpair",
	"sendText",
	"sendPoll",
	"getPollSendReceipt",
	"releasePollSendReceipt",
	"releasePollSendReceiptsByOwner",
	"reactivatePollSendHistoryOwner",
	"getPollVotes",
	"voteInPoll",
	"deleteArchiveShadows",
	"pruneArchiveShadows",
	"sendMedia",
	"sendStickerPack",
	"sendDocument",
	"deleteMessage",
	"deleteChat",
	"markMessageRead",
	"editMessage",
	"pinMessage",
	"unpinMessage",
	"downloadMedia",
	"downloadProfilePicture",
	"getCurrentBotWid",
	"syncChatHistory",
	"prepareChatHistoryForArchive",
	"getChatMessages",
	"getArchiveRecoveryMessages",
	"getChatHistoryForArchive",
	"getPendingObjectStateUpdates",
	"acknowledgeObjectStateUpdates",
	"getContactAliases",
	"getKnownGroups",
	"getKnownChats",
	"getCommunityLinkedGroups",
	"getKnownContacts",
	"getUserProfileNames",
	"isKnownContact",
	"saveContactToAddressBook",
	"operateNativeContact",
	"operateNativeChatSettings",
	"operateNativeGroupSettings",
	"setFavoriteStickers", "listFavoriteStickers", "getFavoriteSticker", "listQuickReplies",
	"setAccountDisplayName",
	"getGroupMetadataSnapshot",
	"getGroupParticipants",
	"getGroupParticipantSnapshot",
	"getGroupCapabilities",
	"getGroupMembershipRequests",
	"joinGroupByInvite",
	"createGroup",
	"createCommunity",
	"addParticipant",
	"claimRequiredGroupCreatorAdd",
	"addRequiredGroupCreatorOnce",
	"removeParticipant",
	"promoteParticipant",
	"demoteParticipant",
	"approveMembershipRequest",
	"rejectMembershipRequest",
	"setGroupMessagesAdminsOnly",
	"setGroupInfoAdminsOnly",
	"setGroupAddMembersAdminsOnly",
	"setGroupInviteLinkAdminsOnly",
	"setGroupMembershipApprovalMode",
	"setGroupDisappearingMessages",
	"reconcileGroupSettings",
	"setGroupMemberTag",
	"setGroupHistoryShareMode",
	"setGroupReportToAdminMode",
	"setCommunityMemberAddEveryoneAllowed",
	"setCommunityGroupCreateEveryoneAllowed",
	"deactivateCommunity",
	"setGroupSubject",
	"setGroupDescription",
	"setGroupPicture",
	"deleteGroupPicture",
	"getGroupInviteCode",
	"revokeGroupInvite",
	"leaveGroup",
	"operateChat",
	"operateContact",
	"canRenderNativeCarousel",
	"sendNativeWebMessage",
	"sendScheduledEvent",
}

type Config struct {
	Companion      *CompanionConfig
	OutboundHTTP   *http.Client
	RefreshVersion func(context.Context, *http.Client) error
	Addr           string
	StoreDialect   string
	StoreDSN       string
}

type StartOptions struct {
	AccountPhoneNumber string
	CreateNewDevice    bool
	ResetAuth          bool
	ResetPhoneNumber   string
}

const healthDisplayNameFallbackTimeout = 250 * time.Millisecond

type Server struct {
	chatReceiptBatch       chatReceiptBatch
	chatOrganizationBatch  chatOrganizationBatch
	startMu                sync.Mutex
	companionStore         *sql.DB
	companion              *companionDevice
	companionLease         *sql.Conn
	versionOnce            sync.Once
	inboundPrunedAt        atomic.Int64 // when settled inbound rows were last pruned (unix nanoseconds)
	favoriteStickerMu      sync.Mutex
	favoriteStickerLoadMu  sync.Mutex
	favoriteStickers       map[string]favoriteSticker
	favoriteStickersLoaded bool
	quickReplyLoad         quickReplyLoader

	connectionContext context.Context
	cancelConnections context.CancelFunc
	sensitiveMessages sensitiveMessageRegistry
	config            Config
	broker            *Broker

	mu                     sync.Mutex
	container              *sqlstore.Container
	polls                  pollRegistry
	pollAccountID          string
	client                 *whatsmeow.Client
	qrCancel               context.CancelFunc
	started                bool
	knownChats             *nativeChatList
	messages               map[string][]journalMessage
	primaryFetch           primaryFetchState
	receipts               messageReceiptLedger
	messageObservations    map[string]*messageObservationState
	groupSettingsMu        sync.Mutex
	contactSaveMu          sync.Mutex
	contactSyncFlags       map[types.JID]observedContactSyncFlag
	chatPreferenceMu       sync.Mutex
	chatPreferences        map[types.JID]observedChatPreferences
	chatPreferenceOwner    string
	chatOrganizationMu     sync.Mutex
	chatOrganizationOwner  string
	chatFavoritesSnapshot  *nativeOrganizationSnapshot
	chatListsSnapshot      *nativeOrganizationSnapshot
	groupActivityMu        sync.Mutex
	groupActivityOwner     string
	groupActivity          map[types.JID]*observedGroupActivity
	profileLookupMu        sync.Mutex
	appStateRecoveryMu     sync.Mutex
	appStateRecovery       map[string]*appStateRecoveryState
	profileLookupAfter     map[types.JID]time.Time
	profileRateLimitUntil  time.Time
	nativeGroupMutations   *nativeGroupMutationPacer
	textSendNow            func() time.Time
	persistInboundEvent    func(rpc.Event) error
	ingestionHealthy       bool
	ingestionFailureCount  uint64
	lastIngestionFailureAt string
	lastConnectedAt        string
	lastCallbackAt         string
	textSendMutation       func(
		context.Context,
		*whatsmeow.Client,
		types.JID,
		*waE2E.Message,
		whatsmeow.SendRequestExtra,
	) (whatsmeow.SendResponse, error)
	markReadMutation func(
		context.Context,
		*whatsmeow.Client,
		[]types.MessageID,
		time.Time,
		types.JID,
		types.JID,
	) error
	groupHistory groupHistoryState
}

type journalMessage struct {
	message         rpc.NormalizedMessage
	info            types.MessageInfo
	raw             *waE2E.Message
	wire            *waE2E.Message            // as received, before unwrapping (shared group history)
	source          *groupHistorySourceRecord // the history sync record, when it came from one
	sourceEventID   string
	revision        string
	mutation        messageMutationKind
	mutationAt      time.Time
	quality         int
	liveEmitted     bool
	everLiveEmitted bool
}

func NewServer(config Config) *Server {
	lifetime, cancel := context.WithCancel(context.Background())
	return &Server{
		connectionContext:    lifetime,
		cancelConnections:    cancel,
		config:               config,
		broker:               NewBroker(),
		messages:             map[string][]journalMessage{},
		messageObservations:  map[string]*messageObservationState{},
		nativeGroupMutations: newNativeGroupMutationPacer(),
		textSendNow:          time.Now,
		ingestionHealthy:     true,
	}
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/health", s.handleHealth)
	mux.HandleFunc("GET /v1/capabilities", s.handleCapabilities)
	mux.HandleFunc("GET /v1/events", s.handleEvents)
	mux.HandleFunc("GET /v1/chats/state", s.handleChatStateSnapshot)
	mux.HandleFunc("GET /v1/messages/pending", s.handlePendingMessages)
	mux.HandleFunc("GET /v1/messages/review", s.handleReviewMessages)
	mux.HandleFunc("GET /v1/messages/archive-recovery", s.handleArchiveRecoveryMessages)
	mux.HandleFunc("POST /v1/messages/start", s.handleInboundReceipt)
	mux.HandleFunc("POST /v1/messages/requeue", s.handleInboundReceipt)
	mux.HandleFunc("POST /v1/messages/ack", s.handleInboundReceipt)
	mux.HandleFunc("POST /v1/messages/fallback-complete", s.handleInboundReceipt)
	mux.HandleFunc("POST /v1/messages/review", s.handleInboundReceipt)
	mux.HandleFunc("POST /v1/watchdog/incidents", s.handleWatchdogIncident)
	mux.HandleFunc("POST /v1/watchdog/restart", s.handleWatchdogRestart)
	mux.HandleFunc("POST /v1/start", s.handleStart)
	mux.HandleFunc("POST /v1/stop", s.handleStop)
	mux.HandleFunc("POST /v1/pairing-code", s.handlePairingCode)
	mux.HandleFunc("POST /v1/unpair", s.handleUnpair)
	mux.HandleFunc("POST /v1/send/text", s.handleSendText)
	mux.HandleFunc("POST /v1/send/poll", s.handleSendPoll)
	mux.HandleFunc("POST /v1/polls/vote", s.handleVoteInPoll)
	mux.HandleFunc("GET /v1/send/poll/receipt", s.handlePollSendReceipt)
	mux.HandleFunc("DELETE /v1/send/poll/receipt", s.handleReleasePollSendReceipt)
	mux.HandleFunc("DELETE /v1/send/poll/receipts", s.handleReleasePollSendReceiptsByOwner)
	mux.HandleFunc("POST /v1/send/poll/history-owner/reactivate", s.handleReactivatePollSendHistoryOwner)
	mux.HandleFunc("GET /v1/polls/{messageId}/votes", s.handlePollVotes)
	mux.HandleFunc("POST /v1/archive-shadows/delete", s.handleDeleteArchiveShadows)
	mux.HandleFunc("POST /v1/archive-shadows/prune", s.handlePruneArchiveShadows)
	mux.HandleFunc("POST /v1/send/media", s.handleSendMedia)
	mux.HandleFunc("POST /v1/send/sticker-pack", s.handleSendStickerPack)
	mux.HandleFunc("POST /v1/send/document", s.handleSendDocument)
	mux.HandleFunc("POST /v1/messages/delete", s.handleDeleteMessage)
	mux.HandleFunc("POST /v1/messages/read", s.handleMarkMessageRead)
	mux.HandleFunc("POST /v1/messages/pin", s.handlePinMessage)
	mux.HandleFunc("POST /v1/messages/unpin", s.handleUnpinMessage)
	mux.HandleFunc("POST /v1/messages/edit", s.handleEditMessage)
	mux.HandleFunc("GET /v1/messages/{messageId}/media", s.handleDownloadMedia)
	mux.HandleFunc("GET /v1/messages/{messageId}/media-file", s.handleDownloadMediaFile)
	mux.HandleFunc("GET /v1/contacts/{jid}/picture", s.handleProfilePicture)
	mux.HandleFunc("POST /v1/chats/history-sync", s.handleSyncChatHistory)
	mux.HandleFunc("POST /v1/chats/delete", s.handleDeleteChat)
	mux.HandleFunc("GET /v1/chats/{jid}/messages", s.handleChatMessages)
	mux.HandleFunc("GET /v1/chats/{jid}/archive-history", s.handleChatHistoryForArchive)
	mux.HandleFunc("GET /v1/object-state/pending", s.handlePendingObjectStateUpdates)
	mux.HandleFunc("POST /v1/object-state/ack", s.handleAcknowledgeObjectStateUpdates)
	mux.HandleFunc("GET /v1/chats", s.handleKnownChats)
	mux.HandleFunc("GET /v1/groups", s.handleKnownGroups)
	mux.HandleFunc("GET /v1/communities/{jid}/linked-groups", s.handleCommunityLinkedGroups)
	mux.HandleFunc("GET /v1/contacts", s.handleKnownContacts)
	mux.HandleFunc("POST /v1/contacts/profile-names", s.handleUserProfileNames)
	mux.HandleFunc("GET /v1/contact-aliases", s.handleContactAliases)
	mux.HandleFunc("GET /v1/is-known-contact", s.handleIsKnownContact)
	mux.HandleFunc("POST /v1/contacts/save", s.handleSaveContact)
	mux.HandleFunc("POST /v1/send/album-part", s.handleNativeAlbumPart)
	mux.HandleFunc("POST /v1/send/native-prompt", s.handleNativePrompt)
	mux.HandleFunc("POST /v1/account/native", s.handleNativeAccount)
	mux.HandleFunc("POST /v1/contacts/settings", s.handleNativeContactSettings)
	mux.HandleFunc("POST /v1/chats/settings", s.handleNativeChatSettings)
	mux.HandleFunc("POST /v1/chats/operate", s.handleChatOperation)
	mux.HandleFunc("POST /v1/chats/presence-subscription", s.handlePresenceSubscription)
	mux.HandleFunc("POST /v1/send/event", s.handleSendEvent)
	mux.HandleFunc("POST /v1/events/respond", s.handleEventResponse)
	mux.HandleFunc("POST /v1/events/edit", s.handleEventEdit)
	mux.HandleFunc("POST /v1/send/carousel", s.handleSendCarousel)
	mux.HandleFunc("POST /v1/messages/carousel-images", s.handleCarouselImages)
	mux.HandleFunc("POST /v1/groups/settings/workflow", s.handleNativeGroupWorkflow)
	mux.HandleFunc("POST /v1/stickers/favorites", s.handleFavoriteStickers)
	mux.HandleFunc("GET /v1/stickers/favorites", s.handleFavoriteStickerList)
	mux.HandleFunc("GET /v1/stickers/favorites/{stickerId}", s.handleFavoriteStickerImage)
	mux.HandleFunc("POST /v1/app-state/recover", s.handleAppStateRecover)
	mux.HandleFunc("GET /v1/app-state/status", s.handleAppStateStatus)
	mux.HandleFunc("GET /v1/business/quick-replies", s.handleQuickReplies)
	mux.HandleFunc("POST /v1/account/display-name", s.handleSetAccountDisplayName)
	mux.HandleFunc("GET /v1/groups/{jid}/metadata", s.handleGroupMetadata)
	mux.HandleFunc("GET /v1/groups/{jid}/participants", s.handleGroupParticipants)
	mux.HandleFunc("GET /v1/groups/{jid}/participant-snapshot", s.handleGroupParticipantSnapshot)
	mux.HandleFunc("GET /v1/groups/{jid}/capabilities", s.handleGroupCapabilities)
	mux.HandleFunc("GET /v1/groups/{jid}/requests", s.handleGroupMembershipRequests)
	mux.HandleFunc("POST /v1/groups/join", s.handleJoinGroupByInvite)
	mux.HandleFunc("POST /v1/groups/create", s.handleCreateGroup)
	mux.HandleFunc("POST /v1/communities/create", s.handleCreateCommunity)
	mux.HandleFunc("POST /v1/groups/participants/add", s.handleAddParticipant)
	mux.HandleFunc("POST /v1/groups/required-creator/claim", s.handleClaimRequiredGroupCreatorAdd)
	mux.HandleFunc("POST /v1/groups/required-creator/add-once", s.handleAddRequiredGroupCreatorOnce)
	mux.HandleFunc("POST /v1/groups/participants/remove", s.handleRemoveParticipant)
	mux.HandleFunc("POST /v1/groups/participants/promote", s.handlePromoteParticipant)
	mux.HandleFunc("POST /v1/groups/participants/demote", s.handleDemoteParticipant)
	mux.HandleFunc("POST /v1/groups/membership/approve", s.handleApproveMembership)
	mux.HandleFunc("POST /v1/groups/membership/reject", s.handleRejectMembership)
	mux.HandleFunc("POST /v1/groups/messages-admins-only", s.handleSetGroupMessagesAdminsOnly)
	mux.HandleFunc("POST /v1/groups/info-admins-only", s.handleSetGroupInfoAdminsOnly)
	mux.HandleFunc("POST /v1/groups/add-members-admins-only", s.handleSetGroupAddMembersAdminsOnly)
	mux.HandleFunc("POST /v1/groups/invite-link-admins-only", s.handleSetGroupInviteLinkAdminsOnly)
	mux.HandleFunc("POST /v1/groups/membership-approval", s.handleSetGroupMembershipApprovalMode)
	mux.HandleFunc("POST /v1/groups/disappearing-messages", s.handleSetGroupDisappearingMessages)
	mux.HandleFunc("POST /v1/groups/settings/reconcile", s.handleReconcileGroupSettings)
	mux.HandleFunc("POST /v1/communities/deactivate", s.handleDeactivateCommunity)
	mux.HandleFunc("POST /v1/groups/member-tag", s.handleGroupMemberTag)
	mux.HandleFunc("POST /v1/groups/settings/native/{setting}", s.handleGroupProperty)
	mux.HandleFunc("POST /v1/groups/subject", s.handleSetGroupSubject)
	mux.HandleFunc("POST /v1/groups/description", s.handleSetGroupDescription)
	mux.HandleFunc("POST /v1/groups/picture", s.handleSetGroupPicture)
	mux.HandleFunc("POST /v1/groups/delete-picture", s.handleDeleteGroupPicture)
	mux.HandleFunc("POST /v1/groups/invite-code", s.handleGetGroupInviteCode)
	mux.HandleFunc("POST /v1/groups/revoke-invite", s.handleRevokeGroupInvite)
	mux.HandleFunc("POST /v1/groups/leave", s.handleLeaveGroup)
	// Requests the runtime builds itself (community links, suggestions, catalog); see protocol_bridge.go.
	mux.HandleFunc("POST /v1/protocol/iq", s.handleProtocolIQ)
	mux.HandleFunc("POST /v1/group-history/gate", s.handleGroupHistoryGate)
	mux.HandleFunc("POST /v1/group-history/audience", s.handleGroupHistoryAudience)
	mux.HandleFunc("POST /v1/group-history/prepare", s.handleGroupHistoryPrepare)
	mux.HandleFunc("POST /v1/group-history/send", s.handleGroupHistorySend)
	mux.HandleFunc("POST /v1/media/upload", s.handleMediaUpload)
	mux.HandleFunc("POST /v1/protocol/privacy-token", s.handleProtocolPrivacyToken)
	mux.HandleFunc("GET /v1/community-mutation-ledger", s.handleReadCommunityMutationLedger)
	mux.HandleFunc("PUT /v1/community-mutation-ledger", s.handleWriteCommunityMutationLedger)
	return mux
}

func (s *Server) Close() {
	s.startMu.Lock()
	defer s.startMu.Unlock()
	if s.cancelConnections != nil {
		s.cancelConnections()
	}
	s.mu.Lock()
	client := s.client
	container := s.container
	s.client = nil
	s.container = nil
	s.started = false
	s.mu.Unlock()
	if client != nil {
		client.Disconnect()
	}
	if container != nil {
		_ = container.Close()
	}
	if s.companionLease != nil {
		_ = s.companionLease.Close()
	}
	if s.companionStore != nil {
		_ = s.companionStore.Close()
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.health(r.Context()))
}

func (s *Server) handleCapabilities(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, rpc.CapabilityResponse{
		ProviderID: providerID,
		Methods:    supportedMethods,
	})
}

func (s *Server) handleEvents(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "streaming is not supported")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")

	id, ch := s.broker.Subscribe()
	defer s.broker.Unsubscribe(id)

	_, _ = fmt.Fprint(w, ": connected\n\n")
	flusher.Flush()
	heartbeat := time.NewTicker(25 * time.Second)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-heartbeat.C:
			_, _ = fmt.Fprint(w, ": heartbeat\n\n")
			flusher.Flush()
		case event, ok := <-ch:
			if !ok {
				return
			}
			payload, err := json.Marshal(event)
			if err != nil {
				continue
			}
			_, _ = fmt.Fprintf(w, "event: %s\n", event.Type)
			_, _ = fmt.Fprintf(w, "data: %s\n\n", payload)
			flusher.Flush()
		}
	}
}

func (s *Server) handleStart(w http.ResponseWriter, r *http.Request) {
	var request rpc.StartRequest
	if err := decodeOptionalJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := s.Start(r.Context(), StartOptions{
		AccountPhoneNumber: request.AccountPhoneNumber,
		CreateNewDevice:    request.CreateNewDevice,
		ResetAuth:          request.ResetAuth,
		ResetPhoneNumber:   request.ResetPhoneNumber,
	}); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, s.health(r.Context()))
}

func (s *Server) handleStop(w http.ResponseWriter, r *http.Request) {
	s.Stop()
	writeJSON(w, http.StatusOK, s.health(r.Context()))
}

func (s *Server) handlePairingCode(w http.ResponseWriter, r *http.Request) {
	var request rpc.PairingCodeRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	code, err := s.RequestPairingCode(r.Context(), request.PhoneNumber, request.ShowNotification)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.publish(rpc.Event{Type: "pairing_code", Code: code})
	writeJSON(w, http.StatusOK, rpc.PairingCodeResponse{Code: code})
}

func (s *Server) handleUnpair(w http.ResponseWriter, r *http.Request) {
	if err := s.Unpair(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, s.health(r.Context()))
}

func (s *Server) handleSendText(w http.ResponseWriter, r *http.Request) {
	var request rpc.SendTextRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	var notAfter *time.Time
	if strings.TrimSpace(request.NotAfter) != "" {
		parsed, parseErr := time.Parse(time.RFC3339Nano, strings.TrimSpace(request.NotAfter))
		if parseErr != nil {
			writeCodedError(w, http.StatusBadRequest, "send_constraint_invalid", "notAfter must be an RFC3339 timestamp")
			return
		}
		parsed = parsed.UTC()
		notAfter = &parsed
	}
	if s.textSendDeadlineExpired(notAfter) {
		writeCodedError(w, http.StatusConflict, "send_constraint_expired", "text send deadline expired before provider delivery")
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	chat, err := parseJID(request.ChatID)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if request.MentionAll && chat.Server != types.GroupServer {
		writeError(w, http.StatusBadRequest, "all-members mentions require a group destination")
		return
	}
	contextInfo, err := sendContextInfo(request.QuotedMessageID, request.QuoteRequired, request.MentionedWIDs, request.MentionAll, request.GroupMentions)
	if err != nil {
		writeCodedError(w, http.StatusBadRequest, "quote_unavailable", err.Error())
		return
	}
	if request.QuotedMessageText != "" {
		quoted, quoteErr := parseSerializedMessageID(request.QuotedMessageID)
		if quoteErr != nil || !quoted.fromMe || quoted.chat.String() != chat.String() || contextInfo == nil {
			writeError(w, http.StatusBadRequest, "quotedMessageText requires an outgoing message in this chat")
			return
		}
		sender := types.EmptyJID
		if client.Store != nil {
			if chat.Server == types.HiddenUserServer && !client.Store.LID.IsEmpty() {
				sender = client.Store.LID.ToNonAD()
			} else if client.Store.ID != nil {
				sender = client.Store.ID.ToNonAD()
			}
		}
		if sender.IsEmpty() {
			writeError(w, http.StatusServiceUnavailable, "quoted message sender is unavailable")
			return
		}
		contextInfo.Participant = proto.String(sender.String())
		contextInfo.QuotedMessage = &waE2E.Message{Conversation: proto.String(request.QuotedMessageText)}
		contextInfo.RemoteJID = nil
	} else {
		contextInfo, err = s.hydrateSendQuote(r.Context(), chat, contextInfo, request.QuotedMessageID, request.QuoteRequired, request.QuoteSnapshot)
		if err != nil {
			writeCodedError(w, http.StatusBadRequest, "quote_unavailable", err.Error())
			return
		}
	}
	message := &waE2E.Message{Conversation: proto.String(request.Text)}
	if contextInfo != nil || request.URLPreview != nil {
		message = &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{
			Text:        proto.String(request.Text),
			ContextInfo: contextInfo,
		}}
	}
	if preview := request.URLPreview; preview != nil {
		target, parseErr := url.Parse(preview.URL)
		if parseErr != nil || target.Scheme != "https" || target.Host == "" || target.User != nil || len(preview.URL) > 2048 || len(preview.Title) == 0 || len(preview.Title) > 512 || len(preview.Description) > 2048 || !strings.Contains(request.Text, preview.URL) {
			writeError(w, http.StatusBadRequest, "invalid native URL preview")
			return
		}
		message.ExtendedTextMessage.MatchedText = proto.String(preview.URL)
		message.ExtendedTextMessage.Title = proto.String(preview.Title)
		message.ExtendedTextMessage.Description = proto.String(preview.Description)
		message.ExtendedTextMessage.PreviewType = waE2E.ExtendedTextMessage_NONE.Enum()
	}
	extra, err := idempotentSendRequestExtra(chat, request.IdempotencyKey)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if request.SensitiveContent != "" {
		if request.SensitiveContent != "authentication-code" || chat.Server == types.GroupServer || extra.ID == "" {
			writeError(w, http.StatusBadRequest, "invalid sensitive send constraints")
			return
		}
		if err := s.registerSensitiveSend(r.Context(), string(extra.ID)); err != nil {
			writeError(w, http.StatusServiceUnavailable, "sensitive provenance unavailable")
			return
		}
	}
	if s.textSendDeadlineExpired(notAfter) {
		writeCodedError(w, http.StatusConflict, "send_constraint_expired", "text send deadline expired before provider delivery")
		return
	}
	response, err := s.mutateTextSend(r.Context(), client, chat, message, extra)
	if err != nil {
		writeSendError(w, err)
		return
	}
	if request.SensitiveContent == "" && request.QuotedMessageText == "" {
		if request.URLPreview != nil {
			s.observeAcceptedNativePrompt(chat, response, message)
		} else {
			s.journalAcceptedSend(chat, response, message)
		}
	}
	writeJSON(w, http.StatusOK, s.quotedSendResponse(chat, response, request.QuotedMessageID, contextInfo))
}

func (s *Server) textSendDeadlineExpired(notAfter *time.Time) bool {
	return notAfter != nil && !s.textSendNow().UTC().Before(*notAfter)
}

func (s *Server) mutateTextSend(
	ctx context.Context,
	client *whatsmeow.Client,
	chat types.JID,
	message *waE2E.Message,
	extra whatsmeow.SendRequestExtra,
) (whatsmeow.SendResponse, error) {
	if s.textSendMutation != nil {
		return s.textSendMutation(ctx, client, chat, message, extra)
	}
	return client.SendMessage(ctx, chat, message, extra)
}

func (s *Server) handleSendPoll(w http.ResponseWriter, r *http.Request) {
	var request rpc.SendPollRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	question, options, err := normalizePollContent(request.Question, request.Options)
	if err != nil {
		writeCodedError(w, http.StatusBadRequest, "poll_content_invalid", err.Error())
		return
	}
	historyHoldOwner := ""
	if request.HistoryHoldOwner != nil {
		historyHoldOwner, err = normalizedHistoryHoldOwner(*request.HistoryHoldOwner)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
	}
	var notAfter *time.Time
	if strings.TrimSpace(request.NotAfter) != "" {
		parsed, parseErr := time.Parse(time.RFC3339Nano, strings.TrimSpace(request.NotAfter))
		if parseErr != nil {
			writeCodedError(w, http.StatusBadRequest, "send_constraint_invalid", "notAfter must be an RFC3339 timestamp")
			return
		}
		parsed = parsed.UTC()
		notAfter = &parsed
	}
	client, chat, ok := s.clientAndChat(w, request.ChatID)
	if !ok {
		return
	}
	selectableOptions := 1
	if request.AllowMultipleAnswers {
		selectableOptions = 0
	}
	extra, err := idempotentSendRequestExtra(chat, request.IdempotencyKey)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	pollSecret, err := idempotentPollMessageSecret(chat, request.IdempotencyKey)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	message := client.BuildPollCreation(question, options, selectableOptions)
	if len(pollSecret) > 0 {
		message.MessageContextInfo.MessageSecret = pollSecret
	}
	idempotencyKey, err := normalizedIdempotencyKey(request.IdempotencyKey)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if historyHoldOwner != "" && idempotencyKey == "" {
		writeError(w, http.StatusBadRequest, "historyHoldOwner requires idempotencyKey")
		return
	}
	var registry pollRegistry
	var accountID string
	var receiptClaimToken string
	var receiptClaimFresh bool
	if idempotencyKey != "" {
		registry, accountID, err = s.pollRegistryAndAccount()
		if err != nil {
			writeError(w, http.StatusServiceUnavailable, err.Error())
			return
		}
		receiptClaimToken, err = outboundReceiptClaimToken()
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		attempt, claimErr := registry.ClaimOutboundPollSend(
			r.Context(),
			accountID,
			chat.String(),
			idempotencyKey,
			outboundPollPayloadSHA256(question, options, request.AllowMultipleAnswers),
			string(extra.ID),
			historyHoldOwner,
			receiptClaimToken,
		)
		if claimErr != nil {
			if errors.Is(claimErr, errOutboundPollHistoryOwnerFenced) {
				writeCodedError(
					w,
					http.StatusConflict,
					"history_hold_owner_fenced",
					"poll history owner is inactive after durable data purge",
				)
				return
			}
			if errors.Is(claimErr, errOutboundPollReceiptReleased) {
				writeCodedError(
					w,
					http.StatusConflict,
					"poll_receipt_released",
					"poll receipt was durably released and cannot be reused",
				)
				return
			}
			writeCodedError(w, http.StatusConflict, "idempotency_conflict", claimErr.Error())
			return
		}
		if attempt.Status == "accepted" {
			writeJSON(w, http.StatusOK, outboundSendResponseFromReceipt(attempt))
			return
		}
		receiptClaimFresh = attempt.NewlyInserted
		if attempt.ClaimToken != receiptClaimToken {
			writeCodedError(w, http.StatusConflict, "delivery_outcome_unknown", "an idempotent poll send attempt is still unresolved")
			return
		}
		if historyHoldOwner != "" {
			outbound, guardedErr := s.sendPollWithHistoryOwnerGuard(
				r.Context(), registry, accountID, chat, idempotencyKey, historyHoldOwner,
				receiptClaimToken, receiptClaimFresh, notAfter, client, message, extra,
			)
			if guardedErr != nil {
				switch {
				case errors.Is(guardedErr, errOutboundPollHistoryOwnerFenced):
					writeCodedError(
						w,
						http.StatusConflict,
						"history_hold_owner_fenced",
						"poll history owner is inactive after durable data purge",
					)
				case errors.Is(guardedErr, errHeldPollPriorOutcomeUnknown):
					writeCodedError(
						w,
						http.StatusConflict,
						"delivery_outcome_unknown",
						"a prior idempotent poll send attempt may already have reached WhatsApp",
					)
				case errors.Is(guardedErr, errHeldPollSendConstraintExpired):
					writeCodedError(
						w,
						http.StatusConflict,
						"send_constraint_expired",
						"poll send deadline expired before provider delivery",
					)
				default:
					writeSendError(w, guardedErr)
				}
				return
			}
			writeJSON(w, http.StatusOK, outbound)
			return
		}
		if err := registerPendingOutboundPollCreation(
			r.Context(), registry, accountID, chat.String(), string(extra.ID), message,
		); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		creation, creationFound, resolveErr := registry.ResolveCreation(r.Context(), accountID, string(extra.ID))
		if resolveErr != nil {
			writeError(w, http.StatusInternalServerError, resolveErr.Error())
			return
		}
		if creationFound && creation.OutboundState == outboundPollCreationAccepted {
			receipt, acceptErr := registry.AcceptOutboundPollSend(
				r.Context(), accountID, chat.String(), idempotencyKey, receiptClaimToken,
				creation.CanonicalMessageID, creation.ChatID, creation.CreatedAt,
			)
			if acceptErr != nil {
				writeError(w, http.StatusInternalServerError, acceptErr.Error())
				return
			}
			writeJSON(w, http.StatusOK, outboundSendResponseFromReceipt(receipt))
			return
		}
	}
	if notAfter != nil && !time.Now().UTC().Before(*notAfter) {
		if registry != nil {
			definitelyNotSent, releaseErr := releaseExpiredOutboundPollSendClaim(
				r.Context(), registry, accountID, chat.String(), idempotencyKey,
				receiptClaimToken, receiptClaimFresh,
			)
			if releaseErr != nil {
				writeError(w, http.StatusInternalServerError, releaseErr.Error())
				return
			}
			if !definitelyNotSent {
				writeCodedError(
					w,
					http.StatusConflict,
					"delivery_outcome_unknown",
					"a prior idempotent poll send attempt may already have reached WhatsApp",
				)
				return
			}
		}
		writeCodedError(w, http.StatusConflict, "send_constraint_expired", "poll send deadline expired before provider delivery")
		return
	}
	response, err := client.SendMessage(r.Context(), chat, message, extra)
	if err != nil {
		// The group is gone: nothing was sent, so this attempt's fresh claim is released as on an expired deadline.
		if _, _, refused := groupSendRefusal(err); refused && registry != nil {
			definitelyNotSent, releaseErr := releaseExpiredOutboundPollSendClaim(
				r.Context(), registry, accountID, chat.String(), idempotencyKey,
				receiptClaimToken, receiptClaimFresh,
			)
			if releaseErr != nil {
				writeError(w, http.StatusInternalServerError, releaseErr.Error())
				return
			}
			if !definitelyNotSent {
				writeCodedError(
					w,
					http.StatusConflict,
					"delivery_outcome_unknown",
					"a prior idempotent poll send attempt may already have reached WhatsApp",
				)
				return
			}
		}
		writeSendError(w, err)
		return
	}
	normalized, stored := s.storeOutboundMessage(chat, response.ID, message)
	if !stored {
		writeError(w, http.StatusInternalServerError, "sent poll could not be normalized for durable readback")
		return
	}
	outbound := s.outboundSendResponse(chat, response)
	normalized.ID = outbound.MessageID
	normalized.ChatID = outbound.RemoteChatID
	if !response.Sender.IsEmpty() {
		normalized.AuthorWID = response.Sender.ToNonAD().String()
	}
	if err := s.registerPollCreation(r.Context(), normalized, nil, message); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if registry != nil {
		if response.Timestamp.IsZero() {
			writeError(w, http.StatusInternalServerError, "WhatsApp accepted the poll without an authoritative acceptance timestamp")
			return
		}
		if promoteErr := registry.PromotePendingOutboundCreation(
			r.Context(), accountID, outbound.MessageID, response.Timestamp,
		); promoteErr != nil {
			writeError(w, http.StatusInternalServerError, promoteErr.Error())
			return
		}
		receipt, receiptErr := registry.AcceptOutboundPollSend(
			r.Context(), accountID, chat.String(), idempotencyKey, receiptClaimToken,
			outbound.MessageID, outbound.RemoteChatID, response.Timestamp,
		)
		if receiptErr != nil {
			writeError(w, http.StatusInternalServerError, receiptErr.Error())
			return
		}
		writeJSON(w, http.StatusOK, outboundSendResponseFromReceipt(receipt))
		return
	}
	writeJSON(w, http.StatusOK, outbound)
}

var (
	errHeldPollPriorOutcomeUnknown   = errors.New("prior held poll send outcome is unknown")
	errHeldPollSendConstraintExpired = errors.New("held poll send constraint expired")
)

func (s *Server) sendPollWithHistoryOwnerGuard(
	ctx context.Context,
	registry pollRegistry,
	accountID string,
	chat types.JID,
	idempotencyKey string,
	historyHoldOwner string,
	claimToken string,
	claimFresh bool,
	notAfter *time.Time,
	client *whatsmeow.Client,
	message *waE2E.Message,
	extra whatsmeow.SendRequestExtra,
) (rpc.OutboundSendResponse, error) {
	var outbound rpc.OutboundSendResponse
	err := registry.WithOutboundPollSendHistoryOwner(
		ctx,
		accountID,
		chat.String(),
		idempotencyKey,
		historyHoldOwner,
		claimToken,
		func() error {
			if err := registerPendingOutboundPollCreation(
				ctx, registry, accountID, chat.String(), string(extra.ID), message,
			); err != nil {
				return err
			}
			creation, found, err := registry.ResolveCreation(ctx, accountID, string(extra.ID))
			if err != nil {
				return err
			}
			if found && creation.OutboundState == outboundPollCreationAccepted {
				receipt, err := registry.AcceptOutboundPollSend(
					ctx, accountID, chat.String(), idempotencyKey, claimToken,
					creation.CanonicalMessageID, creation.ChatID, creation.CreatedAt,
				)
				if err != nil {
					return err
				}
				outbound = outboundSendResponseFromReceipt(receipt)
				return nil
			}
			if notAfter != nil && !time.Now().UTC().Before(*notAfter) {
				definitelyNotSent, err := releaseExpiredOutboundPollSendClaim(
					ctx, registry, accountID, chat.String(), idempotencyKey, claimToken, claimFresh,
				)
				if err != nil {
					return err
				}
				if !definitelyNotSent {
					return errHeldPollPriorOutcomeUnknown
				}
				return errHeldPollSendConstraintExpired
			}
			response, err := client.SendMessage(ctx, chat, message, extra)
			if err != nil {
				if _, _, refused := groupSendRefusal(err); refused {
					definitelyNotSent, releaseErr := releaseExpiredOutboundPollSendClaim(
						ctx, registry, accountID, chat.String(), idempotencyKey, claimToken, claimFresh,
					)
					if releaseErr != nil {
						return releaseErr
					}
					if !definitelyNotSent {
						return errHeldPollPriorOutcomeUnknown
					}
				}
				return err
			}
			normalized, stored := s.storeOutboundMessage(chat, response.ID, message)
			if !stored {
				return errors.New("sent poll could not be normalized for durable readback")
			}
			outbound = s.outboundSendResponse(chat, response)
			normalized.ID = outbound.MessageID
			normalized.ChatID = outbound.RemoteChatID
			if !response.Sender.IsEmpty() {
				normalized.AuthorWID = response.Sender.ToNonAD().String()
			}
			if err := s.registerPollCreation(ctx, normalized, nil, message); err != nil {
				return err
			}
			if response.Timestamp.IsZero() {
				return errors.New("WhatsApp accepted the poll without an authoritative acceptance timestamp")
			}
			if err := registry.PromotePendingOutboundCreation(
				ctx, accountID, outbound.MessageID, response.Timestamp,
			); err != nil {
				return err
			}
			receipt, err := registry.AcceptOutboundPollSend(
				ctx, accountID, chat.String(), idempotencyKey, claimToken,
				outbound.MessageID, outbound.RemoteChatID, response.Timestamp,
			)
			if err != nil {
				return err
			}
			outbound = outboundSendResponseFromReceipt(receipt)
			return nil
		},
	)
	return outbound, err
}

func releaseExpiredOutboundPollSendClaim(
	ctx context.Context,
	registry pollRegistry,
	accountID string,
	chatID string,
	idempotencyKey string,
	claimToken string,
	newlyInserted bool,
) (bool, error) {
	if !newlyInserted {
		return false, nil
	}
	if err := registry.ReleaseOutboundPollSendClaim(
		ctx, accountID, chatID, idempotencyKey, claimToken,
	); err != nil {
		return false, err
	}
	return true, nil
}

func (s *Server) handlePollSendReceipt(w http.ResponseWriter, r *http.Request) {
	chat, err := parseJID(r.URL.Query().Get("chatId"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	idempotencyKey, err := normalizedIdempotencyKey(r.URL.Query().Get("idempotencyKey"))
	if err != nil || idempotencyKey == "" {
		if err == nil {
			err = errors.New("idempotencyKey is required")
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	registry, accountID, err := s.pollRegistryAndAccount()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	receipt, found, err := registry.ReadOutboundPollSend(r.Context(), accountID, chat.String(), idempotencyKey)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if !found {
		writeJSON(w, http.StatusOK, rpc.OutboundSendReceiptResponse{Status: "absent", ProviderID: providerID})
		return
	}
	if receipt.ReleasedAt != nil {
		writeJSON(w, http.StatusOK, rpc.OutboundSendReceiptResponse{Status: "absent", ProviderID: providerID})
		return
	}
	if receipt.Status == "pending" && receipt.ClaimToken != "" && receipt.ProviderMessageID != "" {
		creation, creationFound, resolveErr := registry.ResolveCreation(
			r.Context(), accountID, receipt.ProviderMessageID,
		)
		if resolveErr != nil {
			writeError(w, http.StatusInternalServerError, resolveErr.Error())
			return
		}
		if creationFound && creation.ChatID == chat.String() && !creation.CreatedAt.IsZero() &&
			creation.OutboundState == outboundPollCreationAccepted {
			healed, acceptErr := registry.AcceptOutboundPollSend(
				r.Context(), accountID, chat.String(), idempotencyKey, receipt.ClaimToken,
				creation.CanonicalMessageID, creation.ChatID, creation.CreatedAt,
			)
			if acceptErr == nil {
				receipt = healed
			} else {
				// A concurrent send/receipt reconciliation may have accepted the same
				// deterministic stanza after our first read. Re-read before reporting
				// an unresolved outcome.
				latest, latestFound, latestErr := registry.ReadOutboundPollSend(
					r.Context(), accountID, chat.String(), idempotencyKey,
				)
				if latestErr != nil {
					writeError(w, http.StatusInternalServerError, latestErr.Error())
					return
				}
				if latestFound {
					receipt = latest
				}
			}
		}
	}
	if receipt.Status != "accepted" {
		writeJSON(w, http.StatusOK, rpc.OutboundSendReceiptResponse{Status: "unknown", ProviderID: providerID})
		return
	}
	response := outboundSendResponseFromReceipt(receipt)
	writeJSON(w, http.StatusOK, rpc.OutboundSendReceiptResponse{
		Status:       "found",
		ProviderID:   providerID,
		MessageID:    response.MessageID,
		RemoteChatID: response.RemoteChatID,
		AcceptedAt:   response.AcceptedAt,
	})
}

func (s *Server) handleReleasePollSendReceipt(w http.ResponseWriter, r *http.Request) {
	chat, err := parseJID(r.URL.Query().Get("chatId"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	idempotencyKey, err := normalizedIdempotencyKey(r.URL.Query().Get("idempotencyKey"))
	if err != nil || idempotencyKey == "" {
		if err == nil {
			err = errors.New("idempotencyKey is required")
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	historyHoldOwner, err := normalizedHistoryHoldOwner(r.URL.Query().Get("historyHoldOwner"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	registry, accountID, err := s.pollRegistryAndAccount()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	released, err := registry.ReleaseOutboundPollSendReceipt(
		r.Context(), accountID, chat.String(), idempotencyKey, historyHoldOwner,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, rpc.OutboundSendReceiptReleaseResponse{Released: released})
}

func (s *Server) handleReleasePollSendReceiptsByOwner(w http.ResponseWriter, r *http.Request) {
	historyHoldOwner, err := normalizedHistoryHoldOwner(r.URL.Query().Get("historyHoldOwner"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	registry, accountID, err := s.pollRegistryAndAccount()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	released, err := registry.ReleaseOutboundPollSendReceiptsByOwner(
		r.Context(), accountID, historyHoldOwner,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, rpc.OutboundSendReceiptsReleaseResponse{Released: released})
}

func (s *Server) handleReactivatePollSendHistoryOwner(w http.ResponseWriter, r *http.Request) {
	var request rpc.PollHistoryOwnerRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	historyHoldOwner, err := normalizedHistoryHoldOwner(request.HistoryHoldOwner)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	registry, accountID, err := s.pollRegistryAndAccount()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	reactivated, err := registry.ReactivateOutboundPollSendHistoryOwner(
		r.Context(), accountID, historyHoldOwner,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, rpc.PollHistoryOwnerReactivationResponse{Reactivated: reactivated})
}

func (s *Server) handlePollVotes(w http.ResponseWriter, r *http.Request) {
	messageID := strings.TrimSpace(r.PathValue("messageId"))
	if messageID == "" {
		writeError(w, http.StatusBadRequest, "poll message id is required")
		return
	}
	var asOf *time.Time
	if values, present := r.URL.Query()["asOf"]; present {
		if len(values) != 1 || strings.TrimSpace(values[0]) == "" {
			writeError(w, http.StatusBadRequest, "asOf must be one RFC3339 timestamp")
			return
		}
		parsed, parseErr := time.Parse(time.RFC3339Nano, strings.TrimSpace(values[0]))
		if parseErr != nil {
			writeError(w, http.StatusBadRequest, "asOf must be an RFC3339 timestamp")
			return
		}
		parsed = parsed.UTC()
		asOf = &parsed
	}
	registry, accountID, err := s.pollRegistryAndAccount()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	creation, votes, completeThrough, found, err := registry.ReadVotes(r.Context(), accountID, messageID, asOf)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if !found {
		writeJSON(w, http.StatusOK, rpc.PollVoteReadback{
			PollWaMsgID:     messageID,
			Coverage:        "incomplete",
			Source:          providerID,
			Votes:           []rpc.PollVoteUpdate{},
			CompleteThrough: completeThrough.Format(time.RFC3339Nano),
			Reason:          "poll_not_registered",
		})
		return
	}
	if asOf != nil {
		reason := ""
		switch {
		case asOf.After(completeThrough):
			reason = "as_of_in_future"
		case creation.VoteHistoryStartedAt == nil:
			reason = "poll_vote_history_unavailable"
		case creation.VoteReceiptHistoryStartedAt == nil:
			reason = "poll_vote_receipt_history_unavailable"
		case asOf.Before(*creation.VoteHistoryStartedAt):
			reason = "as_of_predates_poll_vote_history"
		case asOf.Before(*creation.VoteReceiptHistoryStartedAt):
			reason = "as_of_predates_poll_vote_receipt_history"
		}
		if reason != "" {
			writeJSON(w, http.StatusOK, rpc.PollVoteReadback{
				PollWaMsgID:     creation.CanonicalMessageID,
				Coverage:        "incomplete",
				Source:          providerID,
				Votes:           []rpc.PollVoteUpdate{},
				CompleteThrough: completeThrough.Format(time.RFC3339Nano),
				Reason:          reason,
			})
			return
		}
	}
	writeJSON(w, http.StatusOK, rpc.PollVoteReadback{
		PollWaMsgID:     creation.CanonicalMessageID,
		Coverage:        "complete",
		Source:          providerID,
		Votes:           votes,
		CompleteThrough: completeThrough.Format(time.RFC3339Nano),
	})
}

func (s *Server) handleDeleteArchiveShadows(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 256*1024)
	var request rpc.DeleteArchiveShadowsRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if _, _, _, err := archiveShadowDeletionKeys(request.MessageIDs, request.ChatIDs); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	registry, accountID, err := s.pollRegistryAndAccount()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	deleted, err := registry.DeleteArchiveShadows(r.Context(), accountID, request.MessageIDs, request.ChatIDs)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, rpc.ArchiveShadowMutationResponse{
		Deleted:           deleted.Deleted(),
		PollCreations:     deleted.PollCreations,
		ObjectStateEvents: deleted.ObjectStateEvents,
	})
}

func (s *Server) handlePruneArchiveShadows(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 16*1024)
	var request rpc.PruneArchiveShadowsRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	before, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(request.Before))
	if err != nil {
		writeError(w, http.StatusBadRequest, "archive shadow prune before must be an RFC3339 timestamp")
		return
	}
	if before.After(time.Now().UTC().Add(time.Minute)) {
		writeError(w, http.StatusBadRequest, "archive shadow prune before cannot be in the future")
		return
	}
	limit := request.Limit
	if limit == 0 {
		limit = maxArchiveShadowMutationBatch
	}
	if limit < 1 || limit > maxArchiveShadowMutationBatch {
		writeError(w, http.StatusBadRequest, fmt.Sprintf(
			"archive shadow prune limit must be between 1 and %d",
			maxArchiveShadowMutationBatch,
		))
		return
	}
	registry, accountID, err := s.pollRegistryAndAccount()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	deleted, err := registry.PruneArchiveShadows(r.Context(), accountID, before, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, rpc.ArchiveShadowMutationResponse{
		Deleted:           deleted.Deleted(),
		PollCreations:     deleted.PollCreations,
		ObjectStateEvents: deleted.ObjectStateEvents,
	})
}

func (s *Server) handleSendMedia(w http.ResponseWriter, r *http.Request) {
	s.handleSendMediaRequest(w, r, false)
}

func (s *Server) handleSendDocument(w http.ResponseWriter, r *http.Request) {
	s.handleSendMediaRequest(w, r, true)
}

func (s *Server) handleDeleteMessage(w http.ResponseWriter, r *http.Request) {
	var request rpc.DeleteMessageRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	messageID, err := parseSerializedMessageID(request.MessageID)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	sender := types.EmptyJID
	if !messageID.fromMe {
		if messageID.sender.IsEmpty() {
			if messageID.chat.Server == types.GroupServer {
				writeError(w, http.StatusBadRequest, "serialized group message id must include the sender participant")
				return
			}
			sender = messageID.chat
		} else {
			sender = messageID.sender
		}
	}
	message := client.BuildRevoke(messageID.chat, sender, types.MessageID(messageID.stanzaID))
	receipt, err := s.mutateTextSend(r.Context(), client, messageID.chat, message, whatsmeow.SendRequestExtra{})
	if err != nil {
		writeSendError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "status": "submitted", "notice": s.acceptedChatNotice(messageID, receipt, message)})
}

func (s *Server) handleMarkMessageRead(w http.ResponseWriter, r *http.Request) {
	var request rpc.MarkMessageReadRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	target, err := parseSerializedMessageID(request.MessageID)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if target.fromMe {
		writeError(w, http.StatusBadRequest, "cannot mark an outgoing message as read")
		return
	}
	sender := types.EmptyJID
	if target.chat.Server == types.GroupServer {
		if target.sender.IsEmpty() {
			writeError(w, http.StatusBadRequest, "serialized group message id must include the sender participant")
			return
		}
		sender = target.sender.ToNonAD()
	}
	readAt, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(request.ReadAt))
	if err != nil {
		writeError(w, http.StatusBadRequest, "readAt must be an RFC3339 timestamp")
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	if err := s.mutateMarkRead(
		r.Context(),
		client,
		[]types.MessageID{types.MessageID(target.stanzaID)},
		readAt,
		target.chat,
		sender,
	); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) mutateMarkRead(
	ctx context.Context,
	client *whatsmeow.Client,
	ids []types.MessageID,
	readAt time.Time,
	chat types.JID,
	sender types.JID,
) error {
	if s.markReadMutation != nil {
		return s.markReadMutation(ctx, client, ids, readAt, chat, sender)
	}
	return client.MarkRead(ctx, ids, readAt, chat, sender)
}

func (s *Server) handlePinMessage(w http.ResponseWriter, r *http.Request) {
	var request rpc.PinMessageRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	target, journalAuthoritative, err := s.canonicalGroupMessageActionTarget(request.MessageID)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if _, err = pinInChatDuration(waE2E.PinInChatMessage_PIN_FOR_ALL, request.DurationSeconds); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	target, err = resolveGroupMessageActionTarget(r.Context(), client, target, journalAuthoritative)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	message, err := buildPinInChatMessage(
		client.BuildMessageKey(target.chat, target.sender, types.MessageID(target.stanzaID)),
		waE2E.PinInChatMessage_PIN_FOR_ALL,
		request.DurationSeconds,
		time.Now(),
	)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	receipt, err := client.SendMessage(r.Context(), target.chat, message)
	if err != nil {
		writeSendError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "notice": s.acceptedChatNotice(target, receipt, message)})
}

func (s *Server) handleUnpinMessage(w http.ResponseWriter, r *http.Request) {
	var request rpc.DeleteMessageRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	target, journalAuthoritative, err := s.canonicalGroupMessageActionTarget(request.MessageID)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	target, err = resolveGroupMessageActionTarget(r.Context(), client, target, journalAuthoritative)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	message, err := buildPinInChatMessage(
		client.BuildMessageKey(target.chat, target.sender, types.MessageID(target.stanzaID)),
		waE2E.PinInChatMessage_UNPIN_FOR_ALL,
		0,
		time.Now(),
	)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	receipt, err := client.SendMessage(r.Context(), target.chat, message)
	if err != nil {
		writeSendError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "notice": s.acceptedChatNotice(target, receipt, message)})
}

func (s *Server) handleDownloadMedia(w http.ResponseWriter, r *http.Request) {
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	entry, ok, err := s.journalMessageByID(r.PathValue("messageId"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if !ok || entry.raw == nil || !entry.message.HasMedia {
		writeJSON(w, http.StatusOK, rpc.DownloadedMediaResponse{Found: false})
		return
	}
	if response, handled, err := presentedArchiveMedia(r.Context(), client, entry.raw); handled {
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, response)
		return
	}
	var data []byte
	if downloadable := downloadableMessage(entry.raw); downloadable != nil {
		data, err = client.Download(r.Context(), downloadable)
	} else {
		data, err = client.DownloadAny(r.Context(), entry.raw)
	}
	if err != nil {
		if errors.Is(err, whatsmeow.ErrNothingDownloadableFound) {
			writeJSON(w, http.StatusOK, rpc.DownloadedMediaResponse{Found: false})
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	mimeType := entry.message.MediaMimeType
	filename := ""
	if entry.message.Media != nil {
		if mimeType == "" {
			mimeType = entry.message.Media.MimeType
		}
		filename = entry.message.Media.Filename
	}
	writeJSON(w, http.StatusOK, rpc.DownloadedMediaResponse{
		Found:      true,
		Filename:   filename,
		MimeType:   mimeType,
		DataBase64: base64.StdEncoding.EncodeToString(data),
	})
}

func (s *Server) handleDownloadMediaFile(w http.ResponseWriter, r *http.Request) {
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	entry, ok, err := s.journalMessageByID(r.PathValue("messageId"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	downloadable := downloadableMessage(entry.raw)
	if !ok || entry.raw == nil || !entry.message.HasMedia || downloadable == nil {
		writeCodedError(w, http.StatusNotFound, "media_not_found", "Media is no longer available to download.")
		return
	}
	temp, err := os.CreateTemp("", "wabp-whatsmeow-media-*")
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	tempName := temp.Name()
	defer func() {
		_ = temp.Close()
		_ = os.Remove(tempName)
	}()
	if err = client.DownloadToFile(r.Context(), downloadable, temp); err != nil {
		if errors.Is(err, whatsmeow.ErrNothingDownloadableFound) {
			writeCodedError(w, http.StatusNotFound, "media_not_found", "Media is no longer available to download.")
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	info, err := temp.Stat()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if _, err = temp.Seek(0, io.SeekStart); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	mimeType := entry.message.MediaMimeType
	filename := ""
	if entry.message.Media != nil {
		if mimeType == "" {
			mimeType = entry.message.Media.MimeType
		}
		filename = entry.message.Media.Filename
	}
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}
	w.Header().Set("Content-Type", mimeType)
	w.Header().Set("Content-Length", strconv.FormatInt(info.Size(), 10))
	if filename != "" {
		w.Header().Set("X-WABP-Filename-Base64", base64.StdEncoding.EncodeToString([]byte(filename)))
	}
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, temp)
}

func (s *Server) handleProfilePicture(w http.ResponseWriter, r *http.Request) {
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	jid, err := parseJID(r.PathValue("jid"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	data, mimeType, absent, status, err := readProfilePreview(r.Context(), client, jid)
	if err != nil {
		writeError(w, status, err.Error())
		return
	}
	if len(data) == 0 {
		writeJSON(w, http.StatusOK, rpc.DownloadedMediaResponse{Found: false, ProfilePictureAbsent: absent})
		return
	}
	writeJSON(w, http.StatusOK, rpc.DownloadedMediaResponse{
		Found:      true,
		MimeType:   mimeType,
		DataBase64: base64.StdEncoding.EncodeToString(data),
	})
}

func (s *Server) handleChatMessages(w http.ResponseWriter, r *http.Request) {
	chatID := r.PathValue("jid")
	limit := positiveIntQuery(r, "limit", 50)
	fromMeFilter, hasFromMeFilter := boolQuery(r, "fromMe")
	messages, err := s.chatMessages(chatID, limit, fromMeFilter, hasFromMeFilter)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, rpc.ChatMessagesResponse{Messages: messages})
}

func (s *Server) handleChatHistoryForArchive(w http.ResponseWriter, r *http.Request) {
	chatID := r.PathValue("jid")
	limit := positiveIntQuery(r, "limit", 50)
	fromMeFilter, hasFromMeFilter := boolQuery(r, "fromMe")
	messages, err := s.chatMessages(chatID, limit, fromMeFilter, hasFromMeFilter)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	registry, accountID, err := s.pollRegistryAndAccount()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	pollVotes, objectStateUpdates, err := registry.ReadObjectStateEvents(
		r.Context(),
		accountID,
		chatID,
		maxObjectStateEventReadback,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, rpc.ChatMessagesResponse{
		Messages:           messages,
		PollVotes:          pollVotes,
		ObjectStateUpdates: objectStateUpdates,
	})
}

func (s *Server) handlePendingObjectStateUpdates(w http.ResponseWriter, r *http.Request) {
	limit := positiveIntQuery(r, "limit", maxArchiveShadowMutationBatch)
	if limit > maxObjectStateEventReadback {
		writeError(w, http.StatusBadRequest, fmt.Sprintf("object state readback limit must not exceed %d", maxObjectStateEventReadback))
		return
	}
	registry, accountID, err := s.pollRegistryAndAccount()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	pollVotes, objectStateUpdates, err := registry.ReadObjectStateEvents(r.Context(), accountID, "", limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, rpc.ObjectStateEventsResponse{
		PollVotes:          pollVotes,
		ObjectStateUpdates: objectStateUpdates,
	})
}

func (s *Server) handleAcknowledgeObjectStateUpdates(w http.ResponseWriter, r *http.Request) {
	var request rpc.AcknowledgeObjectStateEventsRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if len(request.SourceWaMsgIDs) > maxArchiveShadowMutationBatch {
		writeError(w, http.StatusBadRequest, fmt.Sprintf(
			"object state acknowledgement is limited to %d messages",
			maxArchiveShadowMutationBatch,
		))
		return
	}
	registry, accountID, err := s.pollRegistryAndAccount()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	deleted, err := registry.AcknowledgeObjectStateEvents(r.Context(), accountID, request.SourceWaMsgIDs)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, rpc.ObjectStateEventMutationResponse{Deleted: deleted})
}

func (s *Server) handleSyncChatHistory(w http.ResponseWriter, r *http.Request) {
	var request rpc.SyncChatHistoryRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	lastKnown, ok, err := s.historyRequestAnchor(request)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if !ok {
		writeJSON(w, http.StatusOK, rpc.SyncChatHistoryResponse{Requested: false, Started: false})
		return
	}
	count := request.Count
	if count <= 0 {
		count = 50
	}
	_, err = client.SendPeerMessage(r.Context(), client.BuildHistorySyncRequest(&lastKnown, count))
	if err != nil {
		writeJSON(w, http.StatusOK, rpc.SyncChatHistoryResponse{Requested: true, Started: false, Error: err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, rpc.SyncChatHistoryResponse{Requested: true, Started: true})
}

func (s *Server) handleKnownGroups(w http.ResponseWriter, r *http.Request) {
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	groups, err := client.GetJoinedGroups(r.Context())
	if err != nil {
		writeProviderError(w, err)
		return
	}
	response := make([]rpc.KnownGroup, 0, len(groups))
	for _, group := range groups {
		response = append(response, rpc.KnownGroup{
			ChatID:      group.JID.String(),
			DisplayName: group.Name,
		})
	}
	writeJSON(w, http.StatusOK, response)
}

func (s *Server) handleCommunityLinkedGroups(w http.ResponseWriter, r *http.Request) {
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	community, err := parseJID(r.PathValue("jid"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	groups, err := client.GetSubGroups(r.Context(), community)
	if err != nil {
		writeProviderError(w, err)
		return
	}
	response := make([]rpc.CommunityLinkedGroup, 0, len(groups))
	for _, group := range groups {
		response = append(response, rpc.CommunityLinkedGroup{
			ChatID:              group.JID.String(),
			DisplayName:         group.Name,
			IsDefaultSubgroup:   group.IsDefaultSubGroup,
			IsGeneralSubgroup:   group.IsGeneralChat,
			ParticipantCount:    group.ParticipantCount,
			IsCommunityAnnounce: group.IsDefaultSubGroup && !group.IsGeneralChat,
			IsHidden:            subgroupVisibility(group.HiddenSubgroup, true),
		})
	}
	writeJSON(w, http.StatusOK, response)
}

func (s *Server) handleKnownContacts(w http.ResponseWriter, r *http.Request) {
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	contacts, err := client.Store.Contacts.GetAllContacts(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	response := make([]rpc.KnownContact, 0, len(contacts))
	for jid, contact := range contacts {
		if !isAddressBookContact(contact) {
			continue
		}
		response = append(response, rpc.KnownContact{
			WID:         jid.String(),
			DisplayName: contactDisplayName(contact),
			FirstName:   strings.TrimSpace(contact.FirstName),
		})
	}
	writeJSON(w, http.StatusOK, response)
}

const userProfileNamesRequestLimit = 512

func (s *Server) handleUserProfileNames(w http.ResponseWriter, r *http.Request) {
	var request rpc.UserProfileNamesRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if len(request.WIDs) == 0 || len(request.WIDs) > userProfileNamesRequestLimit {
		writeError(w, http.StatusBadRequest, "wids must contain between 1 and 512 entries")
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	requested := make([]types.JID, 0, len(request.WIDs))
	seen := make(map[types.JID]struct{}, len(request.WIDs))
	for _, rawWID := range request.WIDs {
		jid, parseErr := parseJID(rawWID)
		if parseErr != nil || !isSaveableContactJID(jid) {
			writeError(w, http.StatusBadRequest, "wids must contain only user contact jids")
			return
		}
		jid = jid.ToNonAD()
		if _, exists := seen[jid]; exists {
			continue
		}
		seen[jid] = struct{}{}
		requested = append(requested, jid)
	}
	// Push names are learned from messages/history, not GetUserInfo. Only look
	// up missing usernames, with negative caching shared by backfill and hooks.
	s.profileLookupMu.Lock()
	missing := s.profileLookupCandidates(time.Now(), requested, func(jid types.JID) bool {
		pushName, username := contactProfileNames(r.Context(), client, jid)
		return pushName != "" || username != ""
	})
	for start := 0; start < len(missing); start += 100 {
		end := min(start+100, len(missing))
		lookupJIDs := make([]types.JID, 0, end-start)
		for _, jid := range missing[start:end] {
			if pn := pnLookupJID(jid); !pn.IsEmpty() {
				lookupJIDs = append(lookupJIDs, pn)
			} else {
				lookupJIDs = append(lookupJIDs, jid)
			}
		}
		if _, lookupErr := client.GetUserInfo(r.Context(), lookupJIDs); lookupErr != nil {
			client.Log.Warnf("Unable to refresh WhatsApp usernames for contact profile lookup: %v", lookupErr)
			if strings.Contains(lookupErr.Error(), "429") || strings.Contains(lookupErr.Error(), "rate-overlimit") {
				s.profileRateLimitUntil = time.Now().Add(15 * time.Minute)
				break
			}
		}
	}
	s.profileLookupMu.Unlock()
	response := make([]rpc.UserProfileNamesResponse, 0, len(requested))
	for _, jid := range requested {
		pushName, username := contactProfileNames(r.Context(), client, jid)
		response = append(response, rpc.UserProfileNamesResponse{
			WID:      platformUserWid(jid),
			PushName: pushName,
			Username: username,
		})
	}
	writeJSON(w, http.StatusOK, response)
}

func (s *Server) handleContactAliases(w http.ResponseWriter, r *http.Request) {
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	wid, err := parseJID(r.URL.Query().Get("wid"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	aliases := jidAliasStrings(wid)
	pnLookup := pnLookupJID(wid)
	if !pnLookup.IsEmpty() {
		if lid, err := client.Store.LIDs.GetLIDForPN(r.Context(), pnLookup); err == nil && !lid.IsEmpty() {
			aliases = appendUniqueStrings(aliases, jidAliasStrings(lid)...)
		}
	} else if wid.Server == types.HiddenUserServer {
		if pn, err := client.Store.LIDs.GetPNForLID(r.Context(), wid); err == nil && !pn.IsEmpty() {
			aliases = appendUniqueStrings(aliases, jidAliasStrings(pn)...)
		}
	}
	writeJSON(w, http.StatusOK, aliases)
}

func (s *Server) handleIsKnownContact(w http.ResponseWriter, r *http.Request) {
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	wid, err := parseJID(r.URL.Query().Get("wid"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	known, err := isKnownAddressBookContact(r.Context(), client, wid)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"known": known})
}

func (s *Server) handleSaveContact(w http.ResponseWriter, r *http.Request) {
	var request rpc.SaveContactRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	contactName := strings.TrimSpace(request.ContactName)
	if contactName == "" {
		writeError(w, http.StatusBadRequest, "contactName is required")
		return
	}
	requestedJID, err := parseJID(request.WID)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	targetJID, pnJID, lidJID := contactSaveJIDs(r.Context(), client, requestedJID)
	if !isSaveableContactJID(targetJID) {
		writeError(w, http.StatusBadRequest, "wid must be a user contact jid")
		return
	}
	s.contactSaveMu.Lock()
	defer s.contactSaveMu.Unlock()
	patch := buildSaveContactPatch(targetJID, contactName, pnJID, lidJID)
	action := patch.Mutations[0].Value.GetContactAction()
	if request.FirstName != nil {
		action.FirstName = proto.String(strings.TrimSpace(*request.FirstName))
	}
	if request.SyncToAddressBook != nil {
		action.SaveOnPrimaryAddressbook = request.SyncToAddressBook
	}
	aliases := appendUniqueJID(appendUniqueJID([]types.JID{targetJID}, pnJID), lidJID)
	err = saveContactWithRecovery(
		func() error {
			return client.SendAppState(r.Context(), patch)
		},
		func() error {
			return client.FetchAppState(r.Context(), appstate.WAPatchCriticalUnblockLow, true, false)
		},
		func() bool {
			for attempt := 0; attempt < 3; attempt++ {
				contact, readErr := client.Store.Contacts.GetContact(r.Context(), targetJID)
				if readErr != nil {
					return false
				}
				syncFlag := s.getContactSyncFlag(client, aliases)
				if contactMatchesSavedFields(contact, contactName, action.GetFirstName(), request.SyncToAddressBook, syncFlag) {
					return true
				}
				// SendAppState records names synchronously and dispatches the signed contact event asynchronously.
				if request.SyncToAddressBook == nil || attempt == 2 || sleepWithContext(r.Context(), 250*time.Millisecond) != nil {
					return false
				}
			}
			return false
		},
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{
		"wid":         targetJID.String(),
		"contactName": contactName,
		"pnJid":       jidString(pnJID),
		"lidJid":      jidString(lidJID),
	})
}

func (s *Server) handleSetAccountDisplayName(w http.ResponseWriter, r *http.Request) {
	var request rpc.AccountDisplayNameRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	displayName := strings.TrimSpace(request.DisplayName)
	if displayName == "" {
		writeError(w, http.StatusBadRequest, "displayName is required")
		return
	}
	if err := client.SendAppState(r.Context(), appstate.BuildSettingPushName(displayName)); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{
		"displayName": displayName,
	})
}

func (s *Server) handleGroupMetadata(w http.ResponseWriter, r *http.Request) {
	info, _, ok := s.groupInfoResponse(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, groupMetadataSnapshot(info))
}

func (s *Server) handleGroupParticipants(w http.ResponseWriter, r *http.Request) {
	info, client, ok := s.groupInfoResponse(w, r)
	if !ok {
		return
	}
	info, err := communityParticipantInfo(r.Context(), client, info)
	if err != nil {
		writeProviderError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, s.groupParticipants(r.Context(), client, info))
}

func (s *Server) handleGroupParticipantSnapshot(w http.ResponseWriter, r *http.Request) {
	info, client, ok := s.groupInfoResponse(w, r)
	if !ok {
		return
	}
	// Announcement-group members can supplement the roster but cannot change the bot's community permissions.
	capabilities := s.groupCapabilities(info)
	info, err := communityParticipantInfo(r.Context(), client, info)
	if err != nil {
		writeProviderError(w, err)
		return
	}
	botWID := strings.TrimSpace(s.currentBotWid())
	if botWID == "" {
		writeError(w, http.StatusServiceUnavailable, "authoritative bot identity is unavailable")
		return
	}
	participants := s.groupParticipants(r.Context(), client, info)
	writeJSON(w, http.StatusOK, rpc.GroupParticipantSnapshot{
		Participants: participants,
		ProviderID:   providerID,
		ObservedAt:   time.Now().UTC().Format(time.RFC3339Nano),
		BotWID:       botWID,
		Metadata:     groupMetadataSnapshot(info),
		Capabilities: capabilities,
	})
}

func (s *Server) groupParticipants(
	ctx context.Context,
	client *whatsmeow.Client,
	info *types.GroupInfo,
) []rpc.GroupParticipant {
	participants := make([]rpc.GroupParticipant, 0, len(info.Participants))
	tags := s.groupMemberTags(info.JID)
	for _, participant := range info.Participants {
		participants = append(participants, rpc.GroupParticipant{
			WID:          participant.JID.String(),
			DisplayName:  groupParticipantDisplayName(ctx, client, participant),
			MemberTag:    tags[participant.JID.ToNonAD()].Tag,
			IsAdmin:      participant.IsAdmin,
			IsSuperAdmin: participant.IsSuperAdmin,
		})
	}
	return participants
}

func (s *Server) handleGroupCapabilities(w http.ResponseWriter, r *http.Request) {
	info, _, ok := s.groupInfoResponse(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, s.groupCapabilities(info))
}

func (s *Server) groupCapabilities(info *types.GroupInfo) rpc.GroupCapabilities {
	botAliases := s.currentBotAliasJIDs()
	var bot *types.GroupParticipant
	for idx := range info.Participants {
		participant := &info.Participants[idx]
		if groupParticipantMatchesAnyBotAlias(participant, botAliases) {
			bot = participant
			break
		}
	}
	botIsAdmin := bot != nil && (bot.IsAdmin || bot.IsSuperAdmin)
	canChangeInfo := botIsAdmin || (bot != nil && !info.IsLocked)
	return rpc.GroupCapabilities{
		BotIsMember:       bot != nil,
		BotIsAdmin:        botIsAdmin,
		BotIsSuperAdmin:   bot != nil && bot.IsSuperAdmin,
		CanSend:           bot != nil && (!info.IsAnnounce || botIsAdmin),
		CanChangeInfo:     canChangeInfo,
		CanAddMembers:     botIsAdmin || (bot != nil && info.MemberAddMode == types.GroupMemberAddModeAllMember),
		CanRemoveMembers:  botIsAdmin,
		CanPromoteDemote:  botIsAdmin,
		CanDeleteMessages: botIsAdmin,
		CanApproveMembers: botIsAdmin,
		CanManageInvite:   botIsAdmin,
		CanSetSubject:     canChangeInfo,
		CanSetDescription: canChangeInfo,
	}
}

func (s *Server) handleCreateGroup(w http.ResponseWriter, r *http.Request) {
	var request rpc.CreateGroupRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if _, _, err := nativeGroupMutationPacingDurations(request.NativeMutationPacing); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	req, err := createGroupRequestFromRPC(request)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	info, err := runNativeGroupMutation(
		r.Context(),
		s.nativeGroupMutations,
		request.NativeMutationPacing,
		func() (*types.GroupInfo, error) {
			return client.CreateGroup(r.Context(), req)
		},
	)
	if err != nil {
		writeProviderError(w, err)
		return
	}
	created := createdGroupFromInfo(
		info,
		request.ParticipantWIDs,
		map[string]bool{},
		map[string]string{},
	)
	if observation := createdGroupParticipantRateLimitObservation(info); observation != nil {
		// The group exists, but the provider rejected a participant row. Do not
		// submit settings or invitation mutations while the throttle is active.
		created.RateLimitObservation = observation
		writeJSON(w, http.StatusOK, created)
		return
	}
	if request.MemberAddMode != nil {
		mode := types.GroupMemberAddModeAllMember
		if *request.MemberAddMode {
			mode = types.GroupMemberAddModeAdmin
		}
		if err := runNativeGroupMutationVoid(
			r.Context(),
			s.nativeGroupMutations,
			request.NativeMutationPacing,
			func() error {
				return client.SetGroupMemberAddMode(r.Context(), info.JID, mode)
			},
		); err != nil {
			if observation := providerRateLimitObservation(err, "rejected"); observation != nil {
				created.RateLimitObservation = observation
				writeJSON(w, http.StatusOK, created)
				return
			}
			writeProviderError(w, err)
			return
		}
	}
	inviteResults := map[string]bool{}
	inviteRateLimits := map[string]string{}
	var inviteRateLimitObservation *rpc.TransportRateLimitObservation
	if request.AutoSendInviteV4 {
		for _, participant := range info.Participants {
			if participant.Error == 0 || participant.AddRequest == nil {
				continue
			}
			err := runNativeGroupMutationVoid(
				r.Context(),
				s.nativeGroupMutations,
				request.NativeMutationPacing,
				func() error {
					return sendGroupParticipantInviteV4(r.Context(), client, info.JID, info.Name, participant, request.Comment)
				},
			)
			if err == nil {
				inviteResults[participant.JID.String()] = true
			} else if isRateOverLimitError(err) {
				// Creation already succeeded. Preserve that essential result and a
				// structured outcome-unknown observation, then stop issuing further
				// invitation sends. Delivery is never replayed automatically.
				inviteRateLimits[participant.JID.String()] = err.Error()
				inviteRateLimitObservation = providerRateLimitObservation(err, "unknown")
				break
			}
		}
	}
	created = createdGroupFromInfo(
		info,
		request.ParticipantWIDs,
		inviteResults,
		inviteRateLimits,
	)
	created.RateLimitObservation = inviteRateLimitObservation
	writeJSON(w, http.StatusOK, created)
}

func (s *Server) handleCreateCommunity(w http.ResponseWriter, r *http.Request) {
	var request rpc.CreateCommunityRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if _, _, err := nativeGroupMutationPacingDurations(request.NativeMutationPacing); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	info, err := runNativeGroupMutation(
		r.Context(),
		s.nativeGroupMutations,
		request.NativeMutationPacing,
		func() (*types.GroupInfo, error) {
			return client.CreateGroup(r.Context(), whatsmeow.ReqCreateGroup{
				Name: request.Title,
				GroupParent: types.GroupParent{
					IsParent: true,
				},
			})
		},
	)
	if err != nil {
		writeProviderError(w, err)
		return
	}
	if strings.TrimSpace(request.Description) != "" {
		if err := runNativeGroupMutationVoid(
			r.Context(),
			s.nativeGroupMutations,
			request.NativeMutationPacing,
			func() error {
				return client.SetGroupTopicWithKnownPreviousID(r.Context(), info.JID, previousGroupTopicID(info.TopicID, info.Topic), "", request.Description)
			},
		); err != nil {
			if observation := providerRateLimitObservation(err, "rejected"); observation != nil {
				writeJSON(w, http.StatusOK, rpc.CreatedCommunity{
					ChatID:               info.JID.String(),
					Title:                info.Name,
					RateLimitObservation: observation,
				})
				return
			}
			writeProviderError(w, err)
			return
		}
	}
	created := rpc.CreatedCommunity{ChatID: info.JID.String(), Title: info.Name, Description: request.Description}
	if announcement, readErr := communityAnnouncementGroup(r.Context(), client, info.JID); readErr == nil {
		created.AnnouncementGroupChatID = announcement.JID.String()
	} else {
		// Preserve a successful creation if optional discovery is temporarily unavailable.
		client.Log.Warnf("Created community announcements discovery failed: %v", readErr)
	}
	writeJSON(w, http.StatusOK, created)
}

func (s *Server) handleAddParticipant(w http.ResponseWriter, r *http.Request) {
	s.handleParticipantChange(w, r, whatsmeow.ParticipantChangeAdd)
}

func (s *Server) handleClaimRequiredGroupCreatorAdd(w http.ResponseWriter, r *http.Request) {
	request, chat, provider, registry, accountID, ok := s.requiredCreatorAddRequest(w, r, false)
	if !ok {
		return
	}
	claimToken, err := outboundReceiptClaimToken()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	payloadSHA256 := requiredCreatorAddPayloadSHA256(chat.String(), request.CreatorIdentityID)
	receipt, err := registry.ClaimRequiredCreatorAdd(
		r.Context(),
		accountID,
		request.IdempotencyKey,
		request.Mode,
		chat.String(),
		request.CreatorIdentityID,
		provider.String(),
		payloadSHA256,
		claimToken,
	)
	if err != nil {
		writeError(w, http.StatusConflict, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, requiredCreatorClaimResult(receipt, claimToken))
}

func (s *Server) handleAddRequiredGroupCreatorOnce(w http.ResponseWriter, r *http.Request) {
	request, chat, provider, registry, accountID, ok := s.requiredCreatorAddRequest(w, r, true)
	if !ok {
		return
	}
	if _, _, err := nativeGroupMutationPacingDurations(request.NativeMutationPacing); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	payloadSHA256 := requiredCreatorAddPayloadSHA256(chat.String(), request.CreatorIdentityID)
	result, err := executeRequiredCreatorAddClaim(
		r.Context(),
		registry,
		accountID,
		request.IdempotencyKey,
		chat.String(),
		request.CreatorIdentityID,
		provider.String(),
		payloadSHA256,
		request.ClaimToken,
		func() (rpc.RequiredGroupCreatorAddResult, error) {
			return addRequiredGroupCreator(
				r.Context(),
				client,
				chat,
				request.CreatorIdentityID,
				provider,
				s.nativeGroupMutations,
				request.NativeMutationPacing,
			)
		},
	)
	if err != nil {
		if writeRateOverLimitErrorWithOutcome(w, err, "unknown") {
			return
		}
		writeError(w, http.StatusConflict, err.Error())
		return
	}
	if writeRequiredCreatorRateOverLimitResult(w, result) {
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) requiredCreatorAddRequest(
	w http.ResponseWriter,
	r *http.Request,
	requireClaimToken bool,
) (
	rpc.RequiredGroupCreatorAddRequest,
	types.JID,
	types.JID,
	requiredCreatorReceiptRegistry,
	string,
	bool,
) {
	var request rpc.RequiredGroupCreatorAddRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return request, types.EmptyJID, types.EmptyJID, nil, "", false
	}
	request.IdempotencyKey = strings.TrimSpace(request.IdempotencyKey)
	request.ClaimToken = strings.TrimSpace(request.ClaimToken)
	request.CreatorIdentityID = strings.TrimSpace(request.CreatorIdentityID)
	request.ProviderWID = strings.TrimSpace(request.ProviderWID)
	if !requireClaimToken && request.Mode != rpc.RequiredGroupCreatorAddCreateOrRearm &&
		request.Mode != rpc.RequiredGroupCreatorAddRearmExistingOnly {
		writeError(w, http.StatusBadRequest, "mode must be create_or_rearm or rearm_existing_only")
		return request, types.EmptyJID, types.EmptyJID, nil, "", false
	}
	if request.CreatorIdentityID == "" {
		writeError(w, http.StatusBadRequest, "creatorIdentityId is required")
		return request, types.EmptyJID, types.EmptyJID, nil, "", false
	}
	if len(request.CreatorIdentityID) > 512 {
		writeError(w, http.StatusBadRequest, "creatorIdentityId exceeds 512 bytes")
		return request, types.EmptyJID, types.EmptyJID, nil, "", false
	}
	if request.IdempotencyKey == "" {
		writeError(w, http.StatusBadRequest, "idempotencyKey is required")
		return request, types.EmptyJID, types.EmptyJID, nil, "", false
	}
	if len(request.IdempotencyKey) > 512 {
		writeError(w, http.StatusBadRequest, "idempotencyKey exceeds 512 bytes")
		return request, types.EmptyJID, types.EmptyJID, nil, "", false
	}
	if requireClaimToken && request.ClaimToken == "" {
		writeError(w, http.StatusBadRequest, "claimToken is required")
		return request, types.EmptyJID, types.EmptyJID, nil, "", false
	}
	_, chat, ready := s.clientAndChat(w, request.ChatID)
	if !ready {
		return request, types.EmptyJID, types.EmptyJID, nil, "", false
	}
	if request.IdempotencyKey != requiredCreatorAddIdempotencyKey(chat.String(), request.CreatorIdentityID) {
		writeError(w, http.StatusBadRequest, "idempotencyKey does not match chatId and creatorIdentityId")
		return request, types.EmptyJID, types.EmptyJID, nil, "", false
	}
	provider, err := parseRequiredCreatorProviderJID(request.ProviderWID)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return request, types.EmptyJID, types.EmptyJID, nil, "", false
	}
	baseRegistry, accountID, err := s.pollRegistryAndAccount()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return request, types.EmptyJID, types.EmptyJID, nil, "", false
	}
	registry, available := baseRegistry.(requiredCreatorReceiptRegistry)
	if !available {
		writeError(w, http.StatusServiceUnavailable, "durable required creator receipt registry is unavailable")
		return request, types.EmptyJID, types.EmptyJID, nil, "", false
	}
	return request, chat, provider, registry, accountID, true
}

func (s *Server) handleRemoveParticipant(w http.ResponseWriter, r *http.Request) {
	s.handleParticipantChange(w, r, whatsmeow.ParticipantChangeRemove)
}

func (s *Server) handlePromoteParticipant(w http.ResponseWriter, r *http.Request) {
	s.handleParticipantChange(w, r, whatsmeow.ParticipantChangePromote)
}

func (s *Server) handleDemoteParticipant(w http.ResponseWriter, r *http.Request) {
	s.handleParticipantChange(w, r, whatsmeow.ParticipantChangeDemote)
}

func (s *Server) handleApproveMembership(w http.ResponseWriter, r *http.Request) {
	s.handleMembershipChange(w, r, whatsmeow.ParticipantChangeApprove)
}

func (s *Server) handleRejectMembership(w http.ResponseWriter, r *http.Request) {
	s.handleMembershipChange(w, r, whatsmeow.ParticipantChangeReject)
}

func (s *Server) handleSetGroupMessagesAdminsOnly(w http.ResponseWriter, r *http.Request) {
	s.handleGroupBooleanSetting(w, r, func(enabled *bool) rpc.GroupSettingsPatch {
		return rpc.GroupSettingsPatch{MessagesAdminsOnly: enabled}
	})
}

func (s *Server) handleSetGroupInfoAdminsOnly(w http.ResponseWriter, r *http.Request) {
	s.handleGroupBooleanSetting(w, r, func(enabled *bool) rpc.GroupSettingsPatch {
		return rpc.GroupSettingsPatch{InfoAdminsOnly: enabled}
	})
}

func (s *Server) handleSetGroupAddMembersAdminsOnly(w http.ResponseWriter, r *http.Request) {
	s.handleGroupBooleanSetting(w, r, func(enabled *bool) rpc.GroupSettingsPatch {
		return rpc.GroupSettingsPatch{AddMembersAdminsOnly: enabled}
	})
}

func (s *Server) handleSetGroupInviteLinkAdminsOnly(w http.ResponseWriter, r *http.Request) {
	s.handleGroupBooleanSetting(w, r, func(enabled *bool) rpc.GroupSettingsPatch {
		return rpc.GroupSettingsPatch{InviteLinkAdminsOnly: enabled}
	})
}

func (s *Server) handleSetGroupMembershipApprovalMode(w http.ResponseWriter, r *http.Request) {
	s.handleGroupBooleanSetting(w, r, func(enabled *bool) rpc.GroupSettingsPatch {
		return rpc.GroupSettingsPatch{MembershipApproval: enabled}
	})
}

func (s *Server) handleSetGroupDisappearingMessages(w http.ResponseWriter, r *http.Request) {
	var request rpc.ChatDurationRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	settings := rpc.GroupSettingsPatch{DisappearingMessagesSeconds: &request.DurationSeconds}
	if err := validateGroupSettingsPatch(settings); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, chat, ok := s.clientAndChat(w, request.ChatID)
	if !ok {
		return
	}
	_, err := s.reconcileGroupSettings(
		r.Context(),
		client,
		chat,
		settings,
		nil,
	)
	if err != nil {
		writeProviderError(w, err)
		return
	}
	writeGroupSettingsMutationOK(w)
}

func (s *Server) handleReconcileGroupSettings(w http.ResponseWriter, r *http.Request) {
	var request rpc.GroupSettingsReconcileRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := validateGroupSettingsPatch(request.Settings); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if _, _, err := nativeGroupMutationPacingDurations(request.NativeMutationPacing); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, chat, ok := s.clientAndChat(w, request.ChatID)
	if !ok {
		return
	}
	result, err := s.reconcileGroupSettings(
		r.Context(),
		client,
		chat,
		request.Settings,
		request.NativeMutationPacing,
	)
	if err != nil {
		writeProviderError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) handleSetGroupSubject(w http.ResponseWriter, r *http.Request) {
	var request rpc.ChatTextRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, chat, ok := s.clientAndChat(w, request.ChatID)
	if !ok {
		return
	}
	if err := client.SetGroupName(r.Context(), chat, request.Text); err != nil {
		writeProviderError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleSetGroupDescription(w http.ResponseWriter, r *http.Request) {
	var request rpc.GroupDescriptionRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, chat, ok := s.clientAndChat(w, request.ChatID)
	if !ok {
		return
	}
	_, err := s.reconcileGroupSettings(
		r.Context(),
		client,
		chat,
		rpc.GroupSettingsPatch{Description: &request.Text, ExpectedDescriptionSHA256: request.ExpectedDescriptionSHA256},
		nil,
	)
	if err != nil {
		writeProviderError(w, err)
		return
	}
	writeGroupSettingsMutationOK(w)
}

func writeGroupSettingsMutationOK(w http.ResponseWriter) {
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleSetGroupPicture(w http.ResponseWriter, r *http.Request) {
	var request rpc.ChatPictureRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if len(request.DataBase64) > base64.StdEncoding.EncodedLen(maxGroupPictureBytes) {
		writeError(w, http.StatusBadRequest, "group picture exceeds the supported size")
		return
	}
	client, chat, ok := s.groupForPicture(w, r, request.ChatID)
	if !ok {
		return
	}
	original, err := base64.StdEncoding.DecodeString(request.DataBase64)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid picture data")
		return
	}
	data, err := squareGroupJPEG(original, 640)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if _, err := client.SetGroupPhoto(r.Context(), chat, data); err != nil {
		writeProviderError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleDeleteGroupPicture(w http.ResponseWriter, r *http.Request) {
	var request rpc.ChatRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, chat, ok := s.groupForPicture(w, r, request.ChatID)
	if !ok {
		return
	}
	if _, err := client.SetGroupPhoto(r.Context(), chat, nil); err != nil {
		writeProviderError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleGetGroupInviteCode(w http.ResponseWriter, r *http.Request) {
	s.handleInviteCode(w, r, false)
}

func (s *Server) handleRevokeGroupInvite(w http.ResponseWriter, r *http.Request) {
	s.handleInviteCode(w, r, true)
}

func (s *Server) handleLeaveGroup(w http.ResponseWriter, r *http.Request) {
	var request rpc.ChatRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, chat, ok := s.clientAndChat(w, request.ChatID)
	if !ok {
		return
	}
	if err := client.LeaveGroup(r.Context(), chat); err != nil {
		writeProviderError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) Start(ctx context.Context, options ...StartOptions) error {
	s.startMu.Lock()
	defer s.startMu.Unlock()
	startOptions := StartOptions{}
	if len(options) > 0 {
		startOptions = options[0]
	}
	reservation, err := s.reservation(ctx, &startOptions)
	if err != nil {
		return err
	}
	s.mu.Lock()
	if s.started && s.client != nil && s.client.Store.ID != nil {
		phone := digitsOnly(startOptions.AccountPhoneNumber)
		if startOptions.CreateNewDevice || (phone != "" && !whatsmeowJIDMatchesPhone(s.client.Store.ID, phone)) {
			s.mu.Unlock()
			return errors.New("running whatsmeow device belongs to another account; refusing to reuse it")
		}
	}
	if startOptions.ResetAuth {
		client := s.client
		qrCancel := s.qrCancel
		s.qrCancel = nil
		container := s.container
		polls := s.polls
		s.client = nil
		s.container = nil
		s.polls = nil
		s.pollAccountID = ""
		s.started = false
		s.mu.Unlock()
		if qrCancel != nil {
			qrCancel()
		}
		if client != nil {
			client.Disconnect()
		}
		closePollRegistry(polls)
		if container != nil {
			_ = container.Close()
		}
		s.publish(rpc.Event{Type: "disconnected", Reason: "local auth reset"})
	} else {
		if s.started && s.client != nil && s.client.IsConnected() {
			s.mu.Unlock()
			return nil
		}
		if s.started && s.client != nil {
			client := s.client
			s.mu.Unlock()
			if err := s.prepareQRChannel(client); err != nil {
				return err
			}
			if err := client.Connect(); err != nil && !errors.Is(err, whatsmeow.ErrAlreadyConnected) {
				return fmt.Errorf("connect whatsmeow client: %w", err)
			}
			return nil
		}
		if s.config.StoreDSN == "" {
			s.mu.Unlock()
			return errors.New("WABP_WHATSMEOW_STORE_DSN or DATABASE_URL is required")
		}
		s.mu.Unlock()
	}
	if startOptions.ResetAuth && s.config.StoreDSN == "" {
		return errors.New("WABP_WHATSMEOW_STORE_DSN or DATABASE_URL is required")
	}

	storeConfig := normalizeStoreDSN(s.config.StoreDSN)
	if err := prepareStoreSchema(ctx, s.config.StoreDialect, storeConfig); err != nil {
		return err
	}
	container, err := sqlstore.New(ctx, s.config.StoreDialect, storeConfig.DSN, nil)
	if err != nil {
		return fmt.Errorf("open whatsmeow store: %w", err)
	}
	if startOptions.ResetAuth && (s.config.Companion == nil || s.config.Companion.AccountID != "") {
		if reservation != nil {
			if reservation.phone == "" || digitsOnly(startOptions.ResetPhoneNumber) != reservation.phone {
				_ = container.Close()
				return errors.New("fresh auth requires the reserved account number")
			}
			if err := s.holdCompanionPairing(ctx, s.config.Companion.Slot); err != nil {
				_ = container.Close()
				return err
			}
		}
		deleted, err := resetMatchingWhatsmeowDevices(ctx, container, startOptions.ResetPhoneNumber)
		if err != nil {
			_ = container.Close()
			return err
		}
		if deleted > 0 {
			fmt.Fprintf(os.Stderr, "deleted %d whatsmeow device(s) before fresh auth start\n", deleted)
		}
	}
	polls, err := openSQLPollRegistry(ctx, s.config.StoreDialect, storeConfig.DSN)
	if err != nil {
		_ = container.Close()
		return err
	}
	device := container.NewDevice()
	if !startOptions.ResetAuth {
		devices, loadErr := container.GetAllDevices(ctx)
		if loadErr == nil {
			var selected *store.Device
			selected, loadErr = reservation.selectDevice(devices, startOptions)
			if selected != nil {
				device = selected
			}
		}
		err = loadErr
		if err != nil {
			_ = polls.db.Close()
			_ = container.Close()
			return fmt.Errorf("load whatsmeow device: %w", err)
		}
	}
	binding, err := s.prepareCompanion(ctx, reservation, device)
	if err != nil {
		_ = polls.db.Close()
		_ = container.Close()
		return err
	}
	s.versionOnce.Do(func() {
		if s.config.RefreshVersion == nil {
			return
		}
		lookup, cancel := context.WithTimeout(ctx, 8*time.Second)
		defer cancel()
		if err := s.config.RefreshVersion(lookup, s.config.OutboundHTTP); err != nil {
			fmt.Fprintln(os.Stderr, "WhatsApp version lookup unavailable; using bundled handshake version")
		}
	})
	client := whatsmeow.NewClient(device, waLog.Stdout("Whatsmeow", "WARN", false))
	if binding != nil {
		client.PrePairCallback = func(jid types.JID, _, _ string) bool { return s.acceptsCompanionPair(reservation, binding, jid) }
		if err := configureDesktop(client, binding.slot); err != nil {
			_ = polls.db.Close()
			_ = container.Close()
			return err
		}
	}
	if h := s.config.OutboundHTTP; h != nil {
		client.SetPreLoginHTTPClient(h)
		client.SetWebsocketHTTPClient(h)
		client.SetMediaHTTPClient(h)
	}
	// The socket read loop must outlive the HTTP request that links or reconnects the companion.
	client.BackgroundEventCtx = s.connectionContext
	client.EmitAppStateEventsOnFullSync = true
	s.favoriteStickerLoadMu.Lock()
	s.favoriteStickerMu.Lock()
	s.favoriteStickers = make(map[string]favoriteSticker)
	s.favoriteStickersLoaded = false
	s.favoriteStickerMu.Unlock()
	s.favoriteStickerLoadMu.Unlock()
	catalog := &nativeChatList{}
	client.AddEventHandler(func(evt any) {
		if contact, ok := evt.(*events.Contact); ok {
			s.observeContactSyncFlag(client, contact)
		}
		if state, ok := evt.(*events.AppState); ok {
			s.observeQuickReply(client, polls, state)
		}
		catalog.observe(evt)
		s.handleWhatsmeowEvent(evt)
	})
	s.mu.Lock()
	s.container = container
	s.polls = polls
	if device.ID != nil {
		s.pollAccountID = platformUserWid(*device.ID)
	}
	s.client = client
	s.companion = binding
	s.contactSyncFlags = make(map[types.JID]observedContactSyncFlag)
	s.knownChats = catalog
	s.started = true
	s.mu.Unlock()
	connectErr := s.prepareQRChannel(client)
	if connectErr == nil {
		connectErr = client.Connect()
	}
	if connectErr != nil {
		s.mu.Lock()
		qrCancel := s.qrCancel
		s.qrCancel = nil
		s.container = nil
		s.polls = nil
		s.pollAccountID = ""
		s.client = nil
		s.started = false
		s.mu.Unlock()
		if qrCancel != nil {
			qrCancel()
		}
		_ = polls.db.Close()
		_ = container.Close()
		return fmt.Errorf("connect whatsmeow client: %w", connectErr)
	}
	return nil
}

// A shared store contains devices for several bot accounts. A new account must
// get a new device instead of borrowing whichever row happened to be first.
func selectWhatsmeowDevice(devices []*store.Device, phoneNumber string, createNew bool) (*store.Device, error) {
	if createNew {
		return nil, nil
	}
	phone := digitsOnly(phoneNumber)
	var matched *store.Device
	for _, device := range devices {
		if device == nil || device.ID == nil {
			continue
		}
		if phone != "" && !whatsmeowJIDMatchesPhone(device.ID, phone) {
			continue
		}
		if matched != nil {
			return nil, errors.New("multiple saved whatsmeow devices match; an unambiguous account device is required")
		}
		matched = device
	}
	return matched, nil
}

func (s *Server) Stop() {
	s.flushChatReceipts()
	s.flushChatOrganization()
	s.mu.Lock()
	client := s.client
	qrCancel := s.qrCancel
	s.qrCancel = nil
	s.started = false
	s.mu.Unlock()
	if qrCancel != nil {
		qrCancel()
	}
	if client != nil {
		client.Disconnect()
	}
	s.publish(rpc.Event{Type: "disconnected", Reason: "stopped"})
}

// WhatsApp supplies a batch of QR references, not simultaneously valid codes.
// Let whatsmeow rotate and expire them; the HTTP request context is too short
// lived to own a phone-linking session.
func (s *Server) prepareQRChannel(client *whatsmeow.Client) error {
	if client.Store.ID != nil || client.IsConnected() {
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	channel, err := client.GetQRChannel(ctx)
	if err != nil {
		cancel()
		return fmt.Errorf("prepare WhatsApp QR channel: %w", err)
	}
	s.mu.Lock()
	previousCancel := s.qrCancel
	s.qrCancel = cancel
	s.mu.Unlock()
	if previousCancel != nil {
		previousCancel()
	}
	go s.forwardQRChannel(ctx, client, channel)
	return nil
}

func (s *Server) forwardQRChannel(ctx context.Context, client *whatsmeow.Client, channel <-chan whatsmeow.QRChannelItem) {
	for {
		select {
		case <-ctx.Done():
			return
		case item, open := <-channel:
			if !open {
				return
			}
			s.mu.Lock()
			if ctx.Err() != nil || s.client != client || !s.started {
				s.mu.Unlock()
				return
			}
			switch item.Event {
			case whatsmeow.QRChannelEventCode:
				if client.Store.ID != nil {
					s.mu.Unlock()
					return
				}
				s.publish(rpc.Event{Type: "qr", QR: item.Code})
			case whatsmeow.QRChannelTimeout.Event:
				s.publish(rpc.Event{Type: "disconnected", Reason: "WhatsApp QR code expired; start linking again"})
			case whatsmeow.QRChannelEventError:
				s.publish(rpc.Event{Type: "disconnected", Reason: fmt.Sprintf("WhatsApp pairing failed: %v", item.Error)})
			case whatsmeow.QRChannelScannedWithoutMultidevice.Event:
				s.publish(rpc.Event{Type: "disconnected", Reason: "Scan this code from WhatsApp Linked devices"})
			}
			s.mu.Unlock()
		}
	}
}

func closePollRegistry(registry pollRegistry) {
	sqlRegistry, ok := registry.(*sqlPollRegistry)
	if ok && sqlRegistry != nil && sqlRegistry.db != nil {
		_ = sqlRegistry.db.Close()
	}
}

type whatsmeowDeviceLister interface {
	GetAllDevices(context.Context) ([]*store.Device, error)
}

func resetMatchingWhatsmeowDevices(ctx context.Context, container whatsmeowDeviceLister, phoneNumber string) (int, error) {
	normalizedPhone := digitsOnly(phoneNumber)
	if normalizedPhone == "" {
		return 0, errors.New("fresh auth reset requires the selected account number")
	}
	devices, err := container.GetAllDevices(ctx)
	if err != nil {
		return 0, fmt.Errorf("load whatsmeow devices before auth reset: %w", err)
	}
	deleted := 0
	for _, device := range devices {
		if device == nil || !whatsmeowJIDMatchesPhone(device.ID, normalizedPhone) {
			continue
		}
		if err := device.Delete(ctx); err != nil {
			return deleted, fmt.Errorf("delete whatsmeow device for selected account before auth reset: %w", err)
		}
		deleted++
	}
	// WhatsApp removes the saved device after revocation. In that case there is
	// nothing left to reset for this phone; a fresh link must still be possible
	// while other accounts retain their devices in the shared store.
	return deleted, nil
}

func whatsmeowJIDMatchesPhone(jid *types.JID, normalizedPhone string) bool {
	return jid != nil && normalizedPhone != "" && digitsOnly(jid.User) == normalizedPhone
}

func digitsOnly(value string) string {
	var builder strings.Builder
	for _, char := range value {
		if char >= '0' && char <= '9' {
			builder.WriteRune(char)
		}
	}
	return builder.String()
}

func (s *Server) RequestPairingCode(ctx context.Context, phoneNumber string, showNotification bool) (string, error) {
	if err := s.Start(ctx); err != nil {
		return "", err
	}
	s.mu.Lock()
	client := s.client
	s.mu.Unlock()
	if client == nil {
		return "", errors.New("whatsmeow client is not started")
	}
	if err := waitForWhatsmeowClientConnected(ctx, client, pairingCodeConnectTimeout); err != nil {
		return "", err
	}
	if err := waitForPairingCodeConnectSettle(ctx); err != nil {
		return "", err
	}
	kind, label := pairingDesktop()
	code, err := client.PairPhone(ctx, phoneNumber, showNotification, kind, label)
	if !errors.Is(err, whatsmeow.ErrNotConnected) {
		return code, err
	}
	if err := client.Connect(); err != nil && !errors.Is(err, whatsmeow.ErrAlreadyConnected) {
		return "", fmt.Errorf("reconnect whatsmeow client before pairing: %w", err)
	}
	if err := waitForWhatsmeowClientConnected(ctx, client, pairingCodeConnectTimeout); err != nil {
		return "", err
	}
	if err := waitForPairingCodeConnectSettle(ctx); err != nil {
		return "", err
	}
	return client.PairPhone(ctx, phoneNumber, showNotification, kind, label)
}

func waitForWhatsmeowClientConnected(ctx context.Context, client *whatsmeow.Client, timeout time.Duration) error {
	if client.IsConnected() {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return fmt.Errorf("whatsmeow websocket did not connect within %s: %w", timeout, ctx.Err())
		case <-ticker.C:
			if client.IsConnected() {
				return nil
			}
		}
	}
}

func waitForPairingCodeConnectSettle(ctx context.Context) error {
	timer := time.NewTimer(pairingCodeConnectSettleDelay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func (s *Server) Unpair(ctx context.Context) error {
	s.mu.Lock()
	client := s.client
	s.mu.Unlock()
	if client == nil {
		return errors.New("whatsmeow client is not started")
	}
	if err := client.Logout(ctx); err != nil {
		return err
	}
	s.mu.Lock()
	s.started = false
	s.mu.Unlock()
	s.publish(rpc.Event{Type: "unpaired"})
	return nil
}

func (s *Server) health(ctx context.Context) rpc.HealthResponse {
	s.mu.Lock()
	client := s.client
	response := rpc.HealthResponse{
		ProviderID:             providerID,
		Ready:                  s.started && client != nil && client.IsLoggedIn(),
		Connected:              client != nil && client.IsConnected(),
		IngestionHealthy:       s.ingestionHealthy,
		IngestionFailureCount:  s.ingestionFailureCount,
		LastIngestionFailureAt: s.lastIngestionFailureAt,
		LastConnectedAt:        s.lastConnectedAt,
		LastCallbackAt:         s.lastCallbackAt,
	}
	if s.config.Companion != nil {
		response.CompanionSlot = s.config.Companion.Slot
		response.CompanionBinding = s.config.Companion.commitment()
		response.CompanionRouted = s.config.OutboundHTTP != nil
	}
	if client != nil && client.Store != nil {
		if client.Store.ID != nil {
			response.UserJID = platformUserWid(*client.Store.ID)
		}
		if !client.Store.LID.IsEmpty() {
			response.LID = client.Store.LID.String()
		}
		response.BusinessAccount = isBusinessAccount(client)
	}
	s.mu.Unlock()
	response.DisplayName = currentClientDisplayName(ctx, client)
	return response
}

func (s *Server) observeWhatsAppMessage(event *events.Message) {
	s.observeMessage(event, messageObservationLive)
}

func (s *Server) observeMessage(event *events.Message, origin messageObservationOrigin) {
	if s.sensitiveObservationExcluded(event) {
		return
	}
	// A copy the primary device resent for a forward or a carousel card is not a new message.
	if s.takePrimaryFetch(event) {
		return
	}
	event, err := s.withDecryptedReaction(event)
	if err != nil {
		fmt.Fprintln(os.Stderr, "Unable to decrypt incoming reaction")
		return
	}
	s.observeConversationPreferenceMessage(event)
	s.observeGroupMemberTag(event)
	stateUpdate, isObjectStateUpdate, err := s.normalizeObjectStateUpdate(event)
	if err != nil {
		fmt.Fprintf(os.Stderr, "process incoming object state update: %v\n", err)
		return
	}
	if isObjectStateUpdate {
		if err := s.storeDurableObjectStateUpdate(stateUpdate); err != nil {
			fmt.Fprintf(os.Stderr, "persist incoming object state update before emission: %v\n", err)
			return
		}
	}
	ingested := s.ingestMessageObservation(event, origin)
	if ingested.action != messageIngestEmit {
		return
	}
	if isObjectStateUpdate {
		if !s.publish(rpc.Event{
			Type:              "object_state_update",
			RawType:           stateUpdate.Payload.Kind,
			ChatID:            stateUpdate.ChatID,
			MessageID:         stateUpdate.SourceWaMsgID,
			ObjectStateUpdate: stateUpdate,
		}) {
			s.releaseMessageEmission(ingested)
			return
		}
		s.acknowledgeMessageEmission(ingested)
		return
	}
	normalized := ingested.message
	if err := s.registerPollCreation(context.Background(), normalized, event, event.Message); err != nil {
		fmt.Fprintf(os.Stderr, "persist incoming poll creation: %v\n", err)
		s.releaseMessageEmission(ingested)
		return
	}
	vote, isPollVote, err := s.normalizePollVote(event)
	if err != nil {
		fmt.Fprintf(os.Stderr, "process incoming poll vote: %v\n", err)
		s.releaseMessageEmission(ingested)
		return
	}
	if isPollVote {
		if err := s.storeDurablePollVote(vote); err != nil {
			fmt.Fprintf(os.Stderr, "persist incoming poll vote event before emission: %v\n", err)
			s.releaseMessageEmission(ingested)
			return
		}
		if !s.publish(rpc.Event{
			Type:      "poll_vote",
			RawType:   "poll_vote",
			ChatID:    vote.PollChatID,
			MessageID: vote.PollWaMsgID,
			PollVote:  vote,
		}) {
			s.releaseMessageEmission(ingested)
			return
		}
		s.acknowledgeMessageEmission(ingested)
		return
	}
	messageEvent := rpc.Event{
		Type:              "message",
		RawType:           "message",
		ChatID:            normalized.ChatID,
		MessageID:         normalized.ID,
		SourceEventID:     ingested.sourceEventID,
		MessageKind:       ingested.messageKind,
		NormalizedMessage: &normalized,
	}
	if origin == messageObservationLive && !normalized.FromPrimaryPhone && normalized.FromMe {
		lids, _ := s.chatStateIdentity()
		if state := primaryPhonePrivateChatState(event, ingested, lids, s.currentBotAliasJIDs); state != nil {
			messageEvent.ChatStates = []rpc.ChatState{*state}
		}
	}
	if !isSensitiveInboundMessage(normalized) {
		messageEvent.DeliveryID = ingested.sourceEventID + ":" + ingested.revision
		if err := s.persistInbound(messageEvent); err != nil {
			fmt.Fprintf(os.Stderr, "persist incoming message before emission: %v\n", err)
			s.recordIngestionFailure(messageEvent, err)
			// The durable claim path cannot consume a message that was not stored.
			// Keep its source identity while routing it through live ingress.
			messageEvent.FallbackDeliveryID = messageEvent.DeliveryID
			messageEvent.DeliveryID = ""
		} else {
			s.markIngestionHealthy()
		}
	}
	if !s.publish(messageEvent) {
		s.releaseMessageEmission(ingested)
		return
	}
	s.acknowledgeMessageEmission(ingested)
}

func (s *Server) handleWhatsmeowEvent(evt any) {
	s.mu.Lock()
	s.lastCallbackAt = time.Now().UTC().Format(time.RFC3339Nano)
	if _, connected := evt.(*events.Connected); connected {
		s.lastConnectedAt = s.lastCallbackAt
	}
	s.mu.Unlock()
	switch event := evt.(type) {
	case *events.QR:
		// The timed QR channel owns this batch. Never publish future codes.
		return
	case *events.PairSuccess:
		s.mu.Lock()
		binding := s.companion
		s.mu.Unlock()
		if err := s.confirmCompanion(s.connectionContext, binding, event.ID.String()); err != nil {
			fmt.Fprintln(os.Stderr, "Companion confirmation pending; the saved device will reconcile it on reconnect")
		}
		s.mu.Lock()
		s.pollAccountID = platformUserWid(event.ID)
		s.mu.Unlock()
		s.publish(rpc.Event{Type: "pair_success", BotWid: event.ID.String()})
	case *events.Connected:
		s.publish(rpc.Event{Type: "ready", BotWid: s.currentBotWid(), DisplayName: s.currentDisplayName(context.Background())})
		// Not in the event loop: it waits for the socket.
		go s.announceAvailable()
	case *events.Disconnected:
		s.publish(rpc.Event{Type: "disconnected", Reason: "websocket disconnected"})
	case *events.ClientOutdated:
		s.publish(rpc.Event{Type: "disconnected", Reason: "WhatsApp rejected the client version (405); restart the runtime to refresh it"})
	case *events.AppState:
		s.noteFavoriteSticker(event.Index, event.GetStickerAction(), event.GetTimestamp())
		if organization := mapChatOrganizationAction(event); organization != nil && organization.At > 0 {
			s.mu.Lock()
			business := isBusinessAccount(s.client)
			s.mu.Unlock()
			if !business {
				organization.BusinessLabel = nil
			}
			s.queueChatOrganization(*organization)
		}
	case *events.AppStateSyncComplete:
		s.noteAppStateSync(event)
	case *events.AppStateSyncError:
		fmt.Fprintf(os.Stderr, "app state %s sync failed (full=%v): %v\n", event.Name, event.FullSync, event.Error)
	case *events.LoggedOut:
		s.publish(rpc.Event{Type: "disconnected", Reason: event.Reason.String()})
	case *events.Message:
		s.observeWhatsAppMessage(event)
	case *events.Picture:
		if picture := pictureChangedEvent(event); picture != nil {
			s.publish(*picture)
		}
	case *events.ChatPresence:
		if event.IsFromMe || event.Chat.IsEmpty() || event.Sender.IsEmpty() {
			return
		}
		kind := "paused"
		if event.State == types.ChatPresenceComposing {
			kind = "typing"
			if event.Media == types.ChatPresenceMediaAudio {
				kind = "recording"
			}
		}
		s.publish(rpc.Event{Type: "chat_presence", ChatPresence: &rpc.ChatPresence{
			ChatID: event.Chat.ToNonAD().String(), Participant: event.Sender.ToNonAD().String(), Kind: kind,
		}})
	case *events.Presence:
		if event.From.IsEmpty() {
			return
		}
		from := event.From.ToNonAD().String()
		observation := &rpc.ChatPresence{ChatID: from, Participant: from, Kind: "online"}
		if event.Unavailable {
			observation.Kind = "offline"
			if !event.LastSeen.IsZero() {
				observation.LastSeen = stateTime(event.LastSeen)
			}
		}
		s.publish(rpc.Event{Type: "chat_presence", ChatPresence: observation})
	case *events.GroupMessageSent:
		if event.Chat.Server == types.GroupServer && !event.Chat.IsEmpty() && event.ID != "" && event.RecipientCount >= 0 {
			s.publish(rpc.Event{Type: "group_message_sent", GroupMessageSent: &rpc.GroupMessageSent{
				ChatID: event.Chat.ToNonAD().String(), MessageID: event.ID, RecipientCount: event.RecipientCount,
			}})
		}
	case *events.Receipt:
		s.receipts.note(event)
		receipt, state := s.mapChatReceipt(event)
		if receipt != nil {
			s.queueChatReceipt(*receipt)
		}
		if state != nil {
			s.publish(rpc.Event{Type: "chat_state", ChatStates: []rpc.ChatState{*state}})
		}
	case *events.Star:
		if star := s.mapMessageStar(event); star != nil {
			s.publish(rpc.Event{Type: "message_star", MessageStar: star})
		}
	case *events.Pin, *events.Mute, *events.Archive, *events.MarkChatAsRead:
		if state := s.mapChatAppState(evt); state != nil {
			s.publish(rpc.Event{Type: "chat_state", ChatStates: []rpc.ChatState{*state}})
		}
	case *events.HistorySync:
		s.publishHistoryUnread(event)
		s.storeHistorySync(event)
		s.publish(rpc.Event{Type: "history_sync", RawType: "history_sync"})
	case *events.TemporaryBan:
		lock := &rpc.ReachoutTimelock{Active: true, EnforcementType: "TEMPORARY_BAN"}
		if event.Expire > 0 {
			lock.EndsAt = time.Now().Add(event.Expire).UTC().Format(time.RFC3339)
		}
		s.publish(rpc.Event{Type: "temporary_ban", ReachoutTimelock: lock})
	case *events.NotifyAccountReachoutTimelock:
		s.publish(rpc.Event{Type: "reachout_timelock", ReachoutTimelock: reachoutTimelockEvent(event)})
	case *events.GroupInfo:
		s.observeGroupDepartures(event)
		s.observeGroupHistoryInfo(event)
		for _, change := range s.normalizeGroupInfoParticipantChanges(event) {
			s.publishParticipantChange(change)
		}
		// Not in the event loop: the lookup waits for WhatsApp's answer.
		go s.publishUnnamedMembershipRequests(event)
	default:
		s.publish(rpc.Event{Type: "raw", RawType: reflect.TypeOf(evt).String()})
	}
}

// announceAvailable tells WhatsApp the account is online, once per connection, as WhatsApp Web does when it opens:
// WhatsApp shows "typing…" only from an online client (WABP pace gate, 12-09). One call per connection, after the
// connection's own pace.
func (s *Server) announceAvailable() {
	s.mu.Lock()
	client := s.client
	s.mu.Unlock()
	if client == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := client.SendPresence(ctx, types.PresenceAvailable); err != nil {
		fmt.Fprintf(os.Stderr, "presence available failed: %v\n", err)
	}
}

func (s *Server) currentBotWid() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.client == nil || s.client.Store == nil || s.client.Store.ID == nil {
		return ""
	}
	return platformUserWid(*s.client.Store.ID)
}

func (s *Server) currentDisplayName(ctx context.Context) string {
	s.mu.Lock()
	client := s.client
	s.mu.Unlock()
	return currentClientDisplayName(ctx, client)
}

func currentClientDisplayName(ctx context.Context, client *whatsmeow.Client) string {
	if client == nil || client.Store == nil {
		return ""
	}
	displayName := firstNonEmptyString(client.Store.PushName, client.Store.BusinessName)
	if displayName != "" || client.Store.ID == nil || client.Store.Contacts == nil {
		return displayName
	}
	fallbackCtx, cancel := context.WithTimeout(ctx, healthDisplayNameFallbackTimeout)
	defer cancel()
	contact, err := client.Store.Contacts.GetContact(fallbackCtx, *client.Store.ID)
	if err != nil {
		return ""
	}
	return firstNonEmptyString(contact.PushName, contact.FullName, contact.BusinessName)
}

func firstNonEmptyString(values ...string) string {
	for _, value := range values {
		if trimmed := strings.TrimSpace(value); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func (s *Server) currentBotAliasJIDs() []types.JID {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.client == nil || s.client.Store == nil {
		return nil
	}
	aliases := []types.JID{}
	if s.client.Store.ID != nil {
		aliases = appendUniqueJIDAliases(aliases, *s.client.Store.ID)
	}
	if !s.client.Store.LID.IsEmpty() {
		aliases = appendUniqueJIDAliases(aliases, s.client.Store.LID)
	}
	return aliases
}

func (s *Server) currentBotAliasStrings() []string {
	aliases := []string{}
	for _, jid := range s.currentBotAliasJIDs() {
		aliases = appendUniqueStrings(aliases, jid.String())
	}
	return aliases
}

func (s *Server) publish(event rpc.Event) bool {
	if event.Type != "picture" || event.At == "" {
		event.At = time.Now().UTC().Format(time.RFC3339Nano)
	}
	return s.broker.Publish(event)
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, rpc.ErrorResponse{Message: message})
}

func writeCodedError(w http.ResponseWriter, status int, code string, message string) {
	writeJSON(w, status, rpc.ErrorResponse{Message: message, Code: code})
}

func writeProviderError(w http.ResponseWriter, err error) {
	if writeReachoutTimelockError(w, err) {
		return
	}
	if writeRateOverLimitError(w, err) {
		return
	}
	writeError(w, http.StatusInternalServerError, err.Error())
}

// reachoutTimelockErrorPattern is how whatsmeow reports WhatsApp's 463 on a send ("server returned error 463"): the
// account is time-locked for messaging people who never wrote to it.
var reachoutTimelockErrorPattern = regexp.MustCompile(regexp.QuoteMeta(whatsmeow.ErrServerReturnedError.Error()) + ` 463\b`)

func isReachoutTimelockError(err error) bool {
	return err != nil && errors.Is(err, whatsmeow.ErrServerReturnedError) && reachoutTimelockErrorPattern.MatchString(err.Error())
}

// writeReachoutTimelockError reports a 463 as its own code, so WABP stops messaging new people until the lock ends.
func writeReachoutTimelockError(w http.ResponseWriter, err error) bool {
	if !isReachoutTimelockError(err) {
		return false
	}
	writeCodedError(w, http.StatusForbidden, "reachout_timelock", err.Error())
	return true
}

func reachoutTimelockEvent(event *events.NotifyAccountReachoutTimelock) *rpc.ReachoutTimelock {
	lock := &rpc.ReachoutTimelock{Active: event.IsActive, EnforcementType: event.EnforcementType}
	if !event.TimeEnforcementEnds.IsZero() {
		lock.EndsAt = event.TimeEnforcementEnds.UTC().Format(time.RFC3339)
	}
	return lock
}

func writeRateOverLimitError(w http.ResponseWriter, err error) bool {
	return writeRateOverLimitErrorWithOutcome(w, err, "rejected")
}

func writeRateOverLimitErrorWithOutcome(w http.ResponseWriter, err error, outcome string) bool {
	if !isRateOverLimitError(err) {
		return false
	}
	writeJSON(w, http.StatusTooManyRequests, rpc.ErrorResponse{
		Message: err.Error(),
		Code:    "rate_overlimit",
		Outcome: outcome,
	})
	return true
}

func isRateOverLimitError(err error) bool {
	var iqErr *whatsmeow.IQError
	if errors.As(err, &iqErr) {
		return iqErr.Code == http.StatusTooManyRequests
	}
	// Settings sent as a group property mutation report the same limit inside a GraphQL error.
	var graphQLErr types.GraphQLError
	return errors.As(err, &graphQLErr) && graphQLErr.Extensions.ErrorCode == http.StatusTooManyRequests
}

func providerRateLimitObservation(
	err error,
	outcome string,
) *rpc.TransportRateLimitObservation {
	if !isRateOverLimitError(err) {
		return nil
	}
	return &rpc.TransportRateLimitObservation{
		Code:    "rate_overlimit",
		Outcome: outcome,
		Message: err.Error(),
	}
}

func createdGroupParticipantRateLimitObservation(
	participants *types.GroupInfo,
) *rpc.TransportRateLimitObservation {
	for _, participant := range participants.Participants {
		if participant.Error == http.StatusTooManyRequests {
			return &rpc.TransportRateLimitObservation{
				Code:    "rate_overlimit",
				Outcome: "rejected",
				Message: participantChangeErrorMessage(http.StatusTooManyRequests),
			}
		}
	}
	return nil
}

func writeParticipantRateOverLimitError(w http.ResponseWriter, participants []types.GroupParticipant) bool {
	return writeParticipantRateOverLimitErrorWithOutcome(w, participants, "rejected")
}

func writeParticipantRateOverLimitErrorWithOutcome(
	w http.ResponseWriter,
	participants []types.GroupParticipant,
	outcome string,
) bool {
	for _, participant := range participants {
		if participant.Error != http.StatusTooManyRequests {
			continue
		}
		writeJSON(w, http.StatusTooManyRequests, rpc.ErrorResponse{
			Message: participantChangeErrorMessage(participant.Error),
			Code:    "rate_overlimit",
			Outcome: outcome,
		})
		return true
	}
	return false
}

func writeParticipantUpdateRejectedError(w http.ResponseWriter, participants []types.GroupParticipant) bool {
	for _, participant := range participants {
		if participant.Error == 0 || participant.Error == http.StatusOK {
			continue
		}
		writeJSON(w, http.StatusConflict, rpc.ErrorResponse{
			Message: participantChangeErrorMessage(participant.Error),
			Code:    "participant_update_rejected",
			Outcome: "rejected",
		})
		return true
	}
	return false
}

func writeRequiredCreatorRateOverLimitResult(
	w http.ResponseWriter,
	result rpc.RequiredGroupCreatorAddResult,
) bool {
	if result.StatusCode != http.StatusTooManyRequests || result.Replayed {
		return false
	}
	message := strings.TrimSpace(result.Message)
	if message == "" {
		message = participantChangeErrorMessage(result.StatusCode)
	}
	outcome := "rejected"
	if result.Status == "outcome_ambiguous" {
		outcome = "unknown"
	}
	writeJSON(w, http.StatusTooManyRequests, rpc.ErrorResponse{
		Message: message,
		Code:    "rate_overlimit",
		Outcome: outcome,
	})
	return true
}

func decodeOptionalJSON(r *http.Request, out any) error {
	if r.Body == nil || r.ContentLength == 0 {
		return nil
	}
	return decodeRequiredJSON(r, out)
}

func decodeRequiredJSON(r *http.Request, out any) error {
	defer r.Body.Close()
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(out); err != nil {
		return fmt.Errorf("invalid JSON body: %w", err)
	}
	return nil
}

type normalizedStoreDSN struct {
	DSN    string
	Schema string
}

func sanitizeStoreDSN(raw string) string {
	return normalizeStoreDSN(raw).DSN
}

func normalizeStoreDSN(raw string) normalizedStoreDSN {
	if !strings.HasPrefix(raw, "postgres://") && !strings.HasPrefix(raw, "postgresql://") {
		return normalizedStoreDSN{DSN: raw}
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		return normalizedStoreDSN{DSN: raw}
	}
	query := parsed.Query()
	schema := strings.TrimSpace(query.Get("schema"))
	if schema != "" {
		query.Set("search_path", schema)
	}
	query.Del("schema")
	if query.Get("sslmode") == "" && shouldDisablePostgresSSLByDefault(parsed.Hostname()) {
		query.Set("sslmode", "disable")
	}
	parsed.RawQuery = query.Encode()
	return normalizedStoreDSN{DSN: parsed.String(), Schema: schema}
}

func prepareStoreSchema(ctx context.Context, dialect string, store normalizedStoreDSN) error {
	if dialect != "postgres" || store.Schema == "" {
		return nil
	}
	if !validPostgresIdentifier(store.Schema) {
		return fmt.Errorf("invalid whatsmeow store schema %q", store.Schema)
	}
	db, err := sql.Open("postgres", store.DSN)
	if err != nil {
		return fmt.Errorf("open postgres for whatsmeow schema preparation: %w", err)
	}
	defer db.Close()
	if _, err := db.ExecContext(ctx, "CREATE SCHEMA IF NOT EXISTS "+pq.QuoteIdentifier(store.Schema)); err != nil {
		return fmt.Errorf("prepare whatsmeow store schema %q: %w", store.Schema, err)
	}
	return nil
}

func validPostgresIdentifier(value string) bool {
	return regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`).MatchString(value)
}

func shouldDisablePostgresSSLByDefault(hostname string) bool {
	normalized := strings.ToLower(hostname)
	switch normalized {
	case "localhost", "127.0.0.1", "::1", "postgres", "wabp-postgres":
		return true
	default:
		if strings.HasPrefix(normalized, "wabp-") && strings.HasSuffix(normalized, "-postgres") {
			return true
		}
		return false
	}
}

func (s *Server) requireClient() (*whatsmeow.Client, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.client == nil {
		return nil, errors.New("whatsmeow client is not started")
	}
	return s.client, nil
}

func (s *Server) groupInfoResponse(w http.ResponseWriter, r *http.Request) (*types.GroupInfo, *whatsmeow.Client, bool) {
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return nil, nil, false
	}
	jid, err := parseJID(r.PathValue("jid"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return nil, nil, false
	}
	info, err := client.GetGroupInfo(r.Context(), jid)
	if err != nil {
		writeGroupInfoError(w, err)
		return nil, nil, false
	}
	return info, client, true
}

// groupSendRefusal says whether a send failed because its group no longer exists, or this account is no longer in it.
// whatsmeow reads a group's members (GetGroupInfo) before it encrypts anything, and only that read returns these
// errors, so such a send never reached WhatsApp. Before 12-04 these were plain 500s, which callers read as an unknown
// outcome: Poll Assistant retried an announcement to a deleted group every 30 s for three months.
func groupSendRefusal(err error) (status int, code string, ok bool) {
	switch {
	case errors.Is(err, whatsmeow.ErrGroupNotFound):
		return http.StatusNotFound, "group_not_found", true
	case errors.Is(err, whatsmeow.ErrNotInGroup):
		return http.StatusForbidden, "group_not_member", true
	}
	return 0, "", false
}

// writeSendError reports a failed send or message operation: not sent when its group is gone (groupSendRefusal),
// otherwise a 500 whose outcome stays unknown, as before.
func writeSendError(w http.ResponseWriter, err error) {
	if writeReachoutTimelockError(w, err) {
		return
	}
	if status, code, ok := groupSendRefusal(err); ok {
		writeCodedError(w, status, code, err.Error())
		return
	}
	writeError(w, http.StatusInternalServerError, err.Error())
}

func writeGroupInfoError(w http.ResponseWriter, err error) {
	if errors.Is(err, whatsmeow.ErrNotInGroup) {
		writeCodedError(w, http.StatusForbidden, "group_not_member", "This WhatsApp account is not a member of the group.")
		return
	}
	if errors.Is(err, whatsmeow.ErrGroupNotFound) {
		writeCodedError(w, http.StatusNotFound, "group_not_found", err.Error())
		return
	}
	writeProviderError(w, err)
}

func (s *Server) clientAndChat(w http.ResponseWriter, chatID string) (*whatsmeow.Client, types.JID, bool) {
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return nil, types.EmptyJID, false
	}
	chat, err := parseJID(chatID)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return nil, types.EmptyJID, false
	}
	return client, chat, true
}

func (s *Server) outboundSendResponse(chat types.JID, response whatsmeow.SendResponse) rpc.OutboundSendResponse {
	senderWid := response.Sender.String()
	if senderWid == "" {
		senderWid = s.currentBotWid()
	}
	outbound := rpc.OutboundSendResponse{
		MessageID:    serializeMessageID(true, chat.String(), string(response.ID), senderWid),
		RemoteChatID: chat.String(),
		AddressMode:  addressMode(chat),
	}
	if !response.Timestamp.IsZero() {
		outbound.AcceptedAt = response.Timestamp.UTC().Format(time.RFC3339Nano)
	}
	return outbound
}

func outboundSendResponseFromReceipt(receipt outboundPollSendAttempt) rpc.OutboundSendResponse {
	response := rpc.OutboundSendResponse{
		MessageID:    receipt.MessageID,
		RemoteChatID: receipt.RemoteChatID,
		AddressMode:  addressModeFromRemoteChatID(receipt.RemoteChatID),
	}
	if receipt.AcceptedAt != nil {
		response.AcceptedAt = receipt.AcceptedAt.UTC().Format(time.RFC3339Nano)
	}
	return response
}

func addressModeFromRemoteChatID(chatID string) string {
	chat, err := parseJID(chatID)
	if err != nil {
		return ""
	}
	return addressMode(chat)
}

func outboundPollPayloadSHA256(question string, options []string, allowMultipleAnswers bool) string {
	payload, _ := json.Marshal(struct {
		Question             string   `json:"question"`
		Options              []string `json:"options"`
		AllowMultipleAnswers bool     `json:"allowMultipleAnswers"`
	}{
		Question:             question,
		Options:              options,
		AllowMultipleAnswers: allowMultipleAnswers,
	})
	digest := sha256.Sum256(payload)
	return hex.EncodeToString(digest[:])
}

func outboundReceiptClaimToken() (string, error) {
	value := make([]byte, 16)
	if _, err := cryptorand.Read(value); err != nil {
		return "", fmt.Errorf("generate outbound poll receipt claim: %w", err)
	}
	return hex.EncodeToString(value), nil
}

func idempotentSendRequestExtra(chat types.JID, rawKey string) (whatsmeow.SendRequestExtra, error) {
	key, err := normalizedIdempotencyKey(rawKey)
	if err != nil || key == "" {
		return whatsmeow.SendRequestExtra{}, err
	}
	digest := sha256.Sum256([]byte(chat.String() + "\x00" + key))
	messageID := "3EB0" + strings.ToUpper(hex.EncodeToString(digest[:9]))
	return whatsmeow.SendRequestExtra{ID: types.MessageID(messageID)}, nil
}

func idempotentPollMessageSecret(chat types.JID, rawKey string) ([]byte, error) {
	key, err := normalizedIdempotencyKey(rawKey)
	if err != nil || key == "" {
		return nil, err
	}
	digest := sha256.Sum256([]byte("poll-secret\x00" + chat.String() + "\x00" + key))
	return digest[:], nil
}

func normalizedIdempotencyKey(rawKey string) (string, error) {
	key := strings.TrimSpace(rawKey)
	if key == "" {
		return "", nil
	}
	if len(key) > 512 {
		return "", errors.New("idempotencyKey must not exceed 512 bytes")
	}
	return key, nil
}

func normalizedHistoryHoldOwner(rawOwner string) (string, error) {
	owner := strings.TrimSpace(rawOwner)
	if owner == "" {
		return "", errors.New("historyHoldOwner is required")
	}
	if len(owner) > 256 {
		return "", errors.New("historyHoldOwner must not exceed 256 bytes")
	}
	return owner, nil
}

type parsedSerializedMessageID struct {
	fromMe   bool
	chat     types.JID
	stanzaID string
	sender   types.JID
}

func parseSerializedMessageID(raw string) (parsedSerializedMessageID, error) {
	parts := strings.Split(strings.TrimSpace(raw), "_")
	if len(parts) < 3 {
		return parsedSerializedMessageID{}, fmt.Errorf("message id must be serialized as fromMe_chatId_stanzaId[_participantWid]: %q", raw)
	}
	var fromMe bool
	switch parts[0] {
	case "true":
		fromMe = true
	case "false":
		fromMe = false
	default:
		return parsedSerializedMessageID{}, fmt.Errorf("message id has invalid fromMe prefix: %q", raw)
	}
	chat, err := parseJID(parts[1])
	if err != nil {
		return parsedSerializedMessageID{}, err
	}
	stanzaID := strings.TrimSpace(parts[2])
	if stanzaID == "" {
		return parsedSerializedMessageID{}, fmt.Errorf("message id has empty stanza id: %q", raw)
	}
	sender := types.EmptyJID
	if len(parts) > 3 && strings.TrimSpace(parts[3]) != "" {
		sender, err = parseJID(parts[3])
		if err != nil {
			return parsedSerializedMessageID{}, err
		}
	}
	return parsedSerializedMessageID{
		fromMe:   fromMe,
		chat:     chat,
		stanzaID: stanzaID,
		sender:   sender,
	}, nil
}

func (s *Server) canonicalGroupMessageActionTarget(raw string) (parsedSerializedMessageID, bool, error) {
	target, err := parseSerializedMessageID(raw)
	if err != nil {
		return parsedSerializedMessageID{}, false, err
	}
	if target.chat.Server != types.GroupServer {
		return parsedSerializedMessageID{}, false, fmt.Errorf("message action target must belong to a group chat: %q", raw)
	}
	journalAuthoritative := false
	if canonicalID := s.journalCanonicalMessageID(target.chat.String(), target.stanzaID); canonicalID != "" {
		target, err = parseSerializedMessageID(canonicalID)
		if err != nil {
			return parsedSerializedMessageID{}, false, fmt.Errorf("canonical journal message id is invalid: %w", err)
		}
		journalAuthoritative = true
	}
	if target.sender.IsEmpty() && !target.fromMe {
		return parsedSerializedMessageID{}, false, fmt.Errorf("serialized group message id must include the sender participant")
	}
	return target, journalAuthoritative, nil
}

func resolveGroupMessageActionTarget(
	ctx context.Context,
	client *whatsmeow.Client,
	target parsedSerializedMessageID,
	journalAuthoritative bool,
) (parsedSerializedMessageID, error) {
	target.sender = target.sender.ToNonAD()
	if target.fromMe && target.sender.IsEmpty() {
		return target, nil
	}
	if journalAuthoritative {
		return target, nil
	}
	if client == nil {
		return parsedSerializedMessageID{}, errors.New("whatsmeow client is required to resolve the group message target")
	}
	groupInfo, err := client.GetGroupInfo(ctx, target.chat)
	if err != nil {
		return parsedSerializedMessageID{}, fmt.Errorf("get group addressing mode for message action: %w", err)
	}
	target.sender, err = groupMessageActionParticipantForAddressingMode(ctx, client, target.sender, groupInfo)
	if err != nil {
		return parsedSerializedMessageID{}, err
	}
	return target, nil
}

func groupMessageActionParticipantForAddressingMode(
	ctx context.Context,
	client *whatsmeow.Client,
	sender types.JID,
	groupInfo *types.GroupInfo,
) (types.JID, error) {
	if groupInfo == nil {
		return types.EmptyJID, errors.New("group metadata is required to resolve the message participant")
	}
	sender = sender.ToNonAD()
	useLID := groupInfo.AddressingMode == types.AddressingModeLID
	if useLID && sender.Server == types.HiddenUserServer {
		return sender, nil
	}
	if !useLID {
		if pn := pnLookupJID(sender); !pn.IsEmpty() {
			return pn, nil
		}
	}

	aliases := jidAliases(sender)
	for idx := range groupInfo.Participants {
		participant := &groupInfo.Participants[idx]
		if !groupParticipantMatchesAnyJIDAlias(participant, aliases) {
			continue
		}
		if useLID {
			lid := participant.LID
			if lid.IsEmpty() && participant.JID.Server == types.HiddenUserServer {
				lid = participant.JID
			}
			if !lid.IsEmpty() {
				return lid.ToNonAD(), nil
			}
		} else {
			pn := participant.PhoneNumber
			if pn.IsEmpty() {
				pn = pnLookupJID(participant.JID)
			}
			if !pn.IsEmpty() {
				return pn.ToNonAD(), nil
			}
		}
	}

	if client == nil || client.Store == nil || client.Store.LIDs == nil {
		return types.EmptyJID, errors.New("whatsmeow LID mapping store is unavailable")
	}
	if useLID {
		pn := pnLookupJID(sender)
		if pn.IsEmpty() {
			return types.EmptyJID, fmt.Errorf("message participant %s is not a phone-number address", sender)
		}
		lid, err := client.Store.LIDs.GetLIDForPN(ctx, pn)
		if err != nil {
			return types.EmptyJID, fmt.Errorf("resolve message participant LID for %s: %w", pn, err)
		}
		if lid.IsEmpty() {
			return types.EmptyJID, fmt.Errorf("no message participant LID mapping found for %s", pn)
		}
		return lid.ToNonAD(), nil
	}
	pn, err := client.Store.LIDs.GetPNForLID(ctx, sender)
	if err != nil {
		return types.EmptyJID, fmt.Errorf("resolve message participant phone number for %s: %w", sender, err)
	}
	pn = pnLookupJID(pn)
	if pn.IsEmpty() {
		return types.EmptyJID, fmt.Errorf("no message participant phone-number mapping found for %s", sender)
	}
	return pn.ToNonAD(), nil
}

func pinInChatDuration(action waE2E.PinInChatMessage_Type, durationSeconds int) (uint32, error) {
	switch action {
	case waE2E.PinInChatMessage_PIN_FOR_ALL:
		switch durationSeconds {
		case 86400, 604800, 2592000:
			return uint32(durationSeconds), nil
		default:
			return 0, fmt.Errorf("pin duration must be exactly 86400, 604800, or 2592000 seconds")
		}
	case waE2E.PinInChatMessage_UNPIN_FOR_ALL:
		if durationSeconds != 0 {
			return 0, fmt.Errorf("unpin duration must be zero")
		}
		return 0, nil
	default:
		return 0, fmt.Errorf("unsupported pin action type: %d", action)
	}
}

func buildPinInChatMessage(
	key *waCommon.MessageKey,
	action waE2E.PinInChatMessage_Type,
	durationSeconds int,
	senderTimestamp time.Time,
) (*waE2E.Message, error) {
	if key == nil {
		return nil, fmt.Errorf("pin target key is required")
	}
	chat, err := parseJID(key.GetRemoteJID())
	if err != nil || chat.Server != types.GroupServer {
		return nil, fmt.Errorf("pin target must belong to a group chat")
	}
	if !key.GetFromMe() && strings.TrimSpace(key.GetParticipant()) == "" {
		return nil, fmt.Errorf("pin target must include the sender participant")
	}
	if strings.TrimSpace(key.GetID()) == "" {
		return nil, fmt.Errorf("pin target must include the stanza id")
	}

	duration, err := pinInChatDuration(action, durationSeconds)
	if err != nil {
		return nil, err
	}

	return &waE2E.Message{
		PinInChatMessage: &waE2E.PinInChatMessage{
			Key:               key,
			Type:              action.Enum(),
			SenderTimestampMS: proto.Int64(senderTimestamp.UnixMilli()),
		},
		MessageContextInfo: &waE2E.MessageContextInfo{
			MessageAddOnDurationInSecs: proto.Uint32(duration),
		},
	}, nil
}

func sendContextInfo(quotedMessageID string, quoteRequired bool, mentionedWIDs []string, mentionAll bool, groupMentions []rpc.GroupMention) (*waE2E.ContextInfo, error) {
	mentions := uniqueNonEmpty(mentionedWIDs)
	quotedMessageID = strings.TrimSpace(quotedMessageID)
	if quotedMessageID == "" && len(mentions) == 0 && !mentionAll && len(groupMentions) == 0 {
		return nil, nil
	}
	contextInfo := &waE2E.ContextInfo{}
	if mentionAll {
		contextInfo.NonJIDMentions = proto.Uint32(1)
	}
	seenGroups := make(map[string]bool)
	for _, mention := range groupMentions {
		group, err := parseJID(mention.GroupJID)
		if err != nil || group.Server != types.GroupServer || strings.TrimSpace(mention.GroupSubject) == "" {
			return nil, fmt.Errorf("invalid group mention")
		}
		if !seenGroups[group.String()] {
			contextInfo.GroupMentions = append(contextInfo.GroupMentions, &waE2E.GroupMention{GroupJID: proto.String(group.String()), GroupSubject: proto.String(mention.GroupSubject)})
			seenGroups[group.String()] = true
		}
	}
	if len(mentions) > 0 {
		contextInfo.MentionedJID = mentions
	}
	if quotedMessageID == "" {
		return contextInfo, nil
	}
	quoted, err := parseSerializedMessageID(quotedMessageID)
	if err != nil {
		if quoteRequired {
			return nil, err
		}
		return contextInfo, nil
	}
	contextInfo.StanzaID = proto.String(quoted.stanzaID)
	contextInfo.RemoteJID = proto.String(quoted.chat.String())
	if !quoted.sender.IsEmpty() {
		contextInfo.Participant = proto.String(quoted.sender.String())
	}
	return contextInfo, nil
}

func (s *Server) storeOutboundMessage(
	chat types.JID,
	messageID types.MessageID,
	raw *waE2E.Message,
) (rpc.NormalizedMessage, bool) {
	if raw == nil || strings.TrimSpace(string(messageID)) == "" {
		return rpc.NormalizedMessage{}, false
	}
	sender, _ := parseJID(s.currentBotWid())
	event := &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{
				Chat:     chat,
				Sender:   sender,
				IsFromMe: true,
				IsGroup:  chat.Server == types.GroupServer,
			},
			ID:        messageID,
			Timestamp: time.Now(),
		},
		Message: raw,
	}
	ingested := s.ingestMessageObservation(event, messageObservationOutbound)
	return ingested.message, ingested.stored
}

func (s *Server) storeHistorySync(event *events.HistorySync) {
	client, err := s.requireClient()
	if err != nil || event.Data == nil {
		return
	}
	s.observeGroupHistory(event)
	s.observeGroupHistorySync(event)
	for _, conversation := range event.Data.GetConversations() {
		chat, err := parseJID(conversation.GetID())
		if err != nil {
			continue
		}

		if isSaveableContactJID(chat) {
			s.recordConversationPreferences(appStateChatAddress(context.Background(), client, chat), conversation.EphemeralExpiration, conversation.GetEphemeralSettingTimestamp(),
				conversation.LimitSharing, conversation.GetLimitSharingSettingTimestamp())
		}
		parsedMessages := make([]*events.Message, 0, len(conversation.GetMessages()))
		for _, item := range conversation.GetMessages() {
			webMessage := item.GetMessage()
			if webMessage == nil {
				continue
			}
			parsed, err := client.ParseWebMessage(chat, webMessage)
			if err != nil {
				continue
			}
			parsedMessages = append(parsedMessages, parsed)
		}
		s.storeParsedHistoryMessages(parsedMessages)
	}
}

func (s *Server) storeParsedHistoryMessages(messages []*events.Message) {
	admitted := make([]*events.Message, 0, len(messages))
	for _, message := range messages {
		if !s.sensitiveObservationExcluded(message) {
			admitted = append(admitted, message)
		}
	}
	messages = admitted
	// Poll creations and ordinary targets must be registered before decrypting
	// updates. History bundles are not guaranteed to be ordered oldest-first.
	for _, parsed := range messages {
		normalized := s.normalizeMessage(parsed, true)
		if err := s.registerHistoricalPollCreation(context.Background(), normalized, parsed, parsed.Message); err != nil {
			fmt.Fprintf(os.Stderr, "persist history poll creation: %v\n", err)
		}
	}
	for _, parsed := range messages {
		if mutableObjectStateMessage(parsed) {
			continue
		}
		decoded, err := s.withDecryptedReaction(parsed)
		if err != nil {
			fmt.Fprintln(os.Stderr, "Unable to decrypt history reaction")
			continue
		}
		s.ingestMessageObservation(decoded, messageObservationHistory)
	}
	for _, parsed := range messages {
		if !mutableObjectStateMessage(parsed) {
			continue
		}
		stateUpdate, detected, err := s.normalizeObjectStateUpdate(parsed)
		if detected {
			if err != nil {
				fmt.Fprintf(os.Stderr, "process history object state update: %v\n", err)
				continue
			}
			if err := s.storeDurableObjectStateUpdate(stateUpdate); err != nil {
				fmt.Fprintf(os.Stderr, "persist history object state update: %v\n", err)
			}
			continue
		}
		vote, detected, err := s.normalizePollVote(parsed)
		if detected {
			if err != nil {
				fmt.Fprintf(os.Stderr, "process history poll vote: %v\n", err)
				continue
			}
			if err := s.storeDurablePollVote(vote); err != nil {
				fmt.Fprintf(os.Stderr, "persist history poll vote event: %v\n", err)
			}
		}
	}
}

func mutableObjectStateMessage(event *events.Message) bool {
	if event == nil {
		return false
	}
	if encrypted, _ := encryptedEventResponse(event); encrypted != nil {
		return true
	}
	for _, candidate := range eventMessageCandidates(event) {
		if pollUpdateMessage(candidate) != nil {
			return true
		}
	}
	liveLocation, _, finalLocation := liveLocationStateMessage(event)
	return liveLocation != nil && (finalLocation || (liveLocation.SequenceNumber != nil && liveLocation.GetSequenceNumber() > 0))
}

func (s *Server) storeDurablePollVote(vote *rpc.PollVoteUpdate) error {
	if vote == nil || strings.TrimSpace(vote.SourceWaMsgID) == "" || strings.TrimSpace(vote.PollChatID) == "" {
		return errors.New("poll vote state event identity is incomplete")
	}
	registry, accountID, err := s.pollRegistryAndAccount()
	if err != nil {
		return err
	}
	return registry.StorePollVote(context.Background(), accountID, vote)
}

func (s *Server) storeDurableObjectStateUpdate(update *rpc.ObjectStateUpdate) error {
	if update == nil || strings.TrimSpace(update.SourceWaMsgID) == "" || strings.TrimSpace(update.ChatID) == "" {
		return errors.New("object state event identity is incomplete")
	}
	registry, accountID, err := s.pollRegistryAndAccount()
	if err != nil {
		return err
	}
	return registry.StoreObjectStateEvent(context.Background(), accountID, *update)
}

func (s *Server) chatMessages(chatID string, limit int, fromMe bool, hasFromMe bool) ([]rpc.NormalizedMessage, error) {
	chat, err := parseJID(chatID)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	journal := s.messages[chat.String()]
	messages := make([]rpc.NormalizedMessage, 0, len(journal))
	for idx := len(journal) - 1; idx >= 0; idx-- {
		message := journal[idx].message
		if hasFromMe && message.FromMe != fromMe {
			continue
		}
		messages = append(messages, message)
		if limit > 0 && len(messages) >= limit {
			break
		}
	}
	return messages, nil
}

func (s *Server) normalizeObjectStateUpdate(event *events.Message) (*rpc.ObjectStateUpdate, bool, error) {
	if event == nil {
		return nil, false, nil
	}
	if encrypted, decryptEvent := encryptedEventResponse(event); encrypted != nil {
		if encrypted.GetEventCreationMessageKey() == nil || strings.TrimSpace(encrypted.GetEventCreationMessageKey().GetID()) == "" {
			return nil, true, errors.New("event response has no original event key")
		}
		client, err := s.requireClient()
		if err != nil {
			return nil, true, err
		}
		response, err := client.DecryptEventResponse(context.Background(), decryptEvent)
		if err != nil {
			return nil, true, fmt.Errorf("decrypt event response: %w", err)
		}
		targetWaMsgID := s.resolveMessageKeyTargetID(event, encrypted.GetEventCreationMessageKey(), event.Info.Chat.String())
		if targetWaMsgID == "" {
			return nil, true, errors.New("event response target message is unavailable")
		}
		update, err := buildEventResponseStateUpdate(event, targetWaMsgID, response, s.currentBotWid())
		return update, true, err
	}

	liveLocation, contextInfo, finalLocation := liveLocationStateMessage(event)
	if liveLocation == nil {
		return nil, false, nil
	}
	isUpdate := finalLocation || (liveLocation.SequenceNumber != nil && liveLocation.GetSequenceNumber() > 0)
	if !isUpdate {
		return nil, false, nil
	}
	if contextInfo == nil || strings.TrimSpace(contextInfo.GetStanzaID()) == "" {
		return nil, true, errors.New("live location update has no original message key")
	}
	targetWaMsgID := s.journalCanonicalMessageID(
		firstNonEmpty(contextInfo.GetRemoteJID(), event.Info.Chat.String()),
		contextInfo.GetStanzaID(),
	)
	if targetWaMsgID == "" {
		targetWaMsgID = quotedMessageID(contextInfo, event.Info.Chat.String(), s.currentBotAliasStrings())
	}
	if targetWaMsgID == "" {
		return nil, true, errors.New("live location target message is unavailable")
	}
	update, err := buildLiveLocationStateUpdate(event, targetWaMsgID, liveLocation, s.currentBotWid())
	return update, true, err
}

func encryptedEventResponse(event *events.Message) (*waE2E.EncEventResponseMessage, *events.Message) {
	if event == nil {
		return nil, event
	}
	for _, candidate := range eventMessageCandidates(event) {
		if encrypted := encryptedEventResponseMessage(candidate); encrypted != nil {
			if event.Message == candidate && event.Message.GetEncEventResponseMessage() == encrypted {
				return encrypted, event
			}
			clone := *event
			clone.Message = &waE2E.Message{EncEventResponseMessage: encrypted}
			return encrypted, &clone
		}
	}
	return nil, event
}

func encryptedEventResponseMessage(message *waE2E.Message) *waE2E.EncEventResponseMessage {
	if message == nil {
		return nil
	}
	if encrypted := message.GetEncEventResponseMessage(); encrypted != nil {
		return encrypted
	}
	for _, wrapped := range wrappedMessages(message) {
		if encrypted := encryptedEventResponseMessage(wrapped); encrypted != nil {
			return encrypted
		}
	}
	return nil
}

func liveLocationStateMessage(event *events.Message) (*waE2E.LiveLocationMessage, *waE2E.ContextInfo, bool) {
	if event == nil {
		return nil, nil, false
	}
	for _, candidate := range eventMessageCandidates(event) {
		if location := liveLocationMessage(candidate); location != nil {
			return location, location.GetContextInfo(), false
		}
	}
	if location := event.SourceWebMsg.GetFinalLiveLocation(); location != nil {
		return location, location.GetContextInfo(), true
	}
	return nil, nil, false
}

func liveLocationMessage(message *waE2E.Message) *waE2E.LiveLocationMessage {
	if message == nil {
		return nil
	}
	if location := message.GetLiveLocationMessage(); location != nil {
		return location
	}
	for _, wrapped := range wrappedMessages(message) {
		if location := liveLocationMessage(wrapped); location != nil {
			return location
		}
	}
	return nil
}

func buildEventResponseStateUpdate(
	event *events.Message,
	targetWaMsgID string,
	response *waE2E.EventResponseMessage,
	currentBotWid string,
) (*rpc.ObjectStateUpdate, error) {
	if response == nil {
		return nil, errors.New("event response plaintext is empty")
	}
	responseName := ""
	switch response.GetResponse() {
	case waE2E.EventResponseMessage_GOING:
		responseName = "going"
	case waE2E.EventResponseMessage_NOT_GOING:
		responseName = "not_going"
	case waE2E.EventResponseMessage_MAYBE:
		responseName = "maybe"
	default:
		return nil, fmt.Errorf("unsupported event response %q", response.GetResponse().String())
	}
	payload := rpc.ObjectStateUpdatePayload{
		Version:  1,
		Kind:     "event_response",
		Response: responseName,
	}
	if response.ExtraGuestCount != nil && response.GetExtraGuestCount() >= 0 {
		guestCount := response.GetExtraGuestCount()
		payload.GuestCount = &guestCount
	}
	occurredAt := messageInfoTimestamp(event.Info)
	if response.GetTimestampMS() > 0 {
		occurredAt = time.UnixMilli(response.GetTimestampMS()).UTC()
	}
	return buildObjectStateUpdate(event, targetWaMsgID, occurredAt, payload, currentBotWid)
}

func buildLiveLocationStateUpdate(
	event *events.Message,
	targetWaMsgID string,
	location *waE2E.LiveLocationMessage,
	currentBotWid string,
) (*rpc.ObjectStateUpdate, error) {
	normalized := normalizedLiveLocation(location)
	if normalized == nil || normalized.Latitude == nil || normalized.Longitude == nil {
		return nil, errors.New("live location update has no valid coordinates")
	}
	payloadLocation := &rpc.ObjectStateLiveLocation{
		Latitude:             *normalized.Latitude,
		Longitude:            *normalized.Longitude,
		AccuracyMeters:       normalized.AccuracyMeters,
		SpeedMetersPerSecond: normalized.SpeedMetersPerSecond,
		HeadingDegrees:       normalized.HeadingDegrees,
	}
	if location.SequenceNumber != nil && location.GetSequenceNumber() >= 0 {
		sequenceNumber := location.GetSequenceNumber()
		payloadLocation.SequenceNumber = &sequenceNumber
	}
	return buildObjectStateUpdate(event, targetWaMsgID, messageInfoTimestamp(event.Info), rpc.ObjectStateUpdatePayload{
		Version:  1,
		Kind:     "live_location",
		Location: payloadLocation,
	}, currentBotWid)
}

func buildObjectStateUpdate(
	event *events.Message,
	targetWaMsgID string,
	occurredAt time.Time,
	payload rpc.ObjectStateUpdatePayload,
	currentBotWid string,
) (*rpc.ObjectStateUpdate, error) {
	if event == nil {
		return nil, errors.New("object state event is empty")
	}
	sourceWaMsgID := pollVoteSourceMessageID(event, currentBotWid)
	actorWid := platformUserWid(event.Info.Sender)
	if actorWid == "" && event.Info.IsFromMe {
		actorWid = strings.TrimSpace(currentBotWid)
	}
	chatID := strings.TrimSpace(event.Info.Chat.String())
	requiresActor := payload.Kind != "live_location"
	if sourceWaMsgID == "" || strings.TrimSpace(targetWaMsgID) == "" || (requiresActor && actorWid == "") || chatID == "" {
		return nil, errors.New("object state update identity is incomplete")
	}
	if occurredAt.IsZero() {
		occurredAt = time.Now().UTC()
	}
	return &rpc.ObjectStateUpdate{
		SourceWaMsgID: sourceWaMsgID,
		TargetWaMsgID: strings.TrimSpace(targetWaMsgID),
		ChatID:        chatID,
		ActorWid:      actorWid,
		OccurredAt:    occurredAt.UTC().Format(time.RFC3339Nano),
		Removed:       false,
		Payload:       payload,
	}, nil
}

func (s *Server) normalizePollVote(event *events.Message) (*rpc.PollVoteUpdate, bool, error) {
	if event == nil {
		return nil, false, nil
	}
	var update *waE2E.PollUpdateMessage
	voteEvent := event
	for _, candidate := range eventMessageCandidates(event) {
		if update = pollUpdateMessage(candidate); update != nil {
			break
		}
	}
	if update == nil {
		return nil, false, nil
	}
	if pollUpdateMessage(event.Message) == nil {
		clone := *event
		clone.Message = &waE2E.Message{PollUpdateMessage: update}
		voteEvent = &clone
	}
	client, err := s.requireClient()
	if err != nil {
		return nil, true, err
	}
	vote, err := client.DecryptPollVote(context.Background(), voteEvent)
	if err != nil {
		return nil, true, fmt.Errorf("decrypt poll vote: %w", err)
	}
	if vote == nil {
		return nil, true, errors.New("decrypt poll vote returned no vote")
	}
	key := update.GetPollCreationMessageKey()
	if key == nil || strings.TrimSpace(key.GetID()) == "" {
		return nil, true, errors.New("poll vote has no creation message key")
	}
	registry, accountID, err := s.pollRegistryAndAccount()
	if err != nil {
		return nil, true, fmt.Errorf("resolve poll vote registry: %w", err)
	}
	creation, found, err := registry.ResolveCreation(context.Background(), accountID, key.GetID())
	if err != nil {
		return nil, true, fmt.Errorf("resolve poll creation for vote: %w", err)
	}
	if !found {
		return nil, true, fmt.Errorf("poll creation stanza %q is not registered", key.GetID())
	}
	voter := platformUserWid(event.Info.Sender)
	if voter == "" && event.Info.IsFromMe {
		voter = s.currentBotWid()
	}
	if voter == "" {
		return nil, true, errors.New("poll voter identity is unavailable")
	}
	receivedAt := time.Now().UTC()
	interactedAt := pollVoteInteractionTime(update, event.Info.Timestamp, receivedAt)
	fromMe := event.Info.IsFromMe
	sourceWaMsgID := pollVoteSourceMessageID(event, s.currentBotWid())
	normalized := buildPollVoteUpdate(
		creation,
		sourceWaMsgID,
		voter,
		fromMe,
		vote.GetSelectedOptions(),
		interactedAt,
		receivedAt,
	)
	return normalized, true, nil
}

func pollVoteInteractionTime(
	update *waE2E.PollUpdateMessage,
	envelopeTimestamp time.Time,
	receivedAt time.Time,
) time.Time {
	if update != nil && update.SenderTimestampMS != nil && update.GetSenderTimestampMS() > 0 {
		return time.UnixMilli(update.GetSenderTimestampMS()).UTC()
	}
	if !envelopeTimestamp.IsZero() {
		return envelopeTimestamp.UTC()
	}
	return receivedAt.UTC()
}

func pollVoteSourceMessageID(event *events.Message, currentBotWid string) string {
	if event == nil {
		return ""
	}
	senderWID := event.Info.Sender.String()
	if senderWID == "" && event.Info.IsFromMe {
		senderWID = strings.TrimSpace(currentBotWid)
	}
	return serializeMessageID(
		event.Info.IsFromMe,
		event.Info.Chat.String(),
		string(event.Info.ID),
		senderWID,
	)
}

func buildPollVoteUpdate(
	creation pollCreationRecord,
	sourceWaMsgID string,
	voterWID string,
	fromMe bool,
	selectedOptionHashes [][]byte,
	interactedAt time.Time,
	receivedAt time.Time,
) *rpc.PollVoteUpdate {
	optionsByHash := make(map[string]pollOptionRecord, len(creation.Options))
	for _, option := range creation.Options {
		optionsByHash[option.ID] = option
	}
	selectedOptions := make([]rpc.PollVoteSelection, 0, len(selectedOptionHashes))
	selectedOptionIDs := make([]string, 0, len(selectedOptionHashes))
	selectedOptionNames := make([]string, 0, len(selectedOptionHashes))
	selectedOptionNumbers := make([]int, 0, len(selectedOptionHashes))
	for _, rawHash := range selectedOptionHashes {
		id := hex.EncodeToString(rawHash)
		selection := rpc.PollVoteSelection{ID: id}
		if option, ok := optionsByHash[id]; ok {
			selection.Name = option.Name
			selection.Number = option.Number
			selectedOptionNames = append(selectedOptionNames, option.Name)
			if option.Number > 0 {
				selectedOptionNumbers = append(selectedOptionNumbers, option.Number)
			}
		}
		selectedOptions = append(selectedOptions, selection)
		selectedOptionIDs = append(selectedOptionIDs, id)
	}
	return &rpc.PollVoteUpdate{
		SourceWaMsgID:         strings.TrimSpace(sourceWaMsgID),
		PollWaMsgID:           creation.CanonicalMessageID,
		PollChatID:            creation.ChatID,
		VoterWid:              voterWID,
		FromMe:                &fromMe,
		SelectedOptions:       selectedOptions,
		SelectedOptionIDs:     selectedOptionIDs,
		SelectedOptionNames:   selectedOptionNames,
		SelectedOptionNumbers: selectedOptionNumbers,
		InteractedAt:          interactedAt.UTC().Format(time.RFC3339Nano),
		ReceivedAt:            receivedAt.UTC().Format(time.RFC3339Nano),
	}
}

func (s *Server) pollRegistryAndAccount() (pollRegistry, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.polls == nil {
		return nil, "", errors.New("durable poll registry is not started")
	}
	accountID := s.pollAccountID
	if accountID == "" {
		return nil, "", errors.New("WhatsApp account identity is unavailable")
	}
	return s.polls, accountID, nil
}

func registerPendingOutboundPollCreation(
	ctx context.Context,
	registry pollRegistry,
	accountID string,
	chatID string,
	stanzaID string,
	raw *waE2E.Message,
) error {
	creationMessage := pollCreation(raw)
	if creationMessage == nil {
		return errors.New("outbound poll content is unavailable for pending registration")
	}
	createdAt := time.Now().UTC()
	canonicalMessageID := serializeMessageID(true, chatID, stanzaID, accountID)
	if canonicalMessageID == "" {
		return errors.New("outbound poll identity is unavailable for pending registration")
	}
	return registry.RegisterPendingOutboundCreation(ctx, pollCreationRecord{
		AccountID:                   accountID,
		CanonicalMessageID:          canonicalMessageID,
		StanzaID:                    stanzaID,
		ChatID:                      chatID,
		CreatorWID:                  accountID,
		Options:                     pollCreationOptionRecords(creationMessage),
		CreatedAt:                   createdAt,
		VoteHistoryStartedAt:        &createdAt,
		VoteReceiptHistoryStartedAt: &createdAt,
	})
}

func (s *Server) registerPollCreation(
	ctx context.Context,
	normalized rpc.NormalizedMessage,
	event *events.Message,
	raw *waE2E.Message,
) error {
	return s.registerPollCreationWithHistory(ctx, normalized, event, raw, true)
}

func (s *Server) registerHistoricalPollCreation(
	ctx context.Context,
	normalized rpc.NormalizedMessage,
	event *events.Message,
	raw *waE2E.Message,
) error {
	return s.registerPollCreationWithHistory(ctx, normalized, event, raw, false)
}

func (s *Server) registerPollCreationWithHistory(
	ctx context.Context,
	normalized rpc.NormalizedMessage,
	event *events.Message,
	raw *waE2E.Message,
	authoritativeHistory bool,
) error {
	creationMessage := pollCreation(raw)
	if creationMessage == nil && event != nil {
		creationMessage = pollCreation(event.RawMessage)
	}
	if creationMessage == nil {
		return nil
	}
	registry, accountID, err := s.pollRegistryAndAccount()
	if err != nil {
		return err
	}
	parsed, err := parseSerializedMessageID(normalized.ID)
	if err != nil {
		return fmt.Errorf("parse poll creation message id: %w", err)
	}
	options := pollCreationOptionRecords(creationMessage)
	creatorWID := normalized.AuthorWID
	if creatorWID == "" {
		creatorWID = normalized.SenderWID
	}
	if creatorWID == "" && parsed.fromMe {
		creatorWID = accountID
	}
	createdAt := time.Now().UTC()
	if parsedAt, parseErr := time.Parse(time.RFC3339Nano, normalized.Timestamp); parseErr == nil {
		createdAt = parsedAt.UTC()
	}
	var voteHistoryStartedAt *time.Time
	var voteReceiptHistoryStartedAt *time.Time
	if authoritativeHistory {
		startedAt := createdAt
		voteHistoryStartedAt = &startedAt
		voteReceiptHistoryStartedAt = &startedAt
	}
	return registry.RegisterCreation(ctx, pollCreationRecord{
		AccountID:                   accountID,
		CanonicalMessageID:          normalized.ID,
		StanzaID:                    parsed.stanzaID,
		ChatID:                      normalized.ChatID,
		CreatorWID:                  creatorWID,
		Options:                     options,
		CreatedAt:                   createdAt,
		VoteHistoryStartedAt:        voteHistoryStartedAt,
		VoteReceiptHistoryStartedAt: voteReceiptHistoryStartedAt,
	})
}

func pollCreationOptionRecords(creationMessage *waE2E.PollCreationMessage) []pollOptionRecord {
	if creationMessage == nil {
		return []pollOptionRecord{}
	}
	names := make([]string, 0, len(creationMessage.GetOptions()))
	for _, option := range creationMessage.GetOptions() {
		if name := strings.TrimSpace(option.GetOptionName()); name != "" {
			names = append(names, name)
		}
	}
	hashes := whatsmeow.HashPollOptions(names)
	options := make([]pollOptionRecord, 0, len(names))
	for index, name := range names {
		if index >= len(hashes) {
			break
		}
		options = append(options, pollOptionRecord{
			ID:     hex.EncodeToString(hashes[index]),
			Name:   name,
			Number: pollOptionNumber(name),
		})
	}
	return options
}

func pollUpdateMessage(message *waE2E.Message) *waE2E.PollUpdateMessage {
	if message == nil {
		return nil
	}
	if update := message.GetPollUpdateMessage(); update != nil {
		return update
	}
	for _, wrapped := range wrappedMessages(message) {
		if update := pollUpdateMessage(wrapped); update != nil {
			return update
		}
	}
	return nil
}

func (s *Server) publishParticipantChange(change rpc.NormalizedParticipantChangeEvent) {
	s.publish(rpc.Event{
		Type:              "participant_change",
		RawType:           "participant_change",
		ChatID:            change.ChatID,
		ParticipantChange: &change,
	})
}

func (s *Server) normalizeGroupInfoParticipantChanges(event *events.GroupInfo) []rpc.NormalizedParticipantChangeEvent {
	if event == nil {
		return []rpc.NormalizedParticipantChangeEvent{}
	}
	changes := make([]rpc.NormalizedParticipantChangeEvent, 0, 4)
	requesters, requestInfo := membershipRequestDetails(event)
	for _, input := range []struct {
		action string
		wids   []types.JID
	}{
		{action: "join", wids: event.Join},
		{action: "leave", wids: event.Leave},
		{action: "promote", wids: event.Promote},
		{action: "demote", wids: event.Demote},
		{action: "membership_request", wids: requesters},
	} {
		changes = append(changes, participantChanges(event, input.action, input.wids, requestInfo)...)
	}
	return changes
}

func participantChanges(event *events.GroupInfo, action string, wids []types.JID, requestInfo membershipRequestInfo) []rpc.NormalizedParticipantChangeEvent {
	affected := jidStrings(wids)
	if len(affected) == 0 {
		return nil
	}
	actorWid := ""
	if event.Sender != nil {
		actorWid = event.Sender.String()
	}
	if actorWid == "" && event.SenderPN != nil {
		actorWid = event.SenderPN.String()
	}
	timestamp := event.Timestamp
	if timestamp.IsZero() {
		timestamp = time.Now()
	}
	change := rpc.NormalizedParticipantChangeEvent{
		ID:           fmt.Sprintf("%s:%s:%s:%d", event.JID.String(), action, strings.Join(affected, ","), timestamp.Unix()),
		ChatID:       event.JID.String(),
		ActorWid:     actorWid,
		AffectedWIDs: affected,
		Action:       action,
		Timestamp:    timestamp.UTC().Format(time.RFC3339Nano),
	}
	if action == "membership_request" {
		change.RequestMethod = requestInfo.method
		change.RequestAttributeKeys = requestInfo.keys
	}
	return []rpc.NormalizedParticipantChangeEvent{change}
}

func (s *Server) journalMessageByID(messageID string) (journalMessage, bool, error) {
	parsed, err := parseSerializedMessageID(messageID)
	if err != nil {
		return journalMessage{}, false, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, entry := range s.messages[parsed.chat.String()] {
		if entry.message.ID == strings.TrimSpace(messageID) {
			return entry, true, nil
		}
	}
	return journalMessage{}, false, nil
}

func (s *Server) historyRequestAnchor(request rpc.SyncChatHistoryRequest) (types.MessageInfo, bool, error) {
	if request.ExactAnchor {
		seed := request.OldestMessage
		if seed == nil || seed.ChatID != request.ChatID {
			return types.MessageInfo{}, false, errors.New("exact history anchor must belong to this chat")
		}
		if strings.HasPrefix(seed.MessageID, "true_") || strings.HasPrefix(seed.MessageID, "false_") {
			parsed, err := parseSerializedMessageID(seed.MessageID)
			if err != nil || parsed.chat.String() != request.ChatID {
				return types.MessageInfo{}, false, errors.New("serialized anchor belongs to a different chat")
			}
		}
		return historySyncSeedMessageInfo(request.ChatID, seed)
	}
	oldest, ok, err := s.oldestMessageInfo(request.ChatID)
	if err != nil || ok || request.OldestMessage == nil {
		return oldest, ok, err
	}
	return historySyncSeedMessageInfo(request.ChatID, request.OldestMessage)
}

func (s *Server) oldestMessageInfo(chatID string) (types.MessageInfo, bool, error) {
	chat, err := parseJID(chatID)
	if err != nil {
		return types.MessageInfo{}, false, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	journal := s.messages[chat.String()]
	if len(journal) == 0 {
		return types.MessageInfo{}, false, nil
	}
	oldest := journal[0].info
	for _, entry := range journal[1:] {
		if entry.info.Timestamp.Before(oldest.Timestamp) {
			oldest = entry.info
		}
	}
	return oldest, true, nil
}

func historySyncSeedMessageInfo(chatID string, seed *rpc.ChatHistorySyncMessage) (types.MessageInfo, bool, error) {
	if seed == nil {
		return types.MessageInfo{}, false, nil
	}
	messageID := strings.TrimSpace(seed.MessageID)
	if messageID == "" {
		return types.MessageInfo{}, false, errors.New("oldestMessage.messageId is required")
	}
	chat, err := parseJID(firstNonEmpty(seed.ChatID, chatID))
	if err != nil {
		return types.MessageInfo{}, false, err
	}
	fromMe := seed.FromMe
	senderWid := strings.TrimSpace(seed.SenderWid)
	if strings.HasPrefix(messageID, "true_") || strings.HasPrefix(messageID, "false_") {
		parsed, err := parseSerializedMessageID(messageID)
		if err != nil {
			return types.MessageInfo{}, false, err
		}
		messageID = parsed.stanzaID
		fromMe = parsed.fromMe
		if strings.TrimSpace(seed.ChatID) == "" {
			chat = parsed.chat
		}
		if senderWid == "" && !parsed.sender.IsEmpty() {
			senderWid = parsed.sender.String()
		}
	}
	timestampRaw := strings.TrimSpace(seed.Timestamp)
	if timestampRaw == "" {
		return types.MessageInfo{}, false, errors.New("oldestMessage.timestamp is required")
	}
	timestamp, err := time.Parse(time.RFC3339Nano, timestampRaw)
	if err != nil {
		return types.MessageInfo{}, false, fmt.Errorf("invalid oldestMessage.timestamp %q: %w", seed.Timestamp, err)
	}
	sender := types.EmptyJID
	if senderWid != "" {
		sender, err = parseJID(senderWid)
		if err != nil {
			return types.MessageInfo{}, false, err
		}
	} else if !fromMe && chat.Server != types.GroupServer {
		sender = chat
	}
	return types.MessageInfo{
		MessageSource: types.MessageSource{
			Chat:     chat,
			Sender:   sender,
			IsFromMe: fromMe,
			IsGroup:  chat.Server == types.GroupServer,
		},
		ID:        types.MessageID(messageID),
		Timestamp: timestamp.UTC(),
	}, true, nil
}

func (s *Server) normalizeMessage(event *events.Message, history bool) rpc.NormalizedMessage {
	currentBotWid := s.currentBotWid()
	currentBotWids := s.currentBotAliasStrings()
	return normalizeMessageWithTargetResolver(event, history, currentBotWid, currentBotWids, s.resolveMessageKeyTargetID)
}

func normalizeMessage(event *events.Message, history bool, currentBotWid string, currentBotWids []string) rpc.NormalizedMessage {
	return normalizeMessageWithTargetResolver(event, history, currentBotWid, currentBotWids, nil)
}

type messageKeyTargetResolver func(*events.Message, *waCommon.MessageKey, string) string

func normalizeMessageWithTargetResolver(
	event *events.Message,
	history bool,
	currentBotWid string,
	currentBotWids []string,
	targetResolver messageKeyTargetResolver,
) rpc.NormalizedMessage {
	if event == nil {
		return rpc.NormalizedMessage{}
	}
	if len(currentBotWids) == 0 && strings.TrimSpace(currentBotWid) != "" {
		currentBotWids = []string{strings.TrimSpace(currentBotWid)}
	}
	if targetResolver == nil {
		targetResolver = func(event *events.Message, key *waCommon.MessageKey, fallbackChatID string) string {
			return resolveMessageKeyTargetID(event, key, fallbackChatID, currentBotWid, currentBotWids)
		}
	}
	chatID := event.Info.Chat.String()
	senderWid := event.Info.Sender.String()
	if senderWid == "" && event.Info.IsFromMe {
		senderWid = currentBotWid
	}
	body := normalizedMessageBody(event)
	messageType := messageType(event)
	payload := normalizedMessagePayload(event)
	media, mediaMimeType := normalizedMessageMedia(event)
	contextInfo := normalizedMessageContextInfo(event)
	var preview *rpc.NormalizedLinkPreview
	for _, candidate := range eventMessageCandidates(event) {
		if preview = archivedLinkPreview(candidate); preview != nil {
			break
		}
	}
	messageID := serializeMessageID(event.Info.IsFromMe, chatID, string(event.Info.ID), senderWid)
	var protocolReply *rpc.NormalizedMessageReply
	if protocol := firstProtocolMessage(event); protocol != nil {
		switch protocol.GetType() {
		case waE2E.ProtocolMessage_MESSAGE_EDIT:
			if edited := protocol.GetEditedMessage(); edited != nil {
				targetID := targetResolver(event, protocol.GetKey(), chatID)
				if targetID == "" {
					break
				}
				body = messageBody(edited)
				messageType = messageTypeForMessage(edited)
				media, mediaMimeType = messageMedia(edited)
				payload = normalizedMessagePayloadForMessage(edited)
				contextInfo = messageContextInfo(edited)
				preview = archivedLinkPreview(edited)
				messageID = targetID
				if isPrivateMessageKeyChat(event.Info.Chat) {
					if target, err := parseSerializedMessageID(targetID); err == nil {
						chatID = target.chat.String()
					}
				}
			}
		case waE2E.ProtocolMessage_REVOKE:
			payload = nil
			if targetID := targetResolver(event, protocol.GetKey(), chatID); targetID != "" {
				messageType = "message_deleted"
				body = "Message deleted"
				protocolReply = &rpc.NormalizedMessageReply{MessageID: targetID}
			}
		case waE2E.ProtocolMessage_EPHEMERAL_SETTING:
			payload = nil
			messageType = "disappearing_messages"
			if protocol.GetEphemeralExpiration() == 0 {
				body = "Disappearing messages were turned off"
			} else {
				body = fmt.Sprintf("Disappearing messages were set to %s", formatProtocolDuration(protocol.GetEphemeralExpiration()))
			}
		}
	}
	native, nativeBody := nativeMessageContent(event.Message, 0)
	if native == nil {
		native, nativeBody = nativeMessageContent(event.RawMessage, 0)
	}
	if native != nil {
		if native.Kind == "rich-table" && (event.Info.MsgBotInfo.EditType == types.EditTypeFirst || event.Info.MsgBotInfo.EditType == types.EditTypeInner) {
			native = nil
		} else {
			messageType = native.Kind
			body = nativeBody
			if native.Kind == "rich-table" && event.Info.MsgBotInfo.EditTargetID != "" {
				messageID = serializeMessageID(event.Info.IsFromMe, chatID, event.Info.MsgBotInfo.EditTargetID, senderWid)
			}
		}
	}
	context := "private"
	if event.Info.IsGroup || strings.HasSuffix(chatID, "@g.us") {
		context = "group"
	}
	timestamp := event.Info.Timestamp
	if timestamp.IsZero() {
		timestamp = time.Now()
	}
	return rpc.NormalizedMessage{
		ID:                messageID,
		ChatID:            chatID,
		AuthorWID:         senderWid,
		SenderWID:         senderWid,
		SenderDisplayName: strings.TrimSpace(event.Info.PushName),
		FromMe:            event.Info.IsFromMe,
		Timestamp:         timestamp.UTC().Format(time.RFC3339Nano),
		Type:              messageType,
		Body:              body,
		Payload:           payload,
		NativeContent:     native,
		HasMedia:          media != nil || messageType == "sticker_pack" || messageHasInlineCardJPEG(event.Message) || messageHasInlineCardJPEG(event.RawMessage) || messageHasInlineCardJPEG(event.SourceWebMsg.GetMessage()),
		Media:             media,
		Links:             extractMessageLinks(body),
		IsHistoryMessage:  history,
		MediaMimeType:     mediaMimeType,
		ReplyTo:           firstNormalizedReply(protocolReply, normalizedMessageReply(contextInfo, chatID, currentBotWids)),
		AlbumAssociation:  normalizedAlbumAssociation(event, messageType),
		Mentions:          normalizedMessageMentions(body, contextInfo, currentBotWids, event.IsBotInvoke),
		Reaction:          normalizedMessageReaction(event, chatID, targetResolver),
		Context:           context,
		Privacy:           normalizedMessagePrivacy(event, contextInfo),
		ArchiveContent:    archivedMessageContent(contextInfo, preview, messageType),
	}
}

// normalizedMessagePrivacy reports whether WhatsApp delivered the message view-once or as a disappearing message.
// It reads the unwrap flags and also the message itself, because a replayed or history message may arrive wrapped.
func normalizedMessagePrivacy(event *events.Message, contextInfo *waE2E.ContextInfo) *rpc.NormalizedMessagePrivacy {
	privacy := &rpc.NormalizedMessagePrivacy{
		ViewOnce:     event.IsViewOnce || event.IsViewOnceV2 || event.IsViewOnceV2Extension,
		Disappearing: event.IsEphemeral || contextInfo.GetExpiration() > 0 || event.SourceWebMsg.GetEphemeralDuration() > 0,
	}
	for _, message := range eventMessageCandidates(event) {
		viewOnce, disappearing := messageDeliveryPrivacy(message, 0)
		privacy.ViewOnce = privacy.ViewOnce || viewOnce
		privacy.Disappearing = privacy.Disappearing || disappearing
	}
	return privacy
}

func messageDeliveryPrivacy(message *waE2E.Message, depth int) (viewOnce bool, disappearing bool) {
	if message == nil || depth > 4 {
		return false, false
	}
	viewOnce = message.GetViewOnceMessage() != nil || message.GetViewOnceMessageV2() != nil ||
		message.GetViewOnceMessageV2Extension() != nil || message.GetImageMessage().GetViewOnce() ||
		message.GetVideoMessage().GetViewOnce() || message.GetAudioMessage().GetViewOnce() ||
		message.GetExtendedTextMessage().GetViewOnce()
	disappearing = message.GetEphemeralMessage() != nil || messageContextInfo(message).GetExpiration() > 0
	for _, wrapped := range wrappedMessages(message) {
		innerViewOnce, innerDisappearing := messageDeliveryPrivacy(wrapped, depth+1)
		viewOnce = viewOnce || innerViewOnce
		disappearing = disappearing || innerDisappearing
	}
	return viewOnce, disappearing
}

func firstProtocolMessage(event *events.Message) *waE2E.ProtocolMessage {
	if event == nil {
		return nil
	}
	for _, message := range eventMessageCandidates(event) {
		if protocol := protocolMessage(message); protocol != nil {
			return protocol
		}
	}
	return nil
}

func protocolMessage(message *waE2E.Message) *waE2E.ProtocolMessage {
	if message == nil {
		return nil
	}
	if protocol := message.GetProtocolMessage(); protocol != nil {
		return protocol
	}
	for _, wrapped := range wrappedMessages(message) {
		if protocol := protocolMessage(wrapped); protocol != nil {
			return protocol
		}
	}
	return nil
}

func (s *Server) resolveMessageKeyTargetID(event *events.Message, key *waCommon.MessageKey, fallbackChatID string) string {
	if event == nil || key == nil || strings.TrimSpace(key.GetID()) == "" {
		return ""
	}
	chatID := messageKeyTargetChat(event, key, fallbackChatID)
	if !event.Info.IsGroup && isPrivateMessageKeyChat(event.Info.Chat) {
		var fromMe *bool
		if key.FromMe != nil {
			relative := event.Info.IsFromMe == key.GetFromMe()
			fromMe = &relative
		}
		if id := s.journalMessageID(chatID, key.GetID(), fromMe); id != "" {
			return id
		}
		alternate := event.Info.SenderAlt
		if event.Info.IsFromMe {
			alternate = event.Info.RecipientAlt
		}
		if isPrivateMessageKeyChat(alternate) && alternate.Server != event.Info.Chat.Server {
			if id := s.journalMessageID(alternate.ToNonAD().String(), key.GetID(), fromMe); id != "" {
				return id
			}
		}
	} else if id := s.journalCanonicalMessageID(chatID, key.GetID()); id != "" {
		return id
	}
	return resolveMessageKeyTargetID(event, key, fallbackChatID, s.currentBotWid(), s.currentBotAliasStrings())
}

func isPrivateMessageKeyChat(chat types.JID) bool {
	return chat.Server == types.DefaultUserServer || chat.Server == types.LegacyUserServer || chat.Server == types.HiddenUserServer
}

func messageKeyTargetChat(event *events.Message, key *waCommon.MessageKey, fallbackChatID string) string {
	// In private chats the key's remote address is the peer from the actor's perspective.
	// The message envelope already names the conversation from this account's perspective.
	if !event.Info.IsGroup && isPrivateMessageKeyChat(event.Info.Chat) {
		return event.Info.Chat.ToNonAD().String()
	}
	return firstNonEmpty(key.GetRemoteJID(), fallbackChatID)
}

func (s *Server) journalCanonicalMessageID(chatID string, stanzaID string) string {
	return s.journalMessageID(chatID, stanzaID, nil)
}

func (s *Server) journalMessageID(chatID string, stanzaID string, fromMe *bool) string {
	chatID = strings.TrimSpace(chatID)
	stanzaID = strings.TrimSpace(stanzaID)
	if chatID == "" || stanzaID == "" {
		return ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	entries := s.messages[chatID]
	for idx := len(entries) - 1; idx >= 0; idx-- {
		entry := entries[idx]
		if fromMe != nil && entry.message.FromMe != *fromMe {
			continue
		}
		if strings.TrimSpace(string(entry.info.ID)) == stanzaID {
			return entry.message.ID
		}
		parsed, err := parseSerializedMessageID(entry.message.ID)
		if err == nil && parsed.stanzaID == stanzaID {
			return entry.message.ID
		}
	}
	return ""
}

func resolveMessageKeyTargetID(
	event *events.Message,
	key *waCommon.MessageKey,
	fallbackChatID string,
	currentBotWid string,
	currentBotWids []string,
) string {
	if event == nil || key == nil || strings.TrimSpace(key.GetID()) == "" {
		return ""
	}
	chatID := messageKeyTargetChat(event, key, fallbackChatID)
	if chatID == "" {
		return ""
	}
	isGroup := event.Info.IsGroup || strings.HasSuffix(chatID, "@g.us")
	if !isGroup {
		return serializeMessageID(event.Info.IsFromMe == key.GetFromMe(), chatID, key.GetID(), "")
	}
	actorWid := strings.TrimSpace(event.Info.Sender.String())
	if actorWid == "" && event.Info.IsFromMe {
		actorWid = strings.TrimSpace(currentBotWid)
	}
	targetAuthorWid := strings.TrimSpace(key.GetParticipant())
	targetFromMe := false
	if key.GetFromMe() {
		targetAuthorWid = actorWid
		targetFromMe = event.Info.IsFromMe || containsString(currentBotWids, targetAuthorWid)
	} else {
		if targetAuthorWid == "" {
			return ""
		}
		targetFromMe = containsString(currentBotWids, targetAuthorWid)
	}
	if targetAuthorWid == "" {
		return ""
	}
	return serializeMessageID(targetFromMe, chatID, key.GetID(), targetAuthorWid)
}

func firstNormalizedReply(replies ...*rpc.NormalizedMessageReply) *rpc.NormalizedMessageReply {
	for _, reply := range replies {
		if reply != nil {
			return reply
		}
	}
	return nil
}

func formatProtocolDuration(seconds uint32) string {
	duration := time.Duration(seconds) * time.Second
	switch {
	case duration%(24*time.Hour) == 0:
		return fmt.Sprintf("%d days", int(duration/(24*time.Hour)))
	case duration%time.Hour == 0:
		return fmt.Sprintf("%d hours", int(duration/time.Hour))
	default:
		return duration.String()
	}
}

func normalizedMessagePayload(event *events.Message) *rpc.NormalizedMessagePayload {
	for _, message := range eventMessageCandidates(event) {
		if payload := normalizedMessagePayloadForMessage(message); payload != nil {
			return payload
		}
	}
	return nil
}

func normalizedMessagePayloadForMessage(message *waE2E.Message) *rpc.NormalizedMessagePayload {
	if poll := normalizedPollPayload(message); poll != nil {
		return &rpc.NormalizedMessagePayload{Version: 1, Kind: "poll", Poll: poll}
	}
	if event := normalizedEventPayload(message); event != nil {
		return &rpc.NormalizedMessagePayload{Version: 1, Kind: "event", Event: event}
	}
	if location := normalizedLocationPayload(message); location != nil {
		return &rpc.NormalizedMessagePayload{Version: 1, Kind: "location", Location: location}
	}
	if contacts := normalizedContactPayload(message); len(contacts) > 0 {
		return &rpc.NormalizedMessagePayload{Version: 1, Kind: "contacts", Contacts: contacts}
	}
	if response := normalizedInteractiveResponsePayload(message); response != nil {
		return &rpc.NormalizedMessagePayload{Version: 1, Kind: "interactive_response", Response: response}
	}
	if payload := archiveCardPayload(message); payload != nil {
		return payload
	}
	return nil
}

func normalizedPollPayload(message *waE2E.Message) *rpc.NormalizedPollPayload {
	if message == nil {
		return nil
	}
	for _, wrapped := range wrappedMessages(message) {
		if payload := normalizedPollPayload(wrapped); payload != nil {
			return payload
		}
	}
	poll := pollCreation(message)
	if poll == nil {
		return nil
	}
	question := strings.TrimSpace(poll.GetName())
	if question == "" {
		return nil
	}
	options := make([]rpc.NormalizedPollOption, 0, len(poll.GetOptions()))
	for index, option := range poll.GetOptions() {
		name := strings.TrimSpace(option.GetOptionName())
		if name == "" {
			continue
		}
		digest := sha256.Sum256([]byte(name))
		options = append(options, rpc.NormalizedPollOption{
			ID:      hex.EncodeToString(digest[:]),
			Name:    name,
			Ordinal: index + 1,
		})
	}
	payload := &rpc.NormalizedPollPayload{
		Question:               question,
		Options:                options,
		SelectableOptionsCount: int(poll.GetSelectableOptionsCount()),
		AllowAddOption:         poll.GetAllowAddOption(),
		HideParticipantName:    poll.GetHideParticipantName(),
	}
	if poll.EndTime != nil {
		payload.EndsAt = normalizedUnixTimestamp(poll.GetEndTime())
	}
	if poll.PollType != nil {
		payload.PollType = strings.ToLower(poll.GetPollType().String())
	}
	return payload
}

func normalizedEventPayload(message *waE2E.Message) *rpc.NormalizedEventPayload {
	if message == nil {
		return nil
	}
	for _, wrapped := range wrappedMessages(message) {
		if payload := normalizedEventPayload(wrapped); payload != nil {
			return payload
		}
	}
	event := message.GetEventMessage()
	if event == nil {
		return nil
	}
	title := strings.TrimSpace(event.GetName())
	if title == "" {
		return nil
	}
	payload := &rpc.NormalizedEventPayload{
		Title:              title,
		Description:        strings.TrimSpace(event.GetDescription()),
		Location:           normalizedStaticLocation(event.GetLocation()),
		JoinLink:           normalizedHTTPURL(event.GetJoinLink()),
		Cancelled:          event.GetIsCanceled(),
		ExtraGuestsAllowed: event.GetExtraGuestsAllowed(),
	}
	if event.StartTime != nil {
		payload.StartsAt = normalizedUnixTimestamp(event.GetStartTime())
	}
	if event.EndTime != nil {
		payload.EndsAt = normalizedUnixTimestamp(event.GetEndTime())
	}
	if event.ReminderOffsetSec != nil && event.GetReminderOffsetSec() >= 0 {
		value := event.GetReminderOffsetSec()
		payload.ReminderOffsetSeconds = &value
	}
	return payload
}

func normalizedLocationPayload(message *waE2E.Message) *rpc.NormalizedLocationPayload {
	if message == nil {
		return nil
	}
	for _, wrapped := range wrappedMessages(message) {
		if payload := normalizedLocationPayload(wrapped); payload != nil {
			return payload
		}
	}
	if location := message.GetLocationMessage(); location != nil {
		base := normalizedStaticLocation(location)
		if base == nil {
			return nil
		}
		return &rpc.NormalizedLocationPayload{
			NormalizedLocation: *base,
			Live:               location.GetIsLive(),
		}
	}
	if location := message.GetLiveLocationMessage(); location != nil {
		base := normalizedLiveLocation(location)
		if base == nil {
			return nil
		}
		payload := &rpc.NormalizedLocationPayload{
			NormalizedLocation: *base,
			Live:               true,
		}
		if location.SequenceNumber != nil && location.GetSequenceNumber() >= 0 {
			value := location.GetSequenceNumber()
			payload.SequenceNumber = &value
		}
		return payload
	}
	return nil
}

func normalizedStaticLocation(location *waE2E.LocationMessage) *rpc.NormalizedLocation {
	if location == nil {
		return nil
	}
	payload := &rpc.NormalizedLocation{
		Name:        strings.TrimSpace(location.GetName()),
		Address:     strings.TrimSpace(location.GetAddress()),
		Description: strings.TrimSpace(location.GetComment()),
		URL:         normalizedHTTPURL(location.GetURL()),
	}
	if location.DegreesLatitude != nil {
		value := location.GetDegreesLatitude()
		if normalizedCoordinate(value, -90, 90) {
			payload.Latitude = &value
		}
	}
	if location.DegreesLongitude != nil {
		value := location.GetDegreesLongitude()
		if normalizedCoordinate(value, -180, 180) {
			payload.Longitude = &value
		}
	}
	if location.AccuracyInMeters != nil {
		value := float64(location.GetAccuracyInMeters())
		payload.AccuracyMeters = &value
	}
	if location.SpeedInMps != nil {
		value := float64(location.GetSpeedInMps())
		if normalizedNonNegativeNumber(value) {
			payload.SpeedMetersPerSecond = &value
		}
	}
	if location.DegreesClockwiseFromMagneticNorth != nil {
		value := float64(location.GetDegreesClockwiseFromMagneticNorth())
		if value <= 360 {
			payload.HeadingDegrees = &value
		}
	}
	if !hasNormalizedLocation(payload) {
		return nil
	}
	return payload
}

func normalizedLiveLocation(location *waE2E.LiveLocationMessage) *rpc.NormalizedLocation {
	if location == nil {
		return nil
	}
	payload := &rpc.NormalizedLocation{Description: strings.TrimSpace(location.GetCaption())}
	if location.DegreesLatitude != nil {
		value := location.GetDegreesLatitude()
		if normalizedCoordinate(value, -90, 90) {
			payload.Latitude = &value
		}
	}
	if location.DegreesLongitude != nil {
		value := location.GetDegreesLongitude()
		if normalizedCoordinate(value, -180, 180) {
			payload.Longitude = &value
		}
	}
	if location.AccuracyInMeters != nil {
		value := float64(location.GetAccuracyInMeters())
		payload.AccuracyMeters = &value
	}
	if location.SpeedInMps != nil {
		value := float64(location.GetSpeedInMps())
		if normalizedNonNegativeNumber(value) {
			payload.SpeedMetersPerSecond = &value
		}
	}
	if location.DegreesClockwiseFromMagneticNorth != nil {
		value := float64(location.GetDegreesClockwiseFromMagneticNorth())
		if value <= 360 {
			payload.HeadingDegrees = &value
		}
	}
	if !hasNormalizedLocation(payload) {
		return nil
	}
	return payload
}

func normalizedCoordinate(value float64, minimum float64, maximum float64) bool {
	return !math.IsNaN(value) && !math.IsInf(value, 0) && value >= minimum && value <= maximum
}

func normalizedNonNegativeNumber(value float64) bool {
	return !math.IsNaN(value) && !math.IsInf(value, 0) && value >= 0
}

func hasNormalizedLocation(location *rpc.NormalizedLocation) bool {
	return location != nil && (location.Latitude != nil || location.Longitude != nil ||
		location.Name != "" || location.Address != "" || location.Description != "" || location.URL != "" ||
		location.AccuracyMeters != nil || location.SpeedMetersPerSecond != nil || location.HeadingDegrees != nil)
}

func normalizedContactPayload(message *waE2E.Message) []rpc.NormalizedContactPayload {
	if message == nil {
		return nil
	}
	for _, wrapped := range wrappedMessages(message) {
		if payload := normalizedContactPayload(wrapped); len(payload) > 0 {
			return payload
		}
	}
	if contact := message.GetContactMessage(); contact != nil {
		return []rpc.NormalizedContactPayload{normalizedContact(contact)}
	}
	if contacts := message.GetContactsArrayMessage(); contacts != nil {
		result := make([]rpc.NormalizedContactPayload, 0, len(contacts.GetContacts()))
		for _, contact := range contacts.GetContacts() {
			if contact != nil {
				result = append(result, normalizedContact(contact))
			}
		}
		return result
	}
	return nil
}

func normalizedContact(contact *waE2E.ContactMessage) rpc.NormalizedContactPayload {
	vcard := strings.TrimSpace(contact.GetVcard())
	return rpc.NormalizedContactPayload{
		DisplayName: strings.TrimSpace(contact.GetDisplayName()),
		Phones:      vcardPhones(vcard),
		VCard:       vcard,
		SelfContact: contact.GetIsSelfContact(),
	}
}

func vcardPhones(vcard string) []string {
	if vcard == "" {
		return []string{}
	}
	unfolded := strings.NewReplacer("\r\n ", "", "\r\n\t", "", "\n ", "", "\n\t", "").Replace(vcard)
	phones := make([]string, 0, 2)
	seen := make(map[string]struct{})
	for _, line := range strings.Split(unfolded, "\n") {
		name, value, found := strings.Cut(strings.TrimSpace(line), ":")
		if !found || !strings.EqualFold(strings.SplitN(name, ";", 2)[0], "TEL") {
			continue
		}
		phone := strings.TrimSpace(value)
		if phone == "" {
			continue
		}
		if _, exists := seen[phone]; exists {
			continue
		}
		seen[phone] = struct{}{}
		phones = append(phones, phone)
	}
	return phones
}

func normalizedInteractiveResponsePayload(message *waE2E.Message) *rpc.NormalizedInteractiveResponsePayload {
	if message == nil {
		return nil
	}
	for _, wrapped := range wrappedMessages(message) {
		if payload := normalizedInteractiveResponsePayload(wrapped); payload != nil {
			return payload
		}
	}
	if reply := nativeChoiceReply(message.GetInteractiveResponseMessage()); reply != nil {
		return reply
	}
	if response := message.GetButtonsResponseMessage(); response != nil {
		return &rpc.NormalizedInteractiveResponsePayload{
			ControlType:   "button",
			SelectedID:    strings.TrimSpace(response.GetSelectedButtonID()),
			SelectedLabel: strings.TrimSpace(response.GetSelectedDisplayText()),
		}
	}
	if response := message.GetListResponseMessage(); response != nil {
		return &rpc.NormalizedInteractiveResponsePayload{
			ControlType:   "list",
			SelectedID:    strings.TrimSpace(response.GetSingleSelectReply().GetSelectedRowID()),
			SelectedLabel: strings.TrimSpace(response.GetTitle()),
		}
	}
	if response := message.GetTemplateButtonReplyMessage(); response != nil {
		payload := &rpc.NormalizedInteractiveResponsePayload{
			ControlType:   "template",
			SelectedID:    strings.TrimSpace(response.GetSelectedID()),
			SelectedLabel: strings.TrimSpace(response.GetSelectedDisplayText()),
		}
		if response.SelectedIndex != nil {
			value := int(response.GetSelectedIndex())
			payload.SelectedIndex = &value
		}
		return payload
	}
	return nil
}

func normalizedUnixTimestamp(value int64) string {
	if value <= 0 {
		return ""
	}
	if value > 100_000_000_000 {
		return time.UnixMilli(value).UTC().Format(time.RFC3339Nano)
	}
	return time.Unix(value, 0).UTC().Format(time.RFC3339Nano)
}

func normalizedHTTPURL(value string) string {
	parsed, err := url.Parse(strings.TrimSpace(value))
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return ""
	}
	return parsed.String()
}

func normalizedMessageBody(event *events.Message) string {
	if event == nil {
		return ""
	}
	return firstNonEmpty(
		messageBody(event.Message),
		messageBody(event.RawMessage),
		messageBody(event.SourceWebMsg.GetMessage()),
	)
}

func messageBody(message *waE2E.Message) string {
	if message == nil {
		return ""
	}
	for _, wrapped := range wrappedMessages(message) {
		if text := messageBody(wrapped); text != "" {
			return text
		}
	}
	if text := strings.TrimSpace(message.GetConversation()); text != "" {
		return text
	}
	if extended := message.GetExtendedTextMessage(); extended != nil {
		return strings.TrimSpace(extended.GetText())
	}
	if image := message.GetImageMessage(); image != nil {
		return strings.TrimSpace(image.GetCaption())
	}
	if video := message.GetVideoMessage(); video != nil {
		return strings.TrimSpace(video.GetCaption())
	}
	if video := message.GetPtvMessage(); video != nil {
		return strings.TrimSpace(video.GetCaption())
	}
	if document := message.GetDocumentMessage(); document != nil {
		return strings.TrimSpace(document.GetCaption())
	}
	if contact := message.GetContactMessage(); contact != nil {
		return strings.TrimSpace(contact.GetDisplayName())
	}
	if contacts := message.GetContactsArrayMessage(); contacts != nil {
		if text := strings.TrimSpace(contacts.GetDisplayName()); text != "" {
			return text
		}
		names := make([]string, 0, len(contacts.GetContacts()))
		for _, contact := range contacts.GetContacts() {
			if name := strings.TrimSpace(contact.GetDisplayName()); name != "" {
				names = append(names, name)
			}
		}
		return strings.Join(names, ", ")
	}
	if location := message.GetLocationMessage(); location != nil {
		return firstNonEmpty(location.GetName(), location.GetAddress(), location.GetComment(), location.GetURL())
	}
	if location := message.GetLiveLocationMessage(); location != nil {
		return strings.TrimSpace(location.GetCaption())
	}
	if reaction := message.GetReactionMessage(); reaction != nil {
		return strings.TrimSpace(reaction.GetText())
	}
	if poll := pollCreation(message); poll != nil {
		return strings.TrimSpace(poll.GetName())
	}
	if event := message.GetEventMessage(); event != nil {
		return firstNonEmpty(event.GetName(), event.GetDescription())
	}
	if pack := message.GetStickerPackMessage(); pack != nil {
		return strings.TrimSpace(pack.GetCaption())
	}
	if reply := message.GetInteractiveResponseMessage(); reply != nil {
		return strings.TrimSpace(reply.GetBody().GetText())
	}
	if response := message.GetButtonsResponseMessage(); response != nil {
		return firstNonEmpty(response.GetSelectedDisplayText(), response.GetSelectedButtonID())
	}
	if response := message.GetListResponseMessage(); response != nil {
		return firstNonEmpty(response.GetTitle(), response.GetDescription(), response.GetSingleSelectReply().GetSelectedRowID())
	}
	if response := message.GetTemplateButtonReplyMessage(); response != nil {
		return firstNonEmpty(response.GetSelectedDisplayText(), response.GetSelectedID())
	}
	if text := archiveCardBody(message); text != "" {
		return text
	}
	return ""
}

func messageType(event *events.Message) string {
	if event == nil {
		return "unknown"
	}
	if kind := messageTypeForMessage(event.Message); kind != "unknown" {
		return kind
	}
	if kind := messageTypeForMessage(event.RawMessage); kind != "unknown" {
		return kind
	}
	if kind := messageTypeForMessage(event.SourceWebMsg.GetMessage()); kind != "unknown" {
		return kind
	}
	if event.Info.Type != "" {
		return event.Info.Type
	}
	return "unknown"
}

func normalizedMessageMedia(event *events.Message) (*rpc.NormalizedMessageMediaMetadata, string) {
	for _, message := range eventMessageCandidates(event) {
		if media, mimeType := messageMedia(message); media != nil {
			return media, mimeType
		}
	}
	return nil, ""
}

func messageTypeForMessage(message *waE2E.Message) string {
	if message == nil {
		return "unknown"
	}
	for _, wrapped := range wrappedMessages(message) {
		if kind := messageTypeForMessage(wrapped); kind != "unknown" {
			return kind
		}
	}
	switch {
	case message.GetConversation() != "":
		return "chat"
	case message.GetExtendedTextMessage() != nil:
		return "chat"
	case message.GetImageMessage() != nil:
		return "image"
	case message.GetVideoMessage() != nil:
		return "video"
	case message.GetPtvMessage() != nil:
		return "video"
	case message.GetAudioMessage() != nil && message.GetAudioMessage().GetPTT():
		return "ptt"
	case message.GetAudioMessage() != nil:
		return "audio"
	case message.GetDocumentMessage() != nil:
		return "document"
	case message.GetStickerMessage() != nil:
		return "sticker"
	case message.GetStickerPackMessage() != nil:
		return "sticker_pack"
	case message.GetContactMessage() != nil:
		return "vcard"
	case message.GetContactsArrayMessage() != nil:
		return "multi_vcard"
	case message.GetLocationMessage() != nil:
		return "location"
	case message.GetLiveLocationMessage() != nil:
		return "location"
	case message.GetReactionMessage() != nil:
		return "reaction"
	case message.GetAlbumMessage() != nil:
		return "album"
	case pollUpdateMessage(message) != nil:
		return "poll_update"
	case pollCreation(message) != nil:
		return "poll_creation"
	case message.GetEventMessage() != nil:
		return "scheduled_event_creation"
	case message.GetInteractiveResponseMessage() != nil:
		return "interactive_response"
	case message.GetButtonsResponseMessage() != nil:
		return "buttons_response"
	case message.GetListResponseMessage() != nil:
		return "list_response"
	case message.GetTemplateButtonReplyMessage() != nil:
		return "template_button_reply"
	case message.GetMessageHistoryBundle() != nil:
		return "message_history_bundle"
	case message.GetButtonsMessage() != nil:
		return "buttons"
	case message.GetListMessage() != nil:
		return "list"
	case message.GetTemplateMessage() != nil:
		return "template"
	case message.GetInteractiveMessage() != nil:
		return "interactive"
	case message.GetGroupInviteMessage() != nil:
		return "group_invite"
	case message.GetCallLogMesssage() != nil:
		return "call_log"
	case message.GetScheduledCallCreationMessage() != nil:
		return "scheduled_call"
	case message.GetProductMessage() != nil:
		return "product"
	case message.GetOrderMessage() != nil:
		return "order"
	case message.GetProtocolMessage() != nil:
		return "protocol"
	default:
		return "unknown"
	}
}

func wrappedMessages(message *waE2E.Message) []*waE2E.Message {
	if message == nil {
		return nil
	}
	candidates := []*waE2E.Message{
		message.GetDeviceSentMessage().GetMessage(),
		message.GetBotInvokeMessage().GetMessage(),
		message.GetEphemeralMessage().GetMessage(),
		message.GetViewOnceMessage().GetMessage(),
		message.GetViewOnceMessageV2().GetMessage(),
		message.GetViewOnceMessageV2Extension().GetMessage(),
		message.GetDocumentWithCaptionMessage().GetMessage(),
		message.GetEditedMessage().GetMessage(),
		message.GetLottieStickerMessage().GetMessage(),
	}
	wrapped := make([]*waE2E.Message, 0, len(candidates))
	for _, candidate := range candidates {
		if candidate != nil {
			wrapped = append(wrapped, candidate)
		}
	}
	return wrapped
}

func pollCreation(message *waE2E.Message) *waE2E.PollCreationMessage {
	if message == nil {
		return nil
	}
	for _, candidate := range []*waE2E.PollCreationMessage{
		message.GetPollCreationMessage(),
		message.GetPollCreationMessageV2(),
		message.GetPollCreationMessageV3(),
		message.GetPollCreationMessageV5(),
		message.GetPollCreationMessageV6(),
	} {
		if candidate != nil {
			return candidate
		}
	}
	return nil
}

func messageMedia(message *waE2E.Message) (*rpc.NormalizedMessageMediaMetadata, string) {
	if message == nil {
		return nil, ""
	}
	for _, wrapped := range wrappedMessages(message) {
		if media, mimeType := messageMedia(wrapped); media != nil {
			return media, mimeType
		}
	}
	if image := message.GetImageMessage(); image != nil {
		mimeType := image.GetMimetype()
		return &rpc.NormalizedMessageMediaMetadata{
			MimeType:  mimeType,
			SizeBytes: image.GetFileLength(),
			Width:     image.GetWidth(),
			Height:    image.GetHeight(),
		}, mimeType
	}
	video := message.GetVideoMessage()
	if video == nil {
		video = message.GetPtvMessage()
	}
	if video != nil {
		mimeType := video.GetMimetype()
		return &rpc.NormalizedMessageMediaMetadata{
			MimeType:        mimeType,
			SizeBytes:       video.GetFileLength(),
			Width:           video.GetWidth(),
			Height:          video.GetHeight(),
			DurationSeconds: video.GetSeconds(),
		}, mimeType
	}
	if audio := message.GetAudioMessage(); audio != nil {
		mimeType := audio.GetMimetype()
		return &rpc.NormalizedMessageMediaMetadata{
			MimeType:        mimeType,
			SizeBytes:       audio.GetFileLength(),
			DurationSeconds: audio.GetSeconds(),
		}, mimeType
	}
	if document := message.GetDocumentMessage(); document != nil {
		mimeType := document.GetMimetype()
		return &rpc.NormalizedMessageMediaMetadata{
			Filename:  firstNonEmpty(document.GetFileName(), document.GetTitle()),
			MimeType:  mimeType,
			SizeBytes: document.GetFileLength(),
			Width:     document.GetThumbnailWidth(),
			Height:    document.GetThumbnailHeight(),
		}, mimeType
	}
	if sticker := message.GetStickerMessage(); sticker != nil {
		mimeType := sticker.GetMimetype()
		return &rpc.NormalizedMessageMediaMetadata{
			MimeType:  mimeType,
			SizeBytes: sticker.GetFileLength(),
			Width:     sticker.GetWidth(),
			Height:    sticker.GetHeight(),
		}, mimeType
	}
	if bundle := message.GetMessageHistoryBundle(); bundle != nil {
		mimeType := bundle.GetMimetype()
		return &rpc.NormalizedMessageMediaMetadata{
			MimeType: mimeType,
		}, mimeType
	}
	if promoted := promotedMediaMessage(message); promoted != nil {
		return messageMedia(promoted)
	}
	return nil, ""
}

func downloadableMessage(message *waE2E.Message) whatsmeow.DownloadableMessage {
	if message == nil {
		return nil
	}
	for _, wrapped := range wrappedMessages(message) {
		if downloadable := downloadableMessage(wrapped); downloadable != nil {
			return downloadable
		}
	}
	switch {
	case message.ImageMessage != nil:
		return message.ImageMessage
	case message.VideoMessage != nil:
		return message.VideoMessage
	case message.PtvMessage != nil:
		return message.PtvMessage
	case message.AudioMessage != nil:
		return message.AudioMessage
	case message.DocumentMessage != nil:
		return message.DocumentMessage
	case message.StickerMessage != nil:
		return message.StickerMessage
	default:
		return promotedDownloadable(message)
	}
}

func normalizedMessageContextInfo(event *events.Message) *waE2E.ContextInfo {
	if event == nil {
		return nil
	}
	for _, message := range []*waE2E.Message{event.Message, event.RawMessage, event.SourceWebMsg.GetMessage()} {
		if contextInfo := messageContextInfo(message); contextInfo != nil {
			return contextInfo
		}
	}
	return nil
}

func messageContextInfo(message *waE2E.Message) *waE2E.ContextInfo {
	if message == nil {
		return nil
	}
	for _, wrapped := range wrappedMessages(message) {
		if contextInfo := messageContextInfo(wrapped); contextInfo != nil {
			return contextInfo
		}
	}
	if extended := message.GetExtendedTextMessage(); extended != nil {
		return extended.GetContextInfo()
	}
	if image := message.GetImageMessage(); image != nil {
		return image.GetContextInfo()
	}
	if video := message.GetVideoMessage(); video != nil {
		return video.GetContextInfo()
	}
	if audio := message.GetAudioMessage(); audio != nil {
		return audio.GetContextInfo()
	}
	if document := message.GetDocumentMessage(); document != nil {
		return document.GetContextInfo()
	}
	if sticker := message.GetStickerMessage(); sticker != nil {
		return sticker.GetContextInfo()
	}
	if pack := message.GetStickerPackMessage(); pack != nil {
		return pack.GetContextInfo()
	}
	if album := message.GetAlbumMessage(); album != nil {
		return album.GetContextInfo()
	}
	if contact := message.GetContactMessage(); contact != nil {
		return contact.GetContextInfo()
	}
	if contacts := message.GetContactsArrayMessage(); contacts != nil {
		return contacts.GetContextInfo()
	}
	if location := message.GetLocationMessage(); location != nil {
		return location.GetContextInfo()
	}
	if location := message.GetLiveLocationMessage(); location != nil {
		return location.GetContextInfo()
	}
	if poll := pollCreation(message); poll != nil {
		return poll.GetContextInfo()
	}
	if event := message.GetEventMessage(); event != nil {
		return event.GetContextInfo()
	}
	if response := message.GetButtonsResponseMessage(); response != nil {
		return response.GetContextInfo()
	}
	if response := message.GetListResponseMessage(); response != nil {
		return response.GetContextInfo()
	}
	if response := message.GetTemplateButtonReplyMessage(); response != nil {
		return response.GetContextInfo()
	}
	if response := message.GetInteractiveResponseMessage(); response != nil {
		return response.GetContextInfo()
	}
	if bundle := message.GetMessageHistoryBundle(); bundle != nil {
		return bundle.GetContextInfo()
	}
	return nil
}

func quotedMessageID(contextInfo *waE2E.ContextInfo, chatID string, currentBotWids []string) string {
	if contextInfo == nil || strings.TrimSpace(contextInfo.GetStanzaID()) == "" {
		return ""
	}
	remoteChatID := firstNonEmpty(contextInfo.GetRemoteJID(), chatID)
	participant := strings.TrimSpace(contextInfo.GetParticipant())
	fromMe := false
	if sender, err := parseJID(participant); err == nil {
		for _, wid := range currentBotWids {
			own, parseErr := parseJID(wid)
			if parseErr == nil && quoteAddress(sender) == quoteAddress(own) {
				fromMe = true
				break
			}
		}
	}
	return serializeMessageID(fromMe, remoteChatID, contextInfo.GetStanzaID(), participant)
}

func normalizedMessageReply(
	contextInfo *waE2E.ContextInfo,
	chatID string,
	currentBotWids []string,
) *rpc.NormalizedMessageReply {
	messageID := quotedMessageID(contextInfo, chatID, currentBotWids)
	if messageID == "" {
		return nil
	}
	reply := &rpc.NormalizedMessageReply{MessageID: messageID}
	quoted := contextInfo.GetQuotedMessage()
	if quoted == nil {
		return reply
	}
	media, _ := messageMedia(quoted)
	reply.Snapshot = &rpc.NormalizedMessageSnapshot{
		AuthorWID: strings.TrimSpace(contextInfo.GetParticipant()),
		Type:      messageTypeForMessage(quoted),
		Body:      messageBody(quoted),
		HasMedia:  media != nil || messageTypeForMessage(quoted) == "sticker_pack" || messageHasInlineCardJPEG(quoted),
		Media:     media,
	}
	return reply
}

func encryptedReactionMessage(message *waE2E.Message) *waE2E.EncReactionMessage {
	if encrypted := message.GetEncReactionMessage(); encrypted != nil {
		return encrypted
	}
	for _, wrapped := range wrappedMessages(message) {
		if encrypted := encryptedReactionMessage(wrapped); encrypted != nil {
			return encrypted
		}
	}
	return nil
}

func (s *Server) withDecryptedReaction(event *events.Message) (*events.Message, error) {
	if event == nil || !isPrivateMessageKeyChat(event.Info.Chat) || event.Message.GetReactionMessage() != nil {
		return event, nil
	}
	for _, candidate := range eventMessageCandidates(event) {
		encrypted := encryptedReactionMessage(candidate)
		if encrypted == nil {
			continue
		}
		client, err := s.requireClient()
		if err != nil {
			return nil, err
		}
		copy := *event
		copy.Message = &waE2E.Message{EncReactionMessage: encrypted}
		reaction, err := client.DecryptReaction(context.Background(), &copy)
		if err != nil {
			return nil, err
		}
		reaction.Key = encrypted.GetTargetMessageKey()
		copy.Message = &waE2E.Message{ReactionMessage: reaction}
		return &copy, nil
	}
	return event, nil
}

func normalizedMessageReaction(event *events.Message, chatID string, targetResolver messageKeyTargetResolver) *rpc.NormalizedMessageReaction {
	if event == nil {
		return nil
	}
	var reaction *waE2E.ReactionMessage
	for _, message := range []*waE2E.Message{event.Message, event.RawMessage, event.SourceWebMsg.GetMessage()} {
		if reaction = reactionMessage(message); reaction != nil {
			break
		}
	}
	if reaction == nil || reaction.GetKey() == nil {
		return nil
	}
	key := reaction.GetKey()
	targetMessageID := targetResolver(event, key, chatID)
	if targetMessageID == "" {
		return nil
	}
	emoji := strings.TrimSpace(reaction.GetText())
	normalized := &rpc.NormalizedMessageReaction{
		TargetMessageID: targetMessageID,
		Emoji:           emoji,
		Removed:         emoji == "",
	}
	if timestampMS := reaction.GetSenderTimestampMS(); timestampMS > 0 {
		normalized.SenderTimestamp = time.UnixMilli(timestampMS).UTC().Format(time.RFC3339Nano)
	}
	return normalized
}

func reactionMessage(message *waE2E.Message) *waE2E.ReactionMessage {
	if message == nil {
		return nil
	}
	for _, wrapped := range wrappedMessages(message) {
		if reaction := reactionMessage(wrapped); reaction != nil {
			return reaction
		}
	}
	return message.GetReactionMessage()
}

func serializeMessageID(fromMe bool, chatID string, stanzaID string, participantWid string) string {
	chatID = strings.TrimSpace(chatID)
	stanzaID = strings.TrimSpace(stanzaID)
	if chatID == "" || stanzaID == "" {
		return ""
	}
	prefix := "false"
	if fromMe {
		prefix = "true"
	}
	if strings.HasSuffix(chatID, "@g.us") && strings.TrimSpace(participantWid) != "" {
		return fmt.Sprintf("%s_%s_%s_%s", prefix, chatID, stanzaID, canonicalMessageParticipantWid(participantWid))
	}
	return fmt.Sprintf("%s_%s_%s", prefix, chatID, stanzaID)
}

func canonicalMessageParticipantWid(raw string) string {
	trimmed := strings.TrimSpace(raw)
	jid, err := types.ParseJID(trimmed)
	if err != nil {
		return trimmed
	}
	return jid.ToNonAD().String()
}

func mentionedWIDs(contextInfo *waE2E.ContextInfo, currentBotWids []string, isBotInvoke bool) []string {
	mentioned := []string{}
	if contextInfo != nil {
		mentioned = append(mentioned, contextInfo.GetMentionedJID()...)
	}
	if isBotInvoke {
		mentioned = append(mentioned, currentBotWids...)
	}
	return uniqueNonEmpty(mentioned)
}

func normalizedMessageMentions(
	body string,
	contextInfo *waE2E.ContextInfo,
	currentBotWids []string,
	isBotInvoke bool,
) []rpc.NormalizedMessageMention {
	mentions := []rpc.NormalizedMessageMention{}
	for _, wid := range mentionedWIDs(contextInfo, currentBotWids, isBotInvoke) {
		token := mentionToken(wid)
		found := false
		searchFrom := 0
		for token != "" && searchFrom <= len(body) {
			relative := strings.Index(body[searchFrom:], token)
			if relative < 0 {
				break
			}
			byteStart := searchFrom + relative
			runeStart := utf8.RuneCountInString(body[:byteStart])
			runeLength := utf8.RuneCountInString(token)
			mentions = append(mentions, rpc.NormalizedMessageMention{
				WID:    wid,
				Token:  token,
				Start:  intPointer(runeStart),
				Length: intPointer(runeLength),
			})
			found = true
			searchFrom = byteStart + len(token)
		}
		if !found {
			mentions = append(mentions, rpc.NormalizedMessageMention{
				WID:   wid,
				Token: token,
			})
		}
	}
	sort.SliceStable(mentions, func(left, right int) bool {
		if mentions[left].Start == nil {
			return false
		}
		if mentions[right].Start == nil {
			return true
		}
		return *mentions[left].Start < *mentions[right].Start
	})
	return mentions
}

func mentionToken(wid string) string {
	local := strings.TrimSpace(strings.SplitN(wid, "@", 2)[0])
	if separator := strings.Index(local, ":"); separator >= 0 {
		local = local[:separator]
	}
	if local == "" {
		return ""
	}
	return "@" + local
}

func intPointer(value int) *int {
	return &value
}

func extractMessageLinks(body string) []rpc.NormalizedMessageLink {
	matches := messageLinkPattern.FindAllString(body, -1)
	links := make([]rpc.NormalizedMessageLink, 0, len(matches))
	seen := map[string]bool{}
	for _, raw := range matches {
		raw = strings.TrimRight(raw, "),.;!?")
		if raw == "" {
			continue
		}
		candidate := raw
		if strings.HasPrefix(strings.ToLower(candidate), "www.") {
			candidate = "https://" + candidate
		}
		parsed, err := url.Parse(candidate)
		if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Hostname() == "" {
			continue
		}
		normalizedURL := parsed.String()
		if seen[normalizedURL] {
			continue
		}
		seen[normalizedURL] = true
		links = append(links, rpc.NormalizedMessageLink{
			Raw:      raw,
			URL:      normalizedURL,
			Hostname: strings.ToLower(parsed.Hostname()),
		})
	}
	return links
}

func positiveIntQuery(r *http.Request, key string, fallback int) int {
	raw := strings.TrimSpace(r.URL.Query().Get(key))
	if raw == "" {
		return fallback
	}
	value, err := strconv.Atoi(raw)
	if err != nil || value < 0 {
		return fallback
	}
	return value
}

func boolQuery(r *http.Request, key string) (bool, bool) {
	raw := strings.TrimSpace(r.URL.Query().Get(key))
	if raw == "" {
		return false, false
	}
	value, err := strconv.ParseBool(raw)
	if err != nil {
		return false, false
	}
	return value, true
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if trimmed := strings.TrimSpace(value); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func uniqueNonEmpty(values []string) []string {
	seen := map[string]bool{}
	result := make([]string, 0, len(values))
	for _, value := range values {
		value = strings.TrimSpace(value)
		if value == "" || seen[value] {
			continue
		}
		seen[value] = true
		result = append(result, value)
	}
	return result
}

func normalizePollContent(question string, rawOptions []string) (string, []string, error) {
	question = strings.TrimSpace(question)
	if utf8.RuneCountInString(question) == 0 || utf8.RuneCountInString(question) > pollMaxTitleCodepoints {
		return "", nil, fmt.Errorf("poll question must contain 1-%d Unicode code points", pollMaxTitleCodepoints)
	}
	if len(rawOptions) < pollMinOptions || len(rawOptions) > pollMaxOptions {
		return "", nil, fmt.Errorf("polls require %d-%d options", pollMinOptions, pollMaxOptions)
	}
	options := make([]string, 0, len(rawOptions))
	seen := make(map[string]struct{}, len(rawOptions))
	for _, rawOption := range rawOptions {
		option := strings.TrimSpace(rawOption)
		if utf8.RuneCountInString(option) == 0 || utf8.RuneCountInString(option) > pollMaxOptionCodepoints {
			return "", nil, fmt.Errorf("poll options must contain 1-%d Unicode code points", pollMaxOptionCodepoints)
		}
		if _, duplicate := seen[option]; duplicate {
			return "", nil, errors.New("poll options must be unique")
		}
		seen[option] = struct{}{}
		options = append(options, option)
	}
	return question, options, nil
}

func appendUniqueStrings(values []string, candidates ...string) []string {
	for _, candidate := range candidates {
		candidate = strings.TrimSpace(candidate)
		if candidate == "" || containsString(values, candidate) {
			continue
		}
		values = append(values, candidate)
	}
	return values
}

func containsString(values []string, candidate string) bool {
	for _, value := range values {
		if value == candidate {
			return true
		}
	}
	return false
}

func jidStrings(values []types.JID) []string {
	result := make([]string, 0, len(values))
	for _, value := range values {
		if !value.IsEmpty() {
			result = append(result, value.String())
		}
	}
	return result
}

func pollOptionNumber(name string) int {
	match := pollOptionNumberPattern.FindStringSubmatch(name)
	if len(match) < 2 {
		return 0
	}
	value, err := strconv.Atoi(match[1])
	if err != nil || value <= 0 {
		return 0
	}
	return value
}

func (s *Server) handleParticipantChange(w http.ResponseWriter, r *http.Request, action whatsmeow.ParticipantChange) {
	var request rpc.ChatParticipantRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, chat, ok := s.clientAndChat(w, request.ChatID)
	if !ok {
		return
	}
	participant, err := parseJID(request.ParticipantWID)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	target, targetName, readErr := participantChangeTargetInfo(r.Context(), client, chat, action)
	if readErr != nil {
		writeProviderError(w, readErr)
		return
	}
	chat = target
	if strings.TrimSpace(targetName) == "" {
		targetName = chat.String()
	}
	var participants []types.GroupParticipant
	if action == whatsmeow.ParticipantChangeAdd && request.AutoSendInviteV4 {
		if _, _, err := nativeGroupMutationPacingDurations(request.NativeMutationPacing); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		participants, err = runNativeGroupMutation(
			r.Context(),
			s.nativeGroupMutations,
			request.NativeMutationPacing,
			func() ([]types.GroupParticipant, error) {
				return client.UpdateGroupParticipants(r.Context(), chat, []types.JID{participant}, action)
			},
		)
	} else {
		participants, err = client.UpdateGroupParticipants(r.Context(), chat, []types.JID{participant}, action)
	}
	if err != nil {
		writeProviderError(w, err)
		return
	}
	if writeParticipantRateOverLimitError(w, participants) {
		return
	}
	if action != whatsmeow.ParticipantChangeAdd {
		if writeParticipantUpdateRejectedError(w, participants) {
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
		return
	}
	if len(participants) > 1 {
		writeError(w, http.StatusInternalServerError, "participant update returned multiple rows for one requested participant")
		return
	}

	result := rpc.AddParticipantResult{
		ParticipantWID: request.ParticipantWID,
		StatusCode:     http.StatusOK,
	}
	if len(participants) > 0 {
		participantResult := participants[0]
		if participantResult.Error != 0 {
			result.StatusCode = participantResult.Error
			result.Message = participantChangeErrorMessage(participantResult.Error)
			if request.AutoSendInviteV4 && participantResult.AddRequest != nil {
				inviteErr := runNativeGroupMutationVoid(
					r.Context(),
					s.nativeGroupMutations,
					request.NativeMutationPacing,
					func() error {
						return sendGroupParticipantInviteV4(
							r.Context(),
							client,
							chat,
							targetName,
							participantResult,
							request.InviteComment,
						)
					},
				)
				if inviteErr == nil {
					result.IsInviteV4Sent = true
				} else if writeRateOverLimitErrorWithOutcome(w, inviteErr, "unknown") {
					return
				} else {
					result.Message = fmt.Sprintf("%s Invitation failed: %v", result.Message, inviteErr)
				}
			}
		}
	}
	writeJSON(w, http.StatusOK, result)
}

func requiredCreatorAddPayloadSHA256(chatID string, creatorIdentityID string) string {
	payload := strings.TrimSpace(chatID) + "\x00" + strings.TrimSpace(creatorIdentityID)
	digest := sha256.Sum256([]byte(payload))
	return hex.EncodeToString(digest[:])
}

func requiredCreatorAddIdempotencyKey(chatID string, creatorIdentityID string) string {
	return "community-subgroup-required-creator:v1:" +
		requiredCreatorAddPayloadSHA256(chatID, creatorIdentityID)
}

func requiredCreatorClaimResult(
	receipt requiredCreatorAddReceipt,
	freshClaimToken string,
) rpc.RequiredGroupCreatorAddClaimResult {
	if receipt.State == "absent" {
		return rpc.RequiredGroupCreatorAddClaimResult{Status: "absent"}
	}
	if receipt.State == "claimed" && receipt.ExecutionAuthorized {
		return rpc.RequiredGroupCreatorAddClaimResult{
			Status:            "claimed_pre_execute",
			CreatorIdentityID: receipt.CreatorIdentityID,
			ProviderWID:       receipt.ProviderWID,
			ClaimToken:        freshClaimToken,
		}
	}
	if receipt.State == "completed" {
		result := receipt.Response
		result.Replayed = true
		return rpc.RequiredGroupCreatorAddClaimResult{
			Status:            "completed",
			CreatorIdentityID: receipt.CreatorIdentityID,
			ProviderWID:       receipt.ProviderWID,
			Result:            &result,
		}
	}
	return rpc.RequiredGroupCreatorAddClaimResult{
		Status:            "executing_ambiguous",
		CreatorIdentityID: receipt.CreatorIdentityID,
		ProviderWID:       receipt.ProviderWID,
		Message:           "The required creator operation crossed its durable execution fence, but its provider outcome is unknown; it will not be submitted again.",
	}
}

func executeRequiredCreatorAddClaim(
	ctx context.Context,
	registry requiredCreatorReceiptRegistry,
	accountID string,
	idempotencyKey string,
	childChatID string,
	creatorIdentityID string,
	providerWID string,
	payloadSHA256 string,
	claimToken string,
	mutate func() (rpc.RequiredGroupCreatorAddResult, error),
) (rpc.RequiredGroupCreatorAddResult, error) {
	if err := registry.BeginRequiredCreatorAdd(
		ctx,
		accountID,
		idempotencyKey,
		childChatID,
		creatorIdentityID,
		providerWID,
		payloadSHA256,
		claimToken,
	); err != nil {
		return rpc.RequiredGroupCreatorAddResult{}, err
	}
	result, err := mutate()
	if err != nil {
		if isRateOverLimitError(err) {
			return rpc.RequiredGroupCreatorAddResult{}, err
		}
		return rpc.RequiredGroupCreatorAddResult{
			CreatorIdentityID: creatorIdentityID,
			ProviderWID:       providerWID,
			Status:            "outcome_ambiguous",
			Message:           fmt.Sprintf("The provider outcome is unknown after the durable execution fence: %v", err),
			Replayed:          false,
		}, nil
	}
	completed, err := registry.CompleteRequiredCreatorAdd(
		ctx,
		accountID,
		idempotencyKey,
		childChatID,
		creatorIdentityID,
		providerWID,
		payloadSHA256,
		result,
	)
	if err != nil {
		return rpc.RequiredGroupCreatorAddResult{
			CreatorIdentityID: creatorIdentityID,
			ProviderWID:       providerWID,
			Status:            "outcome_ambiguous",
			Message:           fmt.Sprintf("The provider mutation completed, but its durable result could not be recorded: %v", err),
			Replayed:          false,
		}, nil
	}
	return completed.Response, nil
}

func addRequiredGroupCreator(
	ctx context.Context,
	client *whatsmeow.Client,
	chat types.JID,
	creatorIdentityID string,
	provider types.JID,
	pacer *nativeGroupMutationPacer,
	pacing *rpc.NativeGroupMutationPacing,
) (rpc.RequiredGroupCreatorAddResult, error) {
	result := rpc.RequiredGroupCreatorAddResult{
		CreatorIdentityID: creatorIdentityID,
		ProviderWID:       provider.String(),
		Status:            "added",
		StatusCode:        http.StatusOK,
	}
	participants, err := runNativeGroupMutation(
		ctx,
		pacer,
		pacing,
		func() ([]types.GroupParticipant, error) {
			return client.UpdateGroupParticipants(
				ctx,
				chat,
				[]types.JID{provider},
				whatsmeow.ParticipantChangeAdd,
			)
		},
	)
	if err != nil {
		return rpc.RequiredGroupCreatorAddResult{}, err
	}
	participantResult, err := singleRequiredGroupCreatorParticipantResult(participants)
	if err != nil {
		return rpc.RequiredGroupCreatorAddResult{}, err
	}
	if participantResult == nil {
		return result, nil
	}
	result.ProviderObservation = requiredGroupCreatorProviderObservation(*participantResult)
	if participantResult.Error == 0 {
		return result, nil
	}
	result.Status = "action_required"
	result.StatusCode = participantResult.Error
	result.Message = participantChangeErrorMessage(participantResult.Error)
	if participantResult.AddRequest == nil {
		result.ActionReason = rpc.RequiredGroupCreatorActionProviderRejection
		return result, nil
	}
	result.ActionReason = rpc.RequiredGroupCreatorActionPrivacyRestriction
	if err := runNativeGroupMutationVoid(ctx, pacer, pacing, func() error {
		return sendGroupParticipantInviteV4(ctx, client, chat, chat.String(), *participantResult, "")
	}); err != nil {
		if isRateOverLimitError(err) {
			result.Status = "outcome_ambiguous"
			result.StatusCode = http.StatusTooManyRequests
			result.ActionReason = ""
			result.InviteDeliveryStatus = ""
			result.Message = fmt.Sprintf(
				"Private invitation delivery was rate-limited after the durable execution fence: %v",
				err,
			)
			return result, nil
		}
		result.InviteDeliveryStatus = groupParticipantInviteDeliveryStatus(err)
		if result.InviteDeliveryStatus == rpc.RequiredGroupCreatorInviteDeliveryFailedBeforeSend {
			result.Message = fmt.Sprintf("%s Private invitation was not sent: %v", result.Message, err)
		} else {
			result.Message = fmt.Sprintf("%s Private invitation delivery could not be confirmed: %v", result.Message, err)
		}
		return result, nil
	}
	result.Status = "invited"
	result.InviteDeliveryStatus = rpc.RequiredGroupCreatorInviteDeliverySent
	result.IsInviteV4Sent = true
	return result, nil
}

func singleRequiredGroupCreatorParticipantResult(
	participants []types.GroupParticipant,
) (*types.GroupParticipant, error) {
	if len(participants) == 0 {
		return nil, nil
	}
	if len(participants) != 1 {
		return nil, fmt.Errorf(
			"required creator participant mutation returned %d rows for one requested participant",
			len(participants),
		)
	}
	return &participants[0], nil
}

func requiredGroupCreatorProviderObservation(
	participant types.GroupParticipant,
) *rpc.RequiredGroupCreatorProviderObservation {
	return &rpc.RequiredGroupCreatorProviderObservation{
		JID:         participant.JID.String(),
		PhoneNumber: participant.PhoneNumber.String(),
		LID:         participant.LID.String(),
	}
}

func (s *Server) handleMembershipChange(w http.ResponseWriter, r *http.Request, action whatsmeow.ParticipantRequestChange) {
	var request rpc.ChatParticipantRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, chat, ok := s.clientAndChat(w, request.ChatID)
	if !ok {
		return
	}
	participant, err := parseJID(request.ParticipantWID)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	participants, err := client.UpdateGroupRequestParticipants(r.Context(), chat, []types.JID{participant}, action)
	if err != nil {
		writeProviderError(w, err)
		return
	}
	if writeParticipantRateOverLimitError(w, participants) {
		return
	}
	if writeParticipantUpdateRejectedError(w, participants) {
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleGroupBooleanSetting(
	w http.ResponseWriter,
	r *http.Request,
	patch func(*bool) rpc.GroupSettingsPatch,
) {
	var request rpc.ChatBooleanRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, chat, ok := s.clientAndChat(w, request.ChatID)
	if !ok {
		return
	}
	_, err := s.reconcileGroupSettings(
		r.Context(),
		client,
		chat,
		patch(&request.Enabled),
		nil,
	)
	if err != nil {
		writeProviderError(w, err)
		return
	}
	writeGroupSettingsMutationOK(w)
}

const (
	groupSettingsFieldDescription          = "description"
	groupSettingsFieldDisappearingMessages = "disappearing_messages"
	groupSettingsFieldInfoAdminsOnly       = "info_admins_only"
	groupSettingsFieldMessagesAdminsOnly   = "messages_admins_only"
	groupSettingsFieldAddMembersAdminsOnly = "add_members_admins_only"
	groupSettingsFieldInviteLinkAdminsOnly = "invite_link_admins_only"
	groupSettingsFieldMembershipApproval   = "membership_approval"
)

type groupSettingsClient interface {
	GetGroupInfo(context.Context, types.JID) (*types.GroupInfo, error)
	SetGroupTopicWithKnownPreviousID(context.Context, types.JID, string, string, string) error
	SetDisappearingTimer(context.Context, types.JID, time.Duration, time.Time) error
	SetGroupLocked(context.Context, types.JID, bool) error
	SetGroupAnnounce(context.Context, types.JID, bool) error
	SetGroupMemberAddMode(context.Context, types.JID, types.GroupMemberAddMode) error
	SetGroupMemberLinkMode(context.Context, types.JID, types.GroupMemberLinkMode) error
	SetGroupJoinApprovalMode(context.Context, types.JID, bool) error
}

func validateGroupSettingsPatch(settings rpc.GroupSettingsPatch) error {
	if expected := settings.ExpectedDescriptionSHA256; expected != nil {
		digest, err := hex.DecodeString(*expected)
		if settings.Description == nil || err != nil || len(digest) != sha256.Size {
			return errors.New("expectedDescriptionSha256 requires a description and a SHA-256 digest")
		}
	}
	if settings.DisappearingMessagesSeconds != nil && *settings.DisappearingMessagesSeconds < 0 {
		return errors.New("disappearingMessagesSeconds must be zero or greater")
	}
	if settings.DisappearingMessagesSeconds != nil &&
		uint64(*settings.DisappearingMessagesSeconds) > uint64(^uint32(0)) {
		return errors.New("disappearingMessagesSeconds exceeds the provider limit")
	}
	if settings.Description == nil &&
		settings.DisappearingMessagesSeconds == nil &&
		settings.InfoAdminsOnly == nil &&
		settings.MessagesAdminsOnly == nil &&
		settings.AddMembersAdminsOnly == nil &&
		settings.InviteLinkAdminsOnly == nil &&
		settings.MembershipApproval == nil {
		return errors.New("at least one group setting is required")
	}
	return nil
}

func (s *Server) reconcileGroupSettings(
	ctx context.Context,
	client groupSettingsClient,
	chat types.JID,
	settings rpc.GroupSettingsPatch,
	pacing *rpc.NativeGroupMutationPacing,
) (rpc.GroupSettingsReconcileResponse, error) {
	if err := validateGroupSettingsPatch(settings); err != nil {
		return rpc.GroupSettingsReconcileResponse{}, err
	}
	s.groupSettingsMu.Lock()
	defer s.groupSettingsMu.Unlock()
	runMutation := runNativeGroupMutationImmediately
	if pacing != nil {
		runMutation = func(mutation func() error) error {
			return runNativeGroupMutationVoid(ctx, s.nativeGroupMutations, pacing, mutation)
		}
	}
	return reconcileGroupSettingsWithClient(
		ctx,
		client,
		chat,
		settings,
		runMutation,
	)
}

// The former community creation path omitted the topic ID. WhatsApp Web reads
// that existing description's compare-and-set token as the literal "undefined".
// An absent previous token is reserved for groups with no existing description.
func previousGroupTopicID(id, topic string) string {
	if id == "" && topic != "" {
		return "undefined"
	}
	return id
}

func reconcileGroupSettingsWithClient(
	ctx context.Context,
	client groupSettingsClient,
	chat types.JID,
	settings rpc.GroupSettingsPatch,
	runMutation func(func() error) error,
) (rpc.GroupSettingsReconcileResponse, error) {
	result := rpc.GroupSettingsReconcileResponse{
		ChangedFields:   []string{},
		UnchangedFields: []string{},
	}
	info, err := client.GetGroupInfo(ctx, chat)
	if err != nil {
		return result, fmt.Errorf("get authoritative group settings: %w", err)
	}
	if info == nil {
		return result, errors.New("get authoritative group settings: provider returned no group info")
	}

	markUnchanged := func(field string) {
		result.UnchangedFields = append(result.UnchangedFields, field)
	}
	markChanged := func(field string) {
		result.ChangedFields = append(result.ChangedFields, field)
	}
	if settings.Description != nil {
		currentDescription := info.Topic
		if info.TopicDeleted {
			currentDescription = ""
		}
		if expected := settings.ExpectedDescriptionSHA256; expected != nil {
			digest := sha256.Sum256([]byte(currentDescription))
			if !strings.EqualFold(hex.EncodeToString(digest[:]), *expected) {
				return result, errors.New("group description changed since it was read")
			}
		}
		if currentDescription == *settings.Description {
			markUnchanged(groupSettingsFieldDescription)
		} else if err := runMutation(
			func() error {
				return client.SetGroupTopicWithKnownPreviousID(
					ctx,
					chat,
					previousGroupTopicID(info.TopicID, info.Topic),
					"",
					*settings.Description,
				)
			},
		); err != nil {
			return result, fmt.Errorf("reconcile group description: %w", err)
		} else {
			markChanged(groupSettingsFieldDescription)
		}
	}
	if settings.DisappearingMessagesSeconds != nil {
		desiredSeconds := *settings.DisappearingMessagesSeconds
		matches := (!info.IsEphemeral && desiredSeconds == 0) ||
			(info.IsEphemeral && desiredSeconds > 0 && info.DisappearingTimer == uint32(desiredSeconds))
		if matches {
			markUnchanged(groupSettingsFieldDisappearingMessages)
		} else if err := runMutation(
			func() error {
				return client.SetDisappearingTimer(
					ctx,
					chat,
					time.Duration(desiredSeconds)*time.Second,
					time.Now(),
				)
			},
		); err != nil {
			return result, fmt.Errorf("reconcile group disappearing messages: %w", err)
		} else {
			markChanged(groupSettingsFieldDisappearingMessages)
		}
	}
	if settings.InfoAdminsOnly != nil {
		if info.IsLocked == *settings.InfoAdminsOnly {
			markUnchanged(groupSettingsFieldInfoAdminsOnly)
		} else if err := runMutation(func() error {
			return client.SetGroupLocked(ctx, chat, *settings.InfoAdminsOnly)
		}); err != nil {
			return result, fmt.Errorf("reconcile group info permission: %w", err)
		} else {
			markChanged(groupSettingsFieldInfoAdminsOnly)
		}
	}
	if settings.MessagesAdminsOnly != nil {
		if info.IsAnnounce == *settings.MessagesAdminsOnly {
			markUnchanged(groupSettingsFieldMessagesAdminsOnly)
		} else if err := runMutation(func() error {
			return client.SetGroupAnnounce(ctx, chat, *settings.MessagesAdminsOnly)
		}); err != nil {
			return result, fmt.Errorf("reconcile group message permission: %w", err)
		} else {
			markChanged(groupSettingsFieldMessagesAdminsOnly)
		}
	}
	if settings.AddMembersAdminsOnly != nil {
		desiredMode := types.GroupMemberAddModeAllMember
		if *settings.AddMembersAdminsOnly {
			desiredMode = types.GroupMemberAddModeAdmin
		}
		if info.MemberAddMode == desiredMode {
			markUnchanged(groupSettingsFieldAddMembersAdminsOnly)
		} else if err := runMutation(func() error {
			return client.SetGroupMemberAddMode(ctx, chat, desiredMode)
		}); err != nil {
			return result, fmt.Errorf("reconcile group member-add permission: %w", err)
		} else {
			markChanged(groupSettingsFieldAddMembersAdminsOnly)
		}
	}
	if settings.InviteLinkAdminsOnly != nil {
		desiredMode := types.GroupMemberLinkModeAllMember
		if *settings.InviteLinkAdminsOnly {
			desiredMode = types.GroupMemberLinkModeAdmin
		}
		if info.MemberLinkMode == desiredMode {
			markUnchanged(groupSettingsFieldInviteLinkAdminsOnly)
		} else if err := runMutation(func() error {
			return client.SetGroupMemberLinkMode(ctx, chat, desiredMode)
		}); err != nil {
			return result, fmt.Errorf("reconcile group invite-link permission: %w", err)
		} else {
			markChanged(groupSettingsFieldInviteLinkAdminsOnly)
		}
	}
	if settings.MembershipApproval != nil {
		if info.IsJoinApprovalRequired == *settings.MembershipApproval {
			markUnchanged(groupSettingsFieldMembershipApproval)
		} else if err := runMutation(func() error {
			return client.SetGroupJoinApprovalMode(ctx, chat, *settings.MembershipApproval)
		}); err != nil {
			return result, fmt.Errorf("reconcile group membership approval: %w", err)
		} else {
			markChanged(groupSettingsFieldMembershipApproval)
		}
	}
	return result, nil
}

func runNativeGroupMutationImmediately(mutation func() error) error {
	return mutation()
}

func (s *Server) handleInviteCode(w http.ResponseWriter, r *http.Request, reset bool) {
	var request rpc.ChatRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, chat, ok := s.clientAndChat(w, request.ChatID)
	if !ok {
		return
	}
	link, err := client.GetGroupInviteLink(r.Context(), chat, reset)
	if err != nil {
		writeProviderError(w, err)
		return
	}
	code := inviteCodeFromLink(link)
	writeJSON(w, http.StatusOK, rpc.InviteCodeResponse{Code: &code})
}

func (s *Server) handleSendMediaRequest(w http.ResponseWriter, r *http.Request, forceDocument bool) {
	var request rpc.SendMediaRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, chat, ok := s.clientAndChat(w, request.ChatID)
	if !ok {
		return
	}
	extra, err := idempotentSendRequestExtra(chat, request.IdempotencyKey)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	data, err := base64.StdEncoding.DecodeString(request.DataBase64)
	if err != nil {
		writeError(w, http.StatusBadRequest, fmt.Sprintf("invalid media data: %v", err))
		return
	}
	if request.MentionAll && chat.Server != types.GroupServer {
		writeError(w, http.StatusBadRequest, "all-members mentions require a group destination")
		return
	}
	contextInfo, err := sendContextInfo(request.QuotedMessageID, request.QuoteRequired, request.MentionedWIDs, request.MentionAll, request.GroupMentions)
	if err != nil {
		writeCodedError(w, http.StatusBadRequest, "quote_unavailable", err.Error())
		return
	}
	contextInfo, err = s.hydrateSendQuote(r.Context(), chat, contextInfo, request.QuotedMessageID, request.QuoteRequired, request.QuoteSnapshot)
	if err != nil {
		writeCodedError(w, http.StatusBadRequest, "quote_unavailable", err.Error())
		return
	}
	message, err := buildMediaMessage(r.Context(), client, request, data, forceDocument || request.ForceDocument, contextInfo)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	response, err := client.SendMessage(r.Context(), chat, message, extra)
	if err != nil {
		writeSendError(w, err)
		return
	}
	s.journalAcceptedSend(chat, response, message)
	s.observeSentImage(r.Context(), client, chat, response.ID, message)
	writeJSON(w, http.StatusOK, s.quotedSendResponse(chat, response, request.QuotedMessageID, contextInfo))
}

func (s *Server) handleSendStickerPack(w http.ResponseWriter, r *http.Request) {
	// Base64 of the 40 MB sticker input plus JSON overhead.
	r.Body = http.MaxBytesReader(w, r.Body, 64<<20)
	var request rpc.SendStickerPackRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, chat, ok := s.clientAndChat(w, request.ChatID)
	if !ok {
		return
	}
	extra, err := idempotentSendRequestExtra(chat, request.IdempotencyKey)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	input := stickerPackInput{
		PackID: request.PackID, Name: request.Name, Publisher: request.Publisher,
		Description: request.Description, Caption: request.Caption,
	}
	for i, sticker := range request.Stickers {
		data, err := base64.StdEncoding.DecodeString(sticker.DataBase64)
		if err != nil {
			writeError(w, http.StatusBadRequest, fmt.Sprintf("invalid sticker %d data: %v", i, err))
			return
		}
		input.Stickers = append(input.Stickers, stickerPackSticker{Data: data, Emojis: sticker.Emojis, AccessibilityLabel: sticker.AccessibilityLabel})
	}
	contextInfo, err := sendContextInfo(request.QuotedMessageID, request.QuoteRequired, nil, false, nil)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	contextInfo, err = s.hydrateSendQuote(r.Context(), chat, contextInfo, request.QuotedMessageID, request.QuoteRequired, request.QuoteSnapshot)
	if err != nil {
		writeCodedError(w, http.StatusBadRequest, "quote_unavailable", err.Error())
		return
	}
	if _, err := buildStickerPackArchive(input); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	message, err := buildStickerPackMessage(r.Context(),
		func(ctx context.Context, data []byte, mediaType whatsmeow.MediaType) (whatsmeow.UploadResponse, error) {
			return client.Upload(ctx, data, mediaType)
		},
		func(ctx context.Context, data []byte, mediaType whatsmeow.MediaType, mediaKey []byte) (whatsmeow.UploadResponse, error) {
			return client.UploadWithMediaKey(ctx, data, mediaType, mediaKey)
		},
		input, contextInfo)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	response, err := client.SendMessage(r.Context(), chat, message, extra)
	if err != nil {
		writeSendError(w, err)
		return
	}
	s.observeAcceptedStickerPack(chat, response, message)
	writeJSON(w, http.StatusOK, s.quotedSendResponse(chat, response, request.QuotedMessageID, contextInfo))
}

func buildMediaMessage(ctx context.Context, client *whatsmeow.Client, request rpc.SendMediaRequest, data []byte, forceDocument bool, contextInfo *waE2E.ContextInfo) (*waE2E.Message, error) {
	if !forceDocument && request.Sticker {
		return buildStickerMessage(ctx, func(ctx context.Context, data []byte, mediaType whatsmeow.MediaType) (whatsmeow.UploadResponse, error) {
			return client.Upload(ctx, data, mediaType)
		}, request.MimeType, request.Caption, data, contextInfo)
	}
	if !forceDocument && strings.HasPrefix(request.MimeType, "audio/") {
		return buildAudioMessage(ctx, client.Upload, request, data, contextInfo)
	}
	if !forceDocument && strings.HasPrefix(request.MimeType, "image/") {
		width, height, thumbnail := photoMetadata(data, request.MimeType, request.ViewOnce)
		upload, err := client.Upload(ctx, data, whatsmeow.MediaImage)
		if err != nil {
			return nil, err
		}
		return &waE2E.Message{ImageMessage: &waE2E.ImageMessage{
			Width: width, Height: height, JPEGThumbnail: thumbnail,
			ViewOnce:      proto.Bool(request.ViewOnce),
			URL:           proto.String(upload.URL),
			Mimetype:      proto.String(request.MimeType),
			Caption:       optionalString(request.Caption),
			ContextInfo:   contextInfo,
			FileSHA256:    upload.FileSHA256,
			FileLength:    proto.Uint64(upload.FileLength),
			MediaKey:      upload.MediaKey,
			FileEncSHA256: upload.FileEncSHA256,
			DirectPath:    proto.String(upload.DirectPath),
		}}, nil
	}
	if !forceDocument && strings.HasPrefix(request.MimeType, "video/") {
		var width, height, seconds *uint32
		if request.MimeType == "video/mp4" && !request.Gif {
			width, height, seconds = mp4Metadata(data)
		}
		upload, err := client.Upload(ctx, data, whatsmeow.MediaVideo)
		if err != nil {
			return nil, err
		}
		return &waE2E.Message{VideoMessage: &waE2E.VideoMessage{
			Width: width, Height: height, Seconds: seconds,
			ViewOnce:      proto.Bool(request.ViewOnce),
			GifPlayback:   proto.Bool(request.Gif),
			URL:           proto.String(upload.URL),
			Mimetype:      proto.String(request.MimeType),
			Caption:       optionalString(request.Caption),
			ContextInfo:   contextInfo,
			FileSHA256:    upload.FileSHA256,
			FileLength:    proto.Uint64(upload.FileLength),
			MediaKey:      upload.MediaKey,
			FileEncSHA256: upload.FileEncSHA256,
			DirectPath:    proto.String(upload.DirectPath),
		}}, nil
	}
	upload, err := client.Upload(ctx, data, whatsmeow.MediaDocument)
	if err != nil {
		return nil, err
	}
	return &waE2E.Message{DocumentMessage: &waE2E.DocumentMessage{
		URL:           proto.String(upload.URL),
		Mimetype:      proto.String(request.MimeType),
		Title:         optionalString(request.Filename),
		FileName:      optionalString(request.Filename),
		Caption:       optionalString(request.Caption),
		ContextInfo:   contextInfo,
		FileSHA256:    upload.FileSHA256,
		FileLength:    proto.Uint64(upload.FileLength),
		MediaKey:      upload.MediaKey,
		FileEncSHA256: upload.FileEncSHA256,
		DirectPath:    proto.String(upload.DirectPath),
	}}, nil
}

func createGroupRequestFromRPC(request rpc.CreateGroupRequest) (whatsmeow.ReqCreateGroup, error) {
	participants := make([]types.JID, 0, len(request.ParticipantWIDs))
	for _, raw := range request.ParticipantWIDs {
		participant, err := parseJID(raw)
		if err != nil {
			return whatsmeow.ReqCreateGroup{}, err
		}
		participants = append(participants, participant)
	}
	req := whatsmeow.ReqCreateGroup{
		Name:         request.Title,
		Participants: participants,
	}
	if request.MessageTimer > 0 {
		req.GroupEphemeral = types.GroupEphemeral{
			IsEphemeral:       true,
			DisappearingTimer: uint32(request.MessageTimer),
		}
	}
	if request.IsRestrict != nil {
		req.GroupLocked = types.GroupLocked{IsLocked: *request.IsRestrict}
	}
	if request.IsAnnounce != nil {
		req.GroupAnnounce = types.GroupAnnounce{IsAnnounce: *request.IsAnnounce}
	}
	if request.ApprovalMode != nil {
		req.GroupMembershipApprovalMode = types.GroupMembershipApprovalMode{IsJoinApprovalRequired: *request.ApprovalMode}
	}
	return req, nil
}

func createdGroupFromInfo(
	info *types.GroupInfo,
	requestedParticipants []string,
	inviteResults map[string]bool,
	inviteRateLimits map[string]string,
) rpc.CreatedGroup {
	participants := map[string]rpc.CreatedGroupParticipantResult{}
	for _, wid := range requestedParticipants {
		participants[wid] = rpc.CreatedGroupParticipantResult{}
	}
	for _, participant := range info.Participants {
		if participant.Error == 0 {
			continue
		}
		participants[participant.JID.String()] = rpc.CreatedGroupParticipantResult{
			StatusCode:     participant.Error,
			IsInviteV4Sent: inviteResults[participant.JID.String()],
		}
	}
	for wid, message := range inviteRateLimits {
		participants[wid] = rpc.CreatedGroupParticipantResult{
			StatusCode: http.StatusTooManyRequests,
			Message:    message,
		}
	}
	return rpc.CreatedGroup{
		ChatID:       info.JID.String(),
		Title:        info.Name,
		Participants: participants,
	}
}

func participantChangeErrorMessage(statusCode int) string {
	switch statusCode {
	case http.StatusForbidden:
		return "Participant privacy settings require a private group invitation."
	case http.StatusNotFound:
		return "Participant is not registered on WhatsApp."
	default:
		return fmt.Sprintf("WhatsApp rejected the participant update with status %d.", statusCode)
	}
}

func sendGroupParticipantInviteV4(
	ctx context.Context,
	client *whatsmeow.Client,
	groupJID types.JID,
	groupName string,
	participant types.GroupParticipant,
	caption string,
) error {
	return sendGroupParticipantInviteV4WithSender(
		ctx,
		groupJID,
		groupName,
		participant,
		func(ctx context.Context, target types.JID, message *waE2E.Message) error {
			message.GroupInviteMessage.Caption = optionalString(caption)
			message.GroupInviteMessage.JPEGThumbnail = groupInviteThumbnail(ctx, client, groupJID)
			_, err := client.SendMessage(ctx, target, message)
			return err
		},
	)
}

type groupParticipantInviteDeliveryError struct {
	status rpc.RequiredGroupCreatorInviteDeliveryStatus
	err    error
}

func (e *groupParticipantInviteDeliveryError) Error() string {
	return e.err.Error()
}

func (e *groupParticipantInviteDeliveryError) Unwrap() error {
	return e.err
}

func groupParticipantInviteDeliveryStatus(err error) rpc.RequiredGroupCreatorInviteDeliveryStatus {
	var deliveryErr *groupParticipantInviteDeliveryError
	if errors.As(err, &deliveryErr) {
		return deliveryErr.status
	}
	return rpc.RequiredGroupCreatorInviteDeliveryOutcomeUncertain
}

func sendGroupParticipantInviteV4WithSender(
	ctx context.Context,
	groupJID types.JID,
	groupName string,
	participant types.GroupParticipant,
	send func(context.Context, types.JID, *waE2E.Message) error,
) error {
	target, message, err := groupParticipantInviteMessage(groupJID, groupName, participant)
	if err != nil {
		return &groupParticipantInviteDeliveryError{
			status: rpc.RequiredGroupCreatorInviteDeliveryFailedBeforeSend,
			err:    err,
		}
	}
	if err := send(ctx, target, message); err != nil {
		return &groupParticipantInviteDeliveryError{
			status: rpc.RequiredGroupCreatorInviteDeliveryOutcomeUncertain,
			err:    err,
		}
	}
	return nil
}

func groupParticipantInviteMessage(
	groupJID types.JID,
	groupName string,
	participant types.GroupParticipant,
) (types.JID, *waE2E.Message, error) {
	if participant.AddRequest == nil || strings.TrimSpace(participant.AddRequest.Code) == "" {
		return types.EmptyJID, nil, errors.New("participant response did not include a private invitation code")
	}
	target := participant.PhoneNumber
	if target.IsEmpty() {
		target = pnLookupJID(participant.JID)
	}
	if target.IsEmpty() {
		target = participant.JID
	}
	if target.IsEmpty() {
		return types.EmptyJID, nil, errors.New("participant response did not include an invitation recipient")
	}
	expiration := participant.AddRequest.Expiration.Unix()
	return target, &waE2E.Message{
		GroupInviteMessage: &waE2E.GroupInviteMessage{
			GroupJID:         proto.String(groupJID.String()),
			InviteCode:       proto.String(participant.AddRequest.Code),
			InviteExpiration: proto.Int64(expiration),
			GroupName:        proto.String(groupName),
		},
	}, nil
}

func parseJID(raw string) (types.JID, error) {
	if strings.TrimSpace(raw) == "" {
		return types.EmptyJID, errors.New("jid is required")
	}
	jid, err := types.ParseJID(raw)
	if err != nil {
		return types.EmptyJID, fmt.Errorf("invalid jid %q: %w", raw, err)
	}
	return jid, nil
}

func parseRequiredCreatorProviderJID(raw string) (types.JID, error) {
	jid, err := parseJID(raw)
	if err != nil {
		return types.EmptyJID, err
	}
	normalized := jid.ToNonAD()
	if jid.String() != normalized.String() || normalized.User == "" ||
		(normalized.Server != types.DefaultUserServer && normalized.Server != types.HiddenUserServer) {
		return types.EmptyJID, fmt.Errorf(
			"providerWid must be a normalized private PN or LID user JID, got %q",
			raw,
		)
	}
	return normalized, nil
}

func contactSaveJIDs(ctx context.Context, client *whatsmeow.Client, requested types.JID) (types.JID, types.JID, types.JID) {
	target := requested.ToNonAD()
	pnJID := pnLookupJID(target)
	lidJID := types.EmptyJID

	if pnJID.IsEmpty() && target.Server == types.HiddenUserServer {
		if pn, err := client.Store.LIDs.GetPNForLID(ctx, target); err == nil && !pn.IsEmpty() {
			pnJID = pn.ToNonAD()
		}
	}
	if !pnJID.IsEmpty() {
		if lid, err := client.Store.LIDs.GetLIDForPN(ctx, pnJID); err == nil && !lid.IsEmpty() {
			lidJID = lid.ToNonAD()
		}
	}
	if lidJID.IsEmpty() && target.Server == types.HiddenUserServer {
		lidJID = target
	}
	if !pnJID.IsEmpty() {
		target = pnJID
	}

	return target, pnJID, lidJID
}

func isSaveableContactJID(jid types.JID) bool {
	if jid.User == "" {
		return false
	}
	switch jid.Server {
	case types.DefaultUserServer, types.LegacyUserServer, types.HiddenUserServer:
		return true
	default:
		return false
	}
}

func buildSaveContactPatch(target types.JID, contactName string, pnJID types.JID, lidJID types.JID) appstate.PatchInfo {
	contactAction := &waSyncAction.ContactAction{
		FullName:                 proto.String(contactName),
		FirstName:                proto.String(contactFirstName(contactName)),
		SaveOnPrimaryAddressbook: proto.Bool(true),
	}
	if !pnJID.IsEmpty() {
		contactAction.PnJID = proto.String(pnJID.String())
	}
	if !lidJID.IsEmpty() {
		contactAction.LidJID = proto.String(lidJID.String())
	}
	return appstate.PatchInfo{
		Type: appstate.WAPatchCriticalUnblockLow,
		Mutations: []appstate.MutationInfo{{
			Index:   []string{appstate.IndexContact, target.String()},
			Version: 2,
			Value: &waSyncAction.SyncActionValue{
				ContactAction: contactAction,
			},
		}},
	}
}

func jidString(jid types.JID) string {
	if jid.IsEmpty() {
		return ""
	}
	return jid.String()
}

func jidAliasStrings(jid types.JID) []string {
	aliases := []string{}
	for _, alias := range jidAliases(jid) {
		aliases = appendUniqueStrings(aliases, alias.String())
	}
	return aliases
}

func jidAliases(jid types.JID) []types.JID {
	if jid.IsEmpty() {
		return nil
	}
	aliases := []types.JID{}
	aliases = appendUniqueJID(aliases, jid)
	aliases = appendUniqueJID(aliases, jid.ToNonAD())
	if jid.User != "" && jid.Server == types.DefaultUserServer {
		aliases = appendUniqueJID(aliases, types.NewJID(jid.User, types.LegacyUserServer))
	} else if jid.User != "" && jid.Server == types.LegacyUserServer {
		aliases = appendUniqueJID(aliases, types.NewJID(jid.User, types.DefaultUserServer))
	}
	return aliases
}

func pictureChangedEvent(event *events.Picture) *rpc.Event {
	switch event.JID.Server {
	case types.DefaultUserServer, types.LegacyUserServer, types.HiddenUserServer, types.GroupServer:
		if event.JID.User != "" {
			return &rpc.Event{Type: "picture", ChatID: platformUserWid(event.JID), PictureRemoved: event.Remove, At: event.Timestamp.UTC().Format(time.RFC3339Nano)}
		}
	}
	return nil
}

func platformUserWid(jid types.JID) string {
	if jid.IsEmpty() {
		return ""
	}
	nonAD := jid.ToNonAD()
	if nonAD.User != "" && nonAD.Server == types.DefaultUserServer {
		return types.NewJID(nonAD.User, types.LegacyUserServer).String()
	}
	return nonAD.String()
}

func pnLookupJID(jid types.JID) types.JID {
	if jid.IsEmpty() || jid.User == "" {
		return types.EmptyJID
	}
	nonAD := jid.ToNonAD()
	if nonAD.Server == types.DefaultUserServer {
		return nonAD
	}
	if nonAD.Server == types.LegacyUserServer {
		return types.NewJID(nonAD.User, types.DefaultUserServer)
	}
	return types.EmptyJID
}

func appendUniqueJIDAliases(aliases []types.JID, jid types.JID) []types.JID {
	for _, alias := range jidAliases(jid) {
		aliases = appendUniqueJID(aliases, alias)
	}
	return aliases
}

func appendUniqueJID(values []types.JID, candidate types.JID) []types.JID {
	if candidate.IsEmpty() {
		return values
	}
	for _, value := range values {
		if value == candidate {
			return values
		}
	}
	return append(values, candidate)
}

func groupParticipantMatchesAnyBotAlias(participant *types.GroupParticipant, botAliases []types.JID) bool {
	return groupParticipantMatchesAnyJIDAlias(participant, botAliases)
}

func groupParticipantMatchesAnyJIDAlias(participant *types.GroupParticipant, aliases []types.JID) bool {
	if participant == nil {
		return false
	}
	candidates := []types.JID{
		participant.JID,
		participant.PhoneNumber,
		participant.LID,
	}
	for _, candidate := range candidates {
		for _, alias := range aliases {
			if sameNonADJID(candidate, alias) {
				return true
			}
		}
	}
	return false
}

func sameNonADJID(left types.JID, right types.JID) bool {
	return !left.IsEmpty() && !right.IsEmpty() && left.ToNonAD() == right.ToNonAD()
}

func inviteCodeFromLink(link string) string {
	if strings.Contains(link, "/") {
		return strings.TrimSpace(link[strings.LastIndex(link, "/")+1:])
	}
	return strings.TrimSpace(link)
}

func contactDisplayName(contact types.ContactInfo) string {
	for _, value := range []string{
		contact.FullName,
		contact.FirstName,
		contact.PushName,
		contact.BusinessName,
		contact.RedactedPhone,
	} {
		if strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}

func contactProfileNames(ctx context.Context, client *whatsmeow.Client, jid types.JID) (pushName string, username string) {
	if client.Store == nil || client.Store.Contacts == nil {
		return "", ""
	}
	candidates := appendUniqueJIDAliases([]types.JID{}, jid)
	pn := pnLookupJID(jid)
	if !pn.IsEmpty() {
		candidates = appendUniqueJIDAliases(candidates, pn)
		if client.Store.LIDs != nil {
			if lid, err := client.Store.LIDs.GetLIDForPN(ctx, pn.ToNonAD()); err == nil {
				candidates = appendUniqueJIDAliases(candidates, lid)
			}
		}
	} else if jid.Server == types.HiddenUserServer && client.Store.LIDs != nil {
		if resolvedPN, err := client.Store.LIDs.GetPNForLID(ctx, jid.ToNonAD()); err == nil {
			candidates = appendUniqueJIDAliases(candidates, resolvedPN)
		}
	}
	for _, candidate := range candidates {
		contact, err := client.Store.Contacts.GetContact(ctx, candidate)
		if err != nil {
			continue
		}
		if pushName == "" {
			pushName = strings.TrimSpace(contact.PushName)
		}
		if username == "" {
			username = strings.TrimSpace(contact.Username)
		}
		if pushName != "" && username != "" {
			break
		}
	}
	return pushName, username
}

func isAddressBookContact(contact types.ContactInfo) bool {
	return strings.TrimSpace(contact.FullName) != "" || strings.TrimSpace(contact.FirstName) != ""
}

func isKnownAddressBookContact(ctx context.Context, client *whatsmeow.Client, requested types.JID) (bool, error) {
	if client == nil || client.Store == nil || client.Store.Contacts == nil {
		return false, errors.New("whatsmeow contact store is unavailable")
	}

	known, err := hasAddressBookContact(ctx, client, jidAliases(requested))
	if err != nil || known {
		return known, err
	}
	alias, err := verifiedPNLIDAlias(ctx, client, requested)
	if err != nil || alias.IsEmpty() {
		return false, err
	}
	return hasAddressBookContact(ctx, client, jidAliases(alias))
}

func hasAddressBookContact(ctx context.Context, client *whatsmeow.Client, candidates []types.JID) (bool, error) {
	for _, candidate := range candidates {
		contact, err := client.Store.Contacts.GetContact(ctx, candidate)
		if err != nil {
			return false, fmt.Errorf("look up contact alias: %w", err)
		}
		if contact.Found && isAddressBookContact(contact) {
			return true, nil
		}
	}
	return false, nil
}

func verifiedPNLIDAlias(ctx context.Context, client *whatsmeow.Client, requested types.JID) (types.JID, error) {
	if client.Store.LIDs == nil {
		return types.EmptyJID, nil
	}
	requested = requested.ToNonAD()
	if pn := pnLookupJID(requested); !pn.IsEmpty() {
		lid, err := client.Store.LIDs.GetLIDForPN(ctx, pn)
		if err != nil {
			return types.EmptyJID, fmt.Errorf("resolve contact LID alias: %w", err)
		}
		lid = lid.ToNonAD()
		if lid.User == "" || lid.Server != types.HiddenUserServer {
			return types.EmptyJID, nil
		}
		return lid, nil
	}
	if requested.User == "" || requested.Server != types.HiddenUserServer {
		return types.EmptyJID, nil
	}
	pn, err := client.Store.LIDs.GetPNForLID(ctx, requested)
	if err != nil {
		return types.EmptyJID, fmt.Errorf("resolve contact PN alias: %w", err)
	}
	return pnLookupJID(pn), nil
}

func groupParticipantDisplayName(ctx context.Context, client *whatsmeow.Client, participant types.GroupParticipant) string {
	if displayName := strings.TrimSpace(participant.DisplayName); displayName != "" {
		return displayName
	}
	if client.Store == nil || client.Store.Contacts == nil {
		return ""
	}
	for _, jid := range groupParticipantDisplayNameCandidates(ctx, client, participant) {
		contact, err := client.Store.Contacts.GetContact(ctx, jid)
		if err != nil {
			continue
		}
		if displayName := strings.TrimSpace(contactDisplayName(contact)); displayName != "" {
			return displayName
		}
	}
	return ""
}

func groupParticipantDisplayNameCandidates(ctx context.Context, client *whatsmeow.Client, participant types.GroupParticipant) []types.JID {
	candidates := []types.JID{}
	candidates = appendUniqueJIDAliases(candidates, participant.JID)
	candidates = appendUniqueJIDAliases(candidates, participant.PhoneNumber)
	candidates = appendUniqueJIDAliases(candidates, participant.LID)
	if client.Store == nil || client.Store.LIDs == nil {
		return candidates
	}
	if participant.PhoneNumber.IsEmpty() && participant.JID.Server == types.HiddenUserServer {
		if pn, err := client.Store.LIDs.GetPNForLID(ctx, participant.JID.ToNonAD()); err == nil {
			candidates = appendUniqueJIDAliases(candidates, pn)
		}
	}
	pn := participant.PhoneNumber
	if pn.IsEmpty() {
		pn = pnLookupJID(participant.JID)
	}
	if !pn.IsEmpty() && participant.LID.IsEmpty() {
		if lid, err := client.Store.LIDs.GetLIDForPN(ctx, pn.ToNonAD()); err == nil {
			candidates = appendUniqueJIDAliases(candidates, lid)
		}
	}
	return candidates
}

func addressMode(jid types.JID) string {
	if jid.Server == types.HiddenUserServer {
		return "lid"
	}
	if jid.Server == types.DefaultUserServer {
		return "pn"
	}
	return "direct"
}

func optionalString(value string) *string {
	if strings.TrimSpace(value) == "" {
		return nil
	}
	return proto.String(value)
}

func groupMetadataSnapshot(info *types.GroupInfo) rpc.GroupMetadataSnapshot {
	metadataKeys := []string{
		"jid",
		"name",
		"participants",
		"addressingMode",
		"isAnnounce",
		"isLocked",
		"isParent",
		"linkedParent",
		"memberAddMode",
		"membershipApprovalMode",
	}
	description := info.Topic
	if info.TopicDeleted {
		description = ""
	}
	digest := sha256.Sum256([]byte(description))
	raw := map[string]any{
		"jid":                  info.JID.String(),
		"name":                 info.Name,
		"description":          description,
		"descriptionSha256":    hex.EncodeToString(digest[:]),
		"participantCount":     len(info.Participants),
		"addressingMode":       string(info.AddressingMode),
		"isAnnounce":           info.IsAnnounce,
		"isLocked":             info.IsLocked,
		"isParent":             info.IsParent,
		"isDefaultSubGroup":    info.IsDefaultSubGroup,
		"isIncognito":          info.IsIncognito,
		"isGeneralSubgroup":    info.IsGeneralChat,
		"memberAddMode":        string(info.MemberAddMode),
		"joinApprovalRequired": info.IsJoinApprovalRequired,
		"disappearingTimer":    info.DisappearingTimer,
		"participantVersionID": info.ParticipantVersionID,
		"announceVersionID":    info.AnnounceVersionID,
		"creatorCountryCode":   info.CreatorCountryCode,
		"defaultApprovalMode":  info.DefaultMembershipApprovalMode,
	}
	linkedParent := ""
	if !info.LinkedParentJID.IsEmpty() {
		linkedParent = info.LinkedParentJID.String()
		raw["linkedParent"] = linkedParent
	}
	if info.AdvancedChatPrivacy != nil {
		raw["advancedChatPrivacy"] = *info.AdvancedChatPrivacy
		metadataKeys = append(metadataKeys, "advancedChatPrivacy")
	}
	hidden := subgroupVisibility(info.HiddenSubgroup, linkedParent != "")
	if hidden != nil {
		raw["hiddenSubgroup"] = *hidden
		metadataKeys = append(metadataKeys, "hiddenSubgroup")
	}
	// Absent when WhatsApp doesn't say: an unknown mode must never look like a set one.
	if info.MemberLinkMode != "" {
		raw["memberLinkMode"] = string(info.MemberLinkMode)
		metadataKeys = append(metadataKeys, "memberLinkMode")
	}
	if info.MemberShareHistoryMode != "" {
		raw["memberShareGroupHistoryMode"] = info.MemberShareHistoryMode
		metadataKeys = append(metadataKeys, "memberShareGroupHistoryMode")
	}
	if info.IsParent {
		raw["allowNonAdminSubGroupCreation"] = info.AllowNonAdminSubGroupCreation
		metadataKeys = append(metadataKeys, "allowNonAdminSubGroupCreation")
	}
	raw["reportToAdminMode"] = info.AllowAdminReports
	metadataKeys = append(metadataKeys, "reportToAdminMode")
	return rpc.GroupMetadataSnapshot{
		ChatID:              info.JID.String(),
		DisplayName:         info.Name,
		LinkedParent:        linkedParent,
		IsCommunity:         info.IsParent,
		IsCommunityAnnounce: info.IsDefaultSubGroup && info.IsAnnounce && !info.IsGeneralChat,
		IsHidden:            hidden,
		IsGeneralSubgroup:   info.IsGeneralChat,
		MetadataKeys:        metadataKeys,
		Source:              "whatsmeow.GetGroupInfo",
		Raw:                 raw,
	}
}

// subgroupVisibility: WhatsApp marks a hidden community subgroup with a hidden_group element and says nothing for a
// visible one. For a group with a community parent, no element means visible (12-14: since whatsmeow-only, visible
// subgroups were stored as unknown and Chat Archive closed them to nonmembers). A group without a parent stays unknown.
func subgroupVisibility(hidden *bool, subgroup bool) *bool {
	if hidden != nil || !subgroup {
		return hidden
	}
	visible := false
	return &visible
}
