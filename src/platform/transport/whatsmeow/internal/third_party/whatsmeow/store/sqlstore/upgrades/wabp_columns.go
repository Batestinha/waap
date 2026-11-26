// SPDX-License-Identifier: MPL-2.0

package upgrades

import (
	"context"
	"fmt"

	"go.mau.fi/util/dbutil"
)

func init() {
	// WABP's old v15 added contacts.username. Upstream's v15 added a device
	// nonce instead. Run the repair inside the upstream v15 -> v16 transaction,
	// after database ownership checks and before running the original migration.
	upstream := Table[15]
	Table[15] = dbutil.WrapUpgrade(15, 16, 8, "Reconcile v15 device nonce and upgrade chat settings", dbutil.TxnModeOn, func(ctx context.Context, db *dbutil.Database) error {
		if err := ensureColumn(ctx, db, "whatsmeow_device", "companion_meta_nonce", "TEXT NOT NULL DEFAULT ''"); err != nil {
			return err
		}
		_, _, err := upstream.DangerouslyRun(ctx, db)
		return err
	})
}

// EnsureContactUsername maintains WABP's extension independently of upstream's schema version.
func EnsureContactUsername(ctx context.Context, db *dbutil.Database) error {
	return ensureColumn(ctx, db, "whatsmeow_contacts", "username", "TEXT")
}

// All identifiers and definitions are constants supplied by the two callers.
func ensureColumn(ctx context.Context, db *dbutil.Database, table, column, definition string) error {
	var exists bool
	var err error
	add := " ADD COLUMN "
	switch db.Dialect {
	case dbutil.Postgres:
		// Resolve the actual table on this connection's search_path. Another
		// schema in the same database can have a column with the same name.
		err = db.QueryRow(ctx, `SELECT EXISTS (
			SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass($1)
			AND attname=$2 AND attnum>0 AND NOT attisdropped
		)`, table, column).Scan(&exists)
		add = " ADD COLUMN IF NOT EXISTS "
	case dbutil.SQLite:
		exists, err = db.ColumnExists(ctx, table, column)
	default:
		return dbutil.ErrUnsupportedDialect
	}
	if err != nil || exists {
		return err
	}
	_, err = db.Exec(ctx, "ALTER TABLE "+table+add+column+" "+definition)
	if err != nil && db.Dialect == dbutil.SQLite {
		// Another connection may have finished this ALTER after the first read.
		if present, checkErr := db.ColumnExists(ctx, table, column); checkErr == nil && present {
			return nil
		}
	}
	if err != nil {
		return fmt.Errorf("add %s.%s: %w", table, column, err)
	}
	return nil
}
