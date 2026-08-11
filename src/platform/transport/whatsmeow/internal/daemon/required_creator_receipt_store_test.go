package daemon

import (
	"context"
	"errors"
	"testing"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

type memoryRequiredCreatorReceiptRegistry struct {
	receipts map[string]requiredCreatorAddReceipt
}

func newMemoryRequiredCreatorReceiptRegistry() *memoryRequiredCreatorReceiptRegistry {
	return &memoryRequiredCreatorReceiptRegistry{receipts: map[string]requiredCreatorAddReceipt{}}
}

func (m *memoryRequiredCreatorReceiptRegistry) ClaimRequiredCreatorAdd(
	_ context.Context,
	accountID string,
	idempotencyKey string,
	_ string,
	creatorWID string,
	payloadSHA256 string,
	claimToken string,
) (requiredCreatorAddReceipt, error) {
	key := accountID + "|" + idempotencyKey
	if receipt, found := m.receipts[key]; found {
		if receipt.PayloadSHA256 != payloadSHA256 || receipt.Response.ParticipantWID != creatorWID {
			return requiredCreatorAddReceipt{}, errors.New("idempotency conflict")
		}
		receipt.NewlyInserted = false
		return receipt, nil
	}
	receipt := requiredCreatorAddReceipt{
		State:            "claimed",
		NewlyInserted:    true,
		PayloadSHA256:    payloadSHA256,
		ClaimTokenSHA256: requiredCreatorClaimTokenSHA256(claimToken),
		Response: rpc.RequiredGroupCreatorAddResult{
			ParticipantWID: creatorWID,
		},
	}
	m.receipts[key] = receipt
	return receipt, nil
}

func (m *memoryRequiredCreatorReceiptRegistry) BeginRequiredCreatorAdd(
	_ context.Context,
	accountID string,
	idempotencyKey string,
	payloadSHA256 string,
	claimToken string,
) error {
	key := accountID + "|" + idempotencyKey
	receipt, found := m.receipts[key]
	if !found || receipt.State != "claimed" || receipt.PayloadSHA256 != payloadSHA256 ||
		receipt.ClaimTokenSHA256 != requiredCreatorClaimTokenSHA256(claimToken) {
		return errors.New("claim token unavailable")
	}
	receipt.State = "executing"
	receipt.ClaimTokenSHA256 = ""
	m.receipts[key] = receipt
	return nil
}

func (m *memoryRequiredCreatorReceiptRegistry) CompleteRequiredCreatorAdd(
	_ context.Context,
	accountID string,
	idempotencyKey string,
	payloadSHA256 string,
	response rpc.RequiredGroupCreatorAddResult,
) (requiredCreatorAddReceipt, error) {
	key := accountID + "|" + idempotencyKey
	receipt, found := m.receipts[key]
	if !found || receipt.State != "executing" || receipt.PayloadSHA256 != payloadSHA256 {
		return requiredCreatorAddReceipt{}, errors.New("execution fence unavailable")
	}
	response.Replayed = false
	receipt.State = "completed"
	receipt.Outcome = response.Status
	receipt.Response = response
	m.receipts[key] = receipt
	return receipt, nil
}

func TestRequiredCreatorClaimReplayNeverExposesMutationAuthorization(t *testing.T) {
	registry := newMemoryRequiredCreatorReceiptRegistry()
	first, err := registry.ClaimRequiredCreatorAdd(
		context.Background(), "account", "key", "child@g.us", "creator@s.whatsapp.net", "payload", "secret",
	)
	if err != nil {
		t.Fatalf("first claim: %v", err)
	}
	fresh := requiredCreatorClaimResult(first, "secret")
	if fresh.Status != "claimed" || fresh.ClaimToken != "secret" {
		t.Fatalf("fresh claim = %#v", fresh)
	}
	replayed, err := registry.ClaimRequiredCreatorAdd(
		context.Background(), "account", "key", "child@g.us", "creator@s.whatsapp.net", "payload", "other",
	)
	if err != nil {
		t.Fatalf("replay claim: %v", err)
	}
	ambiguous := requiredCreatorClaimResult(replayed, "other")
	if ambiguous.Status != "outcome_ambiguous" || ambiguous.ClaimToken != "" {
		t.Fatalf("unfinished replay exposed authorization = %#v", ambiguous)
	}
	if _, err := registry.ClaimRequiredCreatorAdd(
		context.Background(), "account", "key", "other@g.us", "other@s.whatsapp.net", "different", "third",
	); err == nil {
		t.Fatal("same idempotency key accepted a different payload")
	}
}

func TestRequiredCreatorExecutionFencePrecedesMutationAndCompletedResultReplays(t *testing.T) {
	registry := newMemoryRequiredCreatorReceiptRegistry()
	claimed, err := registry.ClaimRequiredCreatorAdd(
		context.Background(), "account", "key", "child@g.us", "creator@s.whatsapp.net", "payload", "secret",
	)
	if err != nil || !claimed.NewlyInserted {
		t.Fatalf("claim = %#v, %v", claimed, err)
	}
	mutationCalls := 0
	if _, err := executeRequiredCreatorAddClaim(
		context.Background(), registry, "account", "key", "creator@s.whatsapp.net", "payload", "wrong-token",
		func() (rpc.RequiredGroupCreatorAddResult, error) {
			mutationCalls++
			return rpc.RequiredGroupCreatorAddResult{}, nil
		},
	); err == nil || mutationCalls != 0 {
		t.Fatalf("wrong token reached mutation: calls %d, error %v", mutationCalls, err)
	}
	result, err := executeRequiredCreatorAddClaim(
		context.Background(), registry, "account", "key", "creator@s.whatsapp.net", "payload", "secret",
		func() (rpc.RequiredGroupCreatorAddResult, error) {
			mutationCalls++
			if registry.receipts["account|key"].State != "executing" {
				t.Fatal("external mutation ran before durable executing fence")
			}
			return rpc.RequiredGroupCreatorAddResult{
				ParticipantWID: "creator@s.whatsapp.net",
				Status:         "invited",
				StatusCode:     403,
				IsInviteV4Sent: true,
			}, nil
		},
	)
	if err != nil || result.Status != "invited" || mutationCalls != 1 {
		t.Fatalf("execute = %#v, calls %d, error %v", result, mutationCalls, err)
	}
	if _, err := executeRequiredCreatorAddClaim(
		context.Background(), registry, "account", "key", "creator@s.whatsapp.net", "payload", "secret",
		func() (rpc.RequiredGroupCreatorAddResult, error) {
			mutationCalls++
			return rpc.RequiredGroupCreatorAddResult{}, nil
		},
	); err == nil || mutationCalls != 1 {
		t.Fatalf("consumed token remutated: calls %d, error %v", mutationCalls, err)
	}
	replayed, err := registry.ClaimRequiredCreatorAdd(
		context.Background(), "account", "key", "child@g.us", "creator@s.whatsapp.net", "payload", "other",
	)
	if err != nil {
		t.Fatalf("read completed claim: %v", err)
	}
	response := requiredCreatorClaimResult(replayed, "other")
	if response.Status != "completed" || response.Result == nil ||
		response.Result.Status != "invited" || !response.Result.Replayed || response.ClaimToken != "" {
		t.Fatalf("completed replay = %#v", response)
	}
}

func TestRequiredCreatorAmbiguousExecutionNeverRemutates(t *testing.T) {
	registry := newMemoryRequiredCreatorReceiptRegistry()
	_, err := registry.ClaimRequiredCreatorAdd(
		context.Background(), "account", "key", "child@g.us", "creator@s.whatsapp.net", "payload", "secret",
	)
	if err != nil {
		t.Fatalf("claim: %v", err)
	}
	result, err := executeRequiredCreatorAddClaim(
		context.Background(), registry, "account", "key", "creator@s.whatsapp.net", "payload", "secret",
		func() (rpc.RequiredGroupCreatorAddResult, error) {
			return rpc.RequiredGroupCreatorAddResult{}, errors.New("connection dropped after IQ")
		},
	)
	if err != nil || result.Status != "outcome_ambiguous" {
		t.Fatalf("ambiguous execution = %#v, %v", result, err)
	}
	replayed, err := registry.ClaimRequiredCreatorAdd(
		context.Background(), "account", "key", "child@g.us", "creator@s.whatsapp.net", "payload", "other",
	)
	if err != nil {
		t.Fatalf("replay ambiguous claim: %v", err)
	}
	response := requiredCreatorClaimResult(replayed, "other")
	if response.Status != "outcome_ambiguous" || response.ClaimToken != "" {
		t.Fatalf("ambiguous replay = %#v", response)
	}
}
