/**
 * Message extraction: maps an accepted update into the envelope handed to
 * consumers, materializing photo, voice, and document payloads.
 */

import {
  formatDocumentText,
  hasDocument,
  materializeDocument,
  type TelegramDocument,
} from "../document.js";
import {
  formatPhotoText,
  hasPhoto,
  materializePhoto,
  pickPhotoVariant,
} from "../photo.js";
import type { TelegramUpdate } from "../telegram-client.js";
import { isSttConfigured, transcribeVoiceReliable } from "../transcribe.js";
import {
  formatVoiceText,
  getVoiceFileId,
  hasVoice,
  materializeVoice,
  type TelegramVoice,
} from "../voice.js";
import { readMessageProvenance } from "./message-provenance.js";
import { extractReplyContext } from "./reply-context.js";
import type { IncomingMediaContext, IncomingOwnerMessage } from "./types.js";

/**
 * Extract an accepted message into the shape handed to consumers (shared by
 * the background poller and telegram-inbox). Plain-text messages map 1:1.
 * Photo messages (no text, non-empty `photo`) download the largest variant to
 * the media dir and deliver the absolute path (caption carried); on any
 * download/save failure they degrade to the file_id + error note in `text` —
 * the update is NEVER dropped. Voice messages (no text, non-empty `voice`)
 * download the note, save it, and — when `media.stt.apiKey` is configured —
 * transcribe it via the OpenAI-compatible STT endpoint, delivering the
 * transcript; without STT the saved path is delivered with an "unavailable"
 * note (still a successful receive); on any download failure they degrade to
 * the file_id + error note — NEVER dropped. Document messages (a usable
 * `document` object — with or without text) download the file, save it as
 * `<mediaDir>/<update_id>.<safe-ext from file_name>` (over-limit sizes are
 * refused with an explicit reason), and deliver the path + metadata; on any
 * failure they degrade to the file_id + error note — NEVER dropped. A
 * text+document message carries BOTH: the original text plus the document
 * line. When `media.token` is absent (tests without a token) media messages
 * degrade without a download.
 */
export async function extractIncomingMessage(
  update: TelegramUpdate,
  media: IncomingMediaContext = {},
): Promise<IncomingOwnerMessage> {
  const message = update.message!;
  // Read the reference and the provenance ONCE and let every variant below
  // inherit both through `base`: the plain-text, photo, voice, document, and
  // text+document returns all spread `base`, so no delivery path can lose
  // either by omission, and no media formatter has to know what a forward is.
  const replyTo = extractReplyContext(message, media.botId);
  const provenance = readMessageProvenance(message);
  const base = {
    updateId: update.update_id,
    messageId: message.message_id,
    fromId: message.from!.id,
    username: message.from!.username,
    firstName: message.from!.first_name,
    chatId: message.chat.id,
    chatType: message.chat.type,
    receivedAt: message.date * 1000,
    ...provenance,
    ...(replyTo ? { replyTo } : {}),
  };
  const text = typeof message.text === "string" ? message.text.trim() : "";
  const caption =
    typeof message.caption === "string" && message.caption.trim()
      ? message.caption.trim()
      : undefined;
  const senderLabel = base.username ? `@${base.username}` : `id ${base.fromId}`;

  if (!text && hasPhoto(message)) {
    const variant = pickPhotoVariant(message.photo);
    if (variant) {
      const fileId = variant.file_id;
      const result = media.token
        ? await materializePhoto({
            token: media.token,
            updateId: update.update_id,
            photo: variant,
            fetchFn: media.fetchFn,
            baseUrl: media.baseUrl,
            mediaDir: media.mediaDir,
          })
        : {
            ok: false as const,
            fileId,
            error: "no telegram token for media download",
          };
      if (result.ok) {
        return {
          ...base,
          text: formatPhotoText({
            senderLabel,
            filePath: result.filePath,
            caption,
          }),
          photo: {
            fileId: result.fileId,
            filePath: result.filePath,
            caption,
            downloaded: true,
          },
        };
      }
      return {
        ...base,
        text: formatPhotoText({
          senderLabel,
          fileId: result.fileId,
          error: result.error,
          caption,
        }),
        photo: {
          fileId: result.fileId,
          caption,
          downloaded: false,
          error: result.error,
        },
      };
    }
    // No usable variant (missing file_id) — deliver the raw file_id if any.
    const rawFileId = Array.isArray(message.photo)
      ? (message.photo[0] as { file_id?: string } | undefined)?.file_id
      : undefined;
    return {
      ...base,
      text: formatPhotoText({
        senderLabel,
        fileId: rawFileId,
        error: "no usable photo variant",
        caption,
      }),
      photo: rawFileId
        ? {
            fileId: rawFileId,
            caption,
            downloaded: false,
            error: "no usable photo variant",
          }
        : undefined,
    };
  }

  if (!text && hasVoice(message)) {
    const fileId = getVoiceFileId(message.voice);
    if (fileId) {
      const result = media.token
        ? await materializeVoice({
            token: media.token,
            updateId: update.update_id,
            voice: message.voice as TelegramVoice,
            fetchFn: media.fetchFn,
            baseUrl: media.baseUrl,
            mediaDir: media.mediaDir,
          })
        : {
            ok: false as const,
            fileId,
            error: "no telegram token for media download",
          };
      if (result.ok) {
        const voiceBase = {
          fileId: result.fileId,
          filePath: result.filePath,
          caption,
          downloaded: true,
        };
        if (isSttConfigured(media.stt)) {
          // Retry orchestrator: bounded to two rounds — the first on raw
          // bytes, the second ffmpeg-amplified when the first fails or comes
          // back empty and normalization is enabled (stt config carries the
          // gate and the key pool; counters live in stt-keys.ts).
          const tr = await transcribeVoiceReliable({
            bytes: result.bytes,
            baseUrl: media.stt?.baseUrl,
            apiKey: media.stt?.apiKey,
            model: media.stt?.model,
            language: media.stt?.language,
            mode: media.stt?.mode,
            fetchFn: media.fetchFn,
          });
          if (tr.ok) {
            return {
              ...base,
              text: formatVoiceText({
                senderLabel,
                filePath: result.filePath,
                caption,
                transcript: tr.text,
              }),
              voice: { ...voiceBase, transcript: tr.text },
            };
          }
          return {
            ...base,
            text: formatVoiceText({
              senderLabel,
              filePath: result.filePath,
              caption,
              transcriptError: `failed: ${tr.error}`,
            }),
            voice: { ...voiceBase, error: `transcription failed: ${tr.error}` },
          };
        }
        // No STT configured — deliver the saved path with the "unavailable"
        // note (still a successful receive, never dropped).
        return {
          ...base,
          text: formatVoiceText({
            senderLabel,
            filePath: result.filePath,
            caption,
            transcriptError: "unavailable — set BRAID_TG_STT_API_KEY",
          }),
          voice: voiceBase,
        };
      }
      return {
        ...base,
        text: formatVoiceText({
          senderLabel,
          fileId: result.fileId,
          error: result.error,
          caption,
        }),
        voice: {
          fileId: result.fileId,
          caption,
          downloaded: false,
          error: result.error,
        },
      };
    }
    // No usable file_id — deliver the degraded note (never dropped).
    return {
      ...base,
      text: formatVoiceText({
        senderLabel,
        error: "no usable voice file_id",
        caption,
      }),
    };
  }

  if (hasDocument(message)) {
    // Document inbound: a document may ride WITH text (both carried) or be
    // document-only. Voice/audio/photo/video_note messages never reach this
    // branch (distinct Telegram fields, handled above).
    const document = message.document as TelegramDocument;
    const fileId = document.file_id;
    const name =
      typeof document.file_name === "string" && document.file_name
        ? document.file_name
        : undefined;
    const size =
      typeof document.file_size === "number" ? document.file_size : undefined;
    const mimeType =
      typeof document.mime_type === "string" ? document.mime_type : undefined;
    const result = media.token
      ? await materializeDocument({
          token: media.token,
          updateId: update.update_id,
          document,
          fetchFn: media.fetchFn,
          baseUrl: media.baseUrl,
          mediaDir: media.mediaDir,
        })
      : {
          ok: false as const,
          fileId,
          error: "no telegram token for media download",
        };
    const docText = result.ok
      ? formatDocumentText({
          senderLabel,
          filePath: result.filePath,
          name,
          caption,
        })
      : formatDocumentText({
          senderLabel,
          fileId: result.fileId,
          name,
          error: result.error,
          caption,
        });
    return {
      ...base,
      text: text ? `${text}\n${docText}` : docText,
      document: {
        fileId,
        name,
        size,
        mimeType,
        caption,
        ...(result.ok
          ? { path: result.filePath, downloaded: true as const }
          : { downloaded: false as const, error: result.error }),
      },
    };
  }

  return { ...base, text };
}
