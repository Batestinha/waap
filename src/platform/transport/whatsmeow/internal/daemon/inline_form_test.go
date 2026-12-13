package daemon

import (
	"encoding/json"
	"testing"
)

func TestConsoleFormRoundTrip(t *testing.T) {
	choice := map[string]any{"component": "ChoicePicker", "id": "cor", "variant": "mutuallyExclusive", "label": "Cor", "options": []map[string]string{{"id": "verde", "title": "Verde"}}}
	root := map[string]any{"component": "form", "id": "form", "children": []string{"cor"}}
	data := map[string]any{"root": "form", "components": []any{choice, root}}
	wire := func() map[string]any {
		schema, _ := json.Marshal(map[string]any{"version": "2", "payload": map[string]any{"type": "a2ui_form", "data": data}})
		return map[string]any{"header": map[string]any{"title": "Teste"}, "body": map[string]any{"text": "Escolhe uma cor"}, "nativeFlowMessage": map[string]any{"buttons": []map[string]string{{"name": "form_message"}}, "messageParamsJSON": string(schema)}}
	}
	m := decodedNativeMessage(t, map[string]any{"interactiveMessage": wire()})
	offered, _ := nativeMessageContent(m, 0)
	if offered == nil || offered.Prompt == nil || len(offered.Prompt.Fields) != 1 || offered.Prompt.Fields[0].Choices[0].Title != "Verde" {
		t.Fatal("missing ordered form projection")
	}
	withoutTitle := wire()
	delete(withoutTitle, "header")
	untitled, _ := nativeMessageContent(decodedNativeMessage(t, map[string]any{"interactiveMessage": withoutTitle}), 0)
	if untitled == nil || untitled.Prompt == nil || untitled.Prompt.Title != "" || untitled.Prompt.Body != "Escolhe uma cor" {
		t.Fatal("missing form without a title")
	}
	encoded, err := json.Marshal(untitled.Prompt)
	if err != nil {
		t.Fatal(err)
	}
	var projected map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &projected); err != nil || projected["title"] != nil {
		t.Fatal("untitled form must omit the title in its RPC projection")
	}
	raw, _ := json.Marshal(map[string]any{"body": map[string]string{"text": "Cor — Verde"}, "nativeFlowResponseMessage": map[string]any{"name": "form_message", "version": 3, "paramsJSON": "{\"cor\":\"verde\"}"}, "contextInfo": map[string]any{"stanzaID": "parent", "participant": "123456789@s.whatsapp.net", "quotedMessage": map[string]any{"interactiveMessage": wire()}}})
	reply, _, err := nativePromptMessage("inline_form_response", raw)
	if err != nil {
		t.Fatal(err)
	}
	received, _ := nativeMessageContent(reply, 0)
	if received == nil || received.ParentID != "parent" || received.Answers["cor"] != "verde" || received.Prompt == nil {
		t.Fatal("missing correlated reply")
	}
	root["children"] = []string{"missing"}
	if form := inlineFormOffer(decodedNativeMessage(t, map[string]any{"interactiveMessage": wire()}).GetInteractiveMessage()); form != nil {
		t.Fatal("unknown component must not be fillable")
	}
}
