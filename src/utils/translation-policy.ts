import { createHash } from 'crypto';

export const TRANSLATION_NO_CHANGE_COOLDOWN_SECONDS = 24 * 60 * 60;
export const TRANSLATION_FAILURE_COOLDOWN_SECONDS = 5 * 60;
const TRANSLATION_FAILURE_BACKOFF_SECONDS = [
  TRANSLATION_FAILURE_COOLDOWN_SECONDS,
  30 * 60,
  2 * 60 * 60,
  TRANSLATION_NO_CHANGE_COOLDOWN_SECONDS,
];

export interface TranslationAttemptMeta {
  translationSourceFingerprint?: string;
  translationAttemptedAt?: number;
  translationLastStatus?: 'success' | 'no-change' | 'failed';
  translationFailureCount?: number;
}

export function translationSourceFingerprint(body: string, title: string): string {
  return createHash('sha256').update(body.length + ':' + body + title.length + ':' + title).digest('hex');
}

export function shouldAttemptTranslation(
  meta: TranslationAttemptMeta | undefined,
  fingerprint: string,
  nowSeconds: number,
): boolean {
  if (!meta?.translationSourceFingerprint || !meta.translationAttemptedAt) return true;
  if (meta.translationSourceFingerprint !== fingerprint) return true;
  const cooldown = meta.translationLastStatus === 'failed'
    ? TRANSLATION_FAILURE_BACKOFF_SECONDS[
      Math.min(Math.max(1, meta.translationFailureCount || 1), TRANSLATION_FAILURE_BACKOFF_SECONDS.length) - 1
    ]
    : TRANSLATION_NO_CHANGE_COOLDOWN_SECONDS;
  return nowSeconds - meta.translationAttemptedAt >= cooldown;
}
