import { SUPPORTED_LANGUAGES } from '../shared/i18n.ts';
import type { LanguageCode } from '../shared/types.ts';

/**
 * Section 10 Voice Read-Aloud Helper (Web Speech API)
 * Speaks KFS, limit reasons, and daily repayment numbers slowly (0.88x rate) in local language.
 */
export function speakText(text: string, lang: LanguageCode, onEnd?: () => void) {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    onEnd?.();
    return;
  }
  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  const langMeta = SUPPORTED_LANGUAGES.find((l) => l.code === lang);
  utterance.lang = langMeta?.speechLang ?? 'en-IN';
  utterance.rate = 0.88;
  utterance.pitch = 1.0;
  utterance.onend = () => onEnd?.();
  utterance.onerror = () => onEnd?.();
  window.speechSynthesis.speak(utterance);
}

export function stopSpeaking() {
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    window.speechSynthesis.cancel();
  }
}
