package daemon

import (
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"go.mau.fi/whatsmeow"
	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/binary/token"
	"go.mau.fi/whatsmeow/types"
)

// ProtocolNode is a WhatsApp binary node as the account runtime's protocol socket writes it.
// Children and Bytes are mutually exclusive. Children may be an empty list, which WhatsApp
// distinguishes from no content.
type ProtocolNode struct {
	Tag      string            `json:"tag"`
	Attrs    map[string]string `json:"attrs"`
	Children *[]ProtocolNode   `json:"children,omitempty"`
	Bytes    *string           `json:"bytes,omitempty"`
	Text     *string           `json:"text,omitempty"`
}

type protocolIQRequest struct {
	Node      ProtocolNode `json:"node"`
	TimeoutMs int          `json:"timeoutMs"`
}

type protocolIQError struct {
	Code int           `json:"code"`
	Text string        `json:"text"`
	Node *ProtocolNode `json:"node,omitempty"`
}

type protocolIQResponse struct {
	Node  *ProtocolNode    `json:"node,omitempty"`
	Error *protocolIQError `json:"error,omitempty"`
}

// The protocol bridge carries the request stanzas the runtime's community, suggestion, catalog and
// group-history code builds itself. Only these namespaces may pass.
var protocolIQNamespaces = map[string]bool{
	"w:g2":          true,
	"abt":           true,
	"w:biz":         true,
	"w:biz:catalog": true,
	"w:mex":         true,
}

const (
	protocolIQDefaultTimeout = 20 * time.Second
	protocolIQMaxTimeout     = 60 * time.Second
)

func (s *Server) handleProtocolIQ(w http.ResponseWriter, r *http.Request) {
	var request protocolIQRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	query, err := protocolInfoQuery(request.Node, request.TimeoutMs)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	response, err := client.DangerousInternals().SendIQ(r.Context(), query)
	// Every IQ error, 429 included, goes back as WhatsApp's own code: the runtime's stanza code
	// classifies it (a refused create is certainly not created, a throttle is observed) itself.
	var iqErr *whatsmeow.IQError
	if errors.As(err, &iqErr) {
		var node *ProtocolNode
		if iqErr.RawNode != nil {
			converted := protocolNodeFromBinary(*iqErr.RawNode)
			node = &converted
		}
		writeJSON(w, http.StatusOK, protocolIQResponse{Error: &protocolIQError{Code: iqErr.Code, Text: iqErr.Text, Node: node}})
		return
	}
	if err != nil {
		writeProviderError(w, err)
		return
	}
	if response == nil {
		writeError(w, http.StatusBadGateway, "WhatsApp returned no response node")
		return
	}
	converted := protocolNodeFromBinary(*response)
	writeJSON(w, http.StatusOK, protocolIQResponse{Node: &converted})
}

// protocolInfoQuery turns an <iq> stanza into whatsmeow's info query without changing its content.
// The iq element may only carry the attributes whatsmeow writes itself (id, type, xmlns, to).
func protocolInfoQuery(node ProtocolNode, timeoutMs int) (whatsmeow.DangerousInfoQuery, error) {
	var query whatsmeow.DangerousInfoQuery
	if node.Tag != "iq" {
		return query, errors.New("protocol requests must be iq stanzas")
	}
	for key := range node.Attrs {
		switch key {
		case "id", "type", "xmlns", "to":
		default:
			return query, fmt.Errorf("unsupported iq attribute %q", key)
		}
	}
	namespace := node.Attrs["xmlns"]
	if !protocolIQNamespaces[namespace] {
		return query, fmt.Errorf("namespace %q is not allowed through the protocol bridge", namespace)
	}
	iqType := node.Attrs["type"]
	if iqType != "get" && iqType != "set" {
		return query, fmt.Errorf("iq type must be get or set")
	}
	toValue, err := protocolAttrValue(node.Attrs["to"])
	to, ok := toValue.(types.JID)
	if err != nil || !ok {
		return query, errors.New("iq requires a JID in to")
	}
	if node.Bytes != nil || node.Text != nil {
		return query, errors.New("iq content must be child nodes")
	}
	var content any
	if node.Children != nil {
		children, err := binaryNodesFromProtocol(*node.Children)
		if err != nil {
			return query, err
		}
		content = children
	}
	timeout := protocolIQDefaultTimeout
	if timeoutMs > 0 {
		timeout = time.Duration(timeoutMs) * time.Millisecond
		if timeout > protocolIQMaxTimeout {
			timeout = protocolIQMaxTimeout
		}
	}
	query = whatsmeow.DangerousInfoQuery{
		Namespace: namespace,
		Type:      whatsmeow.DangerousInfoQueryType(iqType),
		To:        to,
		ID:        node.Attrs["id"],
		Content:   content,
		Timeout:   timeout,
		// A mutation is sent once. After a disconnect the runtime's own ledger decides whether to send it again.
		NoRetry: iqType == "set",
	}
	return query, nil
}

func binaryNodesFromProtocol(nodes []ProtocolNode) ([]waBinary.Node, error) {
	converted := make([]waBinary.Node, 0, len(nodes))
	for _, node := range nodes {
		next, err := binaryNodeFromProtocol(node)
		if err != nil {
			return nil, err
		}
		converted = append(converted, next)
	}
	return converted, nil
}

func binaryNodeFromProtocol(node ProtocolNode) (waBinary.Node, error) {
	if strings.TrimSpace(node.Tag) == "" {
		return waBinary.Node{}, errors.New("protocol node without a tag")
	}
	contentKinds := 0
	for _, present := range []bool{node.Children != nil, node.Bytes != nil, node.Text != nil} {
		if present {
			contentKinds++
		}
	}
	if contentKinds > 1 {
		return waBinary.Node{}, fmt.Errorf("protocol node %q has more than one kind of content", node.Tag)
	}
	attrs := make(waBinary.Attrs, len(node.Attrs))
	for key, value := range node.Attrs {
		converted, err := protocolAttrValue(value)
		if err != nil {
			return waBinary.Node{}, fmt.Errorf("protocol node %q attribute %q: %w", node.Tag, key, err)
		}
		attrs[key] = converted
	}
	converted := waBinary.Node{Tag: node.Tag, Attrs: attrs}
	switch {
	case node.Children != nil:
		children, err := binaryNodesFromProtocol(*node.Children)
		if err != nil {
			return waBinary.Node{}, err
		}
		converted.Content = children
	case node.Bytes != nil:
		data, err := base64.StdEncoding.DecodeString(*node.Bytes)
		if err != nil {
			return waBinary.Node{}, fmt.Errorf("protocol node %q has invalid bytes: %w", node.Tag, err)
		}
		converted.Content = data
	case node.Text != nil:
		// A string written as node content goes through the same string encoding as an attribute.
		text, err := protocolAttrValue(*node.Text)
		if err != nil {
			return waBinary.Node{}, fmt.Errorf("protocol node %q text: %w", node.Tag, err)
		}
		converted.Content = text
	}
	return converted, nil
}

// protocolAttrValue chooses the wire form the runtime's former WhatsApp library chose for the same
// string: a dictionary token, packed nibbles or hex, and only then a JID for anything with an @.
// A string whatsmeow would write in another form is refused, so every accepted stanza goes out as before.
func protocolAttrValue(value string) (any, error) {
	if value == "" {
		// whatsmeow leaves out empty attributes; the former library wrote them.
		return nil, errors.New("empty attribute values are not sent through the protocol bridge")
	}
	if protocolStringHasCompactForm(value) || !strings.Contains(value, "@") {
		return value, nil
	}
	return protocolJID(value)
}

func protocolStringHasCompactForm(value string) bool {
	if _, ok := token.IndexOfSingleToken(value); ok {
		return true
	}
	if _, _, ok := token.IndexOfDoubleByteToken(value); ok {
		return true
	}
	return protocolPackable(value, false) || protocolPackable(value, true)
}

func protocolPackable(value string, hex bool) bool {
	if value == "" || len(value) > token.PackedMax {
		return false
	}
	for _, char := range value {
		digit := char >= '0' && char <= '9'
		if hex {
			if !digit && !(char >= 'A' && char <= 'F') {
				return false
			}
		} else if !digit && char != '-' && char != '.' {
			return false
		}
	}
	return true
}

// protocolJID splits user[:device]@server. Without a device it is a JID pair; with one, an AD JID.
// Forms the two encoders write differently (agents, device 0, hosted or other servers with a
// device) are refused.
func protocolJID(value string) (types.JID, error) {
	separator := strings.Index(value, "@")
	server := value[separator+1:]
	userCombined := value[:separator]
	user, deviceText, hasDevice := strings.Cut(userCombined, ":")
	if strings.Contains(user, "_") && (hasDevice || server == types.DefaultUserServer || server == types.HiddenUserServer) {
		return types.JID{}, fmt.Errorf("agent JIDs are not sent through the protocol bridge: %q", value)
	}
	switch server {
	case types.HostedServer, types.HostedLIDServer, types.MessengerServer, types.InteropServer:
		return types.JID{}, fmt.Errorf("JID server %q is not sent through the protocol bridge", server)
	}
	if !hasDevice {
		return types.JID{User: user, Server: server}, nil
	}
	device, err := strconv.ParseUint(deviceText, 10, 16)
	if err != nil || device == 0 || (server != types.DefaultUserServer && server != types.HiddenUserServer) || user == "" {
		return types.JID{}, fmt.Errorf("device JID %q is not sent through the protocol bridge", value)
	}
	return types.JID{User: user, Server: server, Device: uint16(device)}, nil
}

func protocolNodeFromBinary(node waBinary.Node) ProtocolNode {
	converted := ProtocolNode{Tag: node.Tag, Attrs: make(map[string]string, len(node.Attrs))}
	for key, value := range node.Attrs {
		converted.Attrs[key] = protocolAttrString(value)
	}
	switch content := node.Content.(type) {
	case []waBinary.Node:
		children := make([]ProtocolNode, 0, len(content))
		for _, child := range content {
			children = append(children, protocolNodeFromBinary(child))
		}
		converted.Children = &children
	case []byte:
		encoded := base64.StdEncoding.EncodeToString(content)
		converted.Bytes = &encoded
	case string:
		text := content
		converted.Text = &text
	case types.JID:
		text := protocolJIDString(content)
		converted.Text = &text
	case nil:
	default:
		text := fmt.Sprint(content)
		converted.Text = &text
	}
	return converted
}

func protocolAttrString(value any) string {
	switch typed := value.(type) {
	case string:
		return typed
	case types.JID:
		return protocolJIDString(typed)
	default:
		return fmt.Sprint(typed)
	}
}

// protocolJIDString writes a decoded JID the way the runtime's parsers expect it: user[:device]@server,
// and @server for a server-only JID pair.
func protocolJIDString(jid types.JID) string {
	var builder strings.Builder
	builder.WriteString(jid.User)
	if jid.Device > 0 {
		builder.WriteString(":")
		builder.WriteString(strconv.FormatUint(uint64(jid.Device), 10))
	}
	builder.WriteString("@")
	builder.WriteString(jid.Server)
	return builder.String()
}

type protocolPrivacyTokenRequest struct {
	JID string `json:"jid"`
}

type protocolPrivacyTokenResponse struct {
	Token *string `json:"token,omitempty"`
}

// handleProtocolPrivacyToken returns the trusted-contact token stored for exactly the given user
// JID, when it is still inside WhatsApp's rolling 28-day window (the same rule whatsmeow uses
// before attaching a token itself). Group creation carries it in a participant's <privacy> child.
func (s *Server) handleProtocolPrivacyToken(w http.ResponseWriter, r *http.Request) {
	var request protocolPrivacyTokenRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	jid, err := types.ParseJID(request.JID)
	if err != nil || jid.Device != 0 || (jid.Server != types.DefaultUserServer && jid.Server != types.HiddenUserServer) {
		writeError(w, http.StatusBadRequest, "privacy tokens are read for exact user JIDs")
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	stored, err := client.Store.PrivacyTokens.GetPrivacyToken(r.Context(), jid)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if stored == nil || len(stored.Token) == 0 || !privacyTokenCurrent(stored.Timestamp, time.Now()) {
		writeJSON(w, http.StatusOK, protocolPrivacyTokenResponse{})
		return
	}
	encoded := base64.StdEncoding.EncodeToString(stored.Token)
	writeJSON(w, http.StatusOK, protocolPrivacyTokenResponse{Token: &encoded})
}

const (
	privacyTokenBucketSeconds = 604800
	privacyTokenBuckets       = 4
)

func privacyTokenCurrent(timestamp time.Time, now time.Time) bool {
	if timestamp.IsZero() {
		return false
	}
	cutoff := (now.Unix()/privacyTokenBucketSeconds - (privacyTokenBuckets - 1)) * privacyTokenBucketSeconds
	return timestamp.Unix() >= cutoff
}
