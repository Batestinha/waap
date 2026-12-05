// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
package whatsmeow

import "context"

type outboundRequestClockKey struct{}

// WithOutboundRequestClock paces explicit operations on this context, including
// follow-up IQs, retries and media requests. Background socket maintenance uses
// independent contexts and can continue receiving and acknowledging messages.
func WithOutboundRequestClock(ctx context.Context, acquire func(context.Context) error) context.Context {
	return context.WithValue(ctx, outboundRequestClockKey{}, acquire)
}
func waitForOutboundSlot(ctx context.Context) error {
	if acquire, ok := ctx.Value(outboundRequestClockKey{}).(func(context.Context) error); ok {
		return acquire(ctx)
	}
	return nil
}
