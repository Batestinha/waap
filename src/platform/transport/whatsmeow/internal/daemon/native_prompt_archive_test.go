package daemon

import (
	"encoding/json"
	"reflect"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/types"
)

// Every prompt variant the bot sends reaches the archive once, with its choices,
// because WhatsApp does not echo a device's own send back to that device.
func TestAcceptedNativePromptsReachTheArchiveOnce(t *testing.T) {
	private := types.NewJID("fixture-recipient", types.HiddenUserServer)
	group := types.NewJID("fixture-group", types.GroupServer)
	cases := []struct {
		name, variant, content string
		chat                   types.JID
		wantType, wantControl  string
		wantOptions            []string
		wantAction             string
	}{
		{"native buttons", "mixed", `{"header":{"title":"Isto são botões","hasMediaAttachment":false},"body":{"text":"Cá estão"},"nativeFlowMessage":{"buttons":[{"name":"quick_reply","buttonParamsJSON":"{\"display_text\":\"Grande botão\",\"id\":\"a\"}"},{"name":"quick_reply","buttonParamsJSON":"{\"display_text\":\"Outro\",\"id\":\"b\"}"}],"messageVersion":1,"messageParamsJSON":""}}`,
			private, "interactive", "buttons", []string{"Grande botão", "Outro"}, ""},
		{"native list", "mixed", `{"header":{"title":"Lista","hasMediaAttachment":false},"body":{"text":"Escolhe"},"nativeFlowMessage":{"buttons":[{"name":"single_select","buttonParamsJSON":"{\"title\":\"Abrir\",\"sections\":[{\"title\":\"Lista\",\"rows\":[{\"title\":\"Um\",\"id\":\"1\"},{\"title\":\"Dois\",\"id\":\"2\"},{\"title\":\"Três\",\"id\":\"3\"},{\"title\":\"Quatro\",\"id\":\"4\"}]}]}"}],"messageVersion":1,"messageParamsJSON":""}}`,
			private, "interactive", "list", []string{"Um", "Dois", "Três", "Quatro"}, "Abrir"},
		{"native buttons in a group", "mixed", `{"body":{"text":"Vens?"},"nativeFlowMessage":{"buttons":[{"name":"quick_reply","buttonParamsJSON":"{\"display_text\":\"Sim\",\"id\":\"s\"}"}],"messageVersion":1,"messageParamsJSON":""}}`,
			group, "interactive", "buttons", []string{"Sim"}, ""},
		{"legacy buttons", "buttons", `{"contentText":"Pick one","headerType":"EMPTY","buttons":[{"buttonID":"y","buttonText":{"displayText":"Yes"},"type":"RESPONSE"}]}`,
			private, "buttons", "buttons", []string{"Yes"}, ""},
		{"legacy list", "list", `{"title":"Menu","description":"Choose","buttonText":"Open","listType":"SINGLE_SELECT","sections":[{"title":"Menu","rows":[{"rowID":"r1","title":"Soup"},{"rowID":"r2","title":"Salad"}]}]}`,
			private, "list", "list", []string{"Soup", "Salad"}, "Open"},
		{"published form", "galaxy_message", `{"header":{"title":"Inscrição","hasMediaAttachment":false},"body":{"text":"Preenche"},"nativeFlowMessage":{"buttons":[{"name":"galaxy_message","buttonParamsJSON":"{\"flow_message_version\":\"4\",\"flow_id\":\"123\",\"flow_token\":\"t\",\"flow_cta\":\"Abrir formulário\",\"flow_action\":\"navigate\",\"form_type\":\"template\"}"}],"messageVersion":1,"messageParamsJSON":""}}`,
			private, "interactive", "interactive", []string{"Abrir formulário"}, ""},
		{"inline form", "form_message", `{"header":{"title":"Teste"},"body":{"text":"Escolhe uma cor"},"nativeFlowMessage":{"buttons":[{"name":"form_message","buttonParamsJSON":""}],"messageParamsJSON":"{\"version\":\"2\",\"payload\":{\"type\":\"a2ui_form\",\"data\":{\"root\":\"form\",\"components\":[{\"id\":\"form\",\"component\":\"form\",\"children\":[\"cor\"]},{\"id\":\"cor\",\"component\":\"ChoicePicker\",\"label\":\"Cor\",\"variant\":\"mutuallyExclusive\",\"options\":[{\"id\":\"verde\",\"title\":\"Verde\"}]}]}}}"}}`,
			private, "", "", nil, ""},
	}
	for i, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			server := newMessageObservationTestServer()
			id, stream := server.broker.Subscribe()
			defer server.broker.Unsubscribe(id)
			message, _, err := nativePromptMessage(c.variant, json.RawMessage(c.content))
			if err != nil {
				t.Fatal(err)
			}
			receipt := whatsmeow.SendResponse{ID: "3EB0PROMPT" + string(rune('A'+i)), Sender: types.NewJID("fixture-bot", types.HiddenUserServer), Timestamp: time.Now()}
			server.observeAcceptedNativePrompt(c.chat, receipt, message)
			got := receiveBrokerEvent(t, stream).NormalizedMessage
			if got == nil || !got.FromMe || got.ID != server.outboundSendResponse(c.chat, receipt).MessageID {
				t.Fatalf("archive observation = %#v", got)
			}
			if wantContext := map[bool]string{true: "group", false: "private"}[c.chat.Server == types.GroupServer]; got.Context != wantContext {
				t.Fatalf("context = %q, want %q", got.Context, wantContext)
			}
			if c.wantType == "" {
				if got.NativeContent == nil || got.NativeContent.Kind != "form-offer" {
					t.Fatalf("form observation = %#v", got)
				}
			} else {
				if got.Type != c.wantType || got.Payload == nil || got.Payload.Prompt == nil || got.Payload.Prompt.ControlType != c.wantControl {
					t.Fatalf("prompt observation type=%q payload=%#v", got.Type, got.Payload)
				}
				if !reflect.DeepEqual(got.Payload.Prompt.Options, c.wantOptions) || got.Payload.Prompt.ActionLabel != c.wantAction {
					t.Fatalf("options = %q action = %q, want %q and %q", got.Payload.Prompt.Options, got.Payload.Prompt.ActionLabel, c.wantOptions, c.wantAction)
				}
			}
			// A later socket echo or a retried acknowledgement must not archive it twice.
			server.observeAcceptedNativePrompt(c.chat, receipt, message)
			assertNoBrokerEvent(t, stream)
		})
	}
}
