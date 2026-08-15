package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"go.mau.fi/whatsmeow"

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
	mode rpc.RequiredGroupCreatorAddClaimMode,
	childChatID string,
	creatorIdentityID string,
	providerWID string,
	payloadSHA256 string,
	claimToken string,
) (requiredCreatorAddReceipt, error) {
	if err := validateRequiredCreatorAddPrincipal(
		idempotencyKey,
		childChatID,
		creatorIdentityID,
		payloadSHA256,
	); err != nil {
		return requiredCreatorAddReceipt{}, err
	}
	key := accountID + "|" + idempotencyKey
	if receipt, found := m.receipts[key]; found {
		if receipt.ChildChatID != childChatID ||
			(receipt.CreatorIdentityID != "" && receipt.CreatorIdentityID != creatorIdentityID) {
			return requiredCreatorAddReceipt{}, errors.New("idempotency conflict")
		}
		if receipt.State == "claimed" {
			receipt.CreatorIdentityID = creatorIdentityID
			receipt.PayloadSHA256 = payloadSHA256
			receipt.ClaimTokenSHA256 = requiredCreatorClaimTokenSHA256(claimToken)
			receipt.ExecutionAuthorized = true
			m.receipts[key] = receipt
		}
		return receipt, nil
	}
	if mode == rpc.RequiredGroupCreatorAddRearmExistingOnly {
		return requiredCreatorAddReceipt{State: "absent"}, nil
	}
	receipt := requiredCreatorAddReceipt{
		State:               "claimed",
		ExecutionAuthorized: true,
		ChildChatID:         childChatID,
		CreatorIdentityID:   creatorIdentityID,
		ProviderWID:         providerWID,
		PayloadSHA256:       payloadSHA256,
		ClaimTokenSHA256:    requiredCreatorClaimTokenSHA256(claimToken),
		Response: rpc.RequiredGroupCreatorAddResult{
			CreatorIdentityID: creatorIdentityID,
			ProviderWID:       providerWID,
		},
	}
	m.receipts[key] = receipt
	return receipt, nil
}

func (m *memoryRequiredCreatorReceiptRegistry) BeginRequiredCreatorAdd(
	_ context.Context,
	accountID string,
	idempotencyKey string,
	childChatID string,
	creatorIdentityID string,
	providerWID string,
	payloadSHA256 string,
	claimToken string,
) error {
	if err := validateRequiredCreatorAddPrincipal(
		idempotencyKey,
		childChatID,
		creatorIdentityID,
		payloadSHA256,
	); err != nil {
		return err
	}
	key := accountID + "|" + idempotencyKey
	receipt, found := m.receipts[key]
	if !found || receipt.State != "claimed" || receipt.ChildChatID != childChatID ||
		receipt.CreatorIdentityID != creatorIdentityID || receipt.ProviderWID != providerWID ||
		receipt.PayloadSHA256 != payloadSHA256 ||
		receipt.ClaimTokenSHA256 != requiredCreatorClaimTokenSHA256(claimToken) {
		return errors.New("claim token unavailable")
	}
	receipt.State = "executing"
	receipt.ExecutionAuthorized = false
	receipt.ClaimTokenSHA256 = ""
	m.receipts[key] = receipt
	return nil
}

func (m *memoryRequiredCreatorReceiptRegistry) CompleteRequiredCreatorAdd(
	_ context.Context,
	accountID string,
	idempotencyKey string,
	childChatID string,
	creatorIdentityID string,
	providerWID string,
	payloadSHA256 string,
	response rpc.RequiredGroupCreatorAddResult,
) (requiredCreatorAddReceipt, error) {
	key := accountID + "|" + idempotencyKey
	receipt, found := m.receipts[key]
	if !found || receipt.State != "executing" || receipt.ChildChatID != childChatID ||
		receipt.CreatorIdentityID != creatorIdentityID || receipt.ProviderWID != providerWID ||
		receipt.PayloadSHA256 != payloadSHA256 || response.CreatorIdentityID != creatorIdentityID ||
		response.ProviderWID != providerWID {
		return requiredCreatorAddReceipt{}, errors.New("execution fence unavailable")
	}
	response.Replayed = false
	receipt.State = "completed"
	receipt.Outcome = response.Status
	receipt.Response = response
	m.receipts[key] = receipt
	return receipt, nil
}

func requiredCreatorTestPrincipal() (string, string, string) {
	childChatID := "child@g.us"
	creatorIdentityID := "identity-123"
	return requiredCreatorAddIdempotencyKey(childChatID, creatorIdentityID),
		childChatID,
		creatorIdentityID
}

func TestParseRequiredCreatorProviderJIDAcceptsOnlyNormalizedPrivateUsers(t *testing.T) {
	for _, accepted := range []string{
		"351928338869@s.whatsapp.net",
		"118000720031768@lid",
	} {
		if _, err := parseRequiredCreatorProviderJID(accepted); err != nil {
			t.Fatalf("normalized private provider %q rejected: %v", accepted, err)
		}
	}
	for _, rejected := range []string{
		"120363428998815595@g.us",
		"status@broadcast",
		"351928338869@c.us",
		"351928338869:12@s.whatsapp.net",
	} {
		if _, err := parseRequiredCreatorProviderJID(rejected); err == nil {
			t.Fatalf("non-private or non-normalized provider %q accepted", rejected)
		}
	}
}

func TestRequiredCreatorRearmExistingOnlyNeverCreatesAnAbsentReceipt(t *testing.T) {
	registry := newMemoryRequiredCreatorReceiptRegistry()
	key, child, identityID := requiredCreatorTestPrincipal()
	payload := requiredCreatorAddPayloadSHA256(child, identityID)
	for attempt := 0; attempt < 2; attempt++ {
		receipt, err := registry.ClaimRequiredCreatorAdd(
			context.Background(),
			"account",
			key,
			rpc.RequiredGroupCreatorAddRearmExistingOnly,
			child,
			identityID,
			"creator@s.whatsapp.net",
			payload,
			"recovery-token",
		)
		if err != nil || receipt.State != "absent" || receipt.ExecutionAuthorized {
			t.Fatalf("recovery-only absent claim %d = %#v, %v", attempt, receipt, err)
		}
		claimResult := requiredCreatorClaimResult(receipt, "must-not-be-exposed")
		if claimResult.Status != "absent" || claimResult.ClaimToken != "" ||
			claimResult.ProviderWID != "" || claimResult.CreatorIdentityID != "" {
			t.Fatalf("recovery-only absent response exposed authorization: %#v", claimResult)
		}
		if len(registry.receipts) != 0 {
			t.Fatalf("recovery-only absent claim %d created durable authorization", attempt)
		}
	}
	created, err := registry.ClaimRequiredCreatorAdd(
		context.Background(),
		"account",
		key,
		rpc.RequiredGroupCreatorAddCreateOrRearm,
		child,
		identityID,
		"creator@s.whatsapp.net",
		payload,
		"creation-token",
	)
	if err != nil || created.State != "claimed" || !created.ExecutionAuthorized {
		t.Fatalf("explicit create-or-rearm claim = %#v, %v", created, err)
	}
}

func TestRequiredCreatorClaimedRecoveryRotatesAuthorizationAndFreezesProvider(t *testing.T) {
	registry := newMemoryRequiredCreatorReceiptRegistry()
	key, child, identityID := requiredCreatorTestPrincipal()
	payload := requiredCreatorAddPayloadSHA256(child, identityID)
	first, err := registry.ClaimRequiredCreatorAdd(
		context.Background(), "account", key, rpc.RequiredGroupCreatorAddCreateOrRearm, child, identityID,
		"creator@s.whatsapp.net", payload, "secret",
	)
	if err != nil {
		t.Fatalf("first claim: %v", err)
	}
	fresh := requiredCreatorClaimResult(first, "secret")
	if fresh.Status != "claimed_pre_execute" || fresh.ClaimToken != "secret" ||
		fresh.ProviderWID != "creator@s.whatsapp.net" {
		t.Fatalf("fresh claim = %#v", fresh)
	}

	recovered, err := registry.ClaimRequiredCreatorAdd(
		context.Background(), "account", key, rpc.RequiredGroupCreatorAddCreateOrRearm, child, identityID,
		"creator-alias@lid", payload, "rotated-secret",
	)
	if err != nil {
		t.Fatalf("recover claim: %v", err)
	}
	recovery := requiredCreatorClaimResult(recovered, "rotated-secret")
	if recovery.Status != "claimed_pre_execute" || recovery.ClaimToken != "rotated-secret" ||
		recovery.ProviderWID != "creator@s.whatsapp.net" {
		t.Fatalf("recovered claim did not preserve the frozen provider = %#v", recovery)
	}
	if err := registry.BeginRequiredCreatorAdd(
		context.Background(), "account", key, child, identityID,
		"creator@s.whatsapp.net", payload, "secret",
	); err == nil {
		t.Fatal("rotated-away token crossed the execution fence")
	}
	if err := registry.BeginRequiredCreatorAdd(
		context.Background(), "account", key, child, identityID,
		"creator@s.whatsapp.net", payload, "rotated-secret",
	); err != nil {
		t.Fatalf("latest token did not cross execution fence: %v", err)
	}
	if _, err := registry.ClaimRequiredCreatorAdd(
		context.Background(), "account", key, rpc.RequiredGroupCreatorAddCreateOrRearm, "other@g.us", identityID,
		"creator@s.whatsapp.net", requiredCreatorAddPayloadSHA256("other@g.us", identityID), "third",
	); err == nil {
		t.Fatal("same idempotency key accepted a different child")
	}
}

func TestRequiredCreatorExecutionFencePrecedesMutationAndCompletedResultReplays(t *testing.T) {
	registry := newMemoryRequiredCreatorReceiptRegistry()
	key, child, identityID := requiredCreatorTestPrincipal()
	providerWID := "creator@s.whatsapp.net"
	payload := requiredCreatorAddPayloadSHA256(child, identityID)
	claimed, err := registry.ClaimRequiredCreatorAdd(
		context.Background(), "account", key, rpc.RequiredGroupCreatorAddCreateOrRearm, child, identityID, providerWID, payload, "secret",
	)
	if err != nil || !claimed.ExecutionAuthorized {
		t.Fatalf("claim = %#v, %v", claimed, err)
	}
	mutationCalls := 0
	if _, err := executeRequiredCreatorAddClaim(
		context.Background(), registry, "account", key, child, identityID,
		providerWID, payload, "wrong-token",
		func() (rpc.RequiredGroupCreatorAddResult, error) {
			mutationCalls++
			return rpc.RequiredGroupCreatorAddResult{}, nil
		},
	); err == nil || mutationCalls != 0 {
		t.Fatalf("wrong token reached mutation: calls %d, error %v", mutationCalls, err)
	}
	result, err := executeRequiredCreatorAddClaim(
		context.Background(), registry, "account", key, child, identityID,
		providerWID, payload, "secret",
		func() (rpc.RequiredGroupCreatorAddResult, error) {
			mutationCalls++
			if registry.receipts["account|"+key].State != "executing" {
				t.Fatal("external mutation ran before durable executing fence")
			}
			return rpc.RequiredGroupCreatorAddResult{
				CreatorIdentityID:    identityID,
				ProviderWID:          providerWID,
				Status:               "invited",
				StatusCode:           403,
				ActionReason:         rpc.RequiredGroupCreatorActionPrivacyRestriction,
				InviteDeliveryStatus: rpc.RequiredGroupCreatorInviteDeliverySent,
				IsInviteV4Sent:       true,
			}, nil
		},
	)
	if err != nil || result.Status != "invited" || mutationCalls != 1 {
		t.Fatalf("execute = %#v, calls %d, error %v", result, mutationCalls, err)
	}
	replayed, err := registry.ClaimRequiredCreatorAdd(
		context.Background(), "account", key, rpc.RequiredGroupCreatorAddCreateOrRearm, child, identityID, providerWID, payload, "other",
	)
	if err != nil {
		t.Fatalf("read completed claim: %v", err)
	}
	response := requiredCreatorClaimResult(replayed, "other")
	if response.Status != "completed" || response.Result == nil ||
		response.Result.Status != "invited" || !response.Result.Replayed ||
		response.Result.ActionReason != rpc.RequiredGroupCreatorActionPrivacyRestriction ||
		response.Result.InviteDeliveryStatus != rpc.RequiredGroupCreatorInviteDeliverySent ||
		response.ClaimToken != "" {
		t.Fatalf("completed replay = %#v", response)
	}
}

func TestRequiredCreatorTopLevelRateLimitKeepsExecutingFenceAndCannotRemutate(t *testing.T) {
	registry := newMemoryRequiredCreatorReceiptRegistry()
	key, child, identityID := requiredCreatorTestPrincipal()
	providerWID := "creator@s.whatsapp.net"
	payload := requiredCreatorAddPayloadSHA256(child, identityID)
	if _, err := registry.ClaimRequiredCreatorAdd(
		context.Background(), "account", key, rpc.RequiredGroupCreatorAddCreateOrRearm,
		child, identityID, providerWID, payload, "secret",
	); err != nil {
		t.Fatalf("claim: %v", err)
	}
	mutationCalls := 0
	_, err := executeRequiredCreatorAddClaim(
		context.Background(), registry, "account", key, child, identityID,
		providerWID, payload, "secret",
		func() (rpc.RequiredGroupCreatorAddResult, error) {
			mutationCalls++
			return rpc.RequiredGroupCreatorAddResult{}, &whatsmeow.IQError{
				Code: http.StatusTooManyRequests,
				Text: "rate-overlimit",
			}
		},
	)
	if !isRateOverLimitError(err) {
		t.Fatalf("execute error = %v, want rate over limit", err)
	}
	receipt := registry.receipts["account|"+key]
	if receipt.State != "executing" || receipt.ExecutionAuthorized {
		t.Fatalf("post-rate-limit receipt = %#v, want fenced executing", receipt)
	}
	claimResult := requiredCreatorClaimResult(receipt, "must-not-be-exposed")
	if claimResult.Status != "executing_ambiguous" || claimResult.ClaimToken != "" {
		t.Fatalf("post-rate-limit claim result = %#v", claimResult)
	}
	if _, secondErr := executeRequiredCreatorAddClaim(
		context.Background(), registry, "account", key, child, identityID,
		providerWID, payload, "secret",
		func() (rpc.RequiredGroupCreatorAddResult, error) {
			mutationCalls++
			return rpc.RequiredGroupCreatorAddResult{}, nil
		},
	); secondErr == nil || mutationCalls != 1 {
		t.Fatalf("fenced retry reached mutation: calls=%d error=%v", mutationCalls, secondErr)
	}
}

func TestRequiredCreatorRowRateLimitCompletesReceiptBeforeStructuredRejection(t *testing.T) {
	registry := newMemoryRequiredCreatorReceiptRegistry()
	key, child, identityID := requiredCreatorTestPrincipal()
	providerWID := "creator@s.whatsapp.net"
	payload := requiredCreatorAddPayloadSHA256(child, identityID)
	if _, err := registry.ClaimRequiredCreatorAdd(
		context.Background(), "account", key, rpc.RequiredGroupCreatorAddCreateOrRearm,
		child, identityID, providerWID, payload, "secret",
	); err != nil {
		t.Fatalf("claim: %v", err)
	}
	result, err := executeRequiredCreatorAddClaim(
		context.Background(), registry, "account", key, child, identityID,
		providerWID, payload, "secret",
		func() (rpc.RequiredGroupCreatorAddResult, error) {
			return rpc.RequiredGroupCreatorAddResult{
				CreatorIdentityID: identityID,
				ProviderWID:       providerWID,
				Status:            "action_required",
				StatusCode:        http.StatusTooManyRequests,
				Message:           "opaque provider rejection",
				ActionReason:      rpc.RequiredGroupCreatorActionProviderRejection,
			}, nil
		},
	)
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	receipt := registry.receipts["account|"+key]
	if receipt.State != "completed" || receipt.Response.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("completed rate-limit receipt = %#v", receipt)
	}
	recorder := httptest.NewRecorder()
	if !writeRequiredCreatorRateOverLimitResult(recorder, result) {
		t.Fatal("writeRequiredCreatorRateOverLimitResult() = false, want true")
	}
	if recorder.Code != http.StatusTooManyRequests {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusTooManyRequests)
	}
	var response rpc.ErrorResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatalf("json.Unmarshal: %v", err)
	}
	if response.Code != "rate_overlimit" || response.Outcome != "rejected" {
		t.Fatalf("structured response = %#v", response)
	}
	replayedResult := result
	replayedResult.Replayed = true
	replayRecorder := httptest.NewRecorder()
	if writeRequiredCreatorRateOverLimitResult(replayRecorder, replayedResult) {
		t.Fatal("completed replay masqueraded as a fresh provider rate limit")
	}
}

func TestRequiredCreatorInviteDeliveryFailureTruthReplaysExactly(t *testing.T) {
	for _, deliveryStatus := range []rpc.RequiredGroupCreatorInviteDeliveryStatus{
		rpc.RequiredGroupCreatorInviteDeliveryFailedBeforeSend,
		rpc.RequiredGroupCreatorInviteDeliveryOutcomeUncertain,
	} {
		t.Run(string(deliveryStatus), func(t *testing.T) {
			registry := newMemoryRequiredCreatorReceiptRegistry()
			child := "child@g.us"
			identityID := "identity-" + string(deliveryStatus)
			key := requiredCreatorAddIdempotencyKey(child, identityID)
			providerWID := "creator@s.whatsapp.net"
			payload := requiredCreatorAddPayloadSHA256(child, identityID)
			claimed, err := registry.ClaimRequiredCreatorAdd(
				context.Background(), "account", key, rpc.RequiredGroupCreatorAddCreateOrRearm,
				child, identityID, providerWID, payload, "secret",
			)
			if err != nil || !claimed.ExecutionAuthorized {
				t.Fatalf("claim = %#v, %v", claimed, err)
			}
			result, err := executeRequiredCreatorAddClaim(
				context.Background(), registry, "account", key, child, identityID,
				providerWID, payload, "secret",
				func() (rpc.RequiredGroupCreatorAddResult, error) {
					return rpc.RequiredGroupCreatorAddResult{
						CreatorIdentityID: identityID,
						ProviderWID:       providerWID,
						ProviderObservation: &rpc.RequiredGroupCreatorProviderObservation{
							JID:         "118000720031768@lid",
							PhoneNumber: providerWID,
							LID:         "118000720031768@lid",
						},
						Status:               "action_required",
						StatusCode:           http.StatusForbidden,
						ActionReason:         rpc.RequiredGroupCreatorActionPrivacyRestriction,
						InviteDeliveryStatus: deliveryStatus,
					}, nil
				},
			)
			if err != nil || result.InviteDeliveryStatus != deliveryStatus {
				t.Fatalf("execute = %#v, %v", result, err)
			}
			replayed, err := registry.ClaimRequiredCreatorAdd(
				context.Background(), "account", key, rpc.RequiredGroupCreatorAddCreateOrRearm,
				child, identityID, providerWID, payload, "rotated-secret",
			)
			replay := requiredCreatorClaimResult(replayed, "rotated-secret")
			if err != nil || replay.Result == nil ||
				replay.Result.InviteDeliveryStatus != deliveryStatus || !replay.Result.Replayed ||
				replay.Result.ProviderObservation == nil ||
				replay.Result.ProviderObservation.JID != "118000720031768@lid" ||
				replay.Result.ProviderObservation.PhoneNumber != providerWID {
				t.Fatalf("replay = %#v, %v", replay, err)
			}
		})
	}
}

func TestRequiredCreatorExecutingReceiptIsAmbiguousAndNeverRemutates(t *testing.T) {
	registry := newMemoryRequiredCreatorReceiptRegistry()
	key, child, identityID := requiredCreatorTestPrincipal()
	providerWID := "creator@s.whatsapp.net"
	payload := requiredCreatorAddPayloadSHA256(child, identityID)
	_, err := registry.ClaimRequiredCreatorAdd(
		context.Background(), "account", key, rpc.RequiredGroupCreatorAddCreateOrRearm, child, identityID, providerWID, payload, "secret",
	)
	if err != nil {
		t.Fatalf("claim: %v", err)
	}
	result, err := executeRequiredCreatorAddClaim(
		context.Background(), registry, "account", key, child, identityID,
		providerWID, payload, "secret",
		func() (rpc.RequiredGroupCreatorAddResult, error) {
			return rpc.RequiredGroupCreatorAddResult{}, errors.New("connection dropped after IQ")
		},
	)
	if err != nil || result.Status != "outcome_ambiguous" {
		t.Fatalf("ambiguous execution = %#v, %v", result, err)
	}
	replayed, err := registry.ClaimRequiredCreatorAdd(
		context.Background(), "account", key, rpc.RequiredGroupCreatorAddCreateOrRearm, child, identityID, providerWID, payload, "other",
	)
	if err != nil {
		t.Fatalf("replay ambiguous claim: %v", err)
	}
	response := requiredCreatorClaimResult(replayed, "other")
	if response.Status != "executing_ambiguous" || response.ClaimToken != "" {
		t.Fatalf("ambiguous replay = %#v", response)
	}
}
