package daemon

import (
	"context"
	cryptorand "crypto/rand"
	"errors"
	"math/big"
	"sync"
	"time"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

const minNativeGroupMutationQuietPeriod = 250 * time.Millisecond
const maxNativeGroupMutationQuietPeriod = 60 * time.Second
const maxNativeGroupMutationJitter = 10 * time.Second

type nativeGroupMutationPacer struct {
	mu            sync.Mutex
	lastCompleted time.Time
	now           func() time.Time
	sleep         func(context.Context, time.Duration) error
	jitter        func(time.Duration) time.Duration
}

func newNativeGroupMutationPacer() *nativeGroupMutationPacer {
	return &nativeGroupMutationPacer{
		now:    time.Now,
		sleep:  sleepWithContext,
		jitter: randomBoundedDuration,
	}
}

func runNativeGroupMutation[T any](
	ctx context.Context,
	pacer *nativeGroupMutationPacer,
	policy *rpc.NativeGroupMutationPacing,
	mutation func() (T, error),
) (T, error) {
	var zero T
	if pacer == nil {
		return zero, errors.New("native group mutation pacer is unavailable")
	}
	quietPeriod, jitter, err := nativeGroupMutationPacingDurations(policy)
	if err != nil {
		return zero, err
	}
	pacer.mu.Lock()
	defer pacer.mu.Unlock()

	now := pacer.now()
	if !pacer.lastCompleted.IsZero() {
		nextEligible := pacer.lastCompleted.Add(quietPeriod + pacer.jitter(jitter))
		if wait := nextEligible.Sub(now); wait > 0 {
			if err := pacer.sleep(ctx, wait); err != nil {
				return zero, err
			}
		}
	}
	result, mutationErr := mutation()
	pacer.lastCompleted = pacer.now()
	return result, mutationErr
}

func runNativeGroupMutationVoid(
	ctx context.Context,
	pacer *nativeGroupMutationPacer,
	policy *rpc.NativeGroupMutationPacing,
	mutation func() error,
) error {
	_, err := runNativeGroupMutation(ctx, pacer, policy, func() (struct{}, error) {
		return struct{}{}, mutation()
	})
	return err
}

func nativeGroupMutationPacingDurations(
	policy *rpc.NativeGroupMutationPacing,
) (time.Duration, time.Duration, error) {
	if policy == nil {
		return 0, 0, errors.New("native group mutation pacing is required")
	}
	quietPeriod := time.Duration(policy.QuietPeriodMS) * time.Millisecond
	jitter := time.Duration(policy.JitterMS) * time.Millisecond
	if quietPeriod < minNativeGroupMutationQuietPeriod || quietPeriod > maxNativeGroupMutationQuietPeriod {
		return 0, 0, errors.New("native group mutation quietPeriodMs is outside the supported range")
	}
	if jitter < 0 || jitter > maxNativeGroupMutationJitter {
		return 0, 0, errors.New("native group mutation jitterMs is outside the supported range")
	}
	return quietPeriod, jitter, nil
}

func sleepWithContext(ctx context.Context, delay time.Duration) error {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func randomBoundedDuration(max time.Duration) time.Duration {
	if max <= 0 {
		return 0
	}
	value, err := cryptorand.Int(cryptorand.Reader, big.NewInt(int64(max)))
	if err != nil {
		return 0
	}
	return time.Duration(value.Int64())
}
