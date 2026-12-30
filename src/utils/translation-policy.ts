import { createHash } from 'crypto';

export const TRANSLATION_NO_CHANGE_COOLDOWN_SECONDS = 24 * 60 * 60;
export const TRANSLATION_FAILURE_COOLDOWN_SECONDS = 5 * 60;

export interface TranslationAttemptMeta {
  translationSourceFingerprint?: string;
  translationAttemptedAt?: number;
  translationLastStatus?: 'success' | 'no-change' | 'failed';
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
    ? TRANSLATION_FAILURE_COOLDOWN_SECONDS
    : TRANSLATION_NO_CHANGE_COOLDOWN_SECONDS;
  return nowSeconds - meta.translationAttemptedAt >= cooldown;
}
