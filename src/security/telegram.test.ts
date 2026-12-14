import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, safeUserFacingUrl, telegramHtmlLink, telegramNoPreview } from './telegram';

test('Telegram links accept HTTP(S) URLs without userinfo and escape HTML', () => {
  for (const invalid of [
    'javascript:alert(1)', 'data:text/plain,hi', '//example.com/', 'https:///example.com/',
    'https://user:secret@example.com/', 'https://@example.com/', 'https://example.com/\n',
    'https://example.com\\foo',
  ]) {
    assert.equal(safeUserFacingUrl(invalid), null);
  }
  assert.equal(escapeHtml('<x>&"'), '&lt;x&gt;&amp;&quot;');
  assert.equal(telegramHtmlLink('https://example.com/?a=1&b=2', '<open>'),
    '<a href="https://example.com/?a=1&amp;b=2">&lt;open&gt;</a>');
  assert.equal(telegramHtmlLink('javascript:alert(1)', '<open>'), '&lt;open&gt;');
  assert.equal(telegramNoPreview.link_preview_options.is_disabled, true);
});
