// SPDX-License-Identifier: MPL-2.0

package whatsmeow

import (
	"context"
	"testing"
	"testing/synctest"
	"time"

	waBinary "go.mau.fi/whatsmeow/binary"
	waLog "go.mau.fi/whatsmeow/util/log"
)

func TestSlowNodeReleasesQueueAfterTenSeconds(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		release, next, closed := make(chan struct{}), make(chan struct{}), make(chan struct{})
		client := &Client{Log: waLog.Noop, nodeHandlers: map[string]nodeHandler{
			"slow": func(context.Context, *waBinary.Node) { <-release },
			"next": func(context.Context, *waBinary.Node) { close(next) },
		}}
		queue := make(chan *waBinary.Node, 2)
		queue <- &waBinary.Node{Tag: "slow"}
		queue <- &waBinary.Node{Tag: "next"}
		go client.handlerQueueLoop(ctx, ctx, queue, closed)
		defer func() {
			close(release)
			cancel()
			<-closed
		}()
		synctest.Wait()
		time.Sleep(10*time.Second - time.Nanosecond)
		synctest.Wait()
		select {
		case <-next:
			t.Fatal("queue advanced before the ten-second allowance expired")
		default:
		}
		time.Sleep(time.Nanosecond)
		synctest.Wait()
		select {
		case <-next:
		default:
			t.Fatal("a stalled node still blocks the next node after ten seconds")
		}
	})
}
