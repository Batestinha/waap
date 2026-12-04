package daemon

import (
	"context"
	"errors"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/proto/waServerSync"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/proto"
)

func TestContactRemovalEncodesOnlyExistingSignedAliases(t *testing.T) {
	ctx := context.Background()
	fixture := &contactMutationStore{macs: make(map[string][]byte)}
	processor := appstate.NewProcessor(&store.Device{AppStateKeys: fixture, AppState: fixture}, waLog.Noop)
	key := []byte{1, 2, 3}
	pn := types.NewJID("351900000001", types.DefaultUserServer)
	lid := types.NewJID("100000000000021", types.HiddenUserServer)
	patch := buildRemoveContactPatch(pn, pn, lid)
	if len(patch.Mutations) != 2 {
		t.Fatalf("want two distinct aliases, got %d", len(patch.Mutations))
	}

	apply := func(state appstate.HashState, patch appstate.PatchInfo) ([]appstate.Mutation, appstate.HashState) {
		t.Helper()
		wire, err := processor.EncodePatch(ctx, key, state, patch)
		if err != nil {
			t.Fatal(err)
		}
		var nativePatch waServerSync.SyncdPatch
		if err = proto.Unmarshal(wire, &nativePatch); err != nil {
			t.Fatal(err)
		}
		nativePatch.Version = &waServerSync.SyncdVersion{Version: proto.Uint64(state.Version + 1)}
		mutations, next, err := processor.DecodePatches(ctx, &appstate.PatchList{
			Name: patch.Type, Patches: []*waServerSync.SyncdPatch{&nativePatch},
		}, state, true)
		if err != nil {
			t.Fatal(err)
		}
		return mutations, next
	}
	_, state := apply(appstate.HashState{}, buildSaveContactPatch(pn, "Fixture Person", pn, lid))
	mutations, cleared := apply(state, patch)
	if len(mutations) != 1 || mutations[0].Operation != waServerSync.SyncdMutation_REMOVE ||
		mutations[0].Index[1] != pn.String() || cleared.Hash != [128]byte{} {
		t.Fatalf("expected a signed removal of the saved phone index, got %+v", mutations)
	}
	if _, err := processor.EncodePatch(ctx, key, cleared, patch); !errors.Is(err, appstate.ErrNoAppStateMutations) {
		t.Fatalf("duplicate removal should produce no patch, got %v", err)
	}
}

type contactMutationStore struct {
	store.AppStateStore
	store.AppStateSyncKeyStore
	macs map[string][]byte
}

func (s *contactMutationStore) GetAppStateSyncKey(context.Context, []byte) (*store.AppStateSyncKey, error) {
	return &store.AppStateSyncKey{Data: []byte("fixture key material")}, nil
}

func (s *contactMutationStore) PutAppStateVersion(context.Context, string, uint64, [128]byte) error {
	return nil
}

func (s *contactMutationStore) GetAppStateMutationMAC(_ context.Context, _ string, index []byte) ([]byte, error) {
	return s.macs[string(index)], nil
}

func (s *contactMutationStore) PutAppStateMutationMACs(_ context.Context, _ string, _ uint64, mutations []store.AppStateMutationMAC) error {
	for _, mutation := range mutations {
		s.macs[string(mutation.IndexMAC)] = mutation.ValueMAC
	}
	return nil
}

func (s *contactMutationStore) DeleteAppStateMutationMACs(_ context.Context, _ string, indices [][]byte) error {
	for _, index := range indices {
		delete(s.macs, string(index))
	}
	return nil
}

func TestContactPatchDoesNotRepeatSurnameInStructuredFirstName(t *testing.T) {
	for _, tc := range []struct{ label, first string }{
		{"Fixture Person (Escalada)", "Fixture"},
		{"Ana Maria da Costa (Escalada)", "Ana"},
		{"Ana\u00a0Rocha (Escalada)", "Ana"},
		{"李小龍", "李小龍"},
		{"Mononym", "Mononym"},
	} {
		t.Run(tc.label, func(t *testing.T) {
			jid := types.NewJID("351900000001", types.DefaultUserServer)
			action := buildSaveContactPatch(jid, tc.label, jid, types.EmptyJID).Mutations[0].Value.GetContactAction()
			if action.GetFullName() != tc.label || action.GetFirstName() != tc.first {
				t.Fatalf("unexpected contact fields: %q / %q", action.GetFullName(), action.GetFirstName())
			}
		})
	}
}

func TestContactReadbackRequiresBothNameFields(t *testing.T) {
	label := "Fixture Person (Escalada)"
	contact := types.ContactInfo{Found: true, FirstName: label, FullName: label}
	if contactMatchesSavedFields(contact, label, "Fixture", nil, nil) {
		t.Fatal("a full-label first-name field must not confirm a repaired contact")
	}
	contact.FirstName = "Fixture"
	if !contactMatchesSavedFields(contact, label, "Fixture", nil, nil) {
		t.Fatal("correct structured contact fields were not confirmed")
	}
	contact.FullName += " Person (Escalada)"
	if contactMatchesSavedFields(contact, label, "Fixture", nil, nil) {
		t.Fatal("a duplicated full name must not confirm a repaired contact")
	}
}

func TestStructuredContactReadbackRequiresTheRequestedSyncFlag(t *testing.T) {
	contact := types.ContactInfo{Found: true, FirstName: "Ana Maria", FullName: "Ana Maria Rocha"}
	for _, test := range []struct {
		name        string
		firstName   string
		observed    *bool
		wantMatched bool
	}{
		{"WhatsApp-only contact", "Ana Maria", proto.Bool(false), true},
		{"phone address book", "Ana Maria", proto.Bool(true), false},
		{"sync choice unknown", "Ana Maria", nil, false},
		{"first name truncated", "Ana", proto.Bool(false), false},
	} {
		t.Run(test.name, func(t *testing.T) {
			got := contactMatchesSavedFields(contact, "Ana Maria Rocha", test.firstName, proto.Bool(false), test.observed)
			if got != test.wantMatched {
				t.Fatalf("readback matched = %v, want %v", got, test.wantMatched)
			}
		})
	}
}

func TestContactProfileLookupUsesNamesNegativeCacheAndRateLimit(t *testing.T) {
	s := &Server{}
	now := time.Unix(1000, 0)
	known := types.NewJID("123", types.DefaultUserServer)
	missing := types.NewJID("456", types.DefaultUserServer)
	hasName := func(jid types.JID) bool { return jid == known }
	first := s.profileLookupCandidates(now, []types.JID{known, missing, missing}, hasName)
	if len(first) != 1 || first[0] != missing {
		t.Fatalf("unexpected lookup: %v", first)
	}
	if len(s.profileLookupCandidates(now.Add(time.Minute), []types.JID{missing}, hasName)) != 0 {
		t.Fatal("repeated negative lookup")
	}
	s.profileRateLimitUntil = now.Add(30 * time.Minute)
	if len(s.profileLookupCandidates(now.Add(16*time.Minute), []types.JID{missing}, hasName)) != 0 {
		t.Fatal("ignored 429 cooldown")
	}
	if len(s.profileLookupCandidates(now.Add(31*time.Minute), []types.JID{missing}, hasName)) != 1 {
		t.Fatal("lookup did not resume")
	}
}

func TestContactSaveRecovery(t *testing.T) {
	for _, tc := range []struct {
		name                     string
		firstErr                 error
		refreshErr               error
		appliedOnRefresh         bool
		readback                 bool
		wantSends, wantRefreshes int
		wantError                bool
	}{
		{"confirmed", nil, nil, false, true, 1, 0, false},
		{"unconfirmed", nil, nil, false, false, 1, 0, true},
		{"409", errors.New("409 conflict"), nil, false, true, 2, 1, false},
		{"LTHash", errors.New("mismatching LTHash"), nil, false, true, 2, 1, false},
		{"already applied", errors.New("failed to fetch app state after sending update"), nil, true, true, 1, 1, false},
		{"invalid snapshot", errors.New("409"), errors.New("invalid MAC"), false, false, 1, 1, true},
		{"unrelated", errors.New("disconnected"), nil, false, false, 1, 0, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sends, refreshes := 0, 0
			err := saveContactWithRecovery(func() error {
				sends++
				if sends == 1 {
					return tc.firstErr
				}
				return nil
			},
				func() error { refreshes++; return tc.refreshErr },
				func() bool {
					if refreshes > 0 && sends == 1 {
						return tc.appliedOnRefresh
					}
					return tc.readback
				})
			if (err != nil) != tc.wantError || sends != tc.wantSends || refreshes != tc.wantRefreshes {
				t.Fatalf("err=%v sends=%d refreshes=%d", err, sends, refreshes)
			}
		})
	}
}
