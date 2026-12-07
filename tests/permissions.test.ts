import { describe, expect, it } from 'vitest';
import { isSupportedPageUrl, REQUIRED_WEB_ORIGINS } from '../utils/permissions';

describe('required website access', () => {
  it('declares HTTP and HTTPS host access', () => {
    expect(REQUIRED_WEB_ORIGINS).toEqual(['http://*/*', 'https://*/*']);
  });

  it('allows normal web pages', () => {
    expect(isSupportedPageUrl('https://example.com/path')).toBe(true);
    expect(isSupportedPageUrl('http://127.0.0.1:3000')).toBe(true);
  });

  it('rejects unsupported and invalid URLs', () => {
    expect(isSupportedPageUrl('chrome://extensions')).toBe(false);
    expect(isSupportedPageUrl('not a url')).toBe(false);
  });
});
