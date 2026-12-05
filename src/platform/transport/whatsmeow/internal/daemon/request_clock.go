package daemon

import (
	"context"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

const nativeInterval = 3 * time.Second

// CreateNativeClock shares the same grant and Redis expiry with Cloud and the
// linked JS transports. A standalone fixture without Redis uses one local clock.
func CreateNativeClock(redisURL string) (func(context.Context) error, func() error, error) {
	var redisClient *redis.Client
	if redisURL != "" {
		opts, err := redis.ParseURL(redisURL)
		if err != nil {
			return nil, nil, err
		}
		opts.MaxRetries = -1
		opts.ReadTimeout = 4 * time.Second
		opts.DialTimeout = 4 * time.Second
		redisClient = redis.NewClient(opts)
	}
	var mu sync.Mutex
	var next time.Time
	take := func(ctx context.Context) (time.Duration, error) {
		if redisClient != nil {
			const script = "local t=redis.call('PTTL',KEYS[1]); if t==-1 then return redis.error_reply('Invalid native request clock') end; if t>0 then return t end; redis.call('SET',KEYS[1],'1','PX',ARGV[1]); return 0"
			ms, err := redisClient.Eval(ctx, script, []string{"wabp:native-request-clock:v1"}, nativeInterval.Milliseconds()).Int64()
			return time.Duration(ms) * time.Millisecond, err
		}
		mu.Lock()
		defer mu.Unlock()
		now := time.Now()
		if wait := next.Sub(now); wait > 0 {
			return wait, nil
		}
		next = now.Add(nativeInterval)
		return 0, nil
	}
	acquire := func(ctx context.Context) error {
		for {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			wait, err := take(ctx)
			if err != nil || wait == 0 {
				return err
			}
			timer := time.NewTimer(wait)
			select {
			case <-timer.C:
			case <-ctx.Done():
				timer.Stop()
				return ctx.Err()
			}
		}
	}
	closeClock := func() error {
		if redisClient != nil {
			return redisClient.Close()
		}
		return nil
	}
	return acquire, closeClock, nil
}
