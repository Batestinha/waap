package daemon

// The native history share as the account runtime drives it, in four steps on one short-lived share
// session: audience (who receives), prepare (which records, and which archived files to upload
// again), the runtime's uploads (/v1/media/upload), and send. The runtime reads its chat archive
// between audience and prepare. The order of reads, the budgets and the skip reasons are those of
// sendBaileysGroupHistory (src/platform/transport/baileysGroupHistorySender.ts).

import (
	"context"
	cryptorand "crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"go.mau.fi/whatsmeow"
	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/proto/waWeb"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

const (
	groupHistoryShareSessionTTL   = 10 * time.Minute
	groupHistoryIQTimeout         = 10 * time.Second
	groupHistoryAckTimeout        = 15 * time.Second
	groupHistoryPhonePageTimeout  = 8 * time.Second
	groupHistoryPhonePageSize     = 50
	groupHistoryPhonePages        = 2
	groupHistoryJournalReread     = 1500 * time.Millisecond
	groupHistoryMembershipPerChat = 1000
	groupHistoryEarlyHistorySyncs = 4
)

// ---- Transport -------------------------------------------------------------------------------

// groupHistoryTransport is what a share needs from the WhatsApp session.
type groupHistoryTransport interface {
	groupHistoryIQ
	own() groupHistoryOwn
	// devices lists the devices of the given users as Baileys getUSyncDevices(jids, false, false) did.
	devices(ctx context.Context, users []types.JID) ([]types.JID, error)
	encrypt(ctx context.Context, devices []types.JID, id string, plaintext, selfCopy []byte, encAttrs waBinary.Attrs) ([]waBinary.Node, bool, error)
	deviceIdentity() waBinary.Node
	uploadBundle(ctx context.Context, compressed []byte) (groupHistoryBundleUpload, error)
	sendEnvelope(ctx context.Context, envelope waBinary.Node) (*waBinary.Node, error)
	sendNotice(ctx context.Context, group types.JID, id string, message *waE2E.Message) error
	requestHistory(ctx context.Context, anchor types.MessageInfo, count int) (string, error)
}

type whatsmeowGroupHistoryTransport struct{ client *whatsmeow.Client }

func (t whatsmeowGroupHistoryTransport) historyProperties(ctx context.Context, attrs waBinary.Attrs) (*waBinary.Node, error) {
	return t.client.DangerousInternals().SendIQ(ctx, whatsmeow.DangerousInfoQuery{
		Namespace: "abt", Type: "get", To: types.ServerJID,
		Content: []waBinary.Node{{Tag: "props", Attrs: attrs}}, Timeout: groupHistoryIQTimeout,
	})
}

func (t whatsmeowGroupHistoryTransport) groupRecord(ctx context.Context, group types.JID) (*waBinary.Node, error) {
	return t.client.DangerousInternals().SendIQ(ctx, whatsmeow.DangerousInfoQuery{
		Namespace: "w:g2", Type: "get", To: group,
		Content: []waBinary.Node{{Tag: "query", Attrs: waBinary.Attrs{"request": "interactive"}}}, Timeout: groupHistoryIQTimeout,
	})
}

func (t whatsmeowGroupHistoryTransport) own() groupHistoryOwn {
	own := groupHistoryOwn{}
	if t.client.Store == nil {
		return own
	}
	if t.client.Store.ID != nil {
		own.ID = *t.client.Store.ID
	}
	own.LID = t.client.Store.LID
	return own
}

func (t whatsmeowGroupHistoryTransport) devices(ctx context.Context, users []types.JID) ([]types.JID, error) {
	list, err := t.client.DangerousInternals().Usync(ctx, users, "query", "message", []waBinary.Node{
		{Tag: "devices", Attrs: waBinary.Attrs{"version": "2"}},
	})
	if err != nil {
		return nil, err
	}
	return groupHistoryDeviceList(list, t.own())
}

func (t whatsmeowGroupHistoryTransport) encrypt(
	ctx context.Context, devices []types.JID, id string, plaintext, selfCopy []byte, encAttrs waBinary.Attrs,
) ([]waBinary.Node, bool, error) {
	// SendMessage holds this lock while it encrypts: a Signal session must not be used by two sends at once.
	unlock := t.client.LockMessageSend()
	defer unlock()
	return t.client.DangerousInternals().EncryptMessageForDevices(ctx, devices, id, plaintext, selfCopy, encAttrs)
}

func (t whatsmeowGroupHistoryTransport) deviceIdentity() waBinary.Node {
	return t.client.DangerousInternals().MakeDeviceIdentityNode()
}

func (t whatsmeowGroupHistoryTransport) uploadBundle(ctx context.Context, compressed []byte) (groupHistoryBundleUpload, error) {
	upload, err := t.client.UploadGroupHistory(ctx, compressed)
	if err != nil {
		return groupHistoryBundleUpload{}, err
	}
	return groupHistoryBundleUpload{DirectPath: upload.DirectPath, MediaKey: upload.MediaKey, FileSHA256: upload.FileSHA256, FileEncSHA256: upload.FileEncSHA256}, nil
}

func (t whatsmeowGroupHistoryTransport) sendEnvelope(ctx context.Context, envelope waBinary.Node) (*waBinary.Node, error) {
	internals := t.client.DangerousInternals()
	id, _ := envelope.Attrs["id"].(string)
	waiter := internals.WaitResponse(id)
	if err := internals.SendNode(ctx, envelope); err != nil {
		internals.CancelResponse(id, waiter)
		return nil, err
	}
	timeout := time.NewTimer(groupHistoryAckTimeout)
	defer timeout.Stop()
	select {
	case response, ok := <-waiter:
		if !ok || response == nil || response.Tag == "xmlstreamend" || response.Tag == "stream:error" {
			return nil, errors.New("the connection closed before WhatsApp acknowledged the group-history bundle")
		}
		return response, nil
	case <-timeout.C:
		internals.CancelResponse(id, waiter)
		return nil, errors.New("timed out waiting for WhatsApp to acknowledge the group-history bundle")
	case <-ctx.Done():
		internals.CancelResponse(id, waiter)
		return nil, ctx.Err()
	}
}

func (t whatsmeowGroupHistoryTransport) sendNotice(ctx context.Context, group types.JID, id string, message *waE2E.Message) error {
	_, err := t.client.SendMessage(ctx, group, message, whatsmeow.SendRequestExtra{ID: types.MessageID(id), Timeout: groupHistoryAckTimeout})
	return err
}

func (t whatsmeowGroupHistoryTransport) requestHistory(ctx context.Context, anchor types.MessageInfo, count int) (string, error) {
	response, err := t.client.SendPeerMessage(ctx, t.client.BuildHistorySyncRequest(&anchor, count))
	return string(response.ID), err
}

// groupHistoryDeviceList reads a usync device list as Baileys did: the account's own sending PN
// device is left out, and a companion device needs a key index.
func groupHistoryDeviceList(list *waBinary.Node, own groupHistoryOwn) ([]types.JID, error) {
	devices := []types.JID{}
	for index := range list.GetChildren() {
		user := &list.GetChildren()[index]
		jidValue, ok := user.Attrs["jid"].(types.JID)
		if !ok {
			continue
		}
		deviceNode, ok := nodeChild(user, "devices")
		if !ok {
			continue
		}
		if errorNode, failed := nodeChild(deviceNode, "error"); failed {
			text, _ := nodeAttrString(errorNode, "text")
			if text == "" {
				text = "Unknown error"
			}
			return nil, errors.New(text)
		}
		deviceList, ok := nodeChild(deviceNode, "device-list")
		if !ok {
			continue
		}
		server := jidValue.Server
		for _, device := range nodeChildren(deviceList, "device") {
			idText, _ := nodeAttrString(device, "id")
			id := jsNumber(idText)
			if !jsSafeInteger(id) || id < 0 || id > 0xffff {
				continue
			}
			keyIndexText, _ := nodeAttrString(device, "key-index")
			keyIndex := jsNumber(keyIndexText)
			if _, has := device.Attrs["key-index"]; !has {
				keyIndex = 0
			}
			if jidValue.User == own.ID.User && uint16(id) == own.ID.Device {
				continue
			}
			if id != 0 && (keyIndex == 0 || keyIndex != keyIndex) {
				continue
			}
			deviceServer := server
			if hosted, _ := nodeAttrString(device, "is_hosted"); hosted == "true" {
				if server == types.HiddenUserServer {
					deviceServer = types.HostedLIDServer
				} else {
					deviceServer = types.HostedServer
				}
			}
			devices = append(devices, types.JID{User: jidValue.User, Server: deviceServer, Device: uint16(id)})
		}
	}
	return devices, nil
}

// ---- State ---------------------------------------------------------------------------------

type groupHistoryMessageSources struct {
	Cached                int `json:"cached"`
	Linked                int `json:"linked"`
	Archived              int `json:"archived"`
	ArchivedMediaUploaded int `json:"archivedMediaUploaded"`
	Phone                 int `json:"phone"`
}

type groupHistorySession struct {
	token        string
	chat         string
	group        types.JID
	requested    []string
	addStartedAt *int64
	own          groupHistoryOwn
	audience     *groupHistoryAudience
	author       string
	created      time.Time
	busy         bool
	prepared     bool

	journal      []*waWeb.WebMessageInfo
	journalCount int
	held         map[string]bool
	sources      []*waWeb.WebMessageInfo

	limit          int64
	short          bool
	archived       []*waWeb.WebMessageInfo
	archivedRows   []groupHistoryArchivedRow
	archiveRead    bool
	toUpload       []groupHistoryArchivedRow
	history        []*waWeb.WebMessageInfo
	messageSources groupHistoryMessageSources
}

type groupHistoryHistorySync struct {
	syncType  waHistorySync.HistorySync_HistorySyncType
	sessionID string
	rows      []*waWeb.WebMessageInfo
}

type groupHistoryState struct {
	mu         sync.Mutex
	sessions   map[string]*groupHistorySession
	byChat     map[string]string
	chatLocks  map[string]*sync.Mutex
	membership map[string][]*waWeb.WebMessageInfo
	waiters    map[chan groupHistoryHistorySync]struct{}

	// Tests replace these.
	transport func() (groupHistoryTransport, error)
	upload    mediaUploader
	now       func() time.Time
	wait      func(context.Context, time.Duration)
}

func (g *groupHistoryState) clock() time.Time {
	if g.now != nil {
		return g.now()
	}
	return time.Now()
}

func (g *groupHistoryState) unix() int64 { return g.clock().Unix() }

func (g *groupHistoryState) pause(ctx context.Context, duration time.Duration) {
	if g.wait != nil {
		g.wait(ctx, duration)
		return
	}
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-timer.C:
	case <-ctx.Done():
	}
}

// chatLock serializes the network steps of shares in one chat.
func (g *groupHistoryState) chatLock(chat string) *sync.Mutex {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.chatLocks == nil {
		g.chatLocks = map[string]*sync.Mutex{}
	}
	lock := g.chatLocks[chat]
	if lock == nil {
		lock = &sync.Mutex{}
		g.chatLocks[chat] = lock
	}
	return lock
}

func (g *groupHistoryState) pruneLocked(now time.Time) {
	for token, session := range g.sessions {
		if !session.busy && now.Sub(session.created) > groupHistoryShareSessionTTL {
			g.endLocked(token)
		}
	}
}

func (g *groupHistoryState) endLocked(token string) {
	session := g.sessions[token]
	if session == nil {
		return
	}
	delete(g.sessions, token)
	if g.byChat[session.chat] == token {
		delete(g.byChat, session.chat)
	}
}

// open starts a share session. A newer share in the same chat replaces the older one.
func (g *groupHistoryState) open(session *groupHistorySession) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.sessions == nil {
		g.sessions, g.byChat = map[string]*groupHistorySession{}, map[string]string{}
	}
	g.pruneLocked(session.created)
	if previous, ok := g.byChat[session.chat]; ok {
		g.endLocked(previous)
	}
	g.sessions[session.token] = session
	g.byChat[session.chat] = session.token
}

var errGroupHistoryUnknownShare = errors.New("this history share is unknown or expired; start again with the audience")

// claim marks a session busy for one step. Send claims it for good.
func (g *groupHistoryState) claim(token string, send bool) (*groupHistorySession, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.pruneLocked(g.clock())
	session := g.sessions[token]
	if session == nil {
		return nil, errGroupHistoryUnknownShare
	}
	if session.busy {
		return nil, errors.New("this history share is already running a step")
	}
	if send != session.prepared {
		if send {
			return nil, errors.New("prepare this history share before sending it")
		}
		return nil, errors.New("this history share is already prepared")
	}
	session.busy = true
	if send {
		g.endLocked(token)
	}
	return session, nil
}

func (g *groupHistoryState) release(session *groupHistorySession, finished bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	session.busy = false
	if finished {
		g.endLocked(session.token)
	}
}

// observeMembership keeps group membership changes as the stub records Baileys kept in its cache.
func (g *groupHistoryState) observeMembership(chat string, rows ...*waWeb.WebMessageInfo) {
	if len(rows) == 0 {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.membership == nil {
		g.membership = map[string][]*waWeb.WebMessageInfo{}
	}
	kept := append(g.membership[chat], rows...)
	if len(kept) > groupHistoryMembershipPerChat {
		kept = append([]*waWeb.WebMessageInfo(nil), kept[len(kept)-groupHistoryMembershipPerChat:]...)
	}
	g.membership[chat] = kept
}

func (g *groupHistoryState) membershipRows(chat string) []*waWeb.WebMessageInfo {
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]*waWeb.WebMessageInfo(nil), g.membership[chat]...)
}

func (g *groupHistoryState) addWaiter() chan groupHistoryHistorySync {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.waiters == nil {
		g.waiters = map[chan groupHistoryHistorySync]struct{}{}
	}
	waiter := make(chan groupHistoryHistorySync, 16)
	g.waiters[waiter] = struct{}{}
	return waiter
}

func (g *groupHistoryState) removeWaiter(waiter chan groupHistoryHistorySync) {
	g.mu.Lock()
	defer g.mu.Unlock()
	delete(g.waiters, waiter)
}

// ---- Observation hooks ---------------------------------------------------------------------

// observeGroupHistoryInfo records joins and departures from a group notification as the
// GROUP_PARTICIPANT_ADD and GROUP_PARTICIPANT_REMOVE stubs the former sender read.
func (s *Server) observeGroupHistoryInfo(event *events.GroupInfo) {
	if event == nil || event.JID.Server != types.GroupServer || event.Timestamp.IsZero() {
		return
	}
	chat := event.JID.String()
	rows := []*waWeb.WebMessageInfo{}
	for _, change := range []struct {
		stub    waWeb.WebMessageInfo_StubType
		members []types.JID
	}{{waWeb.WebMessageInfo_GROUP_PARTICIPANT_ADD, event.Join}, {waWeb.WebMessageInfo_GROUP_PARTICIPANT_REMOVE, event.Leave}} {
		if len(change.members) == 0 {
			continue
		}
		parameters := make([]string, 0, len(change.members))
		for _, member := range change.members {
			parameters = append(parameters, baileysJIDString(member))
		}
		rows = append(rows, &waWeb.WebMessageInfo{
			Key:                   &waCommon.MessageKey{RemoteJID: proto.String(chat), FromMe: proto.Bool(false)},
			MessageTimestamp:      proto.Uint64(uint64(max(event.Timestamp.Unix(), 0))),
			MessageStubType:       change.stub.Enum(),
			MessageStubParameters: parameters,
		})
	}
	s.groupHistory.observeMembership(chat, rows...)
}

// observeGroupHistorySync keeps membership stubs and history-share records from a history sync,
// and hands an on-demand sync to the shares waiting for the paired phone.
func (s *Server) observeGroupHistorySync(event *events.HistorySync) {
	if event == nil || event.Data == nil {
		return
	}
	all := []*waWeb.WebMessageInfo{}
	for _, conversation := range event.Data.GetConversations() {
		chat := conversation.GetID()
		membership := []*waWeb.WebMessageInfo{}
		for _, item := range conversation.GetMessages() {
			message := item.GetMessage()
			if message == nil {
				continue
			}
			all = append(all, message)
			if strings.HasSuffix(chat, "@"+types.GroupServer) && groupHistoryMembershipRecord(message) {
				membership = append(membership, message)
			}
		}
		s.groupHistory.observeMembership(chat, membership...)
	}
	if event.Data.GetSyncType() != waHistorySync.HistorySync_ON_DEMAND {
		return
	}
	delivery := groupHistoryHistorySync{syncType: event.Data.GetSyncType(), sessionID: event.Notification.GetPeerDataRequestSessionID(), rows: all}
	s.groupHistory.mu.Lock()
	defer s.groupHistory.mu.Unlock()
	for waiter := range s.groupHistory.waiters {
		select {
		case waiter <- delivery:
		default:
		}
	}
}

func groupHistoryMembershipRecord(message *waWeb.WebMessageInfo) bool {
	switch message.GetMessageStubType() {
	case waWeb.WebMessageInfo_GROUP_PARTICIPANT_ADD, waWeb.WebMessageInfo_GROUP_PARTICIPANT_INVITE,
		waWeb.WebMessageInfo_GROUP_PARTICIPANT_ADD_REQUEST_JOIN, waWeb.WebMessageInfo_GROUP_PARTICIPANT_LEAVE,
		waWeb.WebMessageInfo_GROUP_PARTICIPANT_REMOVE:
		return true
	}
	return message.GetMessage().GetMessageHistoryNotice() != nil || message.GetMessage().GetMessageHistoryBundle() != nil
}

// ---- Journal -------------------------------------------------------------------------------

// groupHistorySourceRecord is the history sync record a journal entry came from.
type groupHistorySourceRecord = waWeb.WebMessageInfo

// groupHistoryWire is the message as it arrived, before whatsmeow unwrapped ephemeral, view-once or
// edit containers: the former sender's cache kept that form, and the content rules read it.
func groupHistoryWire(event *events.Message) *waE2E.Message {
	if event == nil {
		return nil
	}
	if event.RawMessage != nil {
		return event.RawMessage
	}
	return event.Message
}

// groupHistoryJournal is the session's own message journal for a chat as WebMessageInfo records:
// the history sync record itself when there is one, otherwise the live envelope as Baileys
// decoded it (content as sent, from-me messages acknowledged by the server). held lists stanza IDs
// a journal entry stands for beyond its own (the original of an edit).
func (s *Server) groupHistoryJournal(chat string) (rows []*waWeb.WebMessageInfo, held []string) {
	s.mu.Lock()
	entries := append([]journalMessage(nil), s.messages[chat]...)
	s.mu.Unlock()
	for _, entry := range entries {
		row := journalWebMessage(entry)
		if row == nil {
			continue
		}
		rows = append(rows, row)
		if target, ok := groupHistoryStanzaID(entry.message.ID, chat); ok && target != row.GetKey().GetID() {
			held = append(held, target)
		}
	}
	return rows, held
}

func journalWebMessage(entry journalMessage) *waWeb.WebMessageInfo {
	if entry.source != nil {
		return entry.source
	}
	info := entry.info
	if info.ID == "" || info.Chat.IsEmpty() {
		return nil
	}
	message := entry.wire
	if message == nil {
		message = entry.raw
	}
	if inner := message.GetDeviceSentMessage().GetMessage(); inner != nil {
		message = inner
	}
	row := &waWeb.WebMessageInfo{
		Key:     &waCommon.MessageKey{RemoteJID: proto.String(info.Chat.String()), FromMe: proto.Bool(info.IsFromMe), ID: proto.String(string(info.ID))},
		Message: message,
	}
	if seconds := info.Timestamp.Unix(); !info.Timestamp.IsZero() && seconds > 0 {
		row.MessageTimestamp = proto.Uint64(uint64(seconds))
	}
	if info.Chat.Server == types.GroupServer && !info.Sender.IsEmpty() {
		row.Key.Participant = proto.String(baileysJIDString(info.Sender))
	}
	if info.IsFromMe {
		row.Status = waWeb.WebMessageInfo_SERVER_ACK.Enum()
	}
	return row
}

// ---- Phone ---------------------------------------------------------------------------------

// fetchPreJoinGroupMessages asks the paired phone for up to two pages of messages older than the
// oldest journal message since the join, as the former sender did.
func (s *Server) fetchPreJoinGroupMessages(
	ctx context.Context, transport groupHistoryTransport, group types.JID, joinTime int64, limit int64, cached []*waWeb.WebMessageInfo,
) []*waWeb.WebMessageInfo {
	chat := group.String()
	candidates := []*waWeb.WebMessageInfo{}
	for _, row := range cached {
		timestamp, safe := webTimestamp(row)
		if row.GetKey().GetRemoteJID() == chat && row.GetKey().GetID() != "" && safe && timestamp >= joinTime {
			candidates = append(candidates, row)
		}
	}
	anchor := oldestGroupHistoryRow(candidates)
	result := []*waWeb.WebMessageInfo{}
	for page := 0; anchor != nil && page < groupHistoryPhonePages && int64(len(result)) < limit; page++ {
		take := min(int64(groupHistoryPhonePageSize), limit-int64(len(result)))
		rows := s.fetchGroupHistoryPage(ctx, transport, group, anchor, int(take))
		result = append(result, rows...)
		if int64(len(rows)) < take {
			break
		}
		dated := []*waWeb.WebMessageInfo{}
		for _, row := range rows {
			if timestamp, safe := webTimestamp(row); row.GetKey().GetID() != "" && safe && timestamp > 0 {
				dated = append(dated, row)
			}
		}
		oldest := oldestGroupHistoryRow(dated)
		if oldest == nil || oldest.GetMessageTimestamp() >= anchor.GetMessageTimestamp() {
			break
		}
		anchor = oldest
	}
	return result
}

func oldestGroupHistoryRow(rows []*waWeb.WebMessageInfo) *waWeb.WebMessageInfo {
	sorted := append([]*waWeb.WebMessageInfo(nil), rows...)
	sort.SliceStable(sorted, func(i, j int) bool { return sorted[i].GetMessageTimestamp() < sorted[j].GetMessageTimestamp() })
	if len(sorted) == 0 {
		return nil
	}
	return sorted[0]
}

// fetchGroupHistoryPage sends one bounded request to the paired phone and waits up to eight
// seconds for the on-demand history sync that answers it. The waiter is installed first because
// the answer can arrive before the request returns its ID.
func (s *Server) fetchGroupHistoryPage(ctx context.Context, transport groupHistoryTransport, group types.JID, anchor *waWeb.WebMessageInfo, count int) []*waWeb.WebMessageInfo {
	waiter := s.groupHistory.addWaiter()
	defer s.groupHistory.removeWaiter(waiter)
	timeout := time.NewTimer(groupHistoryPhonePageTimeout)
	defer timeout.Stop()
	type requested struct {
		id  string
		err error
	}
	done := make(chan requested, 1)
	info := types.MessageInfo{
		MessageSource: types.MessageSource{Chat: group, IsFromMe: anchor.GetKey().GetFromMe(), IsGroup: true},
		ID:            types.MessageID(anchor.GetKey().GetID()),
		Timestamp:     time.Unix(int64(anchor.GetMessageTimestamp()), 0),
	}
	go func() {
		id, err := transport.requestHistory(context.WithoutCancel(ctx), info, count)
		done <- requested{id: id, err: err}
	}()
	chat := group.String()
	inChat := func(rows []*waWeb.WebMessageInfo) []*waWeb.WebMessageInfo {
		matched := []*waWeb.WebMessageInfo{}
		for _, row := range rows {
			if row.GetKey().GetRemoteJID() == chat {
				matched = append(matched, row)
			}
		}
		return matched
	}
	early := map[string][]*waWeb.WebMessageInfo{}
	requestID, known := "", false
	for {
		select {
		case delivery := <-waiter:
			if delivery.syncType != waHistorySync.HistorySync_ON_DEMAND || delivery.sessionID == "" {
				continue
			}
			rows := inChat(delivery.rows)
			if known && delivery.sessionID == requestID {
				return rows
			}
			if !known && len(early) < groupHistoryEarlyHistorySyncs {
				early[delivery.sessionID] = rows
			}
		case result := <-done:
			if result.err != nil || result.id == "" {
				return nil
			}
			requestID, known = result.id, true
			if rows, ok := early[requestID]; ok {
				return rows
			}
		case <-timeout.C:
			return nil
		case <-ctx.Done():
			return nil
		}
	}
}

// ---- Selection over a session --------------------------------------------------------------

func (session *groupHistorySession) liveHeld() map[string]bool {
	held := map[string]bool{}
	for id := range session.held {
		held[id] = true
	}
	for _, row := range session.sources {
		if row.GetKey().GetRemoteJID() == session.chat && row.GetKey().GetID() != "" {
			held[row.GetKey().GetID()] = true
		}
	}
	return held
}

// records are the live sources, and archived copies only of records no live source holds: a
// live copy may have been left out on purpose.
func (session *groupHistorySession) records() []*waWeb.WebMessageInfo {
	live := session.liveHeld()
	records := append([]*waWeb.WebMessageInfo(nil), session.sources...)
	for _, row := range session.archived {
		if !live[row.GetKey().GetID()] {
			records = append(records, row)
		}
	}
	return records
}

func (session *groupHistorySession) selectHistory() []*waWeb.WebMessageInfo {
	return selectGroupHistoryMessages(session.records(), session.chat, session.audience, session.limit, session.author)
}

// ---- HTTP ----------------------------------------------------------------------------------

type groupHistoryGateRequest struct {
	ChatID string `json:"chatId"`
}

type groupHistoryGateResponse struct {
	Enabled bool `json:"enabled"`
}

type groupHistoryAudienceRequest struct {
	ChatID       string   `json:"chatId"`
	Requested    []string `json:"requested"`
	AddStartedAt *int64   `json:"addStartedAt,omitempty"`
}

type groupHistoryAudienceJSON struct {
	Receivers      []string          `json:"receivers"`
	Aliases        map[string]string `json:"aliases"`
	JoinTime       int64             `json:"joinTime"`
	AddressingMode string            `json:"addressingMode"`
	MaxMessages    int64             `json:"maxMessages"`
	WindowSeconds  int64             `json:"windowSeconds"`
	Disappearing   bool              `json:"disappearing"`
}

type groupHistoryAudienceResponse struct {
	SkippedReason string                    `json:"skippedReason,omitempty"`
	ShareToken    string                    `json:"shareToken,omitempty"`
	Audience      *groupHistoryAudienceJSON `json:"audience,omitempty"`
	// How many journal records the share can carry before any other source is read (at most
	// maxMessages). When it reaches min(count, maxMessages) the archive is not needed.
	CachedEligible *int `json:"cachedEligible,omitempty"`
}

type groupHistoryPrepareRequest struct {
	ShareToken  string                    `json:"shareToken"`
	Count       int64                     `json:"count"`
	Archived    []groupHistoryArchivedRow `json:"archived,omitempty"`
	ArchiveRead bool                      `json:"archiveRead"`
}

type groupHistoryPrepareResponse struct {
	SkippedReason         string                     `json:"skippedReason,omitempty"`
	ArchivedMediaToUpload []string                   `json:"archivedMediaToUpload"`
	MessageSources        groupHistoryMessageSources `json:"messageSources"`
}

type groupHistorySendRequest struct {
	ShareToken    string                      `json:"shareToken"`
	UploadedMedia []groupHistoryUploadedMedia `json:"uploadedMedia"`
}

type groupHistorySendResponse struct {
	SkippedReason           string                       `json:"skippedReason,omitempty"`
	HistoryReceiverCount    int                          `json:"historyReceiverCount"`
	NonHistoryReceiverCount int                          `json:"nonHistoryReceiverCount"`
	SharedMessageCount      *int                         `json:"sharedMessageCount,omitempty"`
	MessageSources          *groupHistoryMessageSources  `json:"messageSources,omitempty"`
	ArchiveCoverage         *groupHistoryArchiveCoverage `json:"archiveCoverage,omitempty"`
	BundleMessageID         string                       `json:"bundleMessageId,omitempty"`
	NoticeMessageID         string                       `json:"noticeMessageId,omitempty"`
}

func (s *Server) groupHistoryTransport() (groupHistoryTransport, error) {
	if s.groupHistory.transport != nil {
		return s.groupHistory.transport()
	}
	client, err := s.requireClient()
	if err != nil {
		return nil, err
	}
	return whatsmeowGroupHistoryTransport{client: client}, nil
}

func (s *Server) handleGroupHistoryGate(w http.ResponseWriter, r *http.Request) {
	var request groupHistoryGateRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	transport, err := s.groupHistoryTransport()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	enabled, err := canSendAddedGroupHistory(r.Context(), transport, request.ChatID, transport.own())
	if err != nil {
		writeProviderError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, groupHistoryGateResponse{Enabled: enabled})
}

func (s *Server) handleGroupHistoryAudience(w http.ResponseWriter, r *http.Request) {
	var request groupHistoryAudienceRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	transport, err := s.groupHistoryTransport()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	if len(request.Requested) == 0 {
		writeJSON(w, http.StatusOK, groupHistoryAudienceResponse{SkippedReason: "no-participants"})
		return
	}
	own := transport.own()
	if own.ID.IsEmpty() {
		writeJSON(w, http.StatusOK, groupHistoryAudienceResponse{SkippedReason: "history-disabled"})
		return
	}
	lock := s.groupHistory.chatLock(request.ChatID)
	lock.Lock()
	defer lock.Unlock()
	journal, held := s.groupHistoryJournal(request.ChatID)
	messages := append(append([]*waWeb.WebMessageInfo(nil), journal...), s.groupHistory.membershipRows(request.ChatID)...)
	audience, state, err := readGroupHistoryAudience(r.Context(), transport, request.ChatID, request.Requested, s.groupHistory.unix(), messages, request.AddStartedAt, own)
	if err != nil {
		writeProviderError(w, err)
		return
	}
	switch state {
	case groupHistoryAudienceDisabled:
		writeJSON(w, http.StatusOK, groupHistoryAudienceResponse{SkippedReason: "history-disabled"})
		return
	case groupHistoryAudienceNone:
		writeJSON(w, http.StatusOK, groupHistoryAudienceResponse{SkippedReason: "no-history-receivers"})
		return
	}
	group, _ := types.ParseJID(request.ChatID)
	ownAuthor := own.ID
	if audience.AddressingMode == "lid" && !own.LID.IsEmpty() {
		ownAuthor = own.LID
	}
	token := make([]byte, 16)
	_, _ = cryptorand.Read(token)
	session := &groupHistorySession{
		token: hex.EncodeToString(token), chat: request.ChatID, group: group,
		requested: append([]string(nil), request.Requested...), addStartedAt: request.AddStartedAt,
		own: own, audience: audience, author: baileysNormalizedUser(baileysJIDString(ownAuthor)), created: s.groupHistory.clock(),
		journal: journal, journalCount: len(journal), held: map[string]bool{}, sources: messages,
	}
	for _, id := range held {
		session.held[id] = true
	}
	session.limit = audience.MaxMessages
	eligible := len(session.selectHistory())
	s.groupHistory.open(session)
	aliases := map[string]string{}
	for alias, primary := range audience.Aliases {
		if primary != "" {
			aliases[alias] = primary
		}
	}
	writeJSON(w, http.StatusOK, groupHistoryAudienceResponse{
		ShareToken: session.token,
		Audience: &groupHistoryAudienceJSON{
			Receivers: audience.Receivers, Aliases: aliases, JoinTime: audience.JoinTime, AddressingMode: audience.AddressingMode,
			MaxMessages: audience.MaxMessages, WindowSeconds: audience.WindowSeconds, Disappearing: audience.Disappearing,
		},
		CachedEligible: &eligible,
	})
}

func groupHistoryCount(value int64) bool {
	return value == 25 || value == 50 || value == 100
}

func (s *Server) handleGroupHistoryPrepare(w http.ResponseWriter, r *http.Request) {
	var request groupHistoryPrepareRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if !groupHistoryCount(request.Count) {
		writeError(w, http.StatusBadRequest, "selectedMessageCount must be 25, 50, or 100.")
		return
	}
	transport, err := s.groupHistoryTransport()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	session, err := s.groupHistory.claim(request.ShareToken, false)
	if err != nil {
		writeGroupHistorySessionError(w, err)
		return
	}
	lock := s.groupHistory.chatLock(session.chat)
	lock.Lock()
	defer lock.Unlock()
	response := s.prepareGroupHistory(r.Context(), transport, session, request)
	s.groupHistory.release(session, response.SkippedReason != "")
	writeJSON(w, http.StatusOK, response)
}

// prepareGroupHistory selects from the journal, the archived text and, while still short, the
// paired phone. It names the archived files worth uploading again.
func (s *Server) prepareGroupHistory(ctx context.Context, transport groupHistoryTransport, session *groupHistorySession, request groupHistoryPrepareRequest) groupHistoryPrepareResponse {
	audience := session.audience
	session.limit = min(request.Count, audience.MaxMessages)
	history := session.selectHistory()
	session.messageSources.Cached = len(history)
	if int64(len(history)) < session.limit {
		session.short = true
		archivedMedia := []groupHistoryArchivedRow{}
		// An archived record does not carry the live expiration, so a group with disappearing messages reads none.
		if request.ArchiveRead && !audience.Disappearing {
			rows := append([]groupHistoryArchivedRow{}, request.Archived...)
			session.archiveRead = true
			session.archivedRows = rows
			session.messageSources.Archived = len(rows)
			session.archived = append(session.archived, groupHistoryArchivedTextMessages(session.chat, rows, session.author, audience.Aliases)...)
			for _, row := range rows {
				if row.Media != nil {
					archivedMedia = append(archivedMedia, row)
				}
			}
		}
		history = session.selectHistory()
		phone := []*waWeb.WebMessageInfo{}
		if int64(len(history)) < session.limit {
			phone = s.fetchPreJoinGroupMessages(ctx, transport, session.group, audience.JoinTime, session.limit, session.journal)
		}
		session.sources = append(session.sources, phone...)
		session.messageSources.Phone = len(phone)
		history = session.selectHistory()
		if len(history) == 0 && session.journalCount == 0 {
			// A group can open before its messages arrive. Read the journal once more.
			s.groupHistory.pause(ctx, groupHistoryJournalReread)
			reread, held := s.groupHistoryJournal(session.chat)
			session.sources = append(session.sources, reread...)
			for _, id := range held {
				session.held[id] = true
			}
			history = session.selectHistory()
			if len(reread) > 0 {
				session.messageSources.Cached = len(selectGroupHistoryMessages(append(append([]*waWeb.WebMessageInfo(nil), session.journal...), reread...),
					session.chat, audience, session.limit, session.author))
			}
		}
		if len(archivedMedia) > 0 {
			session.toUpload = groupHistoryArchivedMediaToUpload(history, session.liveHeld(), archivedMedia, session.chat, session.limit)
		}
	}
	session.history = history
	session.prepared = true
	ids := make([]string, 0, len(session.toUpload))
	for _, row := range session.toUpload {
		ids = append(ids, row.ID)
	}
	response := groupHistoryPrepareResponse{ArchivedMediaToUpload: ids, MessageSources: session.messageSources}
	if len(history) == 0 && len(session.toUpload) == 0 {
		response.SkippedReason = "no-history-messages"
	}
	return response
}

func writeGroupHistorySessionError(w http.ResponseWriter, err error) {
	if errors.Is(err, errGroupHistoryUnknownShare) {
		writeCodedError(w, http.StatusNotFound, "share_unknown", err.Error())
		return
	}
	writeCodedError(w, http.StatusConflict, "share_state", err.Error())
}

type groupHistoryRequestError struct{ message string }

func (e groupHistoryRequestError) Error() string { return e.message }

func (s *Server) handleGroupHistorySend(w http.ResponseWriter, r *http.Request) {
	var request groupHistorySendRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	transport, err := s.groupHistoryTransport()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	session, err := s.groupHistory.claim(request.ShareToken, true)
	if err != nil {
		writeGroupHistorySessionError(w, err)
		return
	}
	lock := s.groupHistory.chatLock(session.chat)
	lock.Lock()
	defer lock.Unlock()
	response, err := s.sendGroupHistory(r.Context(), transport, session, request.UploadedMedia)
	s.groupHistory.release(session, true)
	var requestErr groupHistoryRequestError
	switch {
	case errors.As(err, &requestErr):
		writeError(w, http.StatusBadRequest, err.Error())
	case err != nil:
		writeProviderError(w, err)
	default:
		writeJSON(w, http.StatusOK, response)
	}
}

func groupHistorySkip(reason string, sources *groupHistoryMessageSources) groupHistorySendResponse {
	response := groupHistorySendResponse{SkippedReason: reason}
	if reason == "no-history-messages" && sources != nil {
		copied := *sources
		response.MessageSources = &copied
	}
	return response
}

// sendGroupHistory adds the uploaded archive files, builds and uploads the bundle, encrypts it for
// every receiving device, checks that membership did not change during the upload, and sends the
// bundle and then the group notice.
func (s *Server) sendGroupHistory(
	ctx context.Context, transport groupHistoryTransport, session *groupHistorySession, uploads []groupHistoryUploadedMedia,
) (groupHistorySendResponse, error) {
	audience := session.audience
	history := session.history
	var coverage *groupHistoryArchiveCoverage
	if session.short {
		pending := map[string]groupHistoryUploadedMedia{}
		for _, upload := range uploads {
			if _, duplicate := pending[upload.ID]; duplicate {
				return groupHistorySendResponse{}, groupHistoryRequestError{"an archived file was uploaded twice: " + upload.ID}
			}
			pending[upload.ID] = upload
		}
		uploaded := []*waWeb.WebMessageInfo{}
		for _, row := range session.toUpload {
			upload, ok := pending[row.ID]
			if !ok {
				continue
			}
			delete(pending, row.ID)
			if record, ok := groupHistoryArchivedMediaRecord(session.chat, row, upload, session.author, audience.Aliases); ok {
				uploaded = append(uploaded, record)
			}
		}
		if len(pending) > 0 {
			return groupHistorySendResponse{}, groupHistoryRequestError{"uploaded files the share did not ask for"}
		}
		session.archived = append(session.archived, uploaded...)
		session.messageSources.ArchivedMediaUploaded = len(uploaded)
		history = session.selectHistory()
		if session.archiveRead {
			computed := computeGroupHistoryArchiveCoverage(history, session.liveHeld(), session.archivedRows, session.chat, session.limit)
			coverage = &computed
		}
		if len(history) == 0 {
			return groupHistorySkip("no-history-messages", &session.messageSources), nil
		}
	} else if len(uploads) > 0 {
		return groupHistorySendResponse{}, groupHistoryRequestError{"uploaded files the share did not ask for"}
	}

	plaintext, err := groupHistoryPlaintext(history)
	if err != nil {
		return groupHistorySendResponse{}, err
	}
	compressed, err := groupHistoryCompress(plaintext)
	if err != nil {
		return groupHistorySendResponse{}, err
	}
	upload, err := transport.uploadBundle(ctx, compressed)
	if err != nil {
		return groupHistorySendResponse{}, err
	}
	if upload.DirectPath == "" {
		return groupHistorySendResponse{}, errors.New("WhatsApp returned no group-history upload path.")
	}
	metadata := groupHistoryMetadata(audience, history)
	bundle := groupHistoryBundleMessage(upload, s.groupHistory.unix(), metadata)

	// Group-direct delivery, including the sender's other linked devices. Each receiving member gets
	// their own encrypted copy. The account's companions get a DeviceSentMessage.
	users := []types.JID{}
	for _, user := range append(append([]string(nil), audience.Receivers...), session.author) {
		jid, err := types.ParseJID(user)
		if err != nil {
			return groupHistorySkip("no-history-receivers", nil), nil
		}
		users = append(users, jid)
	}
	devices, err := transport.devices(ctx, users)
	if err != nil {
		return groupHistorySendResponse{}, err
	}
	targets, ok := groupHistoryTargets(devices, session.own, audience)
	if !ok {
		return groupHistorySkip("no-history-receivers", nil), nil
	}
	bundlePlaintext, err := proto.Marshal(bundle)
	if err != nil {
		return groupHistorySendResponse{}, err
	}
	selfCopy, err := proto.Marshal(groupHistorySelfCopy(session.chat, bundle))
	if err != nil {
		return groupHistorySendResponse{}, err
	}
	// A retry of the same share must not publish a second copy, including after a lost ACK. The
	// re-read below requires the same join time and receivers, so the key does not change.
	key := groupHistoryShareKey(baileysJIDString(session.own.ID), session.chat, audience.JoinTime, audience.Receivers)
	bundleID := groupHistoryStanzaIDFor(key, "bundle")
	nodes, includeIdentity, err := transport.encrypt(ctx, targets, bundleID, bundlePlaintext, selfCopy, waBinary.Attrs{"mediatype": "group_history"})
	if err != nil {
		return groupHistorySendResponse{}, err
	}
	if !groupHistoryEncryptedForAll(nodes, targets) {
		return groupHistorySkip("no-history-receivers", nil), nil
	}
	var identity *waBinary.Node
	if includeIdentity {
		node := transport.deviceIdentity()
		identity = &node
	}

	// Membership or group permissions can change while the encrypted file is uploading.
	current, state, err := readGroupHistoryAudience(ctx, transport, session.chat, session.requested, s.groupHistory.unix(), session.sources, session.addStartedAt, session.own)
	if err != nil {
		return groupHistorySendResponse{}, err
	}
	oldest := int64(history[len(history)-1].GetMessageTimestamp())
	if state != groupHistoryAudienceReady || current.JoinTime != audience.JoinTime || current.AddressingMode != audience.AddressingMode ||
		strings.Join(current.Receivers, ",") != strings.Join(audience.Receivers, ",") || int64(len(history)) > current.MaxMessages ||
		oldest < current.JoinTime-current.WindowSeconds {
		return groupHistorySkip("no-history-receivers", nil), nil
	}

	ack, err := transport.sendEnvelope(ctx, groupHistoryEnvelope(bundleID, session.group, current.AddressingMode, nodes, identity))
	if err != nil {
		return groupHistorySendResponse{}, err
	}
	targetStrings := make([]string, 0, len(targets))
	for _, target := range targets {
		targetStrings = append(targetStrings, baileysJIDString(target))
	}
	if err := assertGroupHistoryAck(ack, session.chat, bundleID, "bundle", groupHistoryParticipantHash(targetStrings)); err != nil {
		return groupHistorySendResponse{}, err
	}
	noticeID := groupHistoryStanzaIDFor(key, "notice")
	notice := groupHistoryNoticeMessage(metadata)
	if err := transport.sendNotice(ctx, session.group, noticeID, notice); err != nil {
		return groupHistorySendResponse{}, groupHistoryNoticeError(err)
	}
	shared := len(history)
	sources := session.messageSources
	return groupHistorySendResponse{
		HistoryReceiverCount: len(current.Receivers), NonHistoryReceiverCount: 0, SharedMessageCount: &shared,
		MessageSources: &sources, ArchiveCoverage: coverage, BundleMessageID: bundleID, NoticeMessageID: noticeID,
	}, nil
}

// groupHistoryTargets are the devices that receive the bundle: every device of every receiver and
// the account's other devices, never the sending device. Any other device, or a receiver without
// one, ends the share.
func groupHistoryTargets(devices []types.JID, own groupHistoryOwn, audience *groupHistoryAudience) ([]types.JID, bool) {
	ownAliases := own.aliases()
	receivers := map[string]bool{}
	for _, receiver := range audience.Receivers {
		receivers[receiver] = true
	}
	covered := map[string]bool{}
	seen := map[string]bool{}
	targets := []types.JID{}
	for _, device := range devices {
		jid := baileysJIDString(device)
		user := baileysNormalizedUser(jid)
		if ownAliases[user] && device.Device == own.ID.Device {
			continue
		}
		if owner := audience.Aliases[user]; owner != "" && receivers[owner] {
			covered[owner] = true
		} else if !ownAliases[user] {
			return nil, false
		}
		if !seen[jid] {
			seen[jid] = true
			targets = append(targets, device)
		}
	}
	return targets, len(covered) == len(receivers)
}

func groupHistoryEncryptedForAll(nodes []waBinary.Node, targets []types.JID) bool {
	encrypted := map[string]bool{}
	for index := range nodes {
		node := &nodes[index]
		if _, ok := nodeChild(node, "enc"); node.Tag != "to" || !ok {
			continue
		}
		if jid, ok := nodeAttrString(node, "jid"); ok {
			encrypted[jid] = true
		}
	}
	if len(nodes) != len(targets) || len(encrypted) != len(targets) {
		return false
	}
	for _, target := range targets {
		if !encrypted[baileysJIDString(target)] {
			return false
		}
	}
	return true
}

// groupHistoryNoticeError words a refused notice as the former sender did.
func groupHistoryNoticeError(err error) error {
	if errors.Is(err, whatsmeow.ErrServerReturnedError) {
		status := ""
		fields := strings.Fields(err.Error())
		if len(fields) > 0 {
			if code := fields[len(fields)-1]; groupHistoryAckStatusPattern.MatchString(code) {
				status = " (" + code + ")"
			}
		}
		return groupHistoryAckError{fmt.Sprintf("WhatsApp did not acknowledge the group-history notice: server rejected it%s.", status)}
	}
	return err
}
