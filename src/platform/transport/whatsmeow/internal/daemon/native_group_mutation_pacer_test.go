package daemon

import (
	"context"
	"errors"
	"reflect"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/types"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

func TestNativeGroupMutationPacerWaitsBetweenPrimitiveMutations(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	var waits []time.Duration
	pacer := &nativeGroupMutationPacer{
		now: func() time.Time { return now },
		sleep: func(_ context.Context, delay time.Duration) error {
			waits = append(waits, delay)
			now = now.Add(delay)
			return nil
		},
		jitter: func(max time.Duration) time.Duration {
			if max != 500*time.Millisecond {
				t.Fatalf("jitter max = %s, want 500ms", max)
			}
			return 250 * time.Millisecond
		},
	}
	policy := &rpc.NativeGroupMutationPacing{QuietPeriodMS: 2000, JitterMS: 500}
	var calls []string

	if err := runNativeGroupMutationVoid(context.Background(), pacer, policy, func() error {
		calls = append(calls, "first")
		now = now.Add(125 * time.Millisecond)
		return nil
	}); err != nil {
		t.Fatalf("first mutation error = %v", err)
	}
	if err := runNativeGroupMutationVoid(context.Background(), pacer, policy, func() error {
		calls = append(calls, "second")
		return nil
	}); err != nil {
		t.Fatalf("second mutation error = %v", err)
	}

	if !reflect.DeepEqual(calls, []string{"first", "second"}) {
		t.Fatalf("calls = %#v", calls)
	}
	if !reflect.DeepEqual(waits, []time.Duration{2250 * time.Millisecond}) {
		t.Fatalf("waits = %#v, want 2.25s", waits)
	}
}

func TestNativeGroupMutationPacerDoesNotReplayAndPreservesRateLimit(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	pacer := &nativeGroupMutationPacer{
		now:    func() time.Time { return now },
		sleep:  func(context.Context, time.Duration) error { return nil },
		jitter: func(time.Duration) time.Duration { return 0 },
	}
	policy := &rpc.NativeGroupMutationPacing{QuietPeriodMS: 2000, JitterMS: 0}
	calls := 0

	err := runNativeGroupMutationVoid(context.Background(), pacer, policy, func() error {
		calls++
		return whatsmeow.ErrIQRateOverLimit
	})
	if !errors.Is(err, whatsmeow.ErrIQRateOverLimit) {
		t.Fatalf("error = %v, want ErrIQRateOverLimit", err)
	}
	if calls != 1 {
		t.Fatalf("mutation calls = %d, want 1", calls)
	}
}

func TestNativeGroupMutationPacerCancelsBeforeSecondMutation(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	pacer := &nativeGroupMutationPacer{
		now: func() time.Time { return now },
		sleep: func(ctx context.Context, _ time.Duration) error {
			return ctx.Err()
		},
		jitter: func(time.Duration) time.Duration { return 0 },
	}
	policy := &rpc.NativeGroupMutationPacing{QuietPeriodMS: 2000, JitterMS: 0}
	if err := runNativeGroupMutationVoid(context.Background(), pacer, policy, func() error {
		return nil
	}); err != nil {
		t.Fatalf("first mutation error = %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	secondCalls := 0
	err := runNativeGroupMutationVoid(ctx, pacer, policy, func() error {
		secondCalls++
		return nil
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("second error = %v, want context canceled", err)
	}
	if secondCalls != 0 {
		t.Fatalf("second mutation calls = %d, want 0", secondCalls)
	}
}

func TestReconcileGroupSettingsPacesEveryChangedNativeField(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	var waits []time.Duration
	pacer := &nativeGroupMutationPacer{
		now: func() time.Time { return now },
		sleep: func(_ context.Context, delay time.Duration) error {
			waits = append(waits, delay)
			now = now.Add(delay)
			return nil
		},
		jitter: func(time.Duration) time.Duration { return 100 * time.Millisecond },
	}
	chat := types.NewJID("120363000000000015", types.GroupServer)
	client := &fakeGroupSettingsClient{info: &types.GroupInfo{
		JID:                         chat,
		MemberAddMode:               types.GroupMemberAddModeAllMember,
		GroupMembershipApprovalMode: types.GroupMembershipApprovalMode{IsJoinApprovalRequired: false},
	}}

	result, err := reconcileGroupSettingsWithClient(
		context.Background(),
		client,
		chat,
		allGroupSettingsPatch(),
		func(mutation func() error) error {
			return runNativeGroupMutationVoid(
				context.Background(),
				pacer,
				&rpc.NativeGroupMutationPacing{QuietPeriodMS: 2000, JitterMS: 500},
				mutation,
			)
		},
	)
	if err != nil {
		t.Fatalf("reconcile error = %v", err)
	}
	if !reflect.DeepEqual(result.ChangedFields, allGroupSettingsFields()) {
		t.Fatalf("changed fields = %#v", result.ChangedFields)
	}
	wantWaits := []time.Duration{
		2100 * time.Millisecond,
		2100 * time.Millisecond,
		2100 * time.Millisecond,
		2100 * time.Millisecond,
		2100 * time.Millisecond,
		2100 * time.Millisecond,
	}
	if !reflect.DeepEqual(waits, wantWaits) {
		t.Fatalf("waits = %#v, want %#v", waits, wantWaits)
	}
}
