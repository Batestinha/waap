package daemon

// Recent group history for members this account adds: the policy, audience, selection and bundle rules.
//
// This is a port of WABP's former Baileys sender (src/platform/transport/baileysGroupHistory.ts,
// baileysGroupHistorySource.ts and baileysGroupHistorySender.ts, which followed zapo-js
// WaMessageCoordinator.shareGroupHistory and the @pontalabs/baileys 1.2.26 port, MIT). Every rule
// below keeps the TypeScript semantics, including JavaScript's truthiness, Number() and trim(), so
// the same inputs give the same records. ops/parity/group-history-fixtures.mjs runs the TypeScript
// on fixed inputs and the tests compare the results (testdata/group_history).

import (
	"bytes"
	"compress/zlib"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode"

	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waGroupHistory"
	"go.mau.fi/whatsmeow/proto/waWeb"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

const groupHistoryDay = 86_400

// WhatsApp's Web AB property registry. Missing rollout flags default to off.
const (
	groupHistoryAddAccount      = "15313"
	groupHistoryAddGroup        = "23245"
	groupHistoryPostJoinAccount = "26451"
	groupHistoryPostJoinGroup   = "30905"
	groupHistoryMessageLimit    = "18405"
	groupHistoryWindow          = "18406"
	groupHistoryNewMemberWindow = "30333"
)

var groupHistoryPropertyCodes = map[string]string{
	"group_history_send":                        groupHistoryAddAccount,
	"group_history_send_group_level":            groupHistoryAddGroup,
	"group_history_send_after_join":             groupHistoryPostJoinAccount,
	"group_history_send_after_join_group_level": groupHistoryPostJoinGroup,
	"group_history_message_count_limit":         groupHistoryMessageLimit,
	"group_history_messages_time_limit_secs":    groupHistoryWindow,
	"group_history_new_user_threshold_secs":     groupHistoryNewMemberWindow,
}

var (
	groupHistoryGroupJIDPattern  = regexp.MustCompile(`^\d+(?:-\d+)?@g\.us$`)
	groupHistoryDirectUser       = regexp.MustCompile(`^\d+@(s\.whatsapp\.net|lid)$`)
	groupHistoryDigits           = regexp.MustCompile(`^\d+$`)
	groupHistoryBotUser          = regexp.MustCompile(`^1313555\d{4}$|^131655500\d{2}$`)
	groupHistoryStanzaPrefix     = regexp.MustCompile(`^(true|false)_`)
	groupHistoryStanzaIDPattern  = regexp.MustCompile(`^[A-Za-z0-9]+$`)
	groupHistoryAckStatusPattern = regexp.MustCompile(`^\d{3}$`)
	jsDecimalNumber              = regexp.MustCompile(`^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$`)
	jsHexNumber                  = regexp.MustCompile(`^0[xX][0-9a-fA-F]+$`)
	jsOctalNumber                = regexp.MustCompile(`^0[oO][0-7]+$`)
	jsBinaryNumber               = regexp.MustCompile(`^0[bB][01]+$`)
)

var errGroupHistoryPolicyIncomplete = errors.New("WhatsApp did not return a complete group-history policy.")
var errGroupHistoryPolicyConflict = errors.New("Conflicting WhatsApp group-history policy.")

// groupHistoryAudience is who receives a share and the limits that apply to it.
type groupHistoryAudience struct {
	Receivers []string
	// Aliases maps each participant ID (jid, phone number, LID) to the member's primary ID. An empty
	// primary stands for a participant row without a usable jid, as the TypeScript's undefined did.
	Aliases        map[string]string
	JoinTime       int64
	AddressingMode string
	MaxMessages    int64
	WindowSeconds  int64
	// The group has disappearing messages on now. Records that carry no expiration of their own must stay out.
	Disappearing bool
}

type groupHistoryAudienceState uint8

const (
	// groupHistoryAudienceNone: nobody requested can receive history (TypeScript undefined).
	groupHistoryAudienceNone groupHistoryAudienceState = iota
	// groupHistoryAudienceDisabled: WhatsApp has not rolled the feature out here (TypeScript null).
	groupHistoryAudienceDisabled
	groupHistoryAudienceReady
)

// groupHistoryOwn is this account: its PN and LID device JIDs.
type groupHistoryOwn struct {
	ID  types.JID
	LID types.JID
}

func (own groupHistoryOwn) aliases() map[string]bool {
	aliases := map[string]bool{}
	for _, jid := range []types.JID{own.ID, own.LID} {
		if !jid.IsEmpty() {
			aliases[baileysNormalizedUser(jid.String())] = true
		}
	}
	return aliases
}

// groupHistoryIQ asks WhatsApp for the rollout properties and the group's own record.
type groupHistoryIQ interface {
	historyProperties(ctx context.Context, attrs waBinary.Attrs) (*waBinary.Node, error)
	groupRecord(ctx context.Context, group types.JID) (*waBinary.Node, error)
}

// ---- JavaScript semantics -------------------------------------------------------------------

// jsNumber is JavaScript's Number(string).
func jsNumber(value string) float64 {
	trimmed := jsTrim(value)
	switch {
	case trimmed == "":
		return 0
	case trimmed == "Infinity" || trimmed == "+Infinity":
		return math.Inf(1)
	case trimmed == "-Infinity":
		return math.Inf(-1)
	case jsHexNumber.MatchString(trimmed), jsOctalNumber.MatchString(trimmed), jsBinaryNumber.MatchString(trimmed):
		base := map[byte]int{'x': 16, 'X': 16, 'o': 8, 'O': 8, 'b': 2, 'B': 2}[trimmed[1]]
		number := 0.0
		for _, digit := range trimmed[2:] {
			parsed, _ := strconv.ParseInt(string(digit), base, 64)
			number = number*float64(base) + float64(parsed)
		}
		return number
	case jsDecimalNumber.MatchString(trimmed):
		number, err := strconv.ParseFloat(trimmed, 64)
		if err != nil {
			var numErr *strconv.NumError
			if errors.As(err, &numErr) && errors.Is(numErr.Err, strconv.ErrRange) {
				return number
			}
			return math.NaN()
		}
		return number
	}
	return math.NaN()
}

const jsMaxSafeInteger = 1<<53 - 1

// jsSafeInteger is Number.isSafeInteger.
func jsSafeInteger(value float64) bool {
	return !math.IsNaN(value) && !math.IsInf(value, 0) && value == math.Trunc(value) && math.Abs(value) <= jsMaxSafeInteger
}

func jsWhitespace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', '\uFEFF', '\u2028', '\u2029':
		return true
	}
	return unicode.Is(unicode.Zs, r)
}

// jsTrim is String.prototype.trim.
func jsTrim(value string) string {
	return strings.TrimFunc(value, jsWhitespace)
}

// webTimestamp is Number(messageTimestamp): an absent timestamp is 0. ok is Number.isSafeInteger.
func webTimestamp(row *waWeb.WebMessageInfo) (int64, bool) {
	value := row.GetMessageTimestamp()
	if value > jsMaxSafeInteger {
		return 0, false
	}
	return int64(value), true
}

// ---- Baileys JID helpers ------------------------------------------------------------------

type baileysJID struct {
	user   string
	server string
	device int
	agent  string
}

// baileysJIDDecode is Baileys jidDecode.
func baileysJIDDecode(jid string) (baileysJID, bool) {
	separator := strings.Index(jid, "@")
	if separator < 0 {
		return baileysJID{}, false
	}
	decoded := baileysJID{server: jid[separator+1:]}
	userCombined := jid[:separator]
	parts := strings.Split(userCombined, ":")
	userAgent := parts[0]
	if len(parts) > 1 && parts[1] != "" {
		decoded.device = int(jsNumber(parts[1]))
	}
	userParts := strings.Split(userAgent, "_")
	decoded.user = userParts[0]
	if len(userParts) > 1 {
		decoded.agent = userParts[1]
	}
	return decoded, true
}

// baileysNormalizedUser is Baileys jidNormalizedUser: user@server without agent or device, c.us as s.whatsapp.net.
func baileysNormalizedUser(jid string) string {
	decoded, ok := baileysJIDDecode(jid)
	if !ok {
		return ""
	}
	server := decoded.server
	if server == "c.us" {
		server = types.DefaultUserServer
	}
	return decoded.user + "@" + server
}

// baileysDirectUser is a member that can receive history: a plain PN or LID user that is not a bot.
func baileysDirectUser(jid string) (string, bool) {
	user := baileysNormalizedUser(jid)
	if !groupHistoryDirectUser.MatchString(user) {
		return "", false
	}
	asContact := strings.Replace(user, "@s.whatsapp.net", "@c.us", 1)
	if groupHistoryBotUser.MatchString(strings.Split(asContact, "@")[0]) && strings.HasSuffix(asContact, "@c.us") {
		return "", false
	}
	return user, true
}

// ---- Binary node helpers -------------------------------------------------------------------

// nodeAttrString reads an attribute the way the runtime's former library decoded it: JIDs as user[:device]@server.
func nodeAttrString(node *waBinary.Node, key string) (string, bool) {
	if node == nil || node.Attrs == nil {
		return "", false
	}
	value, ok := node.Attrs[key]
	if !ok || value == nil {
		return "", false
	}
	switch typed := value.(type) {
	case string:
		return typed, true
	case types.JID:
		return baileysJIDString(typed), true
	case []byte:
		return string(typed), true
	default:
		return fmt.Sprint(typed), true
	}
}

// baileysJIDString writes a JID as Baileys jidEncode does (device 0 left out).
func baileysJIDString(jid types.JID) string {
	var builder strings.Builder
	builder.WriteString(jid.User)
	if jid.Device > 0 {
		builder.WriteString(":")
		builder.WriteString(strconv.Itoa(int(jid.Device)))
	}
	builder.WriteString("@")
	builder.WriteString(jid.Server)
	return builder.String()
}

func nodeChild(node *waBinary.Node, tag string) (*waBinary.Node, bool) {
	if node == nil {
		return nil, false
	}
	children, ok := node.Content.([]waBinary.Node)
	if !ok {
		return nil, false
	}
	for index := range children {
		if children[index].Tag == tag {
			return &children[index], true
		}
	}
	return nil, false
}

func nodeChildren(node *waBinary.Node, tag string) []*waBinary.Node {
	if node == nil {
		return nil
	}
	children, ok := node.Content.([]waBinary.Node)
	if !ok {
		return nil
	}
	matched := []*waBinary.Node{}
	for index := range children {
		if children[index].Tag == tag {
			matched = append(matched, &children[index])
		}
	}
	return matched
}

// nodeChildString is Baileys getBinaryNodeChildString.
func nodeChildString(node *waBinary.Node, tag string) (string, bool) {
	child, ok := nodeChild(node, tag)
	if !ok {
		return "", false
	}
	switch content := child.Content.(type) {
	case []byte:
		return string(content), true
	case string:
		return content, true
	}
	return "", false
}

// ---- Policy ------------------------------------------------------------------------------

// groupHistoryProperties reads an abt props response.
func groupHistoryProperties(result *waBinary.Node) (map[string]string, error) {
	props, hasProps := nodeChild(result, "props")
	resultType, _ := nodeAttrString(result, "type")
	deltaUpdate, _ := nodeAttrString(props, "delta_update")
	if result == nil || result.Tag != "iq" || resultType != "result" || !hasProps || deltaUpdate == "true" {
		return nil, errGroupHistoryPolicyIncomplete
	}
	values := map[string]string{}
	for _, prop := range nodeChildren(props, "prop") {
		name, hasName := nodeAttrString(prop, "name")
		key, hasKey := nodeAttrString(prop, "config_code")
		if !hasKey {
			key = ""
			if hasName && name != "" {
				key = name
				if code, ok := groupHistoryPropertyCodes[name]; ok {
					key = code
				}
			}
		}
		value, hasValue := nodeAttrString(prop, "config_value")
		if !hasValue {
			value, hasValue = nodeAttrString(prop, "value")
		}
		if key == "" || !hasValue {
			continue
		}
		if existing, ok := values[key]; ok && existing != value {
			return nil, errGroupHistoryPolicyConflict
		}
		values[key] = value
	}
	return values, nil
}

func groupHistoryEnabled(values map[string]string, key string) bool {
	value, ok := values[key]
	return ok && (value == "true" || value == "1")
}

func groupHistoryLimit(values map[string]string, key string, defaultValue int64) int64 {
	value, ok := values[key]
	if !ok {
		return defaultValue
	}
	number := jsNumber(value)
	if groupHistoryDigits.MatchString(value) && jsSafeInteger(number) {
		return int64(number)
	}
	return 0
}

type groupHistoryPolicy struct {
	MaxMessages     int64
	WindowSeconds   int64
	NewMemberWindow int64
}

// readGroupHistoryPolicy reads WhatsApp's rollout flags and limits for sending history to added
// (or, without adding, newly joined) members. Nil means the feature is off here.
func readGroupHistoryPolicy(ctx context.Context, iq groupHistoryIQ, group types.JID, adding bool) (*groupHistoryPolicy, error) {
	accountResult, err := iq.historyProperties(ctx, waBinary.Attrs{"protocol": "1"})
	if err != nil {
		return nil, err
	}
	account, err := groupHistoryProperties(accountResult)
	if err != nil {
		return nil, err
	}
	accountFlag, groupFlag := groupHistoryAddAccount, groupHistoryAddGroup
	if !adding {
		accountFlag, groupFlag = groupHistoryPostJoinAccount, groupHistoryPostJoinGroup
	}
	if !groupHistoryEnabled(account, accountFlag) {
		groupResult, err := iq.historyProperties(ctx, waBinary.Attrs{"group": group})
		if err != nil {
			return nil, err
		}
		groupProps, err := groupHistoryProperties(groupResult)
		if err != nil {
			return nil, err
		}
		if !groupHistoryEnabled(groupProps, groupFlag) {
			return nil, nil
		}
	}
	maxMessages := min(100, groupHistoryLimit(account, groupHistoryMessageLimit, 100))
	windowSeconds := min(14*groupHistoryDay, groupHistoryLimit(account, groupHistoryWindow, 30*groupHistoryDay))
	newMemberWindow := groupHistoryLimit(account, groupHistoryNewMemberWindow, 30*groupHistoryDay)
	if maxMessages == 0 || windowSeconds == 0 || newMemberWindow == 0 {
		return nil, nil
	}
	return &groupHistoryPolicy{MaxMessages: maxMessages, WindowSeconds: windowSeconds, NewMemberWindow: newMemberWindow}, nil
}

type groupHistoryRecord struct {
	metadata     *waBinary.Node
	participants []*waBinary.Node
	own          map[string]bool
}

func participantIDs(node *waBinary.Node) []string {
	ids := []string{}
	for _, key := range []string{"jid", "phone_number", "lid"} {
		if value, ok := nodeAttrString(node, key); ok && value != "" {
			ids = append(ids, value)
		}
	}
	return ids
}

// readGroupHistoryRecord reads the group's own server record and this account's participant row,
// when the group can carry shared history. Nil means it cannot.
func readGroupHistoryRecord(ctx context.Context, iq groupHistoryIQ, group types.JID, own groupHistoryOwn) (*groupHistoryRecord, error) {
	result, err := iq.groupRecord(ctx, group)
	if err != nil {
		return nil, err
	}
	metadata, ok := nodeChild(result, "group")
	resultType, _ := nodeAttrString(result, "type")
	if result == nil || result.Tag != "iq" || resultType != "result" || !ok {
		return nil, nil
	}
	groupString := group.String()
	id, hasID := nodeAttrString(metadata, "id")
	if !hasID || (id != groupString && id != strings.Split(groupString, "@")[0]) {
		return nil, nil
	}
	for _, tag := range []string{"parent", "capi", "support", "terminated"} {
		if _, found := nodeChild(metadata, tag); found {
			return nil, nil
		}
	}
	ownAliases := own.aliases()
	participants := nodeChildren(metadata, "participant")
	var sender *waBinary.Node
	for _, participant := range participants {
		for _, id := range participantIDs(participant) {
			if ownAliases[baileysNormalizedUser(id)] {
				sender = participant
				break
			}
		}
		if sender != nil {
			break
		}
	}
	if sender == nil {
		return nil, nil
	}
	// Members other than admins share history only where the group lets every member share it.
	senderType, _ := nodeAttrString(sender, "type")
	if senderType != "admin" && senderType != "superadmin" {
		_, defaultSubGroup := nodeChild(metadata, "default_sub_group")
		mode, _ := nodeChildString(metadata, "member_share_group_history_mode")
		if defaultSubGroup || mode != "all_member_share" {
			return nil, nil
		}
	}
	return &groupHistoryRecord{metadata: metadata, participants: participants, own: ownAliases}, nil
}

// canSendAddedGroupHistory is whether this account may send recent history to members it adds:
// WhatsApp has rolled the feature out to the account or the group, and the account is an admin or
// the group lets every member share history.
func canSendAddedGroupHistory(ctx context.Context, iq groupHistoryIQ, group string, own groupHistoryOwn) (bool, error) {
	if !groupHistoryGroupJIDPattern.MatchString(group) {
		return false, nil
	}
	jid, err := types.ParseJID(group)
	if err != nil {
		return false, nil
	}
	policy, err := readGroupHistoryPolicy(ctx, iq, jid, true)
	if err != nil || policy == nil {
		return false, err
	}
	record, err := readGroupHistoryRecord(ctx, iq, jid, own)
	return record != nil, err
}

// readGroupHistoryAudience reads the group's own server record, including join times and previous
// shares, and decides who of the requested members receives history.
func readGroupHistoryAudience(
	ctx context.Context, iq groupHistoryIQ, group string, requested []string, now int64,
	messages []*waWeb.WebMessageInfo, addStartedAt *int64, own groupHistoryOwn,
) (*groupHistoryAudience, groupHistoryAudienceState, error) {
	if !groupHistoryGroupJIDPattern.MatchString(group) || len(requested) == 0 {
		return nil, groupHistoryAudienceNone, nil
	}
	jid, err := types.ParseJID(group)
	if err != nil {
		return nil, groupHistoryAudienceNone, nil
	}
	policy, err := readGroupHistoryPolicy(ctx, iq, jid, addStartedAt != nil)
	if err != nil {
		return nil, groupHistoryAudienceNone, err
	}
	if policy == nil {
		return nil, groupHistoryAudienceDisabled, nil
	}
	record, err := readGroupHistoryRecord(ctx, iq, jid, own)
	if err != nil || record == nil {
		return nil, groupHistoryAudienceNone, err
	}
	audience, ok := groupHistoryAudienceFromRecord(record, group, requested, now, messages, addStartedAt, policy)
	if !ok {
		return nil, groupHistoryAudienceNone, nil
	}
	return audience, groupHistoryAudienceReady, nil
}

func groupHistoryAudienceFromRecord(
	record *groupHistoryRecord, group string, requested []string, now int64,
	messages []*waWeb.WebMessageInfo, addStartedAt *int64, policy *groupHistoryPolicy,
) (*groupHistoryAudience, bool) {
	aliases := map[string]string{}
	members := map[string]*waBinary.Node{}
	for _, node := range record.participants {
		ids := participantIDs(node)
		ownRow := false
		for _, id := range ids {
			if record.own[baileysNormalizedUser(id)] {
				ownRow = true
				break
			}
		}
		if ownRow {
			continue
		}
		direct := len(ids) > 0
		for _, id := range ids {
			if _, ok := baileysDirectUser(id); !ok {
				direct = false
				break
			}
		}
		if !direct {
			continue
		}
		jidAttr, _ := nodeAttrString(node, "jid")
		primary, _ := baileysDirectUser(jidAttr)
		if _, exists := members[primary]; exists {
			return nil, false
		}
		members[primary] = node
		for _, id := range ids {
			alias := baileysNormalizedUser(id)
			if existing, ok := aliases[alias]; ok && existing != primary {
				return nil, false
			}
			aliases[alias] = primary
		}
	}
	receivers := map[string]bool{}
	joinTime := now
	for _, id := range requested {
		primary := aliases[baileysNormalizedUser(id)]
		if primary == "" {
			return nil, false
		}
		row := members[primary]
		if row == nil {
			return nil, false
		}
		membership := observedGroupMembership(messages, group, aliases, primary)
		var joined float64
		if joinAttr, ok := nodeAttrString(row, "join_time"); ok {
			joined = jsNumber(joinAttr)
		} else if membership.joined != 0 {
			joined = float64(membership.joined)
		} else if addStartedAt != nil {
			joined = float64(*addStartedAt)
		}
		if joined == 0 || !jsSafeInteger(joined) || joined > float64(now) || float64(now)-joined > float64(policy.NewMemberWindow) ||
			(addStartedAt != nil && joined < float64(*addStartedAt)) ||
			float64(membership.removed) >= joined || float64(membership.shared) >= joined {
			return nil, false
		}
		if sent, ok := nodeAttrString(row, "group_history_sent"); ok && sent != "false" && sent != "0" {
			return nil, false
		}
		if addressable, ok := nodeAttrString(row, "addressable"); ok && addressable != "true" && addressable != "1" {
			return nil, false
		}
		receivers[primary] = true
		joinTime = min(joinTime, int64(joined))
	}
	sorted := make([]string, 0, len(receivers))
	for receiver := range receivers {
		sorted = append(sorted, receiver)
	}
	sort.Strings(sorted)
	disappearing := false
	if ephemeral, ok := nodeChild(record.metadata, "ephemeral"); ok {
		if expiration, ok := nodeAttrString(ephemeral, "expiration"); ok && expiration != "0" {
			disappearing = true
		}
	}
	addressingMode, ok := nodeAttrString(record.metadata, "addressing_mode")
	if !ok {
		addressingMode = "pn"
		for _, participant := range record.participants {
			if jid, ok := nodeAttrString(participant, "jid"); ok && strings.HasSuffix(jid, "@lid") {
				addressingMode = "lid"
				break
			}
		}
	}
	return &groupHistoryAudience{
		Receivers: sorted, Aliases: aliases, JoinTime: joinTime, AddressingMode: addressingMode,
		MaxMessages: policy.MaxMessages, WindowSeconds: policy.WindowSeconds, Disappearing: disappearing,
	}, true
}

type groupMembership struct {
	joined  int64
	removed int64
	shared  int64
}

// observedGroupMembership is when a member last joined, left or was removed, and last received
// shared history, as far as the given records show.
func observedGroupMembership(messages []*waWeb.WebMessageInfo, group string, aliases map[string]string, user string) groupMembership {
	state := groupMembership{}
	matches := func(id string) bool {
		primary, ok := aliases[baileysNormalizedUser(id)]
		return ok && primary == user
	}
	for _, message := range messages {
		time, safe := webTimestamp(message)
		if message.GetKey().GetRemoteJID() != group || !safe || time <= 0 {
			continue
		}
		metadata := message.GetMessage().GetMessageHistoryNotice().GetMessageHistoryMetadata()
		if metadata == nil {
			metadata = message.GetMessage().GetMessageHistoryBundle().GetMessageHistoryMetadata()
		}
		for _, receiver := range metadata.GetHistoryReceivers() {
			if matches(receiver) {
				state.shared = max(state.shared, time)
				break
			}
		}
		if message.MessageStubType == nil {
			continue
		}
		stub := message.GetMessageStubType()
		added := stub == waWeb.WebMessageInfo_GROUP_PARTICIPANT_ADD || stub == waWeb.WebMessageInfo_GROUP_PARTICIPANT_INVITE ||
			stub == waWeb.WebMessageInfo_GROUP_PARTICIPANT_ADD_REQUEST_JOIN
		if !added && stub != waWeb.WebMessageInfo_GROUP_PARTICIPANT_LEAVE && stub != waWeb.WebMessageInfo_GROUP_PARTICIPANT_REMOVE {
			continue
		}
		for _, parameter := range message.GetMessageStubParameters() {
			ids := []string{parameter}
			if strings.HasPrefix(parameter, "{") {
				var member map[string]any
				if json.Unmarshal([]byte(parameter), &member) != nil {
					continue
				}
				ids = ids[:0]
				for _, key := range []string{"id", "lid", "phoneNumber"} {
					if value, ok := member[key].(string); ok {
						ids = append(ids, value)
					}
				}
			}
			for _, id := range ids {
				if matches(id) {
					if added {
						state.joined = max(state.joined, time)
					} else {
						state.removed = max(state.removed, time)
					}
					break
				}
			}
		}
	}
	return state
}

// ---- Selection ---------------------------------------------------------------------------

// selectGroupHistoryMessages projects only wire content intended for the group, newest first,
// at most min(count, audience.MaxMessages). It never carries the source record itself.
func selectGroupHistoryMessages(
	messages []*waWeb.WebMessageInfo, group string, audience *groupHistoryAudience, count int64, ownJID string,
) []*waWeb.WebMessageInfo {
	revoked := map[string]bool{}
	for _, message := range messages {
		revoke := message.GetMessage().GetProtocolMessage()
		if message.GetKey().GetRemoteJID() == group && revoke != nil && revoke.Type != nil &&
			revoke.GetType() == waE2E.ProtocolMessage_REVOKE && revoke.GetKey().GetID() != "" {
			revoked[revoke.GetKey().GetID()] = true
		}
	}
	order := []string{}
	selected := map[string]*waWeb.WebMessageInfo{}
	for _, row := range messages {
		id := row.GetKey().GetID()
		timestamp, safe := webTimestamp(row)
		payload := row.GetMessage()
		if id == "" || revoked[id] || row.GetKey().GetRemoteJID() != group || !safe ||
			timestamp >= audience.JoinTime || timestamp < audience.JoinTime-audience.WindowSeconds ||
			payload == nil || row.GetMessageStubType() != 0 || row.GetEphemeralDuration() != 0 || row.EphemeralStartTimestamp != nil ||
			row.GetEphemeralOffToOn() || row.GetEphemeralOutOfSync() || (row.GetKey().GetFromMe() && int32(row.GetStatus()) < 2) {
			continue
		}
		content := groupHistoryContent(payload)
		if content == nil {
			continue
		}
		var participant string
		switch {
		case row.GetKey() != nil && row.GetKey().Participant != nil:
			participant = row.GetKey().GetParticipant()
		case row.Participant != nil:
			participant = row.GetParticipant()
		case row.GetKey().GetFromMe():
			participant = ownJID
		}
		if participant == "" {
			continue
		}
		if _, exists := selected[id]; !exists {
			order = append(order, id)
		}
		selected[id] = &waWeb.WebMessageInfo{
			Key: &waCommon.MessageKey{
				RemoteJID:   proto.String(group),
				FromMe:      proto.Bool(row.GetKey().GetFromMe()),
				ID:          proto.String(id),
				Participant: proto.String(participant),
			},
			Participant:      proto.String(participant),
			MessageTimestamp: proto.Uint64(uint64(timestamp)),
			Status:           waWeb.WebMessageInfo_SERVER_ACK.Enum(),
			Message:          content,
		}
	}
	result := make([]*waWeb.WebMessageInfo, 0, len(order))
	for _, id := range order {
		result = append(result, selected[id])
	}
	sort.SliceStable(result, func(i, j int) bool {
		return result[i].GetMessageTimestamp() > result[j].GetMessageTimestamp()
	})
	limit := min(count, audience.MaxMessages)
	if limit < 0 {
		limit = 0
	}
	if int64(len(result)) > limit {
		result = result[:limit]
	}
	return result
}

// Top-level Message fields (numbers as in WhatsApp's protocol, the same in Baileys and whatsmeow).
const (
	messageFieldConversation         protoreflect.FieldNumber = 1
	messageFieldSenderKeyDistributed protoreflect.FieldNumber = 2
	messageFieldContextInfo          protoreflect.FieldNumber = 35
	contentFieldContextInfo          protoreflect.FieldNumber = 17
)

// groupHistoryContentKind is one Message field the bundle may carry, with the fields of it that
// belong to a group-visible message (Baileys groupHistoryContent's whitelists, by field number).
type groupHistoryContentKind struct {
	name     string
	media    bool
	viewOnce protoreflect.FieldNumber // 0: the message type has no viewOnce field in Baileys' protocol
	allowed  []protoreflect.FieldNumber
	// Media records require these: directPath, mediaKey, fileSha256, fileEncSha256.
	required [4]protoreflect.FieldNumber
	live     protoreflect.FieldNumber // locationMessage.isLive
}

// The allowed field numbers follow Baileys' names (mediaKeys, contact and location lists) through
// Baileys' WAProto; testdata/group_history/content_fields.json is generated from it.
var groupHistoryContentKinds = map[protoreflect.FieldNumber]groupHistoryContentKind{
	3: {name: "imageMessage", media: true, viewOnce: 25, required: [4]protoreflect.FieldNumber{11, 8, 4, 9},
		allowed: []protoreflect.FieldNumber{11, 8, 12, 4, 9, 5, 2, 3, 7, 6, 16}},
	9: {name: "videoMessage", media: true, viewOnce: 20, required: [4]protoreflect.FieldNumber{13, 6, 3, 11},
		allowed: []protoreflect.FieldNumber{13, 6, 14, 3, 11, 4, 2, 7, 10, 9, 5, 8, 16}},
	66: {name: "ptvMessage", media: true, viewOnce: 20, required: [4]protoreflect.FieldNumber{13, 6, 3, 11},
		allowed: []protoreflect.FieldNumber{13, 6, 14, 3, 11, 4, 2, 7, 10, 9, 5, 8, 16}},
	8: {name: "audioMessage", media: true, viewOnce: 21, required: [4]protoreflect.FieldNumber{9, 7, 3, 8},
		allowed: []protoreflect.FieldNumber{9, 7, 10, 3, 8, 4, 2, 5, 6, 19}},
	7: {name: "documentMessage", media: true, required: [4]protoreflect.FieldNumber{10, 7, 4, 9},
		allowed: []protoreflect.FieldNumber{10, 7, 11, 4, 9, 5, 2, 20, 8, 3, 6, 16}},
	26: {name: "stickerMessage", media: true, required: [4]protoreflect.FieldNumber{8, 4, 2, 3},
		allowed: []protoreflect.FieldNumber{8, 4, 10, 2, 3, 9, 5, 7, 6, 13}},
	4: {name: "contactMessage", allowed: []protoreflect.FieldNumber{1, 16}},
	5: {name: "locationMessage", live: 6, allowed: []protoreflect.FieldNumber{1, 2, 3, 4, 5, 16}},
	6: {name: "extendedTextMessage", viewOnce: 30},
}

// groupHistoryContent whitelists the content of one ordinary group message. A quoted or forwarded
// record may contain embedded content from outside the join window, even when the new message is ordinary.
func groupHistoryContent(payload *waE2E.Message) *waE2E.Message {
	if payload == nil {
		return nil
	}
	reflected := payload.ProtoReflect()
	// Baileys merges the separately decrypted sender-key distribution and group content into one
	// Message. Only the ordinary group content belongs in shared history.
	var field protoreflect.FieldDescriptor
	fields := 0
	reflected.Range(func(descriptor protoreflect.FieldDescriptor, _ protoreflect.Value) bool {
		if descriptor.Number() == messageFieldContextInfo || descriptor.Number() == messageFieldSenderKeyDistributed {
			return true
		}
		fields++
		field = descriptor
		return true
	})
	if fields != 1 || payload.GetMessageContextInfo().GetMessageAddOnDurationInSecs() != 0 {
		return nil
	}
	if field.Number() == messageFieldConversation {
		if payload.GetConversation() == "" {
			return nil
		}
		return &waE2E.Message{Conversation: proto.String(payload.GetConversation())}
	}
	kind, known := groupHistoryContentKinds[field.Number()]
	if field.Kind() != protoreflect.MessageKind || field.IsList() || field.IsMap() {
		return nil
	}
	source := reflected.Get(field).Message()
	if !known {
		return nil
	}
	if kind.viewOnce != 0 && fieldBool(source, kind.viewOnce) {
		return nil
	}
	if contextField := source.Descriptor().Fields().ByNumber(contentFieldContextInfo); contextField != nil && source.Has(contextField) {
		if context, ok := source.Get(contextField).Message().Interface().(*waE2E.ContextInfo); ok &&
			(context.GetExpiration() != 0 || context.EphemeralSettingTimestamp != nil || context.DisappearingMode != nil) {
			return nil
		}
	}
	if kind.name == "extendedTextMessage" {
		text := payload.GetExtendedTextMessage().GetText()
		if text == "" {
			return nil
		}
		return &waE2E.Message{Conversation: proto.String(text)}
	}
	if kind.media {
		path := source.Descriptor().Fields().ByNumber(kind.required[0])
		if path == nil || !source.Has(path) || source.Get(path).String() == "" {
			return nil
		}
		for _, number := range kind.required[1:] {
			descriptor := source.Descriptor().Fields().ByNumber(number)
			if descriptor == nil || !source.Has(descriptor) {
				return nil
			}
		}
	}
	if kind.live != 0 && fieldBool(source, kind.live) {
		return nil
	}
	content := &waE2E.Message{}
	published := content.ProtoReflect().Mutable(field).Message()
	copied := 0
	for _, number := range kind.allowed {
		descriptor := source.Descriptor().Fields().ByNumber(number)
		if descriptor == nil || !source.Has(descriptor) {
			continue
		}
		published.Set(descriptor, source.Get(descriptor))
		copied++
	}
	if copied == 0 {
		return nil
	}
	return content
}

func fieldBool(message protoreflect.Message, number protoreflect.FieldNumber) bool {
	descriptor := message.Descriptor().Fields().ByNumber(number)
	return descriptor != nil && descriptor.Kind() == protoreflect.BoolKind && message.Has(descriptor) && message.Get(descriptor).Bool()
}

// ---- Archived records ----------------------------------------------------------------------

// groupHistoryArchivedRow is a group message the chat archive kept: plain text, or one retained
// media file with its caption. The archive has already left out deleted, edited, hidden and expired messages.
type groupHistoryArchivedRow struct {
	// Serialized WhatsApp message ID: fromMe_chat_stanza_participant.
	ID        string  `json:"id"`
	FromMe    bool    `json:"fromMe"`
	Timestamp float64 `json:"timestamp"`
	AuthorWid *string `json:"authorWid,omitempty"`
	// The message text, or the media caption.
	Text  string                     `json:"text"`
	Media *groupHistoryArchivedMedia `json:"media,omitempty"`
}

type groupHistoryArchivedMedia struct {
	Kind     string  `json:"kind"`
	MimeType string  `json:"mimeType"`
	Filename *string `json:"filename,omitempty"`
}

// seconds is Math.floor(timestamp.getTime() / 1000) of the archived Date.
func (row groupHistoryArchivedRow) seconds() float64 {
	return math.Floor(row.Timestamp)
}

// groupHistoryStanzaID is the stanza ID of a serialized group message ID (fromMe_chat_stanza_participant).
func groupHistoryStanzaID(serialized string, group string) (string, bool) {
	prefix := groupHistoryStanzaPrefix.FindString(serialized)
	if prefix == "" || !strings.HasPrefix(serialized, prefix+group+"_") {
		return "", false
	}
	id := strings.Split(serialized[len(prefix)+len(group)+1:], "_")[0]
	if id == "" || !groupHistoryStanzaIDPattern.MatchString(id) {
		return "", false
	}
	return id, true
}

// groupHistoryArchivedKey is the key of an archived record, with its participant in the group's
// own addressing when the member is still there.
func groupHistoryArchivedKey(row groupHistoryArchivedRow, group string, ownGroupJID string, aliases map[string]string) (*waCommon.MessageKey, int64, bool) {
	id, ok := groupHistoryStanzaID(row.ID, group)
	timestamp := row.seconds()
	if !ok || strings.HasPrefix(row.ID, "true_") != row.FromMe || !jsSafeInteger(timestamp) || timestamp <= 0 {
		return nil, 0, false
	}
	participant := ""
	if row.FromMe {
		participant = ownGroupJID
	}
	if participant == "" {
		// The serialized ID names the sender as WhatsApp addressed it; the author field can carry a device suffix.
		rest := row.ID[strings.Index(row.ID, "_")+1+len(group)+1:]
		parts := strings.Split(rest, "_")
		candidates := []*string{nil, row.AuthorWid}
		if len(parts) > 1 {
			candidates[0] = &parts[1]
		}
		for _, candidate := range candidates {
			if candidate == nil || *candidate == "" {
				continue
			}
			user := baileysNormalizedUser(contactUserAsPN(*candidate))
			if groupHistoryDirectUser.MatchString(user) {
				participant = user
				if primary := aliases[user]; primary != "" {
					participant = primary
				}
				break
			}
		}
	}
	if participant == "" {
		return nil, 0, false
	}
	return &waCommon.MessageKey{
		RemoteJID:   proto.String(group),
		FromMe:      proto.Bool(row.FromMe),
		ID:          proto.String(id),
		Participant: proto.String(participant),
	}, int64(timestamp), true
}

// contactUserAsPN is value.replace(/@c\.us$/, '@s.whatsapp.net').
func contactUserAsPN(value string) string {
	if strings.HasSuffix(value, "@c.us") {
		return strings.TrimSuffix(value, "@c.us") + "@s.whatsapp.net"
	}
	return value
}

// groupHistoryArchivedTextMessages are archived plain text rows as group records. Media records
// need their file uploaded first.
func groupHistoryArchivedTextMessages(group string, rows []groupHistoryArchivedRow, ownGroupJID string, aliases map[string]string) []*waWeb.WebMessageInfo {
	messages := []*waWeb.WebMessageInfo{}
	for _, row := range rows {
		if row.Media != nil || jsTrim(row.Text) == "" {
			continue
		}
		key, timestamp, ok := groupHistoryArchivedKey(row, group, ownGroupJID, aliases)
		if !ok {
			continue
		}
		messages = append(messages, &waWeb.WebMessageInfo{
			Key:              key,
			Participant:      proto.String(key.GetParticipant()),
			MessageTimestamp: proto.Uint64(uint64(timestamp)),
			Status:           waWeb.WebMessageInfo_SERVER_ACK.Enum(),
			Message:          &waE2E.Message{Conversation: proto.String(row.Text)},
		})
	}
	return messages
}

// groupHistoryArchivedMediaToUpload is the archived media that belongs among the newest limit
// records, next to those already selected. A record another source already holds is never
// replaced by its archived copy.
func groupHistoryArchivedMediaToUpload(
	selected []*waWeb.WebMessageInfo, held map[string]bool, pending []groupHistoryArchivedRow, group string, limit int64,
) []groupHistoryArchivedRow {
	type ranked struct {
		timestamp float64
		row       *groupHistoryArchivedRow
	}
	entries := make([]ranked, 0, len(selected)+len(pending))
	for _, row := range selected {
		entries = append(entries, ranked{timestamp: float64(row.GetMessageTimestamp())})
	}
	for index := range pending {
		row := &pending[index]
		if row.Media == nil {
			continue
		}
		if id, ok := groupHistoryStanzaID(row.ID, group); ok && !held[id] {
			entries = append(entries, ranked{timestamp: row.seconds(), row: row})
		}
	}
	sort.SliceStable(entries, func(i, j int) bool { return entries[i].timestamp > entries[j].timestamp })
	if limit < 0 {
		limit = 0
	}
	if int64(len(entries)) > limit {
		entries = entries[:limit]
	}
	rows := []groupHistoryArchivedRow{}
	for _, entry := range entries {
		if entry.row != nil {
			rows = append(rows, *entry.row)
		}
	}
	return rows
}

// groupHistoryArchiveCoverage is how much of the chat archive a share carried.
type groupHistoryArchiveCoverage struct {
	// Archived messages a bundle can carry that this one does not.
	LeftOut int `json:"leftOut"`
	// The most records this bundle could hold.
	Capacity int64 `json:"capacity"`
}

// computeGroupHistoryArchiveCoverage counts what the archive offered that the share did not carry.
// A live copy the selection skipped was left out on purpose. A full bundle drops its oldest
// records, so then every gap counts.
func computeGroupHistoryArchiveCoverage(
	selected []*waWeb.WebMessageInfo, held map[string]bool, archived []groupHistoryArchivedRow, group string, limit int64,
) groupHistoryArchiveCoverage {
	carried := map[string]bool{}
	for _, row := range selected {
		carried[row.GetKey().GetID()] = true
	}
	full := int64(len(selected)) >= limit
	leftOut := 0
	for _, row := range archived {
		id, ok := groupHistoryStanzaID(row.ID, group)
		if !ok || (!carried[id] && (full || !held[id])) {
			leftOut++
		}
	}
	return groupHistoryArchiveCoverage{LeftOut: leftOut, Capacity: limit}
}

type groupHistoryArchivedMediaKind struct {
	field   protoreflect.FieldNumber
	caption bool
}

var groupHistoryArchivedMediaKinds = map[string]groupHistoryArchivedMediaKind{
	"image":    {field: 3, caption: true},
	"video":    {field: 9, caption: true},
	"audio":    {field: 8},
	"ptt":      {field: 8},
	"document": {field: 7, caption: true},
	"sticker":  {field: 26},
}

// groupHistoryUploadedMedia is an archived file uploaded again with a new media key.
type groupHistoryUploadedMedia struct {
	ID                string `json:"id"`
	DirectPath        string `json:"directPath"`
	MediaKey          []byte `json:"mediaKey"`
	FileSHA256        []byte `json:"fileSha256"`
	FileEncSHA256     []byte `json:"fileEncSha256"`
	FileLength        uint64 `json:"fileLength"`
	MediaKeyTimestamp int64  `json:"mediaKeyTimestamp"`
}

// groupHistoryArchivedMediaRecord is an uploaded archive file as the original group record (same
// message ID, sender and time). The archive keeps the file, not WhatsApp's original media reference.
func groupHistoryArchivedMediaRecord(
	group string, row groupHistoryArchivedRow, upload groupHistoryUploadedMedia, ownGroupJID string, aliases map[string]string,
) (*waWeb.WebMessageInfo, bool) {
	if row.Media == nil || upload.DirectPath == "" {
		return nil, false
	}
	kind, ok := groupHistoryArchivedMediaKinds[row.Media.Kind]
	if !ok {
		return nil, false
	}
	key, timestamp, ok := groupHistoryArchivedKey(row, group, ownGroupJID, aliases)
	if !ok {
		return nil, false
	}
	caption := ""
	if kind.caption {
		caption = jsTrim(row.Text)
	}
	message := &waE2E.Message{}
	switch kind.field {
	case 3:
		message.ImageMessage = &waE2E.ImageMessage{
			DirectPath: proto.String(upload.DirectPath), MediaKey: upload.MediaKey, MediaKeyTimestamp: proto.Int64(upload.MediaKeyTimestamp),
			FileSHA256: upload.FileSHA256, FileEncSHA256: upload.FileEncSHA256, FileLength: proto.Uint64(upload.FileLength),
			Mimetype: proto.String(row.Media.MimeType),
		}
		if caption != "" {
			message.ImageMessage.Caption = proto.String(caption)
		}
	case 9:
		message.VideoMessage = &waE2E.VideoMessage{
			DirectPath: proto.String(upload.DirectPath), MediaKey: upload.MediaKey, MediaKeyTimestamp: proto.Int64(upload.MediaKeyTimestamp),
			FileSHA256: upload.FileSHA256, FileEncSHA256: upload.FileEncSHA256, FileLength: proto.Uint64(upload.FileLength),
			Mimetype: proto.String(row.Media.MimeType),
		}
		if caption != "" {
			message.VideoMessage.Caption = proto.String(caption)
		}
	case 8:
		message.AudioMessage = &waE2E.AudioMessage{
			DirectPath: proto.String(upload.DirectPath), MediaKey: upload.MediaKey, MediaKeyTimestamp: proto.Int64(upload.MediaKeyTimestamp),
			FileSHA256: upload.FileSHA256, FileEncSHA256: upload.FileEncSHA256, FileLength: proto.Uint64(upload.FileLength),
			Mimetype: proto.String(row.Media.MimeType),
		}
		if row.Media.Kind == "ptt" {
			message.AudioMessage.PTT = proto.Bool(true)
		}
	case 7:
		message.DocumentMessage = &waE2E.DocumentMessage{
			DirectPath: proto.String(upload.DirectPath), MediaKey: upload.MediaKey, MediaKeyTimestamp: proto.Int64(upload.MediaKeyTimestamp),
			FileSHA256: upload.FileSHA256, FileEncSHA256: upload.FileEncSHA256, FileLength: proto.Uint64(upload.FileLength),
			Mimetype: proto.String(row.Media.MimeType),
		}
		if caption != "" {
			message.DocumentMessage.Caption = proto.String(caption)
		}
		if row.Media.Filename != nil && *row.Media.Filename != "" {
			message.DocumentMessage.FileName = proto.String(*row.Media.Filename)
		}
	case 26:
		message.StickerMessage = &waE2E.StickerMessage{
			DirectPath: proto.String(upload.DirectPath), MediaKey: upload.MediaKey, MediaKeyTimestamp: proto.Int64(upload.MediaKeyTimestamp),
			FileSHA256: upload.FileSHA256, FileEncSHA256: upload.FileEncSHA256, FileLength: proto.Uint64(upload.FileLength),
			Mimetype: proto.String(row.Media.MimeType),
		}
	}
	return &waWeb.WebMessageInfo{
		Key:              key,
		Participant:      proto.String(key.GetParticipant()),
		MessageTimestamp: proto.Uint64(uint64(timestamp)),
		Status:           waWeb.WebMessageInfo_SERVER_ACK.Enum(),
		Message:          message,
	}, true
}

// ---- Bundle --------------------------------------------------------------------------------

// groupHistoryShareKey is what makes a retry of the same share publish nothing new, including
// after a lost ACK and across the provider switch: the stanza IDs derive from it.
func groupHistoryShareKey(ownPN string, group string, joinTime int64, receivers []string) string {
	return strings.Join([]string{baileysNormalizedUser(ownPN), group, strconv.FormatInt(joinTime, 10), strings.Join(receivers, ",")}, "|")
}

func groupHistoryStanzaIDFor(key string, kind string) string {
	sum := sha256.Sum256([]byte(key + kind))
	return "3EB0" + strings.ToUpper(hex.EncodeToString(sum[:])[:18])
}

// groupHistoryParticipantHash is Baileys generateParticipantHashV2 over device JIDs as Baileys writes them.
func groupHistoryParticipantHash(devices []string) string {
	sorted := append([]string(nil), devices...)
	sort.Strings(sorted)
	sum := sha256.Sum256([]byte(strings.Join(sorted, "")))
	return "2:" + base64.StdEncoding.EncodeToString(sum[:])[:6]
}

// groupHistoryPlaintext is the GroupHistory proto (repeated WebMessageInfo messages = 1).
func groupHistoryPlaintext(history []*waWeb.WebMessageInfo) ([]byte, error) {
	return proto.Marshal(&waGroupHistory.GroupHistory{Messages: history})
}

// groupHistoryCompress is node's zlib.deflate with its defaults.
func groupHistoryCompress(plaintext []byte) ([]byte, error) {
	var buffer bytes.Buffer
	writer := zlib.NewWriter(&buffer)
	if _, err := writer.Write(plaintext); err != nil {
		return nil, err
	}
	if err := writer.Close(); err != nil {
		return nil, err
	}
	return buffer.Bytes(), nil
}

func groupHistoryMetadata(audience *groupHistoryAudience, history []*waWeb.WebMessageInfo) *waE2E.MessageHistoryMetadata {
	return &waE2E.MessageHistoryMetadata{
		HistoryReceivers:               append([]string(nil), audience.Receivers...),
		OldestMessageTimestampInWindow: proto.Int64(audience.JoinTime - audience.WindowSeconds),
		MessageCount:                   proto.Int64(int64(len(history))),
		OldestMessageTimestampInBundle: proto.Int64(int64(history[len(history)-1].GetMessageTimestamp())),
	}
}

type groupHistoryBundleUpload struct {
	DirectPath    string
	MediaKey      []byte
	FileSHA256    []byte
	FileEncSHA256 []byte
}

func groupHistoryBundleMessage(upload groupHistoryBundleUpload, mediaKeyTimestamp int64, metadata *waE2E.MessageHistoryMetadata) *waE2E.Message {
	return &waE2E.Message{MessageHistoryBundle: &waE2E.MessageHistoryBundle{
		Mimetype:               proto.String("application/protobuf"),
		DirectPath:             proto.String(upload.DirectPath),
		FileSHA256:             upload.FileSHA256,
		FileEncSHA256:          upload.FileEncSHA256,
		MediaKey:               upload.MediaKey,
		MediaKeyTimestamp:      proto.Int64(mediaKeyTimestamp),
		MessageHistoryMetadata: metadata,
	}}
}

func groupHistoryNoticeMessage(metadata *waE2E.MessageHistoryMetadata) *waE2E.Message {
	return &waE2E.Message{MessageHistoryNotice: &waE2E.MessageHistoryNotice{MessageHistoryMetadata: metadata}}
}

// groupHistorySelfCopy is what the account's own companion devices receive.
func groupHistorySelfCopy(group string, bundle *waE2E.Message) *waE2E.Message {
	return &waE2E.Message{DeviceSentMessage: &waE2E.DeviceSentMessage{DestinationJID: proto.String(group), Message: bundle}}
}

// groupHistoryEnvelope is WhatsApp's group-direct envelope: one ciphertext per receiving device,
// the device identity when a new session starts, and the empty group encryption marker
// (whatsapp-rust 0.8, send_group_direct_branch).
func groupHistoryEnvelope(id string, group types.JID, addressingMode string, participants []waBinary.Node, identity *waBinary.Node) waBinary.Node {
	content := []waBinary.Node{{Tag: "participants", Content: participants}}
	if identity != nil {
		content = append(content, *identity)
	}
	content = append(content, waBinary.Node{Tag: "enc", Attrs: waBinary.Attrs{"v": "2", "type": "skmsg", "mediatype": "group_history"}})
	return waBinary.Node{
		Tag:     "message",
		Attrs:   waBinary.Attrs{"id": id, "to": group, "type": "media", "addressing_mode": addressingMode},
		Content: content,
	}
}

// groupHistoryAckError is a WhatsApp acknowledgement that did not confirm the share.
type groupHistoryAckError struct{ message string }

func (e groupHistoryAckError) Error() string { return e.message }

// assertGroupHistoryAck checks that WhatsApp acknowledged the stanza as a group message, without
// an error, for the device list the share encrypted for.
func assertGroupHistoryAck(ack *waBinary.Node, group string, id string, stage string, expectedHash string) error {
	class, _ := nodeAttrString(ack, "class")
	ackID, _ := nodeAttrString(ack, "id")
	from, _ := nodeAttrString(ack, "from")
	if ack == nil || ack.Tag != "ack" || class != "message" || ackID != id || from != group {
		return groupHistoryAckError{fmt.Sprintf("WhatsApp did not acknowledge the group-history %s with a matching group message receipt.", stage)}
	}
	errorAttr, _ := nodeAttrString(ack, "error")
	code, _ := nodeAttrString(ack, "code")
	ackType, _ := nodeAttrString(ack, "type")
	if errorAttr != "" || code != "" || ackType == "error" {
		status := ""
		for _, value := range []string{code, errorAttr} {
			if value != "" && groupHistoryAckStatusPattern.MatchString(value) {
				status = " (" + value + ")"
				break
			}
		}
		return groupHistoryAckError{fmt.Sprintf("WhatsApp did not acknowledge the group-history %s: server rejected it%s.", stage, status)}
	}
	if phash, _ := nodeAttrString(ack, "phash"); expectedHash != "" && phash != "" && phash != expectedHash {
		return groupHistoryAckError{fmt.Sprintf("WhatsApp did not acknowledge the group-history %s for the selected device list.", stage)}
	}
	return nil
}
