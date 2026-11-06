package daemon

import (
	"context"
	"go.mau.fi/whatsmeow/types"
	"time"
)

func (s *Server) privateQuoteDestinationMatches(source parsedSerializedMessageID, target types.JID) bool {
	if source.fromMe || source.chat.Server != types.GroupServer || target.Server == types.GroupServer || source.sender.IsEmpty() {
		return false
	}
	sender := source.sender.ToNonAD()
	target = target.ToNonAD()
	if sender == target {
		return true
	}
	if s.client == nil || s.client.Store == nil || s.client.Store.LIDs == nil {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if sender.Server == types.HiddenUserServer {
		pn, err := s.client.Store.LIDs.GetPNForLID(ctx, sender)
		return err == nil && pn.ToNonAD() == target
	}
	lid, err := s.client.Store.LIDs.GetLIDForPN(ctx, sender)
	return err == nil && lid.ToNonAD() == target
}
