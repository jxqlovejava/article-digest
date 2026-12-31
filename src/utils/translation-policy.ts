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

export const TRANSLATION_MAX_FAILURES = 5;

export function failureBackoffSeconds(failureCount: number): number {
  return TRANSLATION_FAILURE_BACKOFF_SECONDS[
    Math.min(Math.max(1, failureCount || 1), TRANSLATION_FAILURE_BACKOFF_SECONDS.length) - 1
  ];
}

/** 失败退避判断：连续失败达到 TRANSLATION_MAX_FAILURES 次后永久停试（源内容变化/force 由调用方绕过）。 */
export function shouldRetryFailedAttempt(
  attemptedAt: number | undefined,
  failureCount: number | undefined,
  nowSeconds: number,
): boolean {
  if ((failureCount || 0) >= TRANSLATION_MAX_FAILURES) return false;
  if (!attemptedAt) return true;
  return nowSeconds - attemptedAt >= failureBackoffSeconds(failureCount || 1);
}

export function shouldAttemptTranslation(
  meta: TranslationAttemptMeta | undefined,
  fingerprint: string,
  nowSeconds: number,
): boolean {
  if (!meta?.translationSourceFingerprint || !meta.translationAttemptedAt) return true;
  if (meta.translationSourceFingerprint !== fingerprint) return true;
  if (meta.translationLastStatus === 'failed') {
    return shouldRetryFailedAttempt(meta.translationAttemptedAt, meta.translationFailureCount, nowSeconds);
  }
  return nowSeconds - meta.translationAttemptedAt >= TRANSLATION_NO_CHANGE_COOLDOWN_SECONDS;
}
