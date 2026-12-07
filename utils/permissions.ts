export const REQUIRED_WEB_ORIGINS = ['http://*/*', 'https://*/*'];

export function isSupportedPageUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}
