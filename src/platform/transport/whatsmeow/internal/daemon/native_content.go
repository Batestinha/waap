package daemon

import (
	"encoding/json"
	"sort"
	"strings"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

func nativeMessageContent(m *waE2E.Message, depth int) (*rpc.NativeMessageContent, string) {
	if m == nil || depth > 5 {
		return nil, ""
	}
	if rr := m.GetRichResponseMessage(); rr != nil {
		data := rr.GetUnifiedResponse().GetData()
		var layout struct {
			Sections []struct {
				View struct {
					Primitive struct {
						Type string               `json:"__typename"`
						Rows []rpc.NativeTableRow `json:"rows"`
					} `json:"primitive"`
				} `json:"view_model"`
			} `json:"sections"`
		}
		if len(data) > 0 && len(data) <= 512*1024 {
			if json.Unmarshal(data, &layout) != nil {
				layout.Sections = nil
			}
		}
		var tables [][]rpc.NativeTableRow
		var lines []string
		for _, section := range layout.Sections {
			p := section.View.Primitive
			if p.Type != "GenATableUXPrimitive" || len(p.Rows) == 0 || len(p.Rows) > 200 {
				continue
			}
			valid := true
			for _, row := range p.Rows {
				if len(row.Cells) == 0 || len(row.Cells) > 50 {
					valid = false
					break
				}
			}
			if !valid {
				continue
			}
			tables = append(tables, p.Rows)
			for _, row := range p.Rows {
				lines = append(lines, strings.Join(row.Cells, " | "))
			}
		}
		if len(tables) == 0 {
			for _, part := range rr.GetSubmessages() {
				rows := part.GetTableMetadata().GetRows()
				if len(rows) == 0 || len(rows) > 200 {
					continue
				}
				table := make([]rpc.NativeTableRow, 0, len(rows))
				for _, row := range rows {
					if len(row.GetItems()) == 0 || len(row.GetItems()) > 50 {
						break
					}
					table = append(table, rpc.NativeTableRow{Header: row.GetIsHeading(), Cells: row.GetItems()})
				}
				if len(table) != len(rows) {
					continue
				}
				tables = append(tables, table)
				for _, row := range table {
					lines = append(lines, strings.Join(row.Cells, " | "))
				}
			}
		}
		if len(tables) > 0 {
			return &rpc.NativeMessageContent{Kind: "rich-table", Tables: tables}, strings.Join(lines, "\n")
		}
	}
	if form := inlineFormOffer(m.GetInteractiveMessage()); form != nil {
		return &rpc.NativeMessageContent{Kind: "form-offer", Prompt: form}, form.Body
	}
	if response := m.GetInteractiveResponseMessage(); response != nil {
		flow := response.GetNativeFlowResponseMessage()
		// WhatsApp Web answers an inline form without quoting it (seen 2026-12-06): such an answer has no parent, and
		// the host matches it to the sender's open form by its field IDs. A published form's answer still needs one.
		parented := response.GetContextInfo().GetStanzaID() != ""
		if flow != nil && ((flow.GetName() == "form_message") || (flow.GetName() == "galaxy_message" && parented)) {
			params := flow.GetParamsJSON()
			var values map[string]any
			if len(params) > 0 && len(params) <= 131072 && json.Unmarshal([]byte(params), &values) == nil && values != nil {
				answers := values
				if flow.GetName() == "galaxy_message" {
					answers = publishedFormAnswers(values)
				}
				if len(answers) == 0 && flow.GetName() == "galaxy_message" {
					return nil, ""
				}
				keys := make([]string, 0, len(answers))
				for k := range answers {
					keys = append(keys, k)
				}
				sort.Strings(keys)
				var lines []string
				for _, k := range keys {
					v, _ := json.Marshal(answers[k])
					lines = append(lines, k+" = "+string(v))
				}
				return &rpc.NativeMessageContent{Kind: "form-response", Prompt: inlineFormOffer(response.GetContextInfo().GetQuotedMessage().GetInteractiveMessage()), Form: flow.GetName(), ParentID: response.GetContextInfo().GetStanzaID(), Answers: answers}, strings.Join(lines, "\n")
			}
		}
	}
	if content, body := nativeMessageContent(m.GetProtocolMessage().GetEditedMessage(), depth+1); content != nil {
		return content, body
	}
	if content, body := nativeMessageContent(m.GetBotForwardedMessage().GetMessage(), depth+1); content != nil {
		return content, body
	}
	for _, inner := range wrappedMessages(m) {
		if content, body := nativeMessageContent(inner, depth+1); content != nil {
			return content, body
		}
	}
	return nil, ""
}

func nativeChoiceReply(reply *waE2E.InteractiveResponseMessage) *rpc.NormalizedInteractiveResponsePayload {
	flow := reply.GetNativeFlowResponseMessage()
	if flow == nil || len(flow.GetParamsJSON()) > 8192 {
		return nil
	}
	var selected struct {
		ID          string `json:"id"`
		Title       string `json:"title"`
		DisplayText string `json:"display_text"`
	}
	if json.Unmarshal([]byte(flow.GetParamsJSON()), &selected) != nil || selected.ID == "" {
		return nil
	}
	var kind string
	switch flow.GetName() {
	case "quick_reply":
		kind = "button"
	case "single_select":
		kind = "list"
	case "menu_options":
		// Messenger returns menu_options for a Business sender's single-select
		// offer. Verify that the quoted parent actually offered the selected ID.
		if reply.GetContextInfo().GetStanzaID() == "" || !quotedListOffers(reply.GetContextInfo().GetQuotedMessage(), selected.ID, 0) {
			return nil
		}
		kind = "list"
	default:
		return nil
	}
	return &rpc.NormalizedInteractiveResponsePayload{ControlType: kind, SelectedID: selected.ID, SelectedLabel: firstNonEmpty(selected.Title, selected.DisplayText, reply.GetBody().GetText())}
}

func quotedListOffers(message *waE2E.Message, id string, depth int) bool {
	if message == nil || depth > 5 {
		return false
	}
	for _, button := range message.GetInteractiveMessage().GetNativeFlowMessage().GetButtons() {
		if button.GetName() != "single_select" || len(button.GetButtonParamsJSON()) > 65536 {
			continue
		}
		var offer struct {
			Sections []struct {
				Rows []struct {
					ID string `json:"id"`
				} `json:"rows"`
			} `json:"sections"`
		}
		if json.Unmarshal([]byte(button.GetButtonParamsJSON()), &offer) != nil {
			continue
		}
		for _, section := range offer.Sections {
			for _, row := range section.Rows {
				if row.ID == id {
					return true
				}
			}
		}
	}
	for _, inner := range wrappedMessages(message) {
		if quotedListOffers(inner, id, depth+1) {
			return true
		}
	}
	return false
}

func publishedFormAnswers(values map[string]any) map[string]any {
	params, _ := values["wa_flow_response_params"].(map[string]any)
	text, _ := params["response_message"].(string)
	var response struct {
		Response []struct {
			Name  string
			Value any
		}
		Screens []struct {
			Components []struct {
				Name  string
				Value any
			}
		}
	}
	if json.Unmarshal([]byte(text), &response) != nil {
		return nil
	}
	result := map[string]any{}
	for _, v := range response.Response {
		if v.Name != "" {
			result[v.Name] = v.Value
		}
	}
	for _, s := range response.Screens {
		for _, v := range s.Components {
			if v.Name != "" {
				result[v.Name] = v.Value
			}
		}
	}
	return result
}
