package daemon

import (
	"encoding/json"
	"regexp"
	"strings"
	"unicode/utf8"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

var formIdentifier = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

type formComponent struct {
	ID        string           `json:"id"`
	Component string           `json:"component"`
	Children  []string         `json:"children"`
	Label     string           `json:"label"`
	Variant   string           `json:"variant"`
	Custom    bool             `json:"allow_custom_answer"`
	Options   []rpc.FormChoice `json:"options"`
}

func formText(s string, max int) bool {
	return strings.TrimSpace(s) != "" && utf8.RuneCountInString(s) <= max
}

// Only expose a fillable form when every field referenced by the root is supported.
func inlineFormOffer(message *waE2E.InteractiveMessage) *rpc.InlineForm {
	flow := message.GetNativeFlowMessage()
	buttons := flow.GetButtons()
	if len(buttons) != 1 || buttons[0].GetName() != "form_message" {
		return nil
	}
	params := flow.GetMessageParamsJSON()
	if len(params) == 0 || len(params) > 128*1024 {
		return nil
	}
	var offer struct {
		Version string `json:"version"`
		Payload struct {
			Type string `json:"type"`
			Data struct {
				Root       string          `json:"root"`
				Components []formComponent `json:"components"`
			} `json:"data"`
		} `json:"payload"`
	}
	if json.Unmarshal([]byte(params), &offer) != nil || offer.Version != "2" || offer.Payload.Type != "a2ui_form" {
		return nil
	}
	data := offer.Payload.Data
	if data.Root != "form" || len(data.Components) < 2 || len(data.Components) > 21 {
		return nil
	}
	byID := make(map[string]formComponent, len(data.Components))
	for _, c := range data.Components {
		if !formIdentifier.MatchString(c.ID) {
			return nil
		}
		if _, exists := byID[c.ID]; exists {
			return nil
		}
		byID[c.ID] = c
	}
	root := byID[data.Root]
	if root.Component != "form" || len(root.Children) != len(data.Components)-1 {
		return nil
	}
	form := &rpc.InlineForm{Kind: "inline-form", Title: message.GetHeader().GetTitle(), Body: message.GetBody().GetText(), Footer: message.GetFooter().GetText()}
	if (form.Title != "" && !formText(form.Title, 120)) || !formText(form.Body, 1024) || utf8.RuneCountInString(form.Footer) > 120 {
		return nil
	}
	for _, id := range root.Children {
		c := byID[id]
		delete(byID, id)
		if c.Component != "ChoicePicker" || !formText(c.Label, 200) || len(c.Options) < 1 || len(c.Options) > 10 || (c.Variant != "multipleSelection" && c.Variant != "mutuallyExclusive") {
			return nil
		}
		seen := map[string]bool{}
		for _, option := range c.Options {
			if !formIdentifier.MatchString(option.ID) || seen[option.ID] || !formText(option.Title, 100) {
				return nil
			}
			seen[option.ID] = true
		}
		form.Fields = append(form.Fields, rpc.FormField{ID: id, Label: c.Label, Choices: c.Options, Multiple: c.Variant == "multipleSelection", CustomAnswer: c.Custom})
	}
	return form
}
