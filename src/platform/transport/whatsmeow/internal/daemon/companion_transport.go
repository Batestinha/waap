package daemon

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/url"
	"time"
)

// All destination names, including CDN names, go to the account worker in CONNECT.
// The worker resolves them through the account's network namespace.
func CompanionHTTPClient(socket string) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = http.ProxyURL(&url.URL{Scheme: "http", Host: "companion.invalid:80"})
	dialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
		conn, err := dialer.DialContext(ctx, "unix", socket)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			// The Unix pathname contains the account capability and must stay out of RPC errors.
			return nil, errors.New("account egress worker unavailable")
		}
		return conn, nil
	}
	return &http.Client{Transport: transport}
}
