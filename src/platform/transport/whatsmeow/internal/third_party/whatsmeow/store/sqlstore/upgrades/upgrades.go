// Copyright (c) 2025 Tulir Asokan
//
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

package upgrades

import (
	"context"
	"embed"

	"go.mau.fi/util/dbutil"
)

var Table dbutil.UpgradeTable

//go:embed *.sql
var upgrades embed.FS

func init() {
	Table.RegisterFS(upgrades)
	Table.Register(14, 15, 15, "Store WhatsApp usernames independently from contact names", dbutil.TxnModeOn, upgradeContactUsername)
}

// The former latest-schema snapshot already included username but recorded v14.
// Accept those partially upgraded databases as well as genuine v14 databases.
func upgradeContactUsername(ctx context.Context, db *dbutil.Database) error {
	if db.Dialect == dbutil.Postgres {
		_, err := db.Exec(ctx, "ALTER TABLE whatsmeow_contacts ADD COLUMN IF NOT EXISTS username TEXT")
		return err
	}
	if db.Dialect != dbutil.SQLite {
		return dbutil.ErrUnsupportedDialect
	}
	exists, err := db.ColumnExists(ctx, "whatsmeow_contacts", "username")
	if err != nil || exists {
		return err
	}
	_, err = db.Exec(ctx, "ALTER TABLE whatsmeow_contacts ADD COLUMN username TEXT")
	return err
}
