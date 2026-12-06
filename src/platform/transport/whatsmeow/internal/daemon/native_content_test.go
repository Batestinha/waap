package daemon

import (
	"encoding/base64"
	"encoding/json"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"google.golang.org/protobuf/encoding/protojson"
	"testing"
)

func decodedNativeMessage(t *testing.T, data any) *waE2E.Message {
	t.Helper()
	wire, err := json.Marshal(data)
	if err != nil {
		t.Fatal(err)
	}
	var message waE2E.Message
	if err = protojson.Unmarshal(wire, &message); err != nil {
		t.Fatal(err)
	}
	return &message
}

func TestNativeRichTableAndForward(t *testing.T) {
	layout := []byte(`{"sections":[{"view_model":{"primitive":{"__typename":"GenATableUXPrimitive","rows":[{"is_header":true,"cells":["Item","Count"]},{"is_header":false,"cells":["LarchQZ","17"]}]}}}]}`)
	inner := map[string]any{"richResponseMessage": map[string]any{"unifiedResponse": map[string]string{"data": base64.StdEncoding.EncodeToString(layout)}}}
	for _, wire := range []any{inner, map[string]any{"botForwardedMessage": map[string]any{"message": inner}}, map[string]any{"protocolMessage": map[string]any{"editedMessage": inner}}} {
		content, body := nativeMessageContent(decodedNativeMessage(t, wire), 0)
		if content == nil || content.Kind != "rich-table" || !content.Tables[0][0].Header || body != "Item | Count\nLarchQZ | 17" {
			t.Fatalf("incorrect decoded table: %#v %q", content, body)
		}
	}
}
func TestNativeRichTableLegacy(t *testing.T) {
	original := map[string]any{"tableMetadata": map[string]any{"rows": []any{map[string]any{"isHeading": true, "items": []string{"Heading"}}}}}
	message := decodedNativeMessage(t, map[string]any{"richResponseMessage": map[string]any{"submessages": []any{original}}})
	content, body := nativeMessageContent(message, 0)
	if content == nil || !content.Tables[0][0].Header || body != "Heading" {
		t.Fatal("missing legacy table")
	}
}

func TestNativeListReplyReferencesOfferedRow(t *testing.T) {
	parent := map[string]any{"interactiveMessage": map[string]any{"nativeFlowMessage": map[string]any{"buttons": []any{map[string]string{"name": "single_select", "buttonParamsJSON": `{"sections":[{"rows":[{"id":"maple"}]}]}`}}}}}
	for _, id := range []string{"maple", "unoffered"} {
		msg := decodedNativeMessage(t, map[string]any{"interactiveResponseMessage": map[string]any{"body": map[string]any{"text": "Maple"}, "contextInfo": map[string]any{"stanzaID": "parent", "quotedMessage": parent}, "nativeFlowResponseMessage": map[string]any{"name": "menu_options", "paramsJSON": `{"id":"` + id + `","description":""}`}}})
		res := normalizedInteractiveResponsePayload(msg)
		if id == "maple" && (res == nil || res.ControlType != "list" || res.SelectedLabel != "Maple") || id != "maple" && res != nil {
			t.Fatal("incorrect selection correlation")
		}
	}
}

func TestNativeFormReplyCorrelates(t *testing.T) {
	for _, test := range []struct{ name, params string }{
		{"form_message", `{"choice":"blue"}`},
		{"galaxy_message", `{"wa_flow_response_params":{"response_message":"{\"screens\":[{\"components\":[{\"name\":\"choice\",\"value\":\"blue\"}]}]}"}}`},
	} {
		message := decodedNativeMessage(t, map[string]any{"interactiveResponseMessage": map[string]any{"contextInfo": map[string]string{"stanzaID": "parent"}, "nativeFlowResponseMessage": map[string]any{"name": test.name, "paramsJSON": test.params, "version": 3}}})
		content, _ := nativeMessageContent(message, 0)
		if content == nil || content.ParentID != "parent" || content.Answers["choice"] != "blue" {
			t.Fatal("missing source form or answer")
		}
	}
}
func TestInlineFormAnswerFromWebHasNoParent(t *testing.T) {
	message := decodedNativeMessage(t, map[string]any{"interactiveResponseMessage": map[string]any{"body": map[string]string{"text": "Pick one colour\nRed"}, "nativeFlowResponseMessage": map[string]any{"name": "form_message", "paramsJSON": `{"f1":"c1","f2":["c1","c3"]}`, "version": 3}}})
	content, body := nativeMessageContent(message, 0)
	if content == nil || content.Kind != "form-response" || content.ParentID != "" || content.Form != "form_message" || content.Prompt != nil {
		t.Fatalf("an unquoted inline form answer must still be a form response: %+v", content)
	}
	if answers, ok := content.Answers["f2"].([]any); !ok || len(answers) != 2 || content.Answers["f1"] != "c1" || body == "" {
		t.Fatalf("answers lost: %+v %q", content.Answers, body)
	}
	published := decodedNativeMessage(t, map[string]any{"interactiveResponseMessage": map[string]any{"nativeFlowResponseMessage": map[string]any{"name": "galaxy_message", "paramsJSON": `{"wa_flow_response_params":{"response_message":"{}"}}`, "version": 3}}})
	if content, _ := nativeMessageContent(published, 0); content != nil {
		t.Fatalf("an unquoted published form answer has nothing to correlate: %+v", content)
	}
}

func TestEmptyInlineFormAnswersRemainAnObject(t *testing.T) {
	message := decodedNativeMessage(t, map[string]any{"interactiveResponseMessage": map[string]any{"contextInfo": map[string]string{"stanzaID": "parent"}, "nativeFlowResponseMessage": map[string]any{"name": "form_message", "paramsJSON": "{}"}}})
	content, _ := nativeMessageContent(message, 0)
	data, err := json.Marshal(content)
	var wire map[string]json.RawMessage
	if err != nil || json.Unmarshal(data, &wire) != nil || string(wire["answers"]) != "{}" {
		t.Fatalf("missing empty answers on the wire: %s", data)
	}
}

func TestNativePromptNamedStanza(t *testing.T) {
	data := json.RawMessage(`{"body":{"text":"Form"},"nativeFlowMessage":{"buttons":[{"name":"form_message","buttonParamsJSON":""}],"messageParamsJSON":"{}"}}`)
	message, nodes, err := nativePromptMessage("form_message", data)
	if err != nil || message.GetInteractiveMessage() == nil || len(nodes) != 1 {
		t.Fatal(err)
	}
	interactive, ok := nodes[0].GetOptionalChildByTag("interactive", "native_flow")
	if !ok || interactive.AttrGetter().String("name") != "form_message" {
		t.Fatal("wrong business stanza")
	}
	if _, _, err = nativePromptMessage("mixed", data); err == nil {
		t.Fatal("mismatched type accepted")
	}
}
