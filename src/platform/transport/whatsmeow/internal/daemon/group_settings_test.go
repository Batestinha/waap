package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"go.mau.fi/whatsmeow/types"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

type groupSettingsCall struct {
	field string
	value any
}

type fakeGroupSettingsClient struct {
	mu                sync.Mutex
	info              *types.GroupInfo
	getErr            error
	failField         string
	failErr           error
	getCalls          int
	activeReads       int
	maxConcurrentRead int
	readDelay         time.Duration
	calls             []groupSettingsCall
}

func (f *fakeGroupSettingsClient) GetGroupInfo(context.Context, types.JID) (*types.GroupInfo, error) {
	f.mu.Lock()
	f.getCalls++
	f.activeReads++
	if f.activeReads > f.maxConcurrentRead {
		f.maxConcurrentRead = f.activeReads
	}
	delay := f.readDelay
	err := f.getErr
	var info *types.GroupInfo
	if f.info != nil {
		copy := *f.info
		info = &copy
	}
	f.mu.Unlock()

	if delay > 0 {
		time.Sleep(delay)
	}

	f.mu.Lock()
	f.activeReads--
	f.mu.Unlock()
	return info, err
}

func (f *fakeGroupSettingsClient) record(field string, value any) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, groupSettingsCall{field: field, value: value})
	if f.failField == field {
		if f.failErr != nil {
			return f.failErr
		}
		return errors.New("provider rejected " + field)
	}
	return nil
}

func (f *fakeGroupSettingsClient) SetGroupTopicWithKnownPreviousID(
	_ context.Context,
	_ types.JID,
	previousID string,
	_ string,
	topic string,
) error {
	return f.record(groupSettingsFieldDescription, []string{previousID, topic})
}

func (f *fakeGroupSettingsClient) SetDisappearingTimer(
	_ context.Context,
	_ types.JID,
	duration time.Duration,
	_ time.Time,
) error {
	return f.record(groupSettingsFieldDisappearingMessages, duration)
}

func (f *fakeGroupSettingsClient) SetGroupLocked(_ context.Context, _ types.JID, enabled bool) error {
	return f.record(groupSettingsFieldInfoAdminsOnly, enabled)
}

func (f *fakeGroupSettingsClient) SetGroupAnnounce(_ context.Context, _ types.JID, enabled bool) error {
	return f.record(groupSettingsFieldMessagesAdminsOnly, enabled)
}

func (f *fakeGroupSettingsClient) SetGroupMemberAddMode(
	_ context.Context,
	_ types.JID,
	mode types.GroupMemberAddMode,
) error {
	return f.record(groupSettingsFieldAddMembersAdminsOnly, mode)
}

func (f *fakeGroupSettingsClient) SetGroupMemberLinkMode(
	_ context.Context,
	_ types.JID,
	mode types.GroupMemberLinkMode,
) error {
	return f.record(groupSettingsFieldInviteLinkAdminsOnly, mode)
}

func (f *fakeGroupSettingsClient) SetGroupJoinApprovalMode(
	_ context.Context,
	_ types.JID,
	enabled bool,
) error {
	return f.record(groupSettingsFieldMembershipApproval, enabled)
}

func ptr[T any](value T) *T {
	return &value
}

func TestReconcileLegacyCommunityDescriptionWithoutTopicID(t *testing.T) {
	client := &fakeGroupSettingsClient{info: &types.GroupInfo{GroupTopic: types.GroupTopic{Topic: "old", TopicID: "undefined"}}}
	_, err := reconcileGroupSettingsWithClient(context.Background(), client, types.NewJID("fixture", types.GroupServer), rpc.GroupSettingsPatch{Description: ptr("new")}, runNativeGroupMutationImmediately)
	if err != nil {
		t.Fatal(err)
	}
	if len(client.calls) != 1 || !reflect.DeepEqual(client.calls[0].value, []string{"undefined", "new"}) {
		t.Fatalf("description mutation = %#v; want legacy previous topic token preserved", client.calls)
	}
}

func TestGuardedGroupDescriptionRejectsConcurrentEdit(t *testing.T) {
	client := &fakeGroupSettingsClient{info: &types.GroupInfo{GroupTopic: types.GroupTopic{Topic: "bring a helmet", TopicID: "previous"}}}
	chat := types.NewJID("fixture", types.GroupServer)
	settings := rpc.GroupSettingsPatch{Description: ptr("new")}
	old := sha256.Sum256([]byte("previous description"))
	settings.ExpectedDescriptionSHA256 = ptr(hex.EncodeToString(old[:]))
	_, err := reconcileGroupSettingsWithClient(context.Background(), client, chat, settings, runNativeGroupMutationImmediately)
	if err == nil || len(client.calls) != 0 {
		t.Fatalf("concurrent edit produced %v, %#v", err, client.calls)
	}
	current := sha256.Sum256([]byte("bring a helmet"))
	settings.ExpectedDescriptionSHA256 = ptr(hex.EncodeToString(current[:]))
	_, err = reconcileGroupSettingsWithClient(context.Background(), client, chat, settings, runNativeGroupMutationImmediately)
	if err != nil || len(client.calls) != 1 || !reflect.DeepEqual(client.calls[0].value, []string{"previous", "new"}) {
		t.Fatalf("guarded write produced %v, %#v", err, client.calls)
	}
}

func TestPreviousGroupTopicID(t *testing.T) {
	for _, test := range []struct{ id, topic, want string }{
		{"", "", ""},
		{"", "legacy topic", "undefined"},
		{"undefined", "legacy topic", "undefined"},
		{"real-id", "topic", "real-id"},
	} {
		if got := previousGroupTopicID(test.id, test.topic); got != test.want {
			t.Errorf("previousGroupTopicID(%q, %q) = %q; want %q", test.id, test.topic, got, test.want)
		}
	}
}

func allGroupSettingsPatch() rpc.GroupSettingsPatch {
	return rpc.GroupSettingsPatch{
		Description:                 ptr("managed subgroup"),
		DisappearingMessagesSeconds: ptr(86400),
		InfoAdminsOnly:              ptr(true),
		MessagesAdminsOnly:          ptr(true),
		AddMembersAdminsOnly:        ptr(true),
		InviteLinkAdminsOnly:        ptr(true),
		MembershipApproval:          ptr(true),
	}
}

func allGroupSettingsFields() []string {
	return []string{
		groupSettingsFieldDescription,
		groupSettingsFieldDisappearingMessages,
		groupSettingsFieldInfoAdminsOnly,
		groupSettingsFieldMessagesAdminsOnly,
		groupSettingsFieldAddMembersAdminsOnly,
		groupSettingsFieldInviteLinkAdminsOnly,
		groupSettingsFieldMembershipApproval,
	}
}

func TestReconcileGroupSettingsSkipsAuthoritativeMatches(t *testing.T) {
	chat := types.NewJID("120363000000000015", types.GroupServer)
	client := &fakeGroupSettingsClient{info: &types.GroupInfo{
		JID: chat,
		GroupTopic: types.GroupTopic{
			Topic:   "managed subgroup",
			TopicID: "topic-1",
		},
		GroupEphemeral: types.GroupEphemeral{
			IsEphemeral:       true,
			DisappearingTimer: 86400,
		},
		GroupLocked:                 types.GroupLocked{IsLocked: true},
		GroupAnnounce:               types.GroupAnnounce{IsAnnounce: true},
		MemberAddMode:               types.GroupMemberAddModeAdmin,
		MemberLinkMode:              types.GroupMemberLinkModeAdmin,
		GroupMembershipApprovalMode: types.GroupMembershipApprovalMode{IsJoinApprovalRequired: true},
	}}

	result, err := reconcileGroupSettingsWithClient(context.Background(), client, chat, allGroupSettingsPatch(), runNativeGroupMutationImmediately)
	if err != nil {
		t.Fatalf("reconcileGroupSettingsWithClient() error = %v", err)
	}
	if client.getCalls != 1 {
		t.Fatalf("GetGroupInfo calls = %d, want 1", client.getCalls)
	}
	if len(client.calls) != 0 {
		t.Fatalf("mutation calls = %#v, want none", client.calls)
	}
	if len(result.ChangedFields) != 0 {
		t.Fatalf("ChangedFields = %#v, want none", result.ChangedFields)
	}
	if !reflect.DeepEqual(result.UnchangedFields, allGroupSettingsFields()) {
		t.Fatalf("UnchangedFields = %#v, want %#v", result.UnchangedFields, allGroupSettingsFields())
	}
}

func TestReconcileGroupSettingsMutatesDifferencesInDeterministicOrderWithOneRead(t *testing.T) {
	chat := types.NewJID("120363000000000015", types.GroupServer)
	client := &fakeGroupSettingsClient{info: &types.GroupInfo{
		JID:                         chat,
		MemberAddMode:               types.GroupMemberAddModeAllMember,
		GroupMembershipApprovalMode: types.GroupMembershipApprovalMode{IsJoinApprovalRequired: false},
	}}

	result, err := reconcileGroupSettingsWithClient(context.Background(), client, chat, allGroupSettingsPatch(), runNativeGroupMutationImmediately)
	if err != nil {
		t.Fatalf("reconcileGroupSettingsWithClient() error = %v", err)
	}
	if client.getCalls != 1 {
		t.Fatalf("GetGroupInfo calls = %d, want 1", client.getCalls)
	}
	gotFields := make([]string, 0, len(client.calls))
	for _, call := range client.calls {
		gotFields = append(gotFields, call.field)
	}
	if !reflect.DeepEqual(gotFields, allGroupSettingsFields()) {
		t.Fatalf("mutation fields = %#v, want %#v", gotFields, allGroupSettingsFields())
	}
	if got := client.calls[0].value; !reflect.DeepEqual(got, []string{"", "managed subgroup"}) {
		t.Fatalf("description mutation = %#v, want known empty previous topic", got)
	}
	if !reflect.DeepEqual(result.ChangedFields, allGroupSettingsFields()) {
		t.Fatalf("ChangedFields = %#v, want %#v", result.ChangedFields, allGroupSettingsFields())
	}
	if len(result.UnchangedFields) != 0 {
		t.Fatalf("UnchangedFields = %#v, want none", result.UnchangedFields)
	}
}

func TestReconcileGroupSettingsPreservesExplicitFalseAndZero(t *testing.T) {
	chat := types.NewJID("120363000000000015", types.GroupServer)
	client := &fakeGroupSettingsClient{info: &types.GroupInfo{
		JID:                         chat,
		GroupEphemeral:              types.GroupEphemeral{IsEphemeral: true, DisappearingTimer: 86400},
		GroupLocked:                 types.GroupLocked{IsLocked: true},
		GroupAnnounce:               types.GroupAnnounce{IsAnnounce: true},
		MemberAddMode:               types.GroupMemberAddModeAdmin,
		MemberLinkMode:              types.GroupMemberLinkModeAdmin,
		GroupMembershipApprovalMode: types.GroupMembershipApprovalMode{IsJoinApprovalRequired: true},
	}}
	settings := rpc.GroupSettingsPatch{
		DisappearingMessagesSeconds: ptr(0),
		InfoAdminsOnly:              ptr(false),
		MessagesAdminsOnly:          ptr(false),
		AddMembersAdminsOnly:        ptr(false),
		InviteLinkAdminsOnly:        ptr(false),
		MembershipApproval:          ptr(false),
	}

	result, err := reconcileGroupSettingsWithClient(context.Background(), client, chat, settings, runNativeGroupMutationImmediately)
	if err != nil {
		t.Fatalf("reconcileGroupSettingsWithClient() error = %v", err)
	}
	wantFields := allGroupSettingsFields()[1:]
	gotFields := make([]string, 0, len(client.calls))
	for _, call := range client.calls {
		gotFields = append(gotFields, call.field)
	}
	if !reflect.DeepEqual(gotFields, wantFields) {
		t.Fatalf("mutation fields = %#v, want %#v", gotFields, wantFields)
	}
	if !reflect.DeepEqual(result.ChangedFields, wantFields) {
		t.Fatalf("ChangedFields = %#v, want %#v", result.ChangedFields, wantFields)
	}
}

func TestReconcileGroupSettingsTreatsDeletedEmptyTopicAsUnchanged(t *testing.T) {
	chat := types.NewJID("120363000000000015", types.GroupServer)
	client := &fakeGroupSettingsClient{info: &types.GroupInfo{
		JID: chat,
		GroupTopic: types.GroupTopic{
			Topic:        "stale cached topic",
			TopicID:      "topic-1",
			TopicDeleted: true,
		},
	}}

	result, err := reconcileGroupSettingsWithClient(
		context.Background(),
		client,
		chat,
		rpc.GroupSettingsPatch{Description: ptr("")},
		runNativeGroupMutationImmediately,
	)
	if err != nil {
		t.Fatalf("reconcileGroupSettingsWithClient() error = %v", err)
	}
	if len(client.calls) != 0 {
		t.Fatalf("mutation calls = %#v, want none", client.calls)
	}
	if !reflect.DeepEqual(result.UnchangedFields, []string{groupSettingsFieldDescription}) {
		t.Fatalf("UnchangedFields = %#v", result.UnchangedFields)
	}
}

func TestReconcileGroupSettingsFailsClosedOnReadAndMutationErrors(t *testing.T) {
	chat := types.NewJID("120363000000000015", types.GroupServer)

	t.Run("authoritative read", func(t *testing.T) {
		client := &fakeGroupSettingsClient{getErr: errors.New("metadata unavailable")}
		_, err := reconcileGroupSettingsWithClient(
			context.Background(),
			client,
			chat,
			rpc.GroupSettingsPatch{InfoAdminsOnly: ptr(true)},
			runNativeGroupMutationImmediately,
		)
		if err == nil || !strings.Contains(err.Error(), "get authoritative group settings") {
			t.Fatalf("error = %v, want authoritative read context", err)
		}
		if len(client.calls) != 0 {
			t.Fatalf("mutation calls = %#v, want none", client.calls)
		}
	})

	t.Run("deterministic mutation", func(t *testing.T) {
		client := &fakeGroupSettingsClient{
			info:      &types.GroupInfo{JID: chat},
			failField: groupSettingsFieldInfoAdminsOnly,
		}
		_, err := reconcileGroupSettingsWithClient(
			context.Background(),
			client,
			chat,
			rpc.GroupSettingsPatch{
				InfoAdminsOnly:     ptr(true),
				MessagesAdminsOnly: ptr(true),
				MembershipApproval: ptr(true),
			},
			runNativeGroupMutationImmediately,
		)
		if err == nil || !strings.Contains(err.Error(), "reconcile group info permission") {
			t.Fatalf("error = %v, want field context", err)
		}
		if len(client.calls) != 1 || client.calls[0].field != groupSettingsFieldInfoAdminsOnly {
			t.Fatalf("mutation calls = %#v, want fail-fast info mutation", client.calls)
		}
	})
}

func TestReconcileGroupSettingsRetrySkipsAnEarlierAppliedField(t *testing.T) {
	chat := types.NewJID("120363000000000015", types.GroupServer)
	client := &fakeGroupSettingsClient{
		info:      &types.GroupInfo{JID: chat},
		failField: groupSettingsFieldInfoAdminsOnly,
	}
	settings := rpc.GroupSettingsPatch{
		Description:    ptr("managed subgroup"),
		InfoAdminsOnly: ptr(true),
	}

	_, err := reconcileGroupSettingsWithClient(context.Background(), client, chat, settings, runNativeGroupMutationImmediately)
	if err == nil || !strings.Contains(err.Error(), "reconcile group info permission") {
		t.Fatalf("first reconcile error = %v, want later-field failure", err)
	}
	if len(client.calls) != 2 {
		t.Fatalf("first reconcile mutation calls = %#v, want two", client.calls)
	}
	if got := []string{client.calls[0].field, client.calls[1].field}; !reflect.DeepEqual(got, []string{
		groupSettingsFieldDescription,
		groupSettingsFieldInfoAdminsOnly,
	}) {
		t.Fatalf("first reconcile mutation fields = %#v", got)
	}

	client.mu.Lock()
	client.info.GroupTopic = types.GroupTopic{Topic: "managed subgroup", TopicID: "topic-after-first-pass"}
	client.failField = ""
	client.calls = nil
	client.mu.Unlock()

	result, err := reconcileGroupSettingsWithClient(context.Background(), client, chat, settings, runNativeGroupMutationImmediately)
	if err != nil {
		t.Fatalf("retry reconcile error = %v", err)
	}
	if len(client.calls) != 1 || client.calls[0].field != groupSettingsFieldInfoAdminsOnly {
		t.Fatalf("retry mutation calls = %#v, want only remaining field", client.calls)
	}
	if !reflect.DeepEqual(result.UnchangedFields, []string{groupSettingsFieldDescription}) {
		t.Fatalf("retry UnchangedFields = %#v", result.UnchangedFields)
	}
	if !reflect.DeepEqual(result.ChangedFields, []string{groupSettingsFieldInfoAdminsOnly}) {
		t.Fatalf("retry ChangedFields = %#v", result.ChangedFields)
	}
}

func TestDirectGroupSettingResponsePreservesOKContract(t *testing.T) {
	recorder := httptest.NewRecorder()
	writeGroupSettingsMutationOK(recorder)

	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusOK)
	}
	if got := strings.TrimSpace(recorder.Body.String()); got != `{"ok":true}` {
		t.Fatalf("body = %q, want legacy ok response", got)
	}
}

func TestReconcileGroupSettingsSerializesAuthoritativeReadAndWriteSequences(t *testing.T) {
	chat := types.NewJID("120363000000000015", types.GroupServer)
	server := NewServer(Config{})
	client := &fakeGroupSettingsClient{
		info:      &types.GroupInfo{JID: chat, GroupLocked: types.GroupLocked{IsLocked: true}},
		readDelay: 20 * time.Millisecond,
	}
	settings := rpc.GroupSettingsPatch{InfoAdminsOnly: ptr(true)}

	start := make(chan struct{})
	errs := make(chan error, 2)
	for range 2 {
		go func() {
			<-start
			_, err := server.reconcileGroupSettings(context.Background(), client, chat, settings, nil)
			errs <- err
		}()
	}
	close(start)
	for range 2 {
		if err := <-errs; err != nil {
			t.Fatalf("reconcileGroupSettings() error = %v", err)
		}
	}
	if client.maxConcurrentRead != 1 {
		t.Fatalf("max concurrent authoritative reads = %d, want 1", client.maxConcurrentRead)
	}
	if client.getCalls != 2 {
		t.Fatalf("GetGroupInfo calls = %d, want 2", client.getCalls)
	}
	if len(client.calls) != 0 {
		t.Fatalf("mutation calls = %#v, want none", client.calls)
	}
}

func TestNativeMetadataDistinguishesHiddenSubgroupsFromIncognito(t *testing.T) {
	info := &types.GroupInfo{
		JID:            types.NewJID("123", types.GroupServer),
		GroupIncognito: types.GroupIncognito{IsIncognito: true},
	}
	metadata := groupMetadataSnapshot(info)
	if metadata.IsHidden != nil || metadata.Raw["isIncognito"] != true {
		t.Fatalf("incognito group projected a visibility value: %+v", metadata)
	}
	info.IsIncognito = false
	info.HiddenSubgroup = proto.Bool(true)
	info.IsDefaultSubGroup = true
	info.IsAnnounce = true
	info.IsGeneralChat = true
	metadata = groupMetadataSnapshot(info)
	if metadata.IsHidden == nil || !*metadata.IsHidden || metadata.Raw["hiddenSubgroup"] != true ||
		!metadata.IsGeneralSubgroup || metadata.IsCommunityAnnounce {
		t.Fatalf("hidden General chat metadata was lost: %+v", metadata)
	}
}

func TestNativeMetadataReportsVisibleSubgroupsAsNotHidden(t *testing.T) {
	info := &types.GroupInfo{JID: types.NewJID("456", types.GroupServer)}
	info.LinkedParentJID = types.NewJID("789", types.GroupServer)
	metadata := groupMetadataSnapshot(info)
	if metadata.IsHidden == nil || *metadata.IsHidden || metadata.Raw["hiddenSubgroup"] != false {
		t.Fatalf("visible community subgroup was not reported visible: %+v", metadata)
	}
	info.HiddenSubgroup = proto.Bool(true)
	if metadata = groupMetadataSnapshot(info); metadata.IsHidden == nil || !*metadata.IsHidden {
		t.Fatalf("hidden community subgroup lost its flag: %+v", metadata)
	}
	if subgroupVisibility(nil, false) != nil {
		t.Fatal("a group without a community parent must stay unknown")
	}
}
