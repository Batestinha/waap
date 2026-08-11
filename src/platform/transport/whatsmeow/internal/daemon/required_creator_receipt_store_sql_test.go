package daemon

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"io"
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
	accountID      string
	idempotencyKey string
	childChatID    string
	creatorWID     string
	payloadSHA256  string
	state          string
	claimTokenHash string
	outcome        string
	responseJSON   []byte
}

type receiptPersistenceState struct {
	mu       sync.Mutex
	receipts map[string]persistedRequiredCreatorReceipt
}

type receiptPersistenceDriver struct {
	mu     sync.Mutex
	stores map[string]*receiptPersistenceState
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
	case strings.Contains(query, "INSERT INTO wabp_required_creator_add_receipts"):
		accountID := stringArgument(args, 0)
		idempotencyKey := stringArgument(args, 1)
		key := accountID + "\x00" + idempotencyKey
		if _, exists := c.state.receipts[key]; exists {
			return driver.RowsAffected(0), nil
		}
		c.state.receipts[key] = persistedRequiredCreatorReceipt{
			accountID:      accountID,
			idempotencyKey: idempotencyKey,
			childChatID:    stringArgument(args, 2),
			creatorWID:     stringArgument(args, 3),
			payloadSHA256:  stringArgument(args, 4),
			state:          "claimed",
			claimTokenHash: stringArgument(args, 5),
		}
		return driver.RowsAffected(1), nil
	case strings.Contains(query, "SET state = 'executing'"):
		key := stringArgument(args, 0) + "\x00" + stringArgument(args, 1)
		receipt, exists := c.state.receipts[key]
		if !exists || receipt.state != "claimed" ||
			receipt.payloadSHA256 != stringArgument(args, 2) ||
			receipt.claimTokenHash != stringArgument(args, 3) {
			return driver.RowsAffected(0), nil
		}
		receipt.state = "executing"
		receipt.claimTokenHash = ""
		c.state.receipts[key] = receipt
		return driver.RowsAffected(1), nil
	case strings.Contains(query, "SET state = 'completed'"):
		key := stringArgument(args, 0) + "\x00" + stringArgument(args, 1)
		receipt, exists := c.state.receipts[key]
		if !exists || receipt.state != "executing" || receipt.payloadSHA256 != stringArgument(args, 2) {
			return driver.RowsAffected(0), nil
		}
		receipt.state = "completed"
		receipt.outcome = stringArgument(args, 3)
		receipt.responseJSON = bytesArgument(args, 4)
		c.state.receipts[key] = receipt
		return driver.RowsAffected(1), nil
	default:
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
			"state", "payload_sha256", "creator_wid", "claim_token_sha256", "outcome", "response_json",
		},
	}
	if exists {
		rows.values = [][]driver.Value{{
			receipt.state,
			receipt.payloadSHA256,
			receipt.creatorWID,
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

func openReceiptPersistenceTestDB(t *testing.T) (*sql.DB, *receiptPersistenceState) {
	t.Helper()
	requiredCreatorReceiptTestDriverOnce.Do(func() {
		sql.Register(requiredCreatorReceiptTestDriverName, requiredCreatorReceiptTestDriver)
	})
	dsn := t.Name()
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
	return db, state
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

func TestSQLRequiredCreatorReceiptSurvivesRegistryRestartAndReplaysExactly(t *testing.T) {
	ctx := context.Background()
	db, state := openReceiptPersistenceTestDB(t)
	firstRegistry := &sqlPollRegistry{db: db}
	first, err := firstRegistry.ClaimRequiredCreatorAdd(
		ctx,
		"account",
		"stable-key",
		"child@g.us",
		"creator@s.whatsapp.net",
		"payload-a",
		"raw-secret",
	)
	if err != nil || !first.NewlyInserted || first.State != "claimed" {
		t.Fatalf("first durable claim = %#v, %v", first, err)
	}
	state.mu.Lock()
	persisted := state.receipts["account\x00stable-key"]
	state.mu.Unlock()
	if persisted.claimTokenHash == "raw-secret" || persisted.claimTokenHash != requiredCreatorClaimTokenSHA256("raw-secret") {
		t.Fatalf("claim persisted without an exact verifier hash: %#v", persisted)
	}

	restartedDB := reopenReceiptPersistenceTestDB(t, t.Name())
	restarted := &sqlPollRegistry{db: restartedDB}
	replay, err := restarted.ClaimRequiredCreatorAdd(
		ctx,
		"account",
		"stable-key",
		"child@g.us",
		"creator@s.whatsapp.net",
		"payload-a",
		"different-secret",
	)
	if err != nil || replay.NewlyInserted || replay.State != "claimed" {
		t.Fatalf("claimed restart replay = %#v, %v", replay, err)
	}
	if _, err := restarted.ClaimRequiredCreatorAdd(
		ctx,
		"account",
		"stable-key",
		"other@g.us",
		"other@s.whatsapp.net",
		"payload-b",
		"third-secret",
	); err == nil {
		t.Fatal("durable idempotency key accepted a different payload")
	}
	if err := restarted.BeginRequiredCreatorAdd(
		ctx, "account", "stable-key", "payload-a", "wrong-secret",
	); err == nil {
		t.Fatal("wrong one-use token crossed the durable execution fence")
	}
	if err := restarted.BeginRequiredCreatorAdd(
		ctx, "account", "stable-key", "payload-a", "raw-secret",
	); err != nil {
		t.Fatalf("begin durable execution: %v", err)
	}

	executingDB := reopenReceiptPersistenceTestDB(t, t.Name())
	executingRegistry := &sqlPollRegistry{db: executingDB}
	executing, err := executingRegistry.ClaimRequiredCreatorAdd(
		ctx,
		"account",
		"stable-key",
		"child@g.us",
		"creator@s.whatsapp.net",
		"payload-a",
		"fourth-secret",
	)
	if err != nil || executing.State != "executing" || executing.NewlyInserted {
		t.Fatalf("executing restart replay = %#v, %v", executing, err)
	}
	completed, err := executingRegistry.CompleteRequiredCreatorAdd(
		ctx,
		"account",
		"stable-key",
		"payload-a",
		rpc.RequiredGroupCreatorAddResult{
			ParticipantWID: "creator@s.whatsapp.net",
			Status:         "invited",
			StatusCode:     403,
			Message:        "private invitation sent",
			IsInviteV4Sent: true,
		},
	)
	if err != nil || completed.State != "completed" || completed.Response.Status != "invited" {
		t.Fatalf("durable completion = %#v, %v", completed, err)
	}

	completedDB := reopenReceiptPersistenceTestDB(t, t.Name())
	completedRegistry := &sqlPollRegistry{db: completedDB}
	exactReplay, err := completedRegistry.ClaimRequiredCreatorAdd(
		ctx,
		"account",
		"stable-key",
		"child@g.us",
		"creator@s.whatsapp.net",
		"payload-a",
		"fifth-secret",
	)
	if err != nil || exactReplay.State != "completed" || exactReplay.NewlyInserted {
		t.Fatalf("completed restart replay = %#v, %v", exactReplay, err)
	}
	if exactReplay.Response != completed.Response {
		t.Fatalf("completed result changed across restart: got %#v want %#v", exactReplay.Response, completed.Response)
	}
	if err := completedRegistry.BeginRequiredCreatorAdd(
		ctx, "account", "stable-key", "payload-a", "raw-secret",
	); err == nil {
		t.Fatal("consumed durable claim token became reusable after restart")
	}
}

func TestSQLRequiredCreatorReceiptConcurrentClaimHasOneMutationAuthorizer(t *testing.T) {
	ctx := context.Background()
	db, _ := openReceiptPersistenceTestDB(t)
	registry := &sqlPollRegistry{db: db}
	tokens := []string{"token-a", "token-b"}
	results := make(chan requiredCreatorAddReceipt, len(tokens))
	errorsSeen := make(chan error, len(tokens))
	var wait sync.WaitGroup
	for _, token := range tokens {
		token := token
		wait.Add(1)
		go func() {
			defer wait.Done()
			result, err := registry.ClaimRequiredCreatorAdd(
				ctx,
				"account",
				"concurrent-key",
				"child@g.us",
				"creator@s.whatsapp.net",
				"payload",
				token,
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
	fresh := 0
	for result := range results {
		if result.NewlyInserted {
			fresh++
		}
	}
	if fresh != 1 {
		t.Fatalf("concurrent durable claims produced %d mutation authorizers", fresh)
	}
}
