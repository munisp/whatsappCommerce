// === W69 event-restock-voice === Feature 3: Voice-Note Ordering
/**
 * Voice-note ordering bridge: STT → transcript → goalBasket.start
 * Pluggable via catalogAI SttAdapter (whisperSttAdapter / mockSttAdapter).
 */
import { getDb } from "../db";
import { whisperSttAdapter, mockSttAdapter } from "./catalogAI";
import { startGoalBasket } from "./goalBasket";
import { tr } from "./i18n";
import type { SttAdapter } from "./catalogAI";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

function getSttAdapter(): SttAdapter {
  if (process.env.SIM_MOCK_STT === "1") {
    return mockSttAdapter([]);
  }
  return whisperSttAdapter;
}

export interface VoiceNoteResult {
  handled: boolean;
  transcript?: string;
  reply?: string;
  sessionId?: string;
}

/**
 * Process an inbound voice note:
 * 1. STT transcribe
 * 2. If text → goalBasket.start with transcript
 * 3. If STT fails → reply with voiceOrderFailed
 * 4. Log to intent_misses for learning
 */
export async function processVoiceNote(opts: {
  tenantId: string;
  phone: string;
  audioBuffer: Buffer;
  mimeType?: string;
  locale?: string;
}): Promise<VoiceNoteResult> {
  const { tenantId, phone, audioBuffer, mimeType, locale } = opts;
  const db = await getDb();

  // 60-second max duration guard (approximate via buffer size heuristic)
  if (audioBuffer.length > 5 * 1024 * 1024) {
    return { handled: true, reply: tr(locale, "voiceOrderFailed") };
  }

  const adapter = getSttAdapter();
  const sttResult = await adapter.transcribe({
    audio: audioBuffer,
    mimeType: mimeType ?? "audio/ogg",
    languageHint: locale ?? undefined,
  });

  if (!sttResult.text) {
    // Log STT failure
    try {
      if (db) {
        const { intentMisses } = await import("../../drizzle/schema");
        await db.insert(intentMisses).values({
          tenantId,
          channel: "voice",
          message: "[voice-note] STT failed",
          detectedIntent: "voice_order",
          confidence: 0,
          language: locale,
        }).catch(() => {});
      }
    } catch { /* best-effort */ }
    return { handled: true, reply: tr(locale, "voiceOrderFailed") };
  }

  const transcript = sttResult.text;

  // Log STT success (truncated)
  try {
    if (db) {
      const { intentMisses } = await import("../../drizzle/schema");
      await db.insert(intentMisses).values({
        tenantId,
        channel: "voice",
        message: transcript.slice(0, 500),
        detectedIntent: "voice_order",
        confidence: 1,
        language: locale,
      }).catch(() => {});
    }
  } catch { /* best-effort */ }

  // Feed transcript into goalBasket
  if (!db) {
    return { handled: true, transcript, reply: tr(locale, "voiceOrderFailed") };
  }

  const startResult = await startGoalBasket(db, {
    tenantId,
    waPhoneNumber: phone,
    goalText: transcript,
    locale,
  });

  const reply = tr(locale, "voiceOrderTranscribed").replace("{transcript}", transcript) +
    "\n" + startResult.reply;

  return { handled: true, transcript, reply, sessionId: startResult.sessionId };
}
// === END W69 event-restock-voice ===
