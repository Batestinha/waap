package daemon

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/types"
)

// The fixtures come from ops/parity/protocol-bridge-fixtures.mts: every stanza the runtime builds,
// encoded by the Baileys encoder that sent them before, and sample responses decoded by the Baileys
// decoder. These tests prove the bridge puts the same stanzas on the wire and hands back the same nodes.
type protocolParityFixtures struct {
	Requests map[string]struct {
		Wire    ProtocolNode `json:"wire"`
		Baileys string       `json:"baileys"`
		Pieces  []struct {
			Key   string `json:"key"`
			Value string `json:"value"`
			Text  bool   `json:"text"`
			Bytes string `json:"bytes"`
		} `json:"pieces"`
	} `json:"requests"`
	Responses map[string]struct {
		Bytes   string       `json:"bytes"`
		Decoded ProtocolNode `json:"decoded"`
	} `json:"responses"`
}

func loadProtocolParityFixtures(t *testing.T) protocolParityFixtures {
	t.Helper()
	raw, err := os.ReadFile("testdata/protocol_bridge/fixtures.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixtures protocolParityFixtures
	if err := json.Unmarshal(raw, &fixtures); err != nil {
		t.Fatal(err)
	}
	if len(fixtures.Requests) < 19 || len(fixtures.Responses) < 8 {
		t.Fatalf("fixtures are incomplete: %d requests, %d responses", len(fixtures.Requests), len(fixtures.Responses))
	}
	return fixtures
}

func decodeWire(t *testing.T, name string, data []byte) waBinary.Node {
	t.Helper()
	unpacked, err := waBinary.Unpack(data)
	if err != nil {
		t.Fatalf("%s: unpack: %v", name, err)
	}
	node, err := waBinary.Unmarshal(unpacked)
	if err != nil {
		t.Fatalf("%s: unmarshal: %v", name, err)
	}
	return *node
}

// iqNodeAsSent builds the stanza exactly as whatsmeow's sendIQAsyncAndGetData does from the query.
func iqNodeAsSent(t *testing.T, node ProtocolNode) waBinary.Node {
	t.Helper()
	query, err := protocolInfoQuery(node, 0)
	if err != nil {
		t.Fatalf("protocolInfoQuery: %v", err)
	}
	attrs := waBinary.Attrs{"id": query.ID, "xmlns": query.Namespace, "type": string(query.Type)}
	if !query.To.IsEmpty() {
		attrs["to"] = query.To
	}
	return waBinary.Node{Tag: "iq", Attrs: attrs, Content: query.Content}
}

func TestProtocolBridgeSendsTheStanzasBaileysSent(t *testing.T) {
	fixtures := loadProtocolParityFixtures(t)
	names := make([]string, 0, len(fixtures.Requests))
	for name := range fixtures.Requests {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		fixture := fixtures.Requests[name]
		t.Run(name, func(t *testing.T) {
			sent, err := waBinary.Marshal(iqNodeAsSent(t, fixture.Wire))
			if err != nil {
				t.Fatal(err)
			}
			baileys, err := base64.StdEncoding.DecodeString(fixture.Baileys)
			if err != nil {
				t.Fatal(err)
			}
			// Same tree, same attribute and content types. Attribute order is the only difference:
			// Go maps have none, and WhatsApp reads attributes by name.
			fromBridge := decodeWire(t, name, sent)
			fromBaileys := decodeWire(t, name, baileys)
			if !reflect.DeepEqual(fromBridge, fromBaileys) {
				t.Fatalf("decoded stanzas differ\nbridge:  %s\nbaileys: %s", protocolNodeJSON(fromBridge), protocolNodeJSON(fromBaileys))
			}
			if len(sent) != len(baileys) {
				t.Fatalf("stanza length differs: bridge %d bytes, baileys %d bytes", len(sent), len(baileys))
			}
			// Every attribute and text value encodes to the same bytes (token, nibble, hex, JID or raw).
			if len(fixture.Pieces) == 0 {
				t.Fatal("fixture has no attribute pieces")
			}
			for _, piece := range fixture.Pieces {
				value, err := protocolAttrValue(piece.Value)
				if err != nil {
					t.Fatalf("%q=%q: %v", piece.Key, piece.Value, err)
				}
				single := waBinary.Node{Tag: "x", Attrs: waBinary.Attrs{}}
				if piece.Text {
					single.Content = value
				} else {
					single.Attrs[piece.Key] = value
				}
				encoded, err := waBinary.Marshal(single)
				if err != nil {
					t.Fatal(err)
				}
				if base64.StdEncoding.EncodeToString(encoded) != piece.Bytes {
					t.Fatalf("%q=%q encodes as %x, Baileys wrote %s", piece.Key, piece.Value, encoded, piece.Bytes)
				}
			}
		})
	}
}

func TestProtocolBridgeReturnsTheNodesBaileysReturned(t *testing.T) {
	fixtures := loadProtocolParityFixtures(t)
	for name, fixture := range fixtures.Responses {
		t.Run(name, func(t *testing.T) {
			data, err := base64.StdEncoding.DecodeString(fixture.Bytes)
			if err != nil {
				t.Fatal(err)
			}
			got := protocolNodeFromBinary(decodeWire(t, name, data))
			gotJSON, _ := json.Marshal(got)
			// One known difference: Baileys decodes an empty child list as [], whatsmeow as no content.
			// Every moved parser reads both as no children (nodeChildren, getAllBinaryNodeChildren,
			// exactlyOneChild), so the comparison treats them alike.
			want := withoutEmptyChildLists(fixture.Decoded)
			wantJSON, _ := json.Marshal(want)
			var gotValue, wantValue any
			_ = json.Unmarshal(gotJSON, &gotValue)
			_ = json.Unmarshal(wantJSON, &wantValue)
			if !reflect.DeepEqual(gotValue, wantValue) {
				t.Fatalf("decoded response differs\nbridge:  %s\nbaileys: %s", gotJSON, wantJSON)
			}
		})
	}
}

func TestProtocolInfoQueryRefusesWhatCannotGoOutAsBefore(t *testing.T) {
	children := func(nodes ...ProtocolNode) *[]ProtocolNode { return &nodes }
	text := func(value string) *string { return &value }
	base := func(attrs map[string]string, content *[]ProtocolNode) ProtocolNode {
		return ProtocolNode{Tag: "iq", Attrs: attrs, Children: content}
	}
	valid := map[string]string{"id": "1.2-3", "type": "get", "xmlns": "w:g2", "to": "120363000000000001@g.us"}
	with := func(key, value string) map[string]string {
		next := map[string]string{}
		for k, v := range valid {
			next[k] = v
		}
		if value == "" {
			delete(next, key)
		} else {
			next[key] = value
		}
		return next
	}
	cases := map[string]ProtocolNode{
		"not an iq":            {Tag: "message", Attrs: valid},
		"foreign namespace":    base(with("xmlns", "encrypt"), nil),
		"result type":          base(with("type", "result"), nil),
		"extra iq attribute":   base(with("target", "120363000000000001@g.us"), nil),
		"missing to":           base(with("to", ""), nil),
		"to is not a JID":      base(with("to", "server"), nil),
		"bytes iq content":     {Tag: "iq", Attrs: valid, Bytes: text("AA==")},
		"empty attribute":      base(valid, children(ProtocolNode{Tag: "group", Attrs: map[string]string{"jid": ""}})),
		"agent JID":            base(valid, children(ProtocolNode{Tag: "p", Attrs: map[string]string{"jid": "351900000001_1@s.whatsapp.net"}})),
		"device 0":             base(valid, children(ProtocolNode{Tag: "p", Attrs: map[string]string{"jid": "351900000001:0@s.whatsapp.net"}})),
		"device on a group":    base(valid, children(ProtocolNode{Tag: "p", Attrs: map[string]string{"jid": "120363000000000001:2@g.us"}})),
		"hosted server":        base(valid, children(ProtocolNode{Tag: "p", Attrs: map[string]string{"jid": "351900000001@hosted"}})),
		"two kinds of content": base(valid, children(ProtocolNode{Tag: "p", Attrs: map[string]string{}, Text: text("a"), Bytes: text("AA==")})),
		"node without tag":     base(valid, children(ProtocolNode{Tag: " ", Attrs: map[string]string{}})),
		"invalid base64":       base(valid, children(ProtocolNode{Tag: "p", Attrs: map[string]string{}, Bytes: text("***")})),
	}
	for name, node := range cases {
		if _, err := protocolInfoQuery(node, 0); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestProtocolInfoQueryTimeoutsAndRetries(t *testing.T) {
	node := ProtocolNode{Tag: "iq", Attrs: map[string]string{"id": "1.2-3", "type": "set", "xmlns": "w:g2", "to": "120363000000000001@g.us"}}
	query, err := protocolInfoQuery(node, 0)
	if err != nil || query.Timeout != protocolIQDefaultTimeout || !query.NoRetry {
		t.Fatalf("default: %+v %v", query, err)
	}
	query, _ = protocolInfoQuery(node, 5_000)
	if query.Timeout != 5*time.Second {
		t.Fatalf("explicit timeout: %v", query.Timeout)
	}
	query, _ = protocolInfoQuery(node, 3_600_000)
	if query.Timeout != protocolIQMaxTimeout {
		t.Fatalf("capped timeout: %v", query.Timeout)
	}
	node.Attrs["type"] = "get"
	query, _ = protocolInfoQuery(node, 0)
	if query.NoRetry {
		t.Fatal("a read may be retried after a reconnect")
	}
	if query.To != (types.JID{User: "120363000000000001", Server: types.GroupServer}) || query.ID != "1.2-3" {
		t.Fatalf("addressing: %+v", query)
	}
}

func TestProtocolJIDStringRoundTrips(t *testing.T) {
	for _, value := range []string{
		"351900000001@s.whatsapp.net", "351900000001:12@s.whatsapp.net", "100000000000021@lid",
		"100000000000021:7@lid", "120363000000000001@g.us", "@s.whatsapp.net", "@g.us", "status@broadcast",
	} {
		parsed, err := protocolAttrValue(value)
		if err != nil {
			t.Fatalf("%s: %v", value, err)
		}
		if got := protocolAttrString(parsed); got != value {
			t.Fatalf("%s round-trips as %s", value, got)
		}
	}
}

func TestPrivacyTokenCurrentUsesTheRollingFourWeekWindow(t *testing.T) {
	now := time.Unix(1_765_000_000, 0)
	bucketStart := (now.Unix()/privacyTokenBucketSeconds - 3) * privacyTokenBucketSeconds
	cases := []struct {
		timestamp time.Time
		current   bool
	}{
		{time.Time{}, false},
		{now, true},
		{time.Unix(bucketStart, 0), true},
		{time.Unix(bucketStart-1, 0), false},
		{now.Add(-29 * 24 * time.Hour), false},
	}
	for _, tc := range cases {
		if got := privacyTokenCurrent(tc.timestamp, now); got != tc.current {
			t.Errorf("%v: got %v", tc.timestamp, got)
		}
	}
}

func TestProtocolStringCompactFormsMatchTheFormerEncoder(t *testing.T) {
	// The value written as a plain string (token, nibble, hex) is never turned into a JID.
	for _, value := range []string{"s.whatsapp.net", "1.2-3", "ABCDEF0123", "sub_group"} {
		parsed, err := protocolAttrValue(value)
		if err != nil {
			t.Fatalf("%s: %v", value, err)
		}
		if _, isString := parsed.(string); !isString {
			t.Fatalf("%s became %T", value, parsed)
		}
	}
	if !strings.Contains(fmtJID(t, "351900000001@s.whatsapp.net"), "s.whatsapp.net") {
		t.Fatal("PN JID lost its server")
	}
}

func fmtJID(t *testing.T, value string) string {
	t.Helper()
	parsed, err := protocolAttrValue(value)
	if err != nil {
		t.Fatal(err)
	}
	jid, ok := parsed.(types.JID)
	if !ok {
		t.Fatalf("%s is %T", value, parsed)
	}
	return jid.String()
}

func protocolNodeJSON(node waBinary.Node) string {
	encoded, _ := json.Marshal(protocolNodeFromBinary(node))
	return string(encoded)
}

func withoutEmptyChildLists(node ProtocolNode) ProtocolNode {
	if node.Children == nil {
		return node
	}
	if len(*node.Children) == 0 {
		node.Children = nil
		return node
	}
	children := make([]ProtocolNode, 0, len(*node.Children))
	for _, child := range *node.Children {
		children = append(children, withoutEmptyChildLists(child))
	}
	node.Children = &children
	return node
}
