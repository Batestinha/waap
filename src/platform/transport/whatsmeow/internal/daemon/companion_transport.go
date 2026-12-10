package daemon

import (
	"context"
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
		return dialer.DialContext(ctx, "unix", socket)
	}
	return &http.Client{Transport: transport}
}
