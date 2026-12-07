// Package crewrelay is the host's crew relay (USER 12-07, crew failover): a service other systems depend on
// (a deployment's sign-in codes, for one) belongs to a bot crew, not to one bot. The relay holds the service's
// loopback address and forwards each request to the crew's employer while it is ready, and to a ready standby
// worker while it is not. The bots say how they stand through the account runtime's crew-role endpoint
// (src/platform/governance/crews/crewRoles.ts); the relay keeps no secrets and knows no deployment.
package crewrelay

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
)

// Config is the relay's JSON configuration file (--config).
type Config struct {
	SchemaVersion int          `json:"schemaVersion"`
	Roles         []RoleConfig `json:"roles"`
}

// RoleConfig is one crew role: the loopback address the relay holds and the bots that may serve it, in order.
type RoleConfig struct {
	Role       string      `json:"role"`
	Listen     string      `json:"listen"`
	Candidates []Candidate `json:"candidates"`
	// Paths the relay never forwards (each bot's own admin routes). Defaults to ["/internal/"].
	RefusePathPrefixes []string `json:"refusePathPrefixes,omitempty"`
}

// Candidate is a bot that may serve the role, reached on its own loopback port.
type Candidate struct {
	BindingID string `json:"bindingId"`
	Origin    string `json:"origin"`
}

var (
	roleNamePattern  = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,39}$`)
	bindingIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
)

const maxCandidates = 8

// LoadConfig reads and validates the relay configuration.
func LoadConfig(path string) (Config, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return Config{}, err
	}
	return ParseConfig(raw)
}

// ParseConfig validates the relay configuration: loopback only, one listen address per role, distinct candidates.
func ParseConfig(raw []byte) (Config, error) {
	decoder := json.NewDecoder(strings.NewReader(string(raw)))
	decoder.DisallowUnknownFields()
	var config Config
	if err := decoder.Decode(&config); err != nil {
		return Config{}, fmt.Errorf("crew relay configuration: %w", err)
	}
	if config.SchemaVersion != 1 {
		return Config{}, errors.New("crew relay configuration: schemaVersion must be 1")
	}
	if len(config.Roles) == 0 {
		return Config{}, errors.New("crew relay configuration: no roles")
	}
	listens := map[string]bool{}
	roles := map[string]bool{}
	for index := range config.Roles {
		role := &config.Roles[index]
		if !roleNamePattern.MatchString(role.Role) {
			return Config{}, fmt.Errorf("crew relay configuration: invalid role name %q", role.Role)
		}
		if roles[role.Role] {
			return Config{}, fmt.Errorf("crew relay configuration: role %q appears twice", role.Role)
		}
		roles[role.Role] = true
		listenPort, err := loopbackPort(role.Listen)
		if err != nil {
			return Config{}, fmt.Errorf("crew relay configuration: role %q listen: %w", role.Role, err)
		}
		if listens[role.Listen] {
			return Config{}, fmt.Errorf("crew relay configuration: listen %s appears twice", role.Listen)
		}
		listens[role.Listen] = true
		if len(role.Candidates) == 0 || len(role.Candidates) > maxCandidates {
			return Config{}, fmt.Errorf("crew relay configuration: role %q needs 1 to %d candidates", role.Role, maxCandidates)
		}
		bindings := map[string]bool{}
		origins := map[string]bool{}
		for _, candidate := range role.Candidates {
			if !bindingIDPattern.MatchString(candidate.BindingID) {
				return Config{}, fmt.Errorf("crew relay configuration: role %q has an invalid binding id", role.Role)
			}
			if bindings[candidate.BindingID] || origins[candidate.Origin] {
				return Config{}, fmt.Errorf("crew relay configuration: role %q repeats a candidate", role.Role)
			}
			bindings[candidate.BindingID] = true
			origins[candidate.Origin] = true
			port, err := loopbackOrigin(candidate.Origin)
			if err != nil {
				return Config{}, fmt.Errorf("crew relay configuration: role %q candidate origin: %w", role.Role, err)
			}
			if port == listenPort {
				return Config{}, fmt.Errorf("crew relay configuration: role %q forwards to its own listen port", role.Role)
			}
		}
		if role.RefusePathPrefixes == nil {
			role.RefusePathPrefixes = []string{"/internal/"}
		}
		for _, prefix := range role.RefusePathPrefixes {
			if !strings.HasPrefix(prefix, "/") {
				return Config{}, fmt.Errorf("crew relay configuration: role %q refuse prefix must start with /", role.Role)
			}
		}
	}
	return config, nil
}

func loopbackPort(address string) (int, error) {
	host, portText, err := net.SplitHostPort(address)
	if err != nil {
		return 0, err
	}
	if host != "127.0.0.1" {
		return 0, errors.New("must be 127.0.0.1")
	}
	port, err := strconv.Atoi(portText)
	if err != nil || port < 1024 || port > 65535 || strconv.Itoa(port) != portText {
		return 0, errors.New("port must be 1024-65535")
	}
	return port, nil
}

func loopbackOrigin(origin string) (int, error) {
	parsed, err := url.Parse(origin)
	if err != nil {
		return 0, err
	}
	if parsed.Scheme != "http" || parsed.User != nil || (parsed.Path != "" && parsed.Path != "/") ||
		parsed.RawQuery != "" || parsed.Fragment != "" {
		return 0, errors.New("must be http://127.0.0.1:<port>")
	}
	return loopbackPort(parsed.Host)
}
