package daemon

import (
	"bytes"
	"image/jpeg"
	"net/url"
	"strings"

	"go.mau.fi/whatsmeow/proto/waE2E"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

const maxLinkPreviewJPEGBytes = 32 * 1024

func archivedMessageContent(info *waE2E.ContextInfo, preview *rpc.NormalizedLinkPreview, kind string) *rpc.NormalizedMessageContent {
	content := &rpc.NormalizedMessageContent{}
	if info != nil {
		content.Forwarded = info.IsForwarded
		content.ForwardingScore = info.ForwardingScore
	}
	if kind == "chat" || kind == "text" {
		content.LinkPreview = preview
	}
	if content.Forwarded == nil && content.ForwardingScore == nil && content.LinkPreview == nil {
		return nil
	}
	return content
}

func archivedLinkPreview(message *waE2E.Message) *rpc.NormalizedLinkPreview {
	if message == nil {
		return nil
	}
	for _, wrapped := range wrappedMessages(message) {
		if preview := archivedLinkPreview(wrapped); preview != nil {
			return preview
		}
	}
	text := message.GetExtendedTextMessage()
	if text == nil {
		return nil
	}
	address := strings.TrimSpace(text.GetMatchedText())
	parsed, err := url.Parse(address)
	if len(address) > 2048 || err != nil || parsed.Hostname() == "" || parsed.User != nil ||
		(parsed.Scheme != "https" && parsed.Scheme != "http") || strings.ContainsAny(address, " \\\r\n\t") {
		return nil
	}
	title, description := strings.TrimSpace(text.GetTitle()), strings.TrimSpace(text.GetDescription())
	if len(title) > 512 {
		title = strings.ToValidUTF8(title[:512], "")
	}
	if len(description) > 2048 {
		description = strings.ToValidUTF8(description[:2048], "")
	}
	var thumbnail []byte
	if data := text.GetJPEGThumbnail(); len(data) <= maxLinkPreviewJPEGBytes && smallJPEG(data) {
		if config, err := jpeg.DecodeConfig(bytes.NewReader(data)); err == nil && config.Width <= 512 && config.Height <= 512 {
			thumbnail = data
		}
	}
	if title == "" && description == "" && thumbnail == nil && text.PreviewType == nil {
		return nil
	}
	return &rpc.NormalizedLinkPreview{URL: address, Title: title, Description: description, ThumbnailJPEG: thumbnail}
}
