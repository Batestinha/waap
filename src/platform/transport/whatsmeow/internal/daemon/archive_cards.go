package daemon

import (
	"archive/zip"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"os"
	"strconv"
	"strings"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

const (
	maxArchiveMediaBytes         = 25 * 1024 * 1024
	maxInlineCardJPEGBytes       = 200 * 1024
	stickerPackThumbnailFileName = "thumbnail.jpg"
)

// stickerPackDownloader is the slice of Client used to fetch a pack without a network in tests.
type stickerPackDownloader interface {
	Download(ctx context.Context, msg whatsmeow.DownloadableMessage) ([]byte, error)
	DownloadMediaWithPath(ctx context.Context, directPath string, encFileHash, fileHash, mediaKey []byte, mediaType whatsmeow.MediaType, mmsType string, allowNoHash bool) ([]byte, error)
	FetchStickerPack(ctx context.Context, packID string) (*types.StickerPack, error)
}

func presentedArchiveMedia(ctx context.Context, downloader stickerPackDownloader, message *waE2E.Message) (rpc.DownloadedMediaResponse, bool, error) {
	if pack := stickerPackMessage(message); pack != nil {
		return downloadStickerPack(ctx, downloader, pack), true, nil
	}
	if jpeg := inlineCardJPEG(message); jpeg != nil {
		return rpc.DownloadedMediaResponse{
			Found:      true,
			Filename:   stickerPackThumbnailFileName,
			MimeType:   "image/jpeg",
			DataBase64: base64.StdEncoding.EncodeToString(jpeg),
		}, true, nil
	}
	return rpc.DownloadedMediaResponse{}, false, nil
}

func stickerPackMessage(message *waE2E.Message) *waE2E.StickerPackMessage {
	if message == nil {
		return nil
	}
	if pack := message.GetStickerPackMessage(); pack != nil {
		return pack
	}
	for _, wrapped := range wrappedMessages(message) {
		if pack := stickerPackMessage(wrapped); pack != nil {
			return pack
		}
	}
	return nil
}

func downloadStickerPack(ctx context.Context, downloader stickerPackDownloader, pack *waE2E.StickerPackMessage) rpc.DownloadedMediaResponse {
	if pack == nil {
		return rpc.DownloadedMediaResponse{Found: false}
	}
	files := make([]rpc.DownloadedMediaFile, 0, 1+len(pack.GetStickers()))
	if thumbnail := downloadPackThumbnail(ctx, downloader, pack); len(thumbnail) > 0 && len(thumbnail) <= maxArchiveMediaBytes {
		files = append(files, rpc.DownloadedMediaFile{
			Role:       "thumbnail",
			Filename:   stickerPackThumbnailFileName,
			MimeType:   "image/jpeg",
			DataBase64: base64.StdEncoding.EncodeToString(thumbnail),
		})
	}
	listed := pack.GetStickers()
	if len(listed) > maxStickerPackStickers {
		listed = listed[:maxStickerPackStickers]
	}
	switch {
	case pack.GetDirectPath() != "":
		zipBytes, err := downloader.Download(ctx, pack)
		if err == nil && len(zipBytes) > 0 && len(zipBytes) <= maxStickerPackInputBytes {
			unpacked, unpackErr := unpackStickerPackZip(zipBytes, listed)
			if unpackErr == nil {
				files = append(files, unpacked...)
			}
		}
	case strings.TrimSpace(pack.GetStickerPackID()) != "":
		catalog, err := downloader.FetchStickerPack(ctx, pack.GetStickerPackID())
		if err == nil && catalog != nil {
			files = append(files, downloadCatalogStickers(ctx, downloader, catalog, listed)...)
		}
	}
	if len(files) == 0 {
		return rpc.DownloadedMediaResponse{Found: false}
	}
	return rpc.DownloadedMediaResponse{Found: true, Files: files}
}

func downloadPackThumbnail(ctx context.Context, downloader stickerPackDownloader, pack *waE2E.StickerPackMessage) []byte {
	if pack.GetThumbnailDirectPath() == "" || len(pack.GetMediaKey()) == 0 {
		return nil
	}
	data, err := downloader.DownloadMediaWithPath(
		ctx,
		pack.GetThumbnailDirectPath(),
		pack.GetThumbnailEncSHA256(),
		pack.GetThumbnailSHA256(),
		pack.GetMediaKey(),
		whatsmeow.MediaStickerPackThumbnail,
		"",
		false,
	)
	if err != nil || len(data) == 0 || len(data) > maxArchiveMediaBytes {
		return nil
	}
	return data
}

func downloadCatalogStickers(ctx context.Context, downloader stickerPackDownloader, catalog *types.StickerPack, listed []*waE2E.StickerPackMessage_Sticker) []rpc.DownloadedMediaFile {
	files := make([]rpc.DownloadedMediaFile, 0, len(catalog.Stickers))
	seen := map[string]bool{}
	total := 0
	for index, item := range catalog.Stickers {
		if len(files) >= maxStickerPackStickers {
			break
		}
		if item == nil {
			continue
		}
		data, err := downloader.Download(ctx, item)
		if err != nil || len(data) == 0 || len(data) > maxArchiveMediaBytes {
			continue
		}
		if total+len(data) > maxStickerPackInputBytes {
			break
		}
		name := stickerPackFileName(data)
		if index < len(listed) && strings.TrimSpace(listed[index].GetFileName()) != "" {
			name = listed[index].GetFileName()
		}
		if seen[name] {
			continue
		}
		seen[name] = true
		total += len(data)
		mimeType := strings.TrimSpace(item.MimeType)
		if mimeType == "" {
			mimeType = "image/webp"
		}
		files = append(files, rpc.DownloadedMediaFile{
			Role:       "sticker",
			Filename:   name,
			MimeType:   mimeType,
			DataBase64: base64.StdEncoding.EncodeToString(data),
		})
	}
	return files
}

// unpackStickerPackZip reads a user-created pack zip, keeps each sticker once, and deletes the zip file.
func unpackStickerPackZip(data []byte, listed []*waE2E.StickerPackMessage_Sticker) ([]rpc.DownloadedMediaFile, error) {
	file, err := os.CreateTemp("", "wabp-sticker-pack-*.zip")
	if err != nil {
		return nil, err
	}
	name := file.Name()
	defer os.Remove(name)
	if _, err = file.Write(data); err != nil {
		_ = file.Close()
		return nil, err
	}
	if err = file.Close(); err != nil {
		return nil, err
	}
	opened, err := os.Open(name)
	if err != nil {
		return nil, err
	}
	defer opened.Close()
	info, err := opened.Stat()
	if err != nil {
		return nil, err
	}
	reader, err := zip.NewReader(opened, info.Size())
	if err != nil {
		return nil, err
	}
	entries := map[string]*zip.File{}
	for _, entry := range reader.File {
		if _, exists := entries[entry.Name]; !exists {
			entries[entry.Name] = entry
		}
	}
	files := make([]rpc.DownloadedMediaFile, 0, len(listed))
	seen := map[string]bool{}
	total := 0
	for _, sticker := range listed {
		if len(files) >= maxStickerPackStickers {
			break
		}
		if sticker == nil {
			continue
		}
		fileName := strings.TrimSpace(sticker.GetFileName())
		if fileName == "" || seen[fileName] {
			continue
		}
		entry := entries[fileName]
		if entry == nil {
			continue
		}
		if total >= maxStickerPackInputBytes {
			break
		}
		remaining := maxStickerPackInputBytes - total
		if remaining > maxArchiveMediaBytes {
			remaining = maxArchiveMediaBytes
		}
		payload, readErr := zipEntryBytes(entry, remaining)
		if readErr != nil || len(payload) == 0 {
			continue
		}
		seen[fileName] = true
		total += len(payload)
		mimeType := strings.TrimSpace(sticker.GetMimetype())
		if mimeType == "" {
			mimeType = "image/webp"
		}
		files = append(files, rpc.DownloadedMediaFile{
			Role:       "sticker",
			Filename:   fileName,
			MimeType:   mimeType,
			DataBase64: base64.StdEncoding.EncodeToString(payload),
		})
	}
	return files, nil
}

func zipEntryBytes(entry *zip.File, limit int) ([]byte, error) {
	if entry.UncompressedSize64 > uint64(limit) {
		return nil, io.ErrUnexpectedEOF
	}
	reader, err := entry.Open()
	if err != nil {
		return nil, err
	}
	defer reader.Close()
	data, err := io.ReadAll(io.LimitReader(reader, int64(limit)+1))
	if err != nil {
		return nil, err
	}
	if len(data) == 0 || len(data) > limit {
		return nil, io.ErrUnexpectedEOF
	}
	return data, nil
}

func inlineCardJPEG(message *waE2E.Message) []byte {
	if message == nil {
		return nil
	}
	for _, wrapped := range wrappedMessages(message) {
		if jpeg := inlineCardJPEG(wrapped); jpeg != nil {
			return jpeg
		}
	}
	if invite := message.GetGroupInviteMessage(); invite != nil && smallJPEG(invite.GetJPEGThumbnail()) {
		return invite.GetJPEGThumbnail()
	}
	if order := message.GetOrderMessage(); order != nil && smallJPEG(order.GetThumbnail()) {
		return order.GetThumbnail()
	}
	return nil
}

func smallJPEG(data []byte) bool {
	return len(data) >= 3 && len(data) <= maxInlineCardJPEGBytes && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF
}

func messageHasInlineCardJPEG(message *waE2E.Message) bool {
	return inlineCardJPEG(message) != nil
}

func archiveCardPayload(message *waE2E.Message) *rpc.NormalizedMessagePayload {
	if message == nil {
		return nil
	}
	for _, wrapped := range wrappedMessages(message) {
		if payload := archiveCardPayload(wrapped); payload != nil {
			return payload
		}
	}
	if pack := message.GetStickerPackMessage(); pack != nil {
		return stickerPackPayload(pack)
	}
	if message.GetPtvMessage() != nil {
		return &rpc.NormalizedMessagePayload{Version: 1, Kind: "video_note"}
	}
	if buttons := message.GetButtonsMessage(); buttons != nil {
		return promptPayload("buttons", strings.TrimSpace(buttons.GetText()), strings.TrimSpace(buttons.GetContentText()), strings.TrimSpace(buttons.GetFooterText()), buttonLabels(buttons))
	}
	if list := message.GetListMessage(); list != nil {
		payload := promptPayload("list", strings.TrimSpace(list.GetTitle()), strings.TrimSpace(list.GetDescription()), strings.TrimSpace(list.GetFooterText()), listLabels(list))
		payload.Prompt.ActionLabel = strings.TrimSpace(list.GetButtonText())
		return payload
	}
	if template := message.GetTemplateMessage(); template != nil {
		if payload := templatePayload(template); payload != nil {
			return payload
		}
	}
	if interactive := message.GetInteractiveMessage(); interactive != nil {
		payload := promptPayload(interactiveControlType(interactive), strings.TrimSpace(interactive.GetHeader().GetTitle()), strings.TrimSpace(interactive.GetBody().GetText()), strings.TrimSpace(interactive.GetFooter().GetText()), interactiveLabels(interactive))
		payload.Prompt.ActionLabel = interactiveListLabel(interactive)
		return payload
	}
	if invite := message.GetGroupInviteMessage(); invite != nil {
		payload := &rpc.NormalizedGroupInvitePayload{
			GroupName: strings.TrimSpace(invite.GetGroupName()),
			Caption:   strings.TrimSpace(invite.GetCaption()),
		}
		if smallJPEG(invite.GetJPEGThumbnail()) {
			payload.ThumbnailFileName = stickerPackThumbnailFileName
		}
		return &rpc.NormalizedMessagePayload{Version: 1, Kind: "group_invite", GroupInvite: payload}
	}
	if call := message.GetCallLogMesssage(); call != nil {
		callType := "voice"
		if call.GetIsVideo() {
			callType = "video"
		}
		payload := &rpc.NormalizedCallLogPayload{CallType: callType}
		if call.CallOutcome != nil {
			payload.Outcome = enumLabel(call.GetCallOutcome())
		}
		if call.DurationSecs != nil && call.GetDurationSecs() > 0 {
			payload.DurationSeconds = call.GetDurationSecs()
		}
		return &rpc.NormalizedMessagePayload{Version: 1, Kind: "call_log", CallLog: payload}
	}
	if scheduled := message.GetScheduledCallCreationMessage(); scheduled != nil {
		payload := &rpc.NormalizedScheduledCallPayload{Title: strings.TrimSpace(scheduled.GetTitle())}
		if scheduled.GetScheduledTimestampMS() > 0 {
			payload.ScheduledAt = time.UnixMilli(scheduled.GetScheduledTimestampMS()).UTC().Format(time.RFC3339Nano)
		}
		return &rpc.NormalizedMessagePayload{Version: 1, Kind: "scheduled_call", ScheduledCall: payload}
	}
	if product := message.GetProductMessage(); product != nil {
		snapshot := product.GetProduct()
		payload := &rpc.NormalizedProductPayload{
			Title:       strings.TrimSpace(snapshot.GetTitle()),
			Description: firstNonEmpty(strings.TrimSpace(snapshot.GetDescription()), strings.TrimSpace(product.GetBody())),
			Price:       productPrice(snapshot),
		}
		return &rpc.NormalizedMessagePayload{Version: 1, Kind: "product", Product: payload}
	}
	if order := message.GetOrderMessage(); order != nil {
		payload := &rpc.NormalizedOrderPayload{
			Title:   strings.TrimSpace(order.GetOrderTitle()),
			Message: strings.TrimSpace(order.GetMessage()),
			Price:   amountText(order.TotalAmount1000, order.GetTotalCurrencyCode()),
		}
		if order.ItemCount != nil {
			payload.ItemCount = order.GetItemCount()
		}
		if order.Status != nil {
			payload.Status = enumLabel(order.GetStatus())
		}
		if smallJPEG(order.GetThumbnail()) {
			payload.ThumbnailFileName = stickerPackThumbnailFileName
		}
		return &rpc.NormalizedMessagePayload{Version: 1, Kind: "order", Order: payload}
	}
	return nil
}

func stickerPackPayload(pack *waE2E.StickerPackMessage) *rpc.NormalizedMessagePayload {
	stickers := make([]rpc.NormalizedStickerPackSticker, 0, len(pack.GetStickers()))
	for _, sticker := range pack.GetStickers() {
		if len(stickers) >= maxStickerPackStickers {
			break
		}
		if sticker == nil {
			continue
		}
		fileName := strings.TrimSpace(sticker.GetFileName())
		if fileName == "" {
			continue
		}
		item := rpc.NormalizedStickerPackSticker{
			FileName: fileName,
			Animated: sticker.GetIsAnimated(),
			Lottie:   sticker.GetIsLottie(),
		}
		if emojis := sticker.GetEmojis(); len(emojis) > 0 {
			item.Emoji = strings.TrimSpace(emojis[0])
		}
		stickers = append(stickers, item)
	}
	if stickers == nil {
		stickers = []rpc.NormalizedStickerPackSticker{}
	}
	payload := &rpc.NormalizedStickerPackPayload{
		Name:        strings.TrimSpace(pack.GetName()),
		Publisher:   strings.TrimSpace(pack.GetPublisher()),
		Description: strings.TrimSpace(pack.GetPackDescription()),
		Caption:     strings.TrimSpace(pack.GetCaption()),
		Stickers:    stickers,
	}
	if pack.GetThumbnailDirectPath() != "" {
		payload.ThumbnailFileName = stickerPackThumbnailFileName
	}
	return &rpc.NormalizedMessagePayload{Version: 1, Kind: "sticker_pack", StickerPack: payload}
}

func promptPayload(controlType, title, text, footer string, options []string) *rpc.NormalizedMessagePayload {
	if options == nil {
		options = []string{}
	}
	return &rpc.NormalizedMessagePayload{
		Version: 1,
		Kind:    "prompt",
		Prompt: &rpc.NormalizedPromptPayload{
			ControlType: controlType,
			Title:       title,
			Text:        text,
			Footer:      footer,
			Options:     options,
		},
	}
}

func templatePayload(template *waE2E.TemplateMessage) *rpc.NormalizedMessagePayload {
	hydrated := template.GetHydratedFourRowTemplate()
	if hydrated == nil {
		hydrated = template.GetHydratedTemplate()
	}
	if hydrated == nil {
		if interactive := template.GetInteractiveMessageTemplate(); interactive != nil {
			return promptPayload("template", strings.TrimSpace(interactive.GetHeader().GetTitle()), strings.TrimSpace(interactive.GetBody().GetText()), strings.TrimSpace(interactive.GetFooter().GetText()), interactiveLabels(interactive))
		}
		return promptPayload("template", "", "", "", nil)
	}
	labels := make([]string, 0, len(hydrated.GetHydratedButtons()))
	for _, button := range hydrated.GetHydratedButtons() {
		if reply := button.GetQuickReplyButton(); reply != nil {
			if label := strings.TrimSpace(reply.GetDisplayText()); label != "" {
				labels = append(labels, label)
			}
		}
	}
	return promptPayload("template", strings.TrimSpace(hydrated.GetHydratedTitleText()), strings.TrimSpace(hydrated.GetHydratedContentText()), strings.TrimSpace(hydrated.GetHydratedFooterText()), labels)
}

func buttonLabels(buttons *waE2E.ButtonsMessage) []string {
	labels := make([]string, 0, len(buttons.GetButtons()))
	for _, button := range buttons.GetButtons() {
		if label := strings.TrimSpace(button.GetButtonText().GetDisplayText()); label != "" {
			labels = append(labels, label)
		}
	}
	return labels
}

func listLabels(list *waE2E.ListMessage) []string {
	labels := make([]string, 0)
	for _, section := range list.GetSections() {
		for _, row := range section.GetRows() {
			if label := strings.TrimSpace(row.GetTitle()); label != "" {
				labels = append(labels, label)
			}
		}
	}
	return labels
}

// interactiveControlType names a native message by what the recipient sees:
// reply buttons, a selection list, or another interactive card.
func interactiveControlType(interactive *waE2E.InteractiveMessage) string {
	buttons := interactive.GetNativeFlowMessage().GetButtons()
	if len(buttons) == 0 {
		return "interactive"
	}
	quickReplies := 0
	for _, button := range buttons {
		switch button.GetName() {
		case "single_select":
			return "list"
		case "quick_reply":
			quickReplies++
		}
	}
	if quickReplies == len(buttons) {
		return "buttons"
	}
	return "interactive"
}

// interactiveListLabel is the text on a selection list's button, which opens its rows.
func interactiveListLabel(interactive *waE2E.InteractiveMessage) string {
	for _, button := range interactive.GetNativeFlowMessage().GetButtons() {
		if button.GetName() != "single_select" {
			continue
		}
		var params struct {
			Title string `json:"title"`
		}
		if json.Unmarshal([]byte(button.GetButtonParamsJSON()), &params) == nil {
			return strings.TrimSpace(params.Title)
		}
	}
	return ""
}

func interactiveLabels(interactive *waE2E.InteractiveMessage) []string {
	native := interactive.GetNativeFlowMessage()
	if native == nil {
		return []string{}
	}
	labels := make([]string, 0, len(native.GetButtons()))
	for _, button := range native.GetButtons() {
		// A choice shows its own text: a reply button's display text, or every row of a selection list.
		var params struct {
			DisplayText string `json:"display_text"`
			FlowCTA     string `json:"flow_cta"`
			Sections    []struct {
				Rows []struct {
					Title string `json:"title"`
				} `json:"rows"`
			} `json:"sections"`
		}
		if json.Unmarshal([]byte(button.GetButtonParamsJSON()), &params) == nil {
			if label := strings.TrimSpace(firstNonEmpty(params.DisplayText, params.FlowCTA)); label != "" {
				labels = append(labels, label)
				continue
			}
			rows := 0
			for _, section := range params.Sections {
				for _, row := range section.Rows {
					if label := strings.TrimSpace(row.Title); label != "" {
						labels = append(labels, label)
						rows++
					}
				}
			}
			if rows > 0 {
				continue
			}
		}
		if label := strings.TrimSpace(button.GetName()); label != "" {
			labels = append(labels, label)
		}
	}
	return labels
}

func archiveCardBody(message *waE2E.Message) string {
	if message == nil {
		return ""
	}
	for _, wrapped := range wrappedMessages(message) {
		if text := archiveCardBody(wrapped); text != "" {
			return text
		}
	}
	if buttons := message.GetButtonsMessage(); buttons != nil {
		return firstNonEmpty(buttons.GetContentText(), buttons.GetText(), buttons.GetFooterText())
	}
	if list := message.GetListMessage(); list != nil {
		return firstNonEmpty(list.GetDescription(), list.GetTitle(), list.GetFooterText())
	}
	if template := message.GetTemplateMessage(); template != nil {
		hydrated := template.GetHydratedFourRowTemplate()
		if hydrated == nil {
			hydrated = template.GetHydratedTemplate()
		}
		if hydrated != nil {
			return firstNonEmpty(hydrated.GetHydratedContentText(), hydrated.GetHydratedTitleText(), hydrated.GetHydratedFooterText())
		}
		if interactive := template.GetInteractiveMessageTemplate(); interactive != nil {
			return firstNonEmpty(interactive.GetBody().GetText(), interactive.GetHeader().GetTitle(), interactive.GetFooter().GetText())
		}
	}
	if interactive := message.GetInteractiveMessage(); interactive != nil {
		return firstNonEmpty(interactive.GetBody().GetText(), interactive.GetHeader().GetTitle(), interactive.GetFooter().GetText())
	}
	if invite := message.GetGroupInviteMessage(); invite != nil {
		return strings.TrimSpace(invite.GetCaption())
	}
	if call := message.GetCallLogMesssage(); call != nil {
		return callLogLine(call)
	}
	if scheduled := message.GetScheduledCallCreationMessage(); scheduled != nil {
		return strings.TrimSpace(scheduled.GetTitle())
	}
	if product := message.GetProductMessage(); product != nil {
		return firstNonEmpty(product.GetProduct().GetTitle(), product.GetBody())
	}
	if order := message.GetOrderMessage(); order != nil {
		return firstNonEmpty(order.GetOrderTitle(), order.GetMessage())
	}
	return ""
}

func callLogLine(call *waE2E.CallLogMessage) string {
	kind := "Voice call"
	if call.GetIsVideo() {
		kind = "Video call"
	}
	parts := []string{kind}
	if call.CallOutcome != nil {
		if outcome := enumLabel(call.GetCallOutcome()); outcome != "" {
			parts = append(parts, outcome)
		}
	}
	if call.DurationSecs != nil && call.GetDurationSecs() > 0 {
		parts = append(parts, formatProtocolDuration(uint32(call.GetDurationSecs())))
	}
	return strings.Join(parts, " · ")
}

func productPrice(snapshot *waE2E.ProductMessage_ProductSnapshot) string {
	if snapshot == nil {
		return ""
	}
	if snapshot.SalePriceAmount1000 != nil {
		return formatAmount1000(snapshot.GetSalePriceAmount1000(), snapshot.GetCurrencyCode())
	}
	return amountText(snapshot.PriceAmount1000, snapshot.GetCurrencyCode())
}

func amountText(amount *int64, currency string) string {
	if amount == nil {
		return ""
	}
	return formatAmount1000(*amount, currency)
}

func formatAmount1000(amount int64, currency string) string {
	sign := ""
	if amount < 0 {
		sign = "-"
		amount = -amount
	}
	text := strings.TrimRight(strings.TrimRight(
		sign+strconv.FormatInt(amount/1000, 10)+"."+leftPad3(amount%1000),
		"0",
	), ".")
	currency = strings.TrimSpace(currency)
	if currency == "" {
		return text
	}
	return text + " " + currency
}

func leftPad3(value int64) string {
	digits := strconv.FormatInt(value, 10)
	for len(digits) < 3 {
		digits = "0" + digits
	}
	return digits
}

func enumLabel(value interface{ String() string }) string {
	label := strings.TrimSpace(value.String())
	if label == "" {
		return ""
	}
	return strings.ToLower(strings.ReplaceAll(label, "_", " "))
}

func promotedDownloadable(message *waE2E.Message) whatsmeow.DownloadableMessage {
	if message == nil {
		return nil
	}
	if buttons := message.GetButtonsMessage(); buttons != nil {
		if downloadable := firstMedia(buttons.GetImageMessage(), buttons.GetVideoMessage(), buttons.GetDocumentMessage()); downloadable != nil {
			return downloadable
		}
	}
	if interactive := message.GetInteractiveMessage(); interactive != nil {
		if header := interactive.GetHeader(); header != nil {
			if downloadable := firstMedia(header.GetImageMessage(), header.GetVideoMessage(), header.GetDocumentMessage()); downloadable != nil {
				return downloadable
			}
		}
	}
	if template := message.GetTemplateMessage(); template != nil {
		hydrated := template.GetHydratedFourRowTemplate()
		if hydrated == nil {
			hydrated = template.GetHydratedTemplate()
		}
		if hydrated != nil {
			if downloadable := firstMedia(hydrated.GetImageMessage(), hydrated.GetVideoMessage(), hydrated.GetDocumentMessage()); downloadable != nil {
				return downloadable
			}
		}
	}
	if product := message.GetProductMessage().GetProduct(); product != nil {
		if image := product.GetProductImage(); image != nil {
			return image
		}
	}
	return nil
}

func firstMedia(image *waE2E.ImageMessage, video *waE2E.VideoMessage, document *waE2E.DocumentMessage) whatsmeow.DownloadableMessage {
	if image != nil {
		return image
	}
	if video != nil {
		return video
	}
	if document != nil {
		return document
	}
	return nil
}

func promotedMediaMessage(message *waE2E.Message) *waE2E.Message {
	downloadable := promotedDownloadable(message)
	switch typed := downloadable.(type) {
	case *waE2E.ImageMessage:
		return &waE2E.Message{ImageMessage: typed}
	case *waE2E.VideoMessage:
		return &waE2E.Message{VideoMessage: typed}
	case *waE2E.DocumentMessage:
		return &waE2E.Message{DocumentMessage: typed}
	default:
		return nil
	}
}
