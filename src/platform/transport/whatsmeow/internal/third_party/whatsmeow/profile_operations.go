// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
package whatsmeow

import (
	"context"
	"encoding/json"
	"errors"
	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/types"
	"regexp"
	"strings"
)

// GetOwnDefaultTimer reads the account default. Missing or redacted durations
// are unknown. Only an explicit zero is evidence that the default is off.
func (cli *Client) GetOwnDefaultTimer(ctx context.Context) (int, error) {
	if cli == nil || cli.Store == nil || cli.Store.ID == nil {
		return 0, ErrNotLoggedIn
	}
	own := cli.Store.ID.ToNonAD()
	list, err := cli.usync(ctx, []types.JID{own}, "query", "interactive", []waBinary.Node{{Tag: "disappearing_mode"}})
	if err != nil {
		return 0, err
	}
	for _, user := range list.GetChildrenByTag("user") {
		timer, ok := user.GetOptionalChildByTag("disappearing_mode")
		if !ok {
			continue
		}
		if _, bad := timer.GetOptionalChildByTag("error"); bad {
			continue
		}
		ag := timer.AttrGetter()
		seconds := ag.Int("duration")
		if ag.OK() && seconds >= 0 {
			return seconds, nil
		}
	}
	return 0, errors.New("own default disappearing duration unavailable")
}

// A normal account may query the documented server result for a single handle.
// Mutations must receive affirmative success and remain subject to eligibility.
var usernameSyntax = regexp.MustCompile("^[A-Za-z0-9._]{3,35}$")

func validNativeUsername(username string) bool {
	return usernameSyntax.MatchString(username) && strings.ContainsAny(strings.ToLower(username), "abcdefghijklmnopqrstuvwxyz")
}
func (cli *Client) CheckUsernameAvailability(ctx context.Context, username string) (bool, error) {
	if !validNativeUsername(username) {
		return false, errors.New("invalid handle")
	}
	raw, err := cli.sendMexIQ(ctx, "26122779627399568", map[string]string{"input": username})
	if err != nil {
		return false, err
	}
	var response struct {
		Check struct {
			Result string `json:"result"`
		} `json:"xwa2_username_check"`
	}
	if err = json.Unmarshal(raw, &response); err != nil {
		return false, err
	}
	if response.Check.Result == "" {
		return false, errors.New("username availability response missing")
	}
	return response.Check.Result == "SUCCESS", nil
}
func (cli *Client) SetOwnUsername(ctx context.Context, username string) error {
	vars := map[string]any{}
	if username != "" {
		if !validNativeUsername(username) {
			return errors.New("invalid handle")
		}
		vars = map[string]any{"input": strings.ToLower(username), "reserved": false, "session_id": "", "source": "USER_INPUT"}
	}
	raw, err := cli.sendMexIQ(ctx, "25757341163897635", vars)
	if err != nil {
		return err
	}
	var response struct {
		Set struct {
			Result string `json:"result"`
		} `json:"xwa2_username_set"`
	}
	if err = json.Unmarshal(raw, &response); err != nil {
		return err
	}
	if response.Set.Result != "SUCCESS" {
		return errors.New("username change declined")
	}
	return nil
}

type UsernameResolution struct {
	Status string `json:"status"`
	JID    string `json:"jid,omitempty"`
}

func (cli *Client) ResolveNativeUsername(ctx context.Context, username, key string) (UsernameResolution, error) {
	if !validNativeUsername(username) || (key != "" && !regexp.MustCompile("^[0-9]{4}$").MatchString(key)) {
		return UsernameResolution{}, errors.New("invalid handle or lookup key")
	}
	contact := waBinary.Attrs{"username": username}
	if key != "" {
		contact["pin"] = key
	}
	users := []waBinary.Node{{Tag: "user", Content: []waBinary.Node{{Tag: "contact", Attrs: contact}}}}
	query := []waBinary.Node{{Tag: "contact", Attrs: waBinary.Attrs{"addressing_mode": "lid"}}, {Tag: "business", Content: []waBinary.Node{{Tag: "verified_name"}}}}
	list, err := cli.usyncNodes(ctx, "query", "interactive", query, users)
	if err != nil {
		return UsernameResolution{}, err
	}
	matches := list.GetChildrenByTag("user")
	if len(matches) != 1 {
		return UsernameResolution{Status: "not-found"}, nil
	}
	result := matches[0]
	found, ok := result.GetOptionalChildByTag("contact")
	if !ok {
		return UsernameResolution{}, errors.New("missing username lookup result")
	}
	if _, bad := found.GetOptionalChildByTag("error"); bad || found.AttrGetter().OptionalString("type") == "out" {
		return UsernameResolution{Status: "not-found"}, nil
	}
	id := result.AttrGetter().OptionalJIDOrEmpty("jid")
	if id.IsEmpty() {
		return UsernameResolution{Status: "key-required"}, nil
	}
	return UsernameResolution{Status: "resolved", JID: id.String()}, nil
}
