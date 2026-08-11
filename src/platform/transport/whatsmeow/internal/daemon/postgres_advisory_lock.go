package daemon

import (
	"encoding/base64"
	"strconv"
	"strings"
)

// postgresAdvisoryLockKey frames every component before encoding the complete
// key as PostgreSQL-safe text. Length prefixes preserve component boundaries;
// base64 removes NUL bytes even when an untrusted component contains one.
func postgresAdvisoryLockKey(components ...string) string {
	var framed strings.Builder
	for _, component := range components {
		framed.WriteString(strconv.Itoa(len(component)))
		framed.WriteByte(':')
		framed.WriteString(component)
	}
	return base64.RawURLEncoding.EncodeToString([]byte(framed.String()))
}
