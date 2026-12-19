package rpc

type MessageKind string

const (
	MessageKindContent MessageKind = "content"
	MessageKindUpdate  MessageKind = "update"
	MessageKindSystem  MessageKind = "system"
)

type CapabilityResponse struct {
	ProviderID string   `json:"providerId"`
	Methods    []string `json:"methods"`
}

type HealthResponse struct {
	CompanionBinding       string `json:"companionBinding,omitempty"`
	CompanionRouted        bool   `json:"companionRouted,omitempty"`
	CompanionSlot          int    `json:"companionSlot,omitempty"`
	ProviderID             string `json:"providerId"`
	Ready                  bool   `json:"ready"`
	Connected              bool   `json:"connected"`
	IngestionHealthy       bool   `json:"ingestionHealthy"`
	IngestionFailureCount  uint64 `json:"ingestionFailureCount"`
	LastIngestionFailureAt string `json:"lastIngestionFailureAt,omitempty"`
	LastConnectedAt        string `json:"lastConnectedAt,omitempty"`
	LastCallbackAt         string `json:"lastCallbackAt,omitempty"`
	UserJID                string `json:"userJid,omitempty"`
	LID                    string `json:"lid,omitempty"`
	DisplayName            string `json:"displayName,omitempty"`
	BusinessAccount        bool   `json:"businessAccount,omitempty"`
}

type ChatReceipt struct {
	ChatID           string   `json:"chatId"`
	MessageIDs       []string `json:"messageIds"`
	Participant      string   `json:"participant"`
	ParticipantAlias string   `json:"participantAlias,omitempty"`
	Type             string   `json:"type"`
	At               string   `json:"at"`
}

type ChatPresence struct {
	ChatID      string `json:"chatId"`
	Participant string `json:"participant"`
	Kind        string `json:"kind"`
	LastSeen    string `json:"lastSeen,omitempty"`
}

type GroupMessageSent struct {
	ChatID         string `json:"chatId"`
	MessageID      string `json:"messageId"`
	RecipientCount int    `json:"recipientCount"`
}

type ChatState struct {
	ChatID        string  `json:"chatId"`
	At            string  `json:"at"`
	FromFullSync  bool    `json:"fromFullSync"`
	Snapshot      bool    `json:"snapshot,omitempty"`
	ReadThroughAt string  `json:"readThroughAt,omitempty"`
	MarkedUnread  *bool   `json:"markedUnread,omitempty"`
	SeededUnread  *uint32 `json:"seededUnread,omitempty"`
	Pinned        *bool   `json:"pinned,omitempty"`
	// nil omits the fact. A pointer to nil represents an explicit unmute.
	MutedUntil **string `json:"mutedUntil,omitempty"`
	Archived   *bool    `json:"archived,omitempty"`
}

type ChatOrganizationBusinessLabel struct {
	Name  string `json:"name"`
	Color *int32 `json:"color"`
}

type ChatOrganizationAction struct {
	Kind          string                         `json:"kind"`
	At            int64                          `json:"at"`
	Chats         *[]string                      `json:"chats,omitempty"`
	ID            string                         `json:"id,omitempty"`
	Name          *string                        `json:"name"`
	BusinessLabel *ChatOrganizationBusinessLabel `json:"businessLabel,omitempty"`
	ChatID        string                         `json:"chatId,omitempty"`
	Member        *bool                          `json:"member,omitempty"`
}

type MessageStar struct {
	ChatID   string `json:"chatId"`
	StanzaID string `json:"stanzaId"`
	FromMe   bool   `json:"fromMe"`
	Starred  bool   `json:"starred"`
	At       string `json:"at"`
}

type Event struct {
	PictureRemoved   bool                     `json:"pictureRemoved,omitempty"`
	MessageStar      *MessageStar             `json:"messageStar,omitempty"`
	ChatOrganization []ChatOrganizationAction `json:"chatOrganization,omitempty"`
	GroupMessageSent *GroupMessageSent        `json:"groupMessageSent,omitempty"`
	Receipts         []ChatReceipt            `json:"receipts,omitempty"`
	ChatPresence     *ChatPresence            `json:"chatPresence,omitempty"`
	ChatStates       []ChatState              `json:"chatStates,omitempty"`

	Type               string                            `json:"type"`
	At                 string                            `json:"at"`
	DeliveryID         string                            `json:"deliveryId,omitempty"`
	FallbackDeliveryID string                            `json:"fallbackDeliveryId,omitempty"`
	QR                 string                            `json:"qr,omitempty"`
	Code               string                            `json:"code,omitempty"`
	BotWid             string                            `json:"botWid,omitempty"`
	DisplayName        string                            `json:"displayName,omitempty"`
	Reason             string                            `json:"reason,omitempty"`
	Message            string                            `json:"message,omitempty"`
	RawType            string                            `json:"rawType,omitempty"`
	ChatID             string                            `json:"chatId,omitempty"`
	MessageID          string                            `json:"messageId,omitempty"`
	SourceEventID      string                            `json:"sourceEventId,omitempty"`
	MessageKind        MessageKind                       `json:"messageKind,omitempty"`
	NormalizedMessage  *NormalizedMessage                `json:"normalizedMessage,omitempty"`
	PollVote           *PollVoteUpdate                   `json:"pollVote,omitempty"`
	ObjectStateUpdate  *ObjectStateUpdate                `json:"objectStateUpdate,omitempty"`
	ParticipantChange  *NormalizedParticipantChangeEvent `json:"participantChange,omitempty"`
	ReachoutTimelock   *ReachoutTimelock                 `json:"reachoutTimelock,omitempty"`
}

type PendingMessage struct {
	Event      Event  `json:"event"`
	ReceivedAt string `json:"receivedAt"`
}

type PendingMessagesResponse struct {
	Messages     []PendingMessage `json:"messages"`
	PendingCount int              `json:"pendingCount"`
	ReviewCount  int              `json:"reviewCount"`
}

type MessageReceiptRequest struct {
	DeliveryID string `json:"deliveryId"`
	Status     string `json:"status,omitempty"`
	Reason     string `json:"reason,omitempty"`
}

type WatchdogIncidentRequest struct {
	Kind             string `json:"kind"`
	LastHeartbeatAt  string `json:"lastHeartbeatAt,omitempty"`
	LastEventAt      string `json:"lastEventAt,omitempty"`
	LastEventID      string `json:"lastEventId,omitempty"`
	ActiveDeliveryID string `json:"activeDeliveryId,omitempty"`
	ActiveStage      string `json:"activeStage,omitempty"`
	Outcome          string `json:"outcome"`
}

type StartRequest struct {
	AccountPhoneNumber string `json:"accountPhoneNumber,omitempty"`
	CreateNewDevice    bool   `json:"createNewDevice,omitempty"`
	EmitQR             bool   `json:"emitQr"`
	ResetAuth          bool   `json:"resetAuth"`
	ResetPhoneNumber   string `json:"resetPhoneNumber,omitempty"`
}

type PairingCodeRequest struct {
	PhoneNumber      string `json:"phoneNumber"`
	ShowNotification bool   `json:"showNotification"`
}

type PairingCodeResponse struct {
	Code string `json:"code"`
}

type ErrorResponse struct {
	Message      string `json:"message"`
	Code         string `json:"code,omitempty"`
	Outcome      string `json:"outcome,omitempty"`
	RetryAfterMS int64  `json:"retryAfterMs,omitempty"`
}

type GroupMention struct {
	GroupJID     string `json:"groupJid"`
	GroupSubject string `json:"groupSubject"`
}

type URLPreview struct {
	URL         string `json:"url"`
	Title       string `json:"title"`
	Description string `json:"description,omitempty"`
}

type SendQuoteSnapshot struct {
	MessageID   string `json:"messageId"`
	ChatID      string `json:"chatId"`
	AuthorWID   string `json:"authorWid"`
	FromMe      bool   `json:"fromMe"`
	MessageType string `json:"messageType"`
	Body        string `json:"body"`
	HasMedia    bool   `json:"hasMedia"`
}

type SendTextRequest struct {
	SensitiveContent  string             `json:"sensitiveContent,omitempty"`
	URLPreview        *URLPreview        `json:"urlPreview,omitempty"`
	ChatID            string             `json:"chatId"`
	Text              string             `json:"text"`
	IdempotencyKey    string             `json:"idempotencyKey,omitempty"`
	NotAfter          string             `json:"notAfter,omitempty"`
	QuotedMessageID   string             `json:"quotedMessageId,omitempty"`
	QuotedMessageText string             `json:"quotedMessageText,omitempty"`
	QuoteRequired     bool               `json:"quoteRequired,omitempty"`
	QuoteSnapshot     *SendQuoteSnapshot `json:"quoteSnapshot,omitempty"`
	MentionedWIDs     []string           `json:"mentionedWids,omitempty"`
	MentionAll        bool               `json:"mentionAll,omitempty"`
	GroupMentions     []GroupMention     `json:"groupMentions,omitempty"`
}

type SendPollRequest struct {
	ChatID               string   `json:"chatId"`
	Question             string   `json:"question"`
	Options              []string `json:"options"`
	IdempotencyKey       string   `json:"idempotencyKey,omitempty"`
	HistoryHoldOwner     *string  `json:"historyHoldOwner,omitempty"`
	NotAfter             string   `json:"notAfter,omitempty"`
	AllowMultipleAnswers bool     `json:"allowMultipleAnswers,omitempty"`
}

type SendMediaRequest struct {
	Voice           bool               `json:"voice,omitempty"`
	Gif             bool               `json:"gif,omitempty"`
	ViewOnce        bool               `json:"viewOnce,omitempty"`
	ChatID          string             `json:"chatId"`
	IdempotencyKey  string             `json:"idempotencyKey,omitempty"`
	Filename        string             `json:"filename"`
	MimeType        string             `json:"mimeType"`
	DataBase64      string             `json:"dataBase64"`
	Caption         string             `json:"caption,omitempty"`
	ForceDocument   bool               `json:"forceDocument,omitempty"`
	Sticker         bool               `json:"sticker,omitempty"`
	QuotedMessageID string             `json:"quotedMessageId,omitempty"`
	QuoteRequired   bool               `json:"quoteRequired,omitempty"`
	QuoteSnapshot   *SendQuoteSnapshot `json:"quoteSnapshot,omitempty"`
	MentionedWIDs   []string           `json:"mentionedWids,omitempty"`
	MentionAll      bool               `json:"mentionAll,omitempty"`
	GroupMentions   []GroupMention     `json:"groupMentions,omitempty"`
}

type SendStickerPackSticker struct {
	DataBase64         string   `json:"dataBase64"`
	Emojis             []string `json:"emojis,omitempty"`
	AccessibilityLabel string   `json:"accessibilityLabel,omitempty"`
}

type SendStickerPackRequest struct {
	ChatID          string                   `json:"chatId"`
	IdempotencyKey  string                   `json:"idempotencyKey,omitempty"`
	PackID          string                   `json:"packId"`
	Name            string                   `json:"name"`
	Publisher       string                   `json:"publisher,omitempty"`
	Description     string                   `json:"description,omitempty"`
	Caption         string                   `json:"caption,omitempty"`
	Stickers        []SendStickerPackSticker `json:"stickers"`
	QuotedMessageID string                   `json:"quotedMessageId,omitempty"`
	QuoteRequired   bool                     `json:"quoteRequired,omitempty"`
	QuoteSnapshot   *SendQuoteSnapshot       `json:"quoteSnapshot,omitempty"`
}

type FavoriteSticker struct {
	DataBase64 string `json:"dataBase64"`
}

type FavoriteStickersRequest struct {
	Stickers []FavoriteSticker `json:"stickers"`
	Favorite bool              `json:"favorite"`
}

type FavoriteStickersResponse struct {
	Count    int  `json:"count"`
	Favorite bool `json:"favorite"`
}

type AppStateRecoveryRequest struct {
	Collection string `json:"collection"`
	Force      bool   `json:"force,omitempty"`
}

type AppStateRecoveryResponse struct {
	Collection string `json:"collection"`
	RequestID  string `json:"requestId"`
}

type AppStateStatusResponse struct {
	Collection          string `json:"collection"`
	Version             uint64 `json:"version"`
	HasHash             bool   `json:"hasHash"`
	RecoveryRequestedAt string `json:"recoveryRequestedAt,omitempty"`
	RecoveryRequestID   string `json:"recoveryRequestId,omitempty"`
	RecoveryCompletedAt string `json:"recoveryCompletedAt,omitempty"`
	RecoveryVersion     uint64 `json:"recoveryVersion,omitempty"`
	RecoveryError       string `json:"recoveryError,omitempty"`
}

type ChatRequest struct {
	ChatID string `json:"chatId"`
}

type DeleteMessageRequest struct {
	MessageID string `json:"messageId"`
}

type MarkMessageReadRequest struct {
	MessageID string `json:"messageId"`
	ReadAt    string `json:"readAt"`
}

type PinMessageRequest struct {
	MessageID       string `json:"messageId"`
	DurationSeconds int    `json:"durationSeconds"`
}

type DownloadedMediaFile struct {
	Role       string `json:"role,omitempty"`
	Filename   string `json:"filename,omitempty"`
	MimeType   string `json:"mimeType,omitempty"`
	DataBase64 string `json:"dataBase64,omitempty"`
}

type DownloadedMediaResponse struct {
	ProfilePictureAbsent bool                  `json:"profilePictureAbsent,omitempty"`
	Found                bool                  `json:"found"`
	Filename             string                `json:"filename,omitempty"`
	MimeType             string                `json:"mimeType,omitempty"`
	DataBase64           string                `json:"dataBase64,omitempty"`
	Files                []DownloadedMediaFile `json:"files,omitempty"`
}

type ChatParticipantRequest struct {
	ChatID           string `json:"chatId"`
	ParticipantWID   string `json:"participantWid"`
	AutoSendInviteV4 bool   `json:"autoSendInviteV4,omitempty"`
	// InviteComment is the text on the invitation sent when a direct add is refused.
	InviteComment        string                     `json:"inviteComment,omitempty"`
	NativeMutationPacing *NativeGroupMutationPacing `json:"nativeMutationPacing,omitempty"`
}

type RequiredGroupCreatorAddClaimMode string

const (
	RequiredGroupCreatorAddCreateOrRearm     RequiredGroupCreatorAddClaimMode = "create_or_rearm"
	RequiredGroupCreatorAddRearmExistingOnly RequiredGroupCreatorAddClaimMode = "rearm_existing_only"
)

type RequiredGroupCreatorAddRequest struct {
	ChatID               string                           `json:"chatId"`
	CreatorIdentityID    string                           `json:"creatorIdentityId"`
	ProviderWID          string                           `json:"providerWid"`
	IdempotencyKey       string                           `json:"idempotencyKey"`
	Mode                 RequiredGroupCreatorAddClaimMode `json:"mode"`
	ClaimToken           string                           `json:"claimToken,omitempty"`
	NativeMutationPacing *NativeGroupMutationPacing       `json:"nativeMutationPacing,omitempty"`
}

type ChatBooleanRequest struct {
	ChatID  string `json:"chatId"`
	Enabled bool   `json:"enabled"`
}

type ChatDurationRequest struct {
	ChatID          string `json:"chatId"`
	DurationSeconds int    `json:"durationSeconds"`
}

type ChatTextRequest struct {
	ChatID string `json:"chatId"`
	Text   string `json:"text"`
}

type GroupDescriptionRequest struct {
	ChatTextRequest
	ExpectedDescriptionSHA256 *string `json:"expectedDescriptionSha256,omitempty"`
}

type GroupSettingsPatch struct {
	ExpectedDescriptionSHA256   *string `json:"expectedDescriptionSha256,omitempty"`
	Description                 *string `json:"description,omitempty"`
	DisappearingMessagesSeconds *int    `json:"disappearingMessagesSeconds,omitempty"`
	InfoAdminsOnly              *bool   `json:"infoAdminsOnly,omitempty"`
	MessagesAdminsOnly          *bool   `json:"messagesAdminsOnly,omitempty"`
	AddMembersAdminsOnly        *bool   `json:"addMembersAdminsOnly,omitempty"`
	InviteLinkAdminsOnly        *bool   `json:"inviteLinkAdminsOnly,omitempty"`
	MembershipApproval          *bool   `json:"membershipApproval,omitempty"`
}

type NativeGroupMutationPacing struct {
	QuietPeriodMS int `json:"quietPeriodMs"`
	JitterMS      int `json:"jitterMs"`
}

type GroupSettingsReconcileRequest struct {
	ChatID               string                     `json:"chatId"`
	Settings             GroupSettingsPatch         `json:"settings"`
	NativeMutationPacing *NativeGroupMutationPacing `json:"nativeMutationPacing,omitempty"`
}

type GroupSettingsReconcileResponse struct {
	ChangedFields   []string `json:"changedFields"`
	UnchangedFields []string `json:"unchangedFields"`
}

type ChatPictureRequest struct {
	ChatID     string `json:"chatId"`
	Filename   string `json:"filename,omitempty"`
	MimeType   string `json:"mimeType,omitempty"`
	DataBase64 string `json:"dataBase64"`
}

type CreateGroupRequest struct {
	Comment              string                     `json:"comment,omitempty"`
	Title                string                     `json:"title"`
	ParticipantWIDs      []string                   `json:"participantWids"`
	MessageTimer         int                        `json:"messageTimer,omitempty"`
	AutoSendInviteV4     bool                       `json:"autoSendInviteV4,omitempty"`
	MemberAddMode        *bool                      `json:"memberAddMode,omitempty"`
	ApprovalMode         *bool                      `json:"membershipApprovalMode,omitempty"`
	IsRestrict           *bool                      `json:"isRestrict,omitempty"`
	IsAnnounce           *bool                      `json:"isAnnounce,omitempty"`
	NativeMutationPacing *NativeGroupMutationPacing `json:"nativeMutationPacing,omitempty"`
}

type CreateCommunityRequest struct {
	Title                string                     `json:"title"`
	Description          string                     `json:"description,omitempty"`
	NativeMutationPacing *NativeGroupMutationPacing `json:"nativeMutationPacing,omitempty"`
}

type OutboundSendResponse struct {
	QuoteDropped bool   `json:"quoteDropped,omitempty"`
	MessageID    string `json:"messageId,omitempty"`
	RemoteChatID string `json:"remoteChatId,omitempty"`
	AddressMode  string `json:"addressMode,omitempty"`
	AcceptedAt   string `json:"acceptedAt,omitempty"`
}

type OutboundSendReceiptResponse struct {
	Status       string `json:"status"`
	ProviderID   string `json:"providerId"`
	MessageID    string `json:"messageId,omitempty"`
	RemoteChatID string `json:"remoteChatId,omitempty"`
	AcceptedAt   string `json:"acceptedAt,omitempty"`
}

type OutboundSendReceiptReleaseResponse struct {
	Released bool `json:"released"`
}

type OutboundSendReceiptsReleaseResponse struct {
	Released int64 `json:"released"`
}

type PollHistoryOwnerRequest struct {
	HistoryHoldOwner string `json:"historyHoldOwner"`
}

type PollHistoryOwnerReactivationResponse struct {
	Reactivated bool `json:"reactivated"`
}

type CreatedGroupParticipantResult struct {
	StatusCode     int    `json:"statusCode,omitempty"`
	Message        string `json:"message,omitempty"`
	IsGroupCreator bool   `json:"isGroupCreator"`
	IsInviteV4Sent bool   `json:"isInviteV4Sent"`
}

type AddParticipantResult struct {
	ParticipantWID string `json:"participantWid"`
	StatusCode     int    `json:"statusCode,omitempty"`
	Message        string `json:"message,omitempty"`
	IsInviteV4Sent bool   `json:"isInviteV4Sent"`
}

type RequiredGroupCreatorActionReason string

const (
	RequiredGroupCreatorActionPrivacyRestriction RequiredGroupCreatorActionReason = "privacy_restriction"
	RequiredGroupCreatorActionProviderRejection  RequiredGroupCreatorActionReason = "provider_rejection"
)

type RequiredGroupCreatorInviteDeliveryStatus string

const (
	RequiredGroupCreatorInviteDeliverySent             RequiredGroupCreatorInviteDeliveryStatus = "sent"
	RequiredGroupCreatorInviteDeliveryFailedBeforeSend RequiredGroupCreatorInviteDeliveryStatus = "failed_before_send"
	RequiredGroupCreatorInviteDeliveryOutcomeUncertain RequiredGroupCreatorInviteDeliveryStatus = "outcome_uncertain"
)

type RequiredGroupCreatorProviderObservation struct {
	JID         string `json:"jid"`
	PhoneNumber string `json:"phoneNumber,omitempty"`
	LID         string `json:"lid,omitempty"`
}

type RequiredGroupCreatorAddResult struct {
	CreatorIdentityID    string                                   `json:"creatorIdentityId,omitempty"`
	ProviderWID          string                                   `json:"providerWid"`
	ProviderObservation  *RequiredGroupCreatorProviderObservation `json:"providerObservation,omitempty"`
	Status               string                                   `json:"status"`
	StatusCode           int                                      `json:"statusCode,omitempty"`
	Message              string                                   `json:"message,omitempty"`
	ActionReason         RequiredGroupCreatorActionReason         `json:"actionReason,omitempty"`
	InviteDeliveryStatus RequiredGroupCreatorInviteDeliveryStatus `json:"inviteDeliveryStatus,omitempty"`
	IsInviteV4Sent       bool                                     `json:"isInviteV4Sent"`
	Replayed             bool                                     `json:"replayed"`
}

type RequiredGroupCreatorAddClaimResult struct {
	Status            string                         `json:"status"`
	CreatorIdentityID string                         `json:"creatorIdentityId,omitempty"`
	ProviderWID       string                         `json:"providerWid,omitempty"`
	ClaimToken        string                         `json:"claimToken,omitempty"`
	Message           string                         `json:"message,omitempty"`
	Result            *RequiredGroupCreatorAddResult `json:"result,omitempty"`
}

type TransportRateLimitObservation struct {
	Code    string `json:"code"`
	Outcome string `json:"outcome"`
	Message string `json:"message,omitempty"`
}

type CreatedGroup struct {
	ChatID               string                                   `json:"chatId"`
	Title                string                                   `json:"title"`
	Participants         map[string]CreatedGroupParticipantResult `json:"participants"`
	RateLimitObservation *TransportRateLimitObservation           `json:"rateLimitObservation,omitempty"`
}

type CreatedCommunity struct {
	ChatID                  string                         `json:"chatId"`
	Title                   string                         `json:"title"`
	Description             string                         `json:"description,omitempty"`
	AnnouncementGroupChatID string                         `json:"announcementGroupChatId,omitempty"`
	RateLimitObservation    *TransportRateLimitObservation `json:"rateLimitObservation,omitempty"`
}

type InviteCodeResponse struct {
	Code *string `json:"code"`
}

type KnownGroup struct {
	ChatID      string `json:"chatId"`
	DisplayName string `json:"displayName"`
}

type CommunityLinkedGroup struct {
	ChatID              string `json:"chatId"`
	DisplayName         string `json:"displayName"`
	ParticipantCount    *int   `json:"participantCount,omitempty"`
	IsCommunityAnnounce bool   `json:"isCommunityAnnounce,omitempty"`
	IsDefaultSubgroup   bool   `json:"isDefaultSubgroup,omitempty"`
	IsGeneralSubgroup   bool   `json:"isGeneralSubgroup,omitempty"`
	IsHidden            *bool  `json:"isHidden,omitempty"`
}

type KnownContact struct {
	WID         string `json:"wid"`
	DisplayName string `json:"displayName,omitempty"`
	FirstName   string `json:"firstName,omitempty"`
}

type UserProfileNamesRequest struct {
	WIDs []string `json:"wids"`
}

type UserProfileNamesResponse struct {
	WID      string `json:"wid"`
	PushName string `json:"pushName,omitempty"`
	Username string `json:"username,omitempty"`
}

type SaveContactRequest struct {
	WID               string  `json:"wid"`
	ContactName       string  `json:"contactName"`
	FirstName         *string `json:"firstName"`
	SyncToAddressBook *bool   `json:"syncToAddressBook"`
}

type AccountDisplayNameRequest struct {
	DisplayName string `json:"displayName"`
}

type GroupParticipant struct {
	MemberTag    string `json:"memberTag,omitempty"`
	WID          string `json:"wid"`
	DisplayName  string `json:"displayName,omitempty"`
	IsAdmin      bool   `json:"isAdmin"`
	IsSuperAdmin bool   `json:"isSuperAdmin"`
}

type GroupParticipantSnapshot struct {
	Participants []GroupParticipant    `json:"participants"`
	ProviderID   string                `json:"providerId"`
	ObservedAt   string                `json:"observedAt"`
	BotWID       string                `json:"botWid"`
	Metadata     GroupMetadataSnapshot `json:"metadata"`
	Capabilities GroupCapabilities     `json:"capabilities"`
}

type GroupMetadataSnapshot struct {
	ChatID              string         `json:"chatId"`
	DisplayName         string         `json:"displayName,omitempty"`
	LinkedParent        string         `json:"linkedParent,omitempty"`
	IsCommunity         bool           `json:"isCommunity,omitempty"`
	IsCommunityAnnounce bool           `json:"isCommunityAnnounce,omitempty"`
	IsHidden            *bool          `json:"isHidden,omitempty"`
	IsGeneralSubgroup   bool           `json:"isGeneralSubgroup,omitempty"`
	MetadataKeys        []string       `json:"metadataKeys"`
	Source              string         `json:"source"`
	Raw                 map[string]any `json:"raw,omitempty"`
}

type GroupCapabilities struct {
	BotIsMember       bool `json:"botIsMember"`
	BotIsAdmin        bool `json:"botIsAdmin"`
	BotIsSuperAdmin   bool `json:"botIsSuperAdmin"`
	CanSend           bool `json:"canSend"`
	CanChangeInfo     bool `json:"canChangeInfo"`
	CanAddMembers     bool `json:"canAddMembers"`
	CanRemoveMembers  bool `json:"canRemoveMembers"`
	CanPromoteDemote  bool `json:"canPromoteDemote"`
	CanDeleteMessages bool `json:"canDeleteMessages"`
	CanApproveMembers bool `json:"canApproveMembers"`
	CanManageInvite   bool `json:"canManageInvite"`
	CanSetSubject     bool `json:"canSetSubject"`
	CanSetDescription bool `json:"canSetDescription"`
}

type NormalizedMessageLink struct {
	Raw      string `json:"raw"`
	URL      string `json:"url"`
	Hostname string `json:"hostname,omitempty"`
}

type NormalizedMessageMediaMetadata struct {
	Filename        string `json:"filename,omitempty"`
	MimeType        string `json:"mimeType,omitempty"`
	SizeBytes       uint64 `json:"sizeBytes,omitempty"`
	Width           uint32 `json:"width,omitempty"`
	Height          uint32 `json:"height,omitempty"`
	DurationSeconds uint32 `json:"durationSeconds,omitempty"`
}

type NormalizedLocation struct {
	Latitude             *float64 `json:"latitude,omitempty"`
	Longitude            *float64 `json:"longitude,omitempty"`
	Name                 string   `json:"name,omitempty"`
	Address              string   `json:"address,omitempty"`
	Description          string   `json:"description,omitempty"`
	URL                  string   `json:"url,omitempty"`
	AccuracyMeters       *float64 `json:"accuracyMeters,omitempty"`
	SpeedMetersPerSecond *float64 `json:"speedMetersPerSecond,omitempty"`
	HeadingDegrees       *float64 `json:"headingDegrees,omitempty"`
}

type NormalizedPollOption struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Ordinal int    `json:"ordinal"`
}

type NormalizedPollPayload struct {
	Question               string                 `json:"question"`
	Options                []NormalizedPollOption `json:"options"`
	SelectableOptionsCount int                    `json:"selectableOptionsCount"`
	EndsAt                 string                 `json:"endsAt,omitempty"`
	PollType               string                 `json:"pollType,omitempty"`
	AllowAddOption         bool                   `json:"allowAddOption"`
	HideParticipantName    bool                   `json:"hideParticipantName"`
}

type NormalizedEventPayload struct {
	Title                 string              `json:"title"`
	Description           string              `json:"description,omitempty"`
	StartsAt              string              `json:"startsAt,omitempty"`
	EndsAt                string              `json:"endsAt,omitempty"`
	Location              *NormalizedLocation `json:"location,omitempty"`
	JoinLink              string              `json:"joinLink,omitempty"`
	Cancelled             bool                `json:"cancelled"`
	ExtraGuestsAllowed    bool                `json:"extraGuestsAllowed"`
	ReminderOffsetSeconds *int64              `json:"reminderOffsetSeconds,omitempty"`
}

type NormalizedLocationPayload struct {
	NormalizedLocation
	Live           bool   `json:"live"`
	SequenceNumber *int64 `json:"sequenceNumber,omitempty"`
}

type NormalizedContactPayload struct {
	DisplayName string   `json:"displayName,omitempty"`
	Phones      []string `json:"phones"`
	VCard       string   `json:"vcard,omitempty"`
	SelfContact bool     `json:"selfContact"`
}

type NormalizedInteractiveResponsePayload struct {
	ControlType   string `json:"controlType"`
	SelectedID    string `json:"selectedId,omitempty"`
	SelectedLabel string `json:"selectedLabel,omitempty"`
	SelectedIndex *int   `json:"selectedIndex,omitempty"`
}

type NormalizedStickerPackSticker struct {
	FileName string `json:"fileName"`
	Emoji    string `json:"emoji,omitempty"`
	Animated bool   `json:"animated,omitempty"`
	Lottie   bool   `json:"lottie,omitempty"`
}

type NormalizedStickerPackPayload struct {
	Name              string                         `json:"name,omitempty"`
	Publisher         string                         `json:"publisher,omitempty"`
	Description       string                         `json:"description,omitempty"`
	Caption           string                         `json:"caption,omitempty"`
	ThumbnailFileName string                         `json:"thumbnailFileName,omitempty"`
	Stickers          []NormalizedStickerPackSticker `json:"stickers"`
}

type NormalizedPromptPayload struct {
	ControlType string   `json:"controlType"`
	Title       string   `json:"title,omitempty"`
	Text        string   `json:"text,omitempty"`
	Footer      string   `json:"footer,omitempty"`
	ActionLabel string   `json:"actionLabel,omitempty"`
	Options     []string `json:"options"`
}

type NormalizedGroupInvitePayload struct {
	GroupName         string `json:"groupName,omitempty"`
	Caption           string `json:"caption,omitempty"`
	ThumbnailFileName string `json:"thumbnailFileName,omitempty"`
}

type NormalizedCallLogPayload struct {
	CallType        string `json:"callType"`
	Outcome         string `json:"outcome,omitempty"`
	DurationSeconds int64  `json:"durationSeconds,omitempty"`
}

type NormalizedScheduledCallPayload struct {
	Title       string `json:"title,omitempty"`
	ScheduledAt string `json:"scheduledAt,omitempty"`
}

type NormalizedProductPayload struct {
	Title       string `json:"title,omitempty"`
	Description string `json:"description,omitempty"`
	Price       string `json:"price,omitempty"`
}

type NormalizedOrderPayload struct {
	Title             string `json:"title,omitempty"`
	Message           string `json:"message,omitempty"`
	ItemCount         int32  `json:"itemCount,omitempty"`
	Status            string `json:"status,omitempty"`
	Price             string `json:"price,omitempty"`
	ThumbnailFileName string `json:"thumbnailFileName,omitempty"`
}

type NormalizedMessagePayload struct {
	Version       int                                   `json:"version"`
	Kind          string                                `json:"kind"`
	Poll          *NormalizedPollPayload                `json:"poll,omitempty"`
	Event         *NormalizedEventPayload               `json:"event,omitempty"`
	Location      *NormalizedLocationPayload            `json:"location,omitempty"`
	Contacts      []NormalizedContactPayload            `json:"contacts,omitempty"`
	Response      *NormalizedInteractiveResponsePayload `json:"response,omitempty"`
	StickerPack   *NormalizedStickerPackPayload         `json:"stickerPack,omitempty"`
	Prompt        *NormalizedPromptPayload              `json:"prompt,omitempty"`
	GroupInvite   *NormalizedGroupInvitePayload         `json:"groupInvite,omitempty"`
	CallLog       *NormalizedCallLogPayload             `json:"callLog,omitempty"`
	ScheduledCall *NormalizedScheduledCallPayload       `json:"scheduledCall,omitempty"`
	Product       *NormalizedProductPayload             `json:"product,omitempty"`
	Order         *NormalizedOrderPayload               `json:"order,omitempty"`
}

type NormalizedMessageSnapshot struct {
	AuthorWID string                          `json:"authorWid,omitempty"`
	Type      string                          `json:"type"`
	Body      string                          `json:"body"`
	HasMedia  bool                            `json:"hasMedia"`
	Media     *NormalizedMessageMediaMetadata `json:"media,omitempty"`
}

type NormalizedMessageReply struct {
	MessageID string                     `json:"messageId"`
	Snapshot  *NormalizedMessageSnapshot `json:"snapshot,omitempty"`
}

type NormalizedMessageMention struct {
	WID    string `json:"wid"`
	Token  string `json:"token"`
	Start  *int   `json:"start,omitempty"`
	Length *int   `json:"length,omitempty"`
}

type NormalizedMessageReaction struct {
	TargetMessageID string `json:"targetMessageId"`
	Emoji           string `json:"emoji"`
	Removed         bool   `json:"removed"`
	SenderTimestamp string `json:"senderTimestamp,omitempty"`
}

type NormalizedMessageArchiveMetadata struct {
	PinExpiresAt        string                            `json:"pinExpiresAt,omitempty"`
	Version             int                               `json:"version"`
	Disposition         string                            `json:"disposition"`
	Reason              string                            `json:"reason,omitempty"`
	ProviderID          string                            `json:"providerId,omitempty"`
	ObservationKind     MessageKind                       `json:"observationKind,omitempty"`
	SourceEventID       string                            `json:"sourceEventId,omitempty"`
	Mutation            *NormalizedMessageArchiveMutation `json:"mutation,omitempty"`
	DetectedObjectTypes []string                          `json:"detectedObjectTypes,omitempty"`
}

type NormalizedMessageArchiveMutation struct {
	Kind       string `json:"kind"`
	OccurredAt string `json:"occurredAt"`
}

type NativeTableRow struct {
	Header bool     `json:"is_header"`
	Cells  []string `json:"cells"`
}

type FormChoice struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}
type FormField struct {
	ID           string       `json:"id"`
	Label        string       `json:"label"`
	Multiple     bool         `json:"multiple"`
	CustomAnswer bool         `json:"customAnswer"`
	Choices      []FormChoice `json:"choices"`
}
type InlineForm struct {
	Kind   string      `json:"kind"`
	Title  string      `json:"title,omitempty"`
	Body   string      `json:"body"`
	Footer string      `json:"footer,omitempty"`
	Fields []FormField `json:"fields"`
}
type NativeMessageContent struct {
	Prompt   *InlineForm        `json:"prompt,omitempty"`
	Kind     string             `json:"kind"`
	Form     string             `json:"form,omitempty"`
	ParentID string             `json:"parentId,omitempty"`
	Answers  map[string]any     `json:"answers,omitzero"`
	Tables   [][]NativeTableRow `json:"tables,omitempty"`
}

type AlbumAssociation struct {
	ParentStanzaID string `json:"parentStanzaId"`
	ItemIndex      *int32 `json:"itemIndex,omitempty"`
}

type NormalizedLinkPreview struct {
	URL           string `json:"url"`
	Title         string `json:"title"`
	Description   string `json:"description"`
	ThumbnailJPEG []byte `json:"thumbnailJpeg,omitempty"`
}

type NormalizedMessageContent struct {
	Forwarded       *bool                  `json:"forwarded,omitempty"`
	ForwardingScore *uint32                `json:"forwardingScore,omitempty"`
	LinkPreview     *NormalizedLinkPreview `json:"linkPreview,omitempty"`
}

type NormalizedMessage struct {
	ArchiveContent    *NormalizedMessageContent         `json:"archiveContent,omitempty"`
	AlbumAssociation  *AlbumAssociation                 `json:"albumAssociation,omitempty"`
	FromPrimaryPhone  bool                              `json:"fromPrimaryPhone,omitempty"`
	NativeContent     *NativeMessageContent             `json:"nativeContent,omitempty"`
	ID                string                            `json:"id"`
	ChatID            string                            `json:"chatId"`
	AuthorWID         string                            `json:"authorWid"`
	SenderWID         string                            `json:"senderWid"`
	SenderDisplayName string                            `json:"senderDisplayName,omitempty"`
	FromMe            bool                              `json:"fromMe"`
	Timestamp         string                            `json:"timestamp"`
	Type              string                            `json:"type"`
	Body              string                            `json:"body"`
	Payload           *NormalizedMessagePayload         `json:"payload,omitempty"`
	HasMedia          bool                              `json:"hasMedia"`
	Media             *NormalizedMessageMediaMetadata   `json:"media,omitempty"`
	Links             []NormalizedMessageLink           `json:"links"`
	IsHistoryMessage  bool                              `json:"isHistoryMessage,omitempty"`
	MediaMimeType     string                            `json:"mediaMimeType,omitempty"`
	ReplyTo           *NormalizedMessageReply           `json:"replyTo,omitempty"`
	Mentions          []NormalizedMessageMention        `json:"mentions"`
	Reaction          *NormalizedMessageReaction        `json:"reaction,omitempty"`
	Context           string                            `json:"context"`
	Archive           *NormalizedMessageArchiveMetadata `json:"archive,omitempty"`
	// Privacy says how WhatsApp delivered the message. Every normalized message carries it.
	Privacy *NormalizedMessagePrivacy `json:"privacy,omitempty"`
}

// NormalizedMessagePrivacy records the delivery modes a re-share must respect. The archive keeps both, so that
// nothing (a native group-history share, for example) passes on a view-once or disappearing message.
type NormalizedMessagePrivacy struct {
	ViewOnce     bool `json:"viewOnce"`
	Disappearing bool `json:"disappearing"`
}

type PollVoteSelection struct {
	ID     string `json:"id,omitempty"`
	Name   string `json:"name,omitempty"`
	Number int    `json:"number,omitempty"`
}

type PollVoteUpdate struct {
	SourceWaMsgID         string              `json:"sourceWaMsgId,omitempty"`
	PollWaMsgID           string              `json:"pollWaMsgId"`
	PollChatID            string              `json:"pollChatId,omitempty"`
	VoterWid              string              `json:"voterWid"`
	FromMe                *bool               `json:"fromMe,omitempty"`
	SelectedOptions       []PollVoteSelection `json:"selectedOptions"`
	SelectedOptionIDs     []string            `json:"selectedOptionIds"`
	SelectedOptionNames   []string            `json:"selectedOptionNames"`
	SelectedOptionNumbers []int               `json:"selectedOptionNumbers"`
	InteractedAt          string              `json:"interactedAt,omitempty"`
	ReceivedAt            string              `json:"receivedAt,omitempty"`
}

type PollVoteReadback struct {
	PollWaMsgID     string           `json:"pollWaMsgId"`
	Coverage        string           `json:"coverage"`
	Source          string           `json:"source"`
	Votes           []PollVoteUpdate `json:"votes"`
	CompleteThrough string           `json:"completeThrough,omitempty"`
	Reason          string           `json:"reason,omitempty"`
}

type DeleteArchiveShadowsRequest struct {
	MessageIDs []string `json:"messageIds"`
	ChatIDs    []string `json:"chatIds"`
}

type PruneArchiveShadowsRequest struct {
	Before string `json:"before"`
	Limit  int    `json:"limit,omitempty"`
}

type ArchiveShadowMutationResponse struct {
	Deleted           int64 `json:"deleted"`
	PollCreations     int64 `json:"pollCreations"`
	ObjectStateEvents int64 `json:"objectStateEvents"`
}

type AcknowledgeObjectStateEventsRequest struct {
	SourceWaMsgIDs []string `json:"sourceWaMsgIds"`
}

type ObjectStateEventMutationResponse struct {
	Deleted int64 `json:"deleted"`
}

type ObjectStateLiveLocation struct {
	Latitude             float64  `json:"latitude"`
	Longitude            float64  `json:"longitude"`
	AccuracyMeters       *float64 `json:"accuracyMeters,omitempty"`
	SpeedMetersPerSecond *float64 `json:"speedMetersPerSecond,omitempty"`
	HeadingDegrees       *float64 `json:"headingDegrees,omitempty"`
	SequenceNumber       *int64   `json:"sequenceNumber,omitempty"`
}

type ObjectStateUpdatePayload struct {
	Version    int                      `json:"version"`
	Kind       string                   `json:"kind"`
	Response   string                   `json:"response,omitempty"`
	GuestCount *int32                   `json:"guestCount,omitempty"`
	Location   *ObjectStateLiveLocation `json:"location,omitempty"`
}

type ObjectStateUpdate struct {
	SourceWaMsgID string                   `json:"sourceWaMsgId"`
	TargetWaMsgID string                   `json:"targetWaMsgId"`
	ChatID        string                   `json:"chatId"`
	ActorWid      string                   `json:"actorWid,omitempty"`
	OccurredAt    string                   `json:"occurredAt"`
	Removed       bool                     `json:"removed"`
	Payload       ObjectStateUpdatePayload `json:"payload"`
}

type NormalizedParticipantChangeEvent struct {
	ID           string   `json:"id"`
	ChatID       string   `json:"chatId"`
	ActorWid     string   `json:"actorWid,omitempty"`
	AffectedWIDs []string `json:"affectedWids"`
	Action       string   `json:"action"`
	Timestamp    string   `json:"timestamp"`
	// Membership requests only: how the request was made (for example invite_link or non_admin_add) and the
	// names of the attributes WhatsApp sent on the request (names only; values can identify people).
	RequestMethod        string   `json:"requestMethod,omitempty"`
	RequestAttributeKeys []string `json:"requestAttributeKeys,omitempty"`
}

type ChatMessagesResponse struct {
	Messages           []NormalizedMessage `json:"messages"`
	PollVotes          []PollVoteUpdate    `json:"pollVotes"`
	ObjectStateUpdates []ObjectStateUpdate `json:"objectStateUpdates"`
}

type ObjectStateEventsResponse struct {
	PollVotes          []PollVoteUpdate    `json:"pollVotes"`
	ObjectStateUpdates []ObjectStateUpdate `json:"objectStateUpdates"`
}

type SyncChatHistoryRequest struct {
	ExactAnchor   bool                    `json:"exactAnchor,omitempty"`
	ChatID        string                  `json:"chatId"`
	Count         int                     `json:"count,omitempty"`
	OldestMessage *ChatHistorySyncMessage `json:"oldestMessage,omitempty"`
}

type ChatHistorySyncMessage struct {
	ChatID    string `json:"chatId,omitempty"`
	MessageID string `json:"messageId"`
	FromMe    bool   `json:"fromMe"`
	Timestamp string `json:"timestamp"`
	SenderWid string `json:"senderWid,omitempty"`
}

type SyncChatHistoryResponse struct {
	Requested bool   `json:"requested"`
	Started   bool   `json:"started"`
	Error     string `json:"error,omitempty"`
}

// ReachoutTimelock is WhatsApp's notice that it time-locked (or released) this account for messaging people who never
// wrote to it (WABP pace gate, 12-09). EndsAt is RFC 3339, empty when WhatsApp gave no end.
type ReachoutTimelock struct {
	Active          bool   `json:"active"`
	EndsAt          string `json:"endsAt,omitempty"`
	EnforcementType string `json:"enforcementType,omitempty"`
}
