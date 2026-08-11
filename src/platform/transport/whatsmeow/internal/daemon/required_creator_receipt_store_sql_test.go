package daemon

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"io"
	"reflect"
	"strings"
	"sync"
	"testing"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

const requiredCreatorReceiptTestDriverName = "wabp-required-creator-receipt-test"

var (
	requiredCreatorReceiptTestDriverOnce sync.Once
	requiredCreatorReceiptTestDriver     = &receiptPersistenceDriver{
		stores: map[string]*receiptPersistenceState{},
	}
)

type persistedRequiredCreatorReceipt struct {
	accountID         string
	idempotencyKey    string
	childChatID       string
	creatorIdentityID string
	providerWID       string
	payloadSHA256     string
	state             string
	claimTokenHash    string
	outcome           string
	responseJSON      []byte
}

type receiptPersistenceState struct {
	mu                       sync.Mutex
	receipts                 map[string]persistedRequiredCreatorReceipt
	legacyCreatorColumn      bool
	providerColumn           bool
	creatorIdentityColumn    bool
	allowMigrationStatements bool
}

type receiptPersistenceDriver struct {
	mu        sync.Mutex
	stores    map[string]*receiptPersistenceState
	nextStore int64
}

func (d *receiptPersistenceDriver) Open(name string) (driver.Conn, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	state := d.stores[name]
	if state == nil {
		state = &receiptPersistenceState{receipts: map[string]persistedRequiredCreatorReceipt{}}
		d.stores[name] = state
	}
	return &receiptPersistenceConn{state: state}, nil
}

type receiptPersistenceConn struct {
	state *receiptPersistenceState
}

func (c *receiptPersistenceConn) Prepare(string) (driver.Stmt, error) {
	return nil, errors.New("prepared statements are not supported by the receipt persistence test driver")
}

func (c *receiptPersistenceConn) Close() error { return nil }
func (c *receiptPersistenceConn) Begin() (driver.Tx, error) {
	return receiptPersistenceTx{}, nil
}
func (c *receiptPersistenceConn) BeginTx(context.Context, driver.TxOptions) (driver.Tx, error) {
	return receiptPersistenceTx{}, nil
}

func (c *receiptPersistenceConn) ExecContext(
	_ context.Context,
	query string,
	args []driver.NamedValue,
) (driver.Result, error) {
	c.state.mu.Lock()
	defer c.state.mu.Unlock()
	switch {
	case strings.Contains(query, "CREATE TABLE wabp_required_creator_add_receipts") &&
		strings.Contains(query, "creator_wid TEXT NOT NULL"):
		c.state.legacyCreatorColumn = true
		c.state.providerColumn = false
		c.state.creatorIdentityColumn = false
		return driver.RowsAffected(0), nil
	case strings.Contains(query, "CREATE TABLE IF NOT EXISTS wabp_required_creator_add_receipts"):
		if !c.state.legacyCreatorColumn && !c.state.providerColumn {
			c.state.providerColumn = true
			c.state.creatorIdentityColumn = true
		}
		return driver.RowsAffected(0), nil
	case strings.Contains(query, "RENAME COLUMN creator_wid TO provider_wid"):
		if c.state.legacyCreatorColumn && !c.state.providerColumn {
			c.state.legacyCreatorColumn = false
			c.state.providerColumn = true
		}
		return driver.RowsAffected(0), nil
	case strings.Contains(query, "ADD COLUMN IF NOT EXISTS creator_identity_id"):
		c.state.creatorIdentityColumn = true
		return driver.RowsAffected(0), nil
	case strings.Contains(query, "INSERT INTO wabp_required_creator_add_receipts") &&
		strings.Contains(query, "creator_wid"):
		accountID := stringArgument(args, 0)
		idempotencyKey := stringArgument(args, 1)
		key := accountID + "\x00" + idempotencyKey
		c.state.receipts[key] = persistedRequiredCreatorReceipt{
			accountID:      accountID,
			idempotencyKey: idempotencyKey,
			childChatID:    stringArgument(args, 2),
			providerWID:    stringArgument(args, 3),
			payloadSHA256:  stringArgument(args, 4),
			state:          "claimed",
			claimTokenHash: stringArgument(args, 5),
		}
		return driver.RowsAffected(1), nil
	case strings.Contains(query, "INSERT INTO wabp_required_creator_add_receipts"):
		accountID := stringArgument(args, 0)
		idempotencyKey := stringArgument(args, 1)
		key := accountID + "\x00" + idempotencyKey
		if _, exists := c.state.receipts[key]; exists {
			return driver.RowsAffected(0), nil
		}
		c.state.receipts[key] = persistedRequiredCreatorReceipt{
			accountID:         accountID,
			idempotencyKey:    idempotencyKey,
			childChatID:       stringArgument(args, 2),
			creatorIdentityID: stringArgument(args, 3),
			providerWID:       stringArgument(args, 4),
			payloadSHA256:     stringArgument(args, 5),
			state:             "claimed",
			claimTokenHash:    stringArgument(args, 6),
		}
		return driver.RowsAffected(1), nil
	case strings.Contains(query, "SET creator_identity_id = COALESCE"):
		key := stringArgument(args, 0) + "\x00" + stringArgument(args, 1)
		receipt, exists := c.state.receipts[key]
		identityID := stringArgument(args, 2)
		if !exists || receipt.state != "claimed" || receipt.childChatID != stringArgument(args, 5) ||
			(receipt.creatorIdentityID != "" && receipt.creatorIdentityID != identityID) {
			return driver.RowsAffected(0), nil
		}
		if receipt.creatorIdentityID == "" {
			receipt.creatorIdentityID = identityID
		}
		receipt.payloadSHA256 = stringArgument(args, 3)
		receipt.claimTokenHash = stringArgument(args, 4)
		c.state.receipts[key] = receipt
		return driver.RowsAffected(1), nil
	case strings.Contains(query, "SET state = 'executing'"):
		key := stringArgument(args, 0) + "\x00" + stringArgument(args, 1)
		receipt, exists := c.state.receipts[key]
		if !exists || receipt.state != "claimed" || receipt.childChatID != stringArgument(args, 2) ||
			receipt.creatorIdentityID != stringArgument(args, 3) ||
			receipt.providerWID != stringArgument(args, 4) ||
			receipt.payloadSHA256 != stringArgument(args, 5) ||
			receipt.claimTokenHash != stringArgument(args, 6) {
			return driver.RowsAffected(0), nil
		}
		receipt.state = "executing"
		receipt.claimTokenHash = ""
		c.state.receipts[key] = receipt
		return driver.RowsAffected(1), nil
	case strings.Contains(query, "SET state = 'completed'"):
		key := stringArgument(args, 0) + "\x00" + stringArgument(args, 1)
		receipt, exists := c.state.receipts[key]
		if !exists || receipt.state != "executing" || receipt.childChatID != stringArgument(args, 2) ||
			receipt.creatorIdentityID != stringArgument(args, 3) ||
			receipt.providerWID != stringArgument(args, 4) ||
			receipt.payloadSHA256 != stringArgument(args, 5) {
			return driver.RowsAffected(0), nil
		}
		receipt.state = "completed"
		receipt.outcome = stringArgument(args, 6)
		receipt.responseJSON = bytesArgument(args, 7)
		c.state.receipts[key] = receipt
		return driver.RowsAffected(1), nil
	default:
		if c.state.allowMigrationStatements {
			return driver.RowsAffected(0), nil
		}
		return nil, fmt.Errorf("unexpected receipt persistence exec: %s", query)
	}
}

func (c *receiptPersistenceConn) QueryContext(
	_ context.Context,
	query string,
	args []driver.NamedValue,
) (driver.Rows, error) {
	if !strings.Contains(query, "FROM wabp_required_creator_add_receipts") {
		return nil, fmt.Errorf("unexpected receipt persistence query: %s", query)
	}
	c.state.mu.Lock()
	defer c.state.mu.Unlock()
	key := stringArgument(args, 0) + "\x00" + stringArgument(args, 1)
	receipt, exists := c.state.receipts[key]
	rows := &receiptPersistenceRows{
		columns: []string{
			"state", "child_chat_id", "creator_identity_id", "provider_wid",
			"payload_sha256", "claim_token_sha256", "outcome", "response_json",
		},
	}
	if exists {
		var identityValue driver.Value
		if receipt.creatorIdentityID != "" {
			identityValue = receipt.creatorIdentityID
		}
		rows.values = [][]driver.Value{{
			receipt.state,
			receipt.childChatID,
			identityValue,
			receipt.providerWID,
			receipt.payloadSHA256,
			receipt.claimTokenHash,
			receipt.outcome,
			receipt.responseJSON,
		}}
	}
	return rows, nil
}

type receiptPersistenceTx struct{}

func (receiptPersistenceTx) Commit() error   { return nil }
func (receiptPersistenceTx) Rollback() error { return nil }

type receiptPersistenceRows struct {
	columns []string
	values  [][]driver.Value
	index   int
}

func (r *receiptPersistenceRows) Columns() []string { return r.columns }
func (r *receiptPersistenceRows) Close() error      { return nil }
func (r *receiptPersistenceRows) Next(destination []driver.Value) error {
	if r.index >= len(r.values) {
		return io.EOF
	}
	copy(destination, r.values[r.index])
	r.index++
	return nil
}

func stringArgument(args []driver.NamedValue, index int) string {
	return args[index].Value.(string)
}

func bytesArgument(args []driver.NamedValue, index int) []byte {
	value := args[index].Value
	switch typed := value.(type) {
	case []byte:
		return append([]byte(nil), typed...)
	case string:
		return []byte(typed)
	default:
		panic(fmt.Sprintf("unexpected byte argument %T", value))
	}
}

func openReceiptPersistenceTestDB(t *testing.T) (*sql.DB, *receiptPersistenceState, string) {
	t.Helper()
	requiredCreatorReceiptTestDriverOnce.Do(func() {
		sql.Register(requiredCreatorReceiptTestDriverName, requiredCreatorReceiptTestDriver)
	})
	requiredCreatorReceiptTestDriver.mu.Lock()
	requiredCreatorReceiptTestDriver.nextStore++
	dsn := fmt.Sprintf("%s-%d", t.Name(), requiredCreatorReceiptTestDriver.nextStore)
	requiredCreatorReceiptTestDriver.mu.Unlock()
	db, err := sql.Open(requiredCreatorReceiptTestDriverName, dsn)
	if err != nil {
		t.Fatalf("open receipt persistence test db: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	requiredCreatorReceiptTestDriver.mu.Lock()
	state := requiredCreatorReceiptTestDriver.stores[dsn]
	requiredCreatorReceiptTestDriver.mu.Unlock()
	if state == nil {
		// database/sql opens lazily, so force one connection before retrieving
		// the shared persistent state used by restart assertions.
		if err := db.Ping(); err != nil {
			t.Fatalf("ping receipt persistence test db: %v", err)
		}
		requiredCreatorReceiptTestDriver.mu.Lock()
		state = requiredCreatorReceiptTestDriver.stores[dsn]
		requiredCreatorReceiptTestDriver.mu.Unlock()
	}
	return db, state, dsn
}

func reopenReceiptPersistenceTestDB(t *testing.T, dsn string) *sql.DB {
	t.Helper()
	db, err := sql.Open(requiredCreatorReceiptTestDriverName, dsn)
	if err != nil {
		t.Fatalf("reopen receipt persistence test db: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func TestSQLRequiredCreatorReceiptSurvivesRestartRotatesClaimAndReplaysExactly(t *testing.T) {
	ctx := context.Background()
	db, state, dsn := openReceiptPersistenceTestDB(t)
	firstRegistry := &sqlPollRegistry{db: db}
	key, child, identityID := requiredCreatorTestPrincipal()
	providerWID := "creator@s.whatsapp.net"
	payload := requiredCreatorAddPayloadSHA256(child, identityID)
	first, err := firstRegistry.ClaimRequiredCreatorAdd(
		ctx, "account", key, rpc.RequiredGroupCreatorAddCreateOrRearm, child, identityID, providerWID, payload, "raw-secret",
	)
	if err != nil || !first.ExecutionAuthorized || first.State != "claimed" {
		t.Fatalf("first durable claim = %#v, %v", first, err)
	}
	state.mu.Lock()
	persisted := state.receipts["account\x00"+key]
	state.mu.Unlock()
	if persisted.claimTokenHash == "raw-secret" ||
		persisted.claimTokenHash != requiredCreatorClaimTokenSHA256("raw-secret") {
		t.Fatalf("claim persisted without an exact verifier hash: %#v", persisted)
	}

	restartedDB := reopenReceiptPersistenceTestDB(t, dsn)
	restarted := &sqlPollRegistry{db: restartedDB}
	recovered, err := restarted.ClaimRequiredCreatorAdd(
		ctx, "account", key, rpc.RequiredGroupCreatorAddCreateOrRearm, child, identityID, "creator-alias@lid", payload, "rotated-secret",
	)
	if err != nil || !recovered.ExecutionAuthorized || recovered.State != "claimed" ||
		recovered.ProviderWID != providerWID {
		t.Fatalf("claimed restart recovery = %#v, %v", recovered, err)
	}
	if err := restarted.BeginRequiredCreatorAdd(
		ctx, "account", key, child, identityID, providerWID, payload, "raw-secret",
	); err == nil {
		t.Fatal("rotated-away token crossed the durable execution fence")
	}
	if err := restarted.BeginRequiredCreatorAdd(
		ctx, "account", key, child, identityID, providerWID, payload, "rotated-secret",
	); err != nil {
		t.Fatalf("latest token did not begin durable execution: %v", err)
	}

	executingDB := reopenReceiptPersistenceTestDB(t, dsn)
	executingRegistry := &sqlPollRegistry{db: executingDB}
	executing, err := executingRegistry.ClaimRequiredCreatorAdd(
		ctx, "account", key, rpc.RequiredGroupCreatorAddCreateOrRearm, child, identityID, providerWID, payload, "unused-secret",
	)
	if err != nil || executing.State != "executing" || executing.ExecutionAuthorized {
		t.Fatalf("executing restart replay = %#v, %v", executing, err)
	}
	completed, err := executingRegistry.CompleteRequiredCreatorAdd(
		ctx,
		"account",
		key,
		child,
		identityID,
		providerWID,
		payload,
		rpc.RequiredGroupCreatorAddResult{
			CreatorIdentityID: identityID,
			ProviderWID:       providerWID,
			ProviderObservation: &rpc.RequiredGroupCreatorProviderObservation{
				JID:         "118000720031768@lid",
				PhoneNumber: providerWID,
				LID:         "118000720031768@lid",
			},
			Status:               "action_required",
			StatusCode:           403,
			Message:              "private invitation delivery could not be confirmed",
			ActionReason:         rpc.RequiredGroupCreatorActionPrivacyRestriction,
			InviteDeliveryStatus: rpc.RequiredGroupCreatorInviteDeliveryOutcomeUncertain,
			IsInviteV4Sent:       false,
		},
	)
	if err != nil || completed.State != "completed" ||
		completed.Response.Status != "action_required" ||
		completed.Response.InviteDeliveryStatus != rpc.RequiredGroupCreatorInviteDeliveryOutcomeUncertain ||
		completed.Response.ProviderObservation == nil ||
		completed.Response.ProviderObservation.JID != "118000720031768@lid" ||
		completed.Response.ProviderObservation.PhoneNumber != providerWID {
		t.Fatalf("durable completion = %#v, %v", completed, err)
	}

	completedDB := reopenReceiptPersistenceTestDB(t, dsn)
	completedRegistry := &sqlPollRegistry{db: completedDB}
	exactReplay, err := completedRegistry.ClaimRequiredCreatorAdd(
		ctx, "account", key, rpc.RequiredGroupCreatorAddCreateOrRearm, child, identityID, "creator-alias@lid", payload, "fifth-secret",
	)
	if err != nil || exactReplay.State != "completed" || exactReplay.ExecutionAuthorized {
		t.Fatalf("completed restart replay = %#v, %v", exactReplay, err)
	}
	if !reflect.DeepEqual(exactReplay.Response, completed.Response) {
		t.Fatalf("completed result changed across restart: got %#v want %#v", exactReplay.Response, completed.Response)
	}
	if err := completedRegistry.BeginRequiredCreatorAdd(
		ctx, "account", key, child, identityID, providerWID, payload, "rotated-secret",
	); err == nil {
		t.Fatal("consumed durable claim token became reusable after restart")
	}
}

func TestSQLRequiredCreatorReceiptConcurrentClaimLeavesOneUsableToken(t *testing.T) {
	ctx := context.Background()
	db, _, _ := openReceiptPersistenceTestDB(t)
	registry := &sqlPollRegistry{db: db}
	key, child, identityID := requiredCreatorTestPrincipal()
	providerWID := "creator@s.whatsapp.net"
	payload := requiredCreatorAddPayloadSHA256(child, identityID)
	tokens := []string{"token-a", "token-b", "token-c"}
	results := make(chan requiredCreatorAddReceipt, len(tokens))
	errorsSeen := make(chan error, len(tokens))
	var wait sync.WaitGroup
	for _, token := range tokens {
		token := token
		wait.Add(1)
		go func() {
			defer wait.Done()
			result, err := registry.ClaimRequiredCreatorAdd(
				ctx, "account", key, rpc.RequiredGroupCreatorAddCreateOrRearm, child, identityID, providerWID, payload, token,
			)
			results <- result
			errorsSeen <- err
		}()
	}
	wait.Wait()
	close(results)
	close(errorsSeen)
	for err := range errorsSeen {
		if err != nil {
			t.Fatalf("concurrent claim: %v", err)
		}
	}
	for result := range results {
		if !result.ExecutionAuthorized || result.ProviderWID != providerWID {
			t.Fatalf("concurrent claim did not return frozen principal: %#v", result)
		}
	}
	usable := 0
	for _, token := range tokens {
		if err := registry.BeginRequiredCreatorAdd(
			ctx, "account", key, child, identityID, providerWID, payload, token,
		); err == nil {
			usable++
		}
	}
	if usable != 1 {
		t.Fatalf("concurrent durable claims left %d usable mutation tokens", usable)
	}
}

func TestSQLRequiredCreatorRearmExistingOnlyReturnsAbsentWithoutInsertion(t *testing.T) {
	ctx := context.Background()
	db, state, _ := openReceiptPersistenceTestDB(t)
	registry := &sqlPollRegistry{db: db}
	key, child, identityID := requiredCreatorTestPrincipal()
	payload := requiredCreatorAddPayloadSHA256(child, identityID)
	for attempt := 0; attempt < 2; attempt++ {
		receipt, err := registry.ClaimRequiredCreatorAdd(
			ctx,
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
			t.Fatalf("SQL recovery-only absent claim %d = %#v, %v", attempt, receipt, err)
		}
		state.mu.Lock()
		persistedCount := len(state.receipts)
		state.mu.Unlock()
		if persistedCount != 0 {
			t.Fatalf("SQL recovery-only absent claim %d inserted %d receipts", attempt, persistedCount)
		}
	}
}

func TestSQLRequiredCreatorLegacyClaimBindsIdentityAndPreservesFrozenProvider(t *testing.T) {
	ctx := context.Background()
	db, state, _ := openReceiptPersistenceTestDB(t)
	registry := &sqlPollRegistry{db: db}
	key, child, identityID := requiredCreatorTestPrincipal()
	frozenProvider := "118000720031768@lid"
	state.mu.Lock()
	state.receipts["account\x00"+key] = persistedRequiredCreatorReceipt{
		accountID:      "account",
		idempotencyKey: key,
		childChatID:    child,
		providerWID:    frozenProvider,
		payloadSHA256:  requiredCreatorAddPayloadSHA256(child, frozenProvider),
		state:          "claimed",
		claimTokenHash: requiredCreatorClaimTokenSHA256("legacy-secret"),
	}
	state.mu.Unlock()
	payload := requiredCreatorAddPayloadSHA256(child, identityID)
	recovered, err := registry.ClaimRequiredCreatorAdd(
		ctx,
		"account",
		key,
		rpc.RequiredGroupCreatorAddCreateOrRearm,
		child,
		identityID,
		"351928338869@s.whatsapp.net",
		payload,
		"new-secret",
	)
	if err != nil || !recovered.ExecutionAuthorized || recovered.CreatorIdentityID != identityID ||
		recovered.ProviderWID != frozenProvider || recovered.PayloadSHA256 != payload {
		t.Fatalf("legacy claimed bind = %#v, %v", recovered, err)
	}
	if err := registry.BeginRequiredCreatorAdd(
		ctx, "account", key, child, identityID, frozenProvider, payload, "legacy-secret",
	); err == nil {
		t.Fatal("legacy token survived identity bind and rotation")
	}
	if err := registry.BeginRequiredCreatorAdd(
		ctx, "account", key, child, identityID, frozenProvider, payload, "new-secret",
	); err != nil {
		t.Fatalf("bound legacy claim did not authorize frozen provider: %v", err)
	}
}

func TestSQLRequiredCreatorExactLegacySchemaMigratesAndRecoversClaimEndToEnd(t *testing.T) {
	ctx := context.Background()
	db, state, _ := openReceiptPersistenceTestDB(t)
	registry := &sqlPollRegistry{db: db}
	key, child, identityID := requiredCreatorTestPrincipal()
	frozenProvider := "118000720031768@lid"
	legacyPayload := requiredCreatorAddPayloadSHA256(child, frozenProvider)
	stateKey := "account\x00" + key
	state.mu.Lock()
	state.allowMigrationStatements = true
	state.mu.Unlock()
	if _, err := db.ExecContext(ctx, `
		CREATE TABLE wabp_required_creator_add_receipts (
			account_id TEXT NOT NULL,
			idempotency_key TEXT NOT NULL,
			child_chat_id TEXT NOT NULL,
			creator_wid TEXT NOT NULL,
			payload_sha256 TEXT NOT NULL,
			state TEXT NOT NULL CHECK (state IN ('claimed', 'executing', 'completed')),
			claim_token_sha256 TEXT,
			outcome TEXT CHECK (outcome IN ('added', 'invited', 'action_required')),
			response_json JSONB,
			created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
			updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
			PRIMARY KEY (account_id, idempotency_key),
			CHECK (
				(state = 'claimed' AND claim_token_sha256 IS NOT NULL AND outcome IS NULL AND response_json IS NULL)
				OR (state = 'executing' AND claim_token_sha256 IS NULL AND outcome IS NULL AND response_json IS NULL)
				OR (state = 'completed' AND claim_token_sha256 IS NULL AND outcome IS NOT NULL AND response_json IS NOT NULL)
			)
		)
	`); err != nil {
		t.Fatalf("create exact legacy required-creator table: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
		INSERT INTO wabp_required_creator_add_receipts (
			account_id, idempotency_key, child_chat_id, creator_wid,
			payload_sha256, state, claim_token_sha256
		) VALUES ($1, $2, $3, $4, $5, 'claimed', $6)
	`, "account", key, child, frozenProvider, legacyPayload,
		requiredCreatorClaimTokenSHA256("legacy-secret")); err != nil {
		t.Fatalf("insert exact legacy required-creator row: %v", err)
	}
	if err := registry.migrate(ctx); err != nil {
		t.Fatalf("migrate exact legacy required-creator table: %v", err)
	}
	state.mu.Lock()
	state.allowMigrationStatements = false
	migrated := state.receipts[stateKey]
	legacyColumn := state.legacyCreatorColumn
	providerColumn := state.providerColumn
	identityColumn := state.creatorIdentityColumn
	state.mu.Unlock()
	if legacyColumn || !providerColumn || !identityColumn {
		t.Fatalf(
			"legacy receipt columns not migrated: creator_wid=%t provider_wid=%t creator_identity_id=%t",
			legacyColumn,
			providerColumn,
			identityColumn,
		)
	}
	if migrated.providerWID != frozenProvider || migrated.creatorIdentityID != "" ||
		migrated.payloadSHA256 != legacyPayload {
		t.Fatalf("schema migration reinterpreted legacy row: %#v", migrated)
	}

	payload := requiredCreatorAddPayloadSHA256(child, identityID)
	recovered, err := registry.ClaimRequiredCreatorAdd(
		ctx,
		"account",
		key,
		rpc.RequiredGroupCreatorAddRearmExistingOnly,
		child,
		identityID,
		"351928338869@s.whatsapp.net",
		payload,
		"rotated-secret",
	)
	if err != nil || !recovered.ExecutionAuthorized || recovered.CreatorIdentityID != identityID ||
		recovered.ProviderWID != frozenProvider {
		t.Fatalf("claim after exact legacy migration = %#v, %v", recovered, err)
	}
	if err := registry.BeginRequiredCreatorAdd(
		ctx, "account", key, child, identityID, frozenProvider, payload, "legacy-secret",
	); err == nil {
		t.Fatal("pre-migration token survived bind and rotation")
	}
	result, err := executeRequiredCreatorAddClaim(
		ctx,
		registry,
		"account",
		key,
		child,
		identityID,
		frozenProvider,
		payload,
		"rotated-secret",
		func() (rpc.RequiredGroupCreatorAddResult, error) {
			return rpc.RequiredGroupCreatorAddResult{
				CreatorIdentityID: identityID,
				ProviderWID:       frozenProvider,
				Status:            "added",
				StatusCode:        200,
				IsInviteV4Sent:    false,
			}, nil
		},
	)
	if err != nil || result.Status != "added" || result.ProviderWID != frozenProvider {
		t.Fatalf("execute/complete migrated claim = %#v, %v", result, err)
	}
	replayed, err := registry.ClaimRequiredCreatorAdd(
		ctx, "account", key, rpc.RequiredGroupCreatorAddCreateOrRearm, child, identityID, "351928338869@s.whatsapp.net", payload, "unused",
	)
	if err != nil || replayed.State != "completed" || replayed.ExecutionAuthorized ||
		replayed.Response.Status != "added" || replayed.Response.ProviderWID != frozenProvider {
		t.Fatalf("completed migrated receipt replay = %#v, %v", replayed, err)
	}
}

func TestSQLRequiredCreatorLegacyPostFenceRowsRemainUnbound(t *testing.T) {
	ctx := context.Background()
	db, state, _ := openReceiptPersistenceTestDB(t)
	registry := &sqlPollRegistry{db: db}
	key, child, identityID := requiredCreatorTestPrincipal()
	frozenProvider := "118000720031768@lid"
	legacyPayload := requiredCreatorAddPayloadSHA256(child, frozenProvider)
	stateKey := "account\x00" + key
	state.mu.Lock()
	state.receipts[stateKey] = persistedRequiredCreatorReceipt{
		accountID:      "account",
		idempotencyKey: key,
		childChatID:    child,
		providerWID:    frozenProvider,
		payloadSHA256:  legacyPayload,
		state:          "executing",
	}
	state.mu.Unlock()
	payload := requiredCreatorAddPayloadSHA256(child, identityID)
	executing, err := registry.ClaimRequiredCreatorAdd(
		ctx, "account", key, rpc.RequiredGroupCreatorAddRearmExistingOnly, child, identityID, "351928338869@s.whatsapp.net", payload, "unused",
	)
	if err != nil || executing.State != "executing" || executing.CreatorIdentityID != "" ||
		executing.ExecutionAuthorized {
		t.Fatalf("legacy executing read = %#v, %v", executing, err)
	}
	state.mu.Lock()
	persisted := state.receipts[stateKey]
	state.mu.Unlock()
	if persisted.creatorIdentityID != "" || persisted.payloadSHA256 != legacyPayload {
		t.Fatalf("legacy executing row was reinterpreted: %#v", persisted)
	}

	legacyResponse := []byte(`{"participantWid":"118000720031768@lid","status":"invited","isInviteV4Sent":true,"replayed":false}`)
	state.mu.Lock()
	persisted.state = "completed"
	persisted.outcome = "invited"
	persisted.responseJSON = legacyResponse
	state.receipts[stateKey] = persisted
	state.mu.Unlock()
	completed, err := registry.ClaimRequiredCreatorAdd(
		ctx, "account", key, rpc.RequiredGroupCreatorAddRearmExistingOnly, child, identityID, "351928338869@s.whatsapp.net", payload, "unused-two",
	)
	if err != nil || completed.State != "completed" || completed.CreatorIdentityID != "" ||
		completed.Response.ProviderWID != frozenProvider || completed.Response.Status != "invited" {
		t.Fatalf("legacy completed read = %#v, %v", completed, err)
	}
	state.mu.Lock()
	persisted = state.receipts[stateKey]
	state.mu.Unlock()
	if persisted.creatorIdentityID != "" || persisted.payloadSHA256 != legacyPayload ||
		string(persisted.responseJSON) != string(legacyResponse) {
		t.Fatalf("legacy completed row was reinterpreted: %#v", persisted)
	}
}
