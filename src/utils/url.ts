const TWEET_URL_PATTERNS = [
  /twitter\.com\/([^/]+)\/status\/(\d+)/,
  /x\.com\/([^/]+)\/status\/(\d+)/,
  /mobile\.twitter\.com\/([^/]+)\/status\/(\d+)/,
];

export interface ParsedTweetUrl {
  username: string;
  tweetId: string;
  originalUrl: string;
}

export function parseTweetUrl(url: string): ParsedTweetUrl | null {
  const trimmed = url.trim();
  for (const pattern of TWEET_URL_PATTERNS) {
    const match = trimmed.match(pattern);
    if (match) {
      return {
        username: match[1],
        tweetId: match[2],
        originalUrl: trimmed,
      };
    }
  }
  return null;
}

export function extractTweetStatusId(url: string): string | null {
  return parseTweetUrl(url)?.tweetId || null;
}

export function getFxTwitterApiUrl(username: string, tweetId: string): string {
  return `https://api.fxtwitter.com/${username}/status/${tweetId}`;
}

export function generateWebPageId(url: string): string {
  // Full base64url (no truncation). Truncating to 24 chars made every URL
  // sharing an 18-char prefix collide (e.g. two docs from the same
  // waytoagi.feishu.cn space → the newer save overwrote the older article).
  return Buffer.from(url).toString('base64url');
}
