package daemon

import (
	"fmt"
	"strings"
	"time"

	"go.mau.fi/whatsmeow/types"
)

// The display label belongs in FullName. Putting its surname/suffix in the
// structured FirstName can make a primary phone append its existing family
// name again. Keep the full label unchanged and use its leading name component.
func contactFirstName(contactName string) string {
	parts := strings.Fields(contactName)
	if len(parts) == 0 {
		return ""
	}
	return parts[0]
}

func contactMatchesSavedFields(contact types.ContactInfo, fullName, firstName string, requestedSync, observedSync *bool) bool {
	return contact.Found && strings.TrimSpace(contact.FullName) == fullName &&
		strings.TrimSpace(contact.FirstName) == firstName &&
		(requestedSync == nil || observedSync != nil && *observedSync == *requestedSync)
}

// Called with profileLookupMu held. Never query WhatsApp for an already learned name.
func (s *Server) profileLookupCandidates(now time.Time, requested []types.JID, hasName func(types.JID) bool) []types.JID {
	if s.profileLookupAfter == nil {
		s.profileLookupAfter = make(map[types.JID]time.Time)
	}
	for jid, after := range s.profileLookupAfter {
		if !now.Before(after) {
			delete(s.profileLookupAfter, jid)
		}
	}
	if now.Before(s.profileRateLimitUntil) {
		return nil
	}
	missing := make([]types.JID, 0, len(requested))
	for _, jid := range requested {
		if hasName(jid) || now.Before(s.profileLookupAfter[jid]) {
			continue
		}
		// Bound negative-cache memory without dropping active rate limits.
		if len(s.profileLookupAfter) >= 4096 {
			break
		}
		s.profileLookupAfter[jid] = now.Add(15 * time.Minute)
		missing = append(missing, jid)
	}
	return missing
}

// Refresh only the contact app-state collection using whatsmeow's verified
// snapshot path. An ambiguous acknowledged write is read back before resending.
func saveContactWithRecovery(send, refresh func() error, matches func() bool) error {
	err := send()
	if err != nil {
		message := err.Error()
		if !strings.Contains(message, "mismatching LTHash") && !strings.Contains(message, "409") &&
			!strings.Contains(message, "failed to fetch app state after sending update") {
			return err
		}
		if refreshErr := refresh(); refreshErr != nil {
			return fmt.Errorf("contact app-state recovery failed: %w (original write: %v)", refreshErr, err)
		}
		if matches() {
			return nil
		}
		if err = send(); err != nil {
			return err
		}
	}
	if !matches() {
		return fmt.Errorf("contact save was not confirmed by address-book readback")
	}
	return nil
}
