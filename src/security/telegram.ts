export const escapeHtml = (value: string): string => value
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;');

export const safeUserFacingUrl = (value: string): string | null => {
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.includes('@') || /[\s\p{Cc}\p{Cf}\\]/u.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
};

export const telegramNoPreview = { link_preview_options: { is_disabled: true } } as const;

export const telegramHtmlLink = (url: string, label: string): string => {
  const safeUrl = safeUserFacingUrl(url);
  const safeLabel = escapeHtml(label);
  return safeUrl ? `<a href="${escapeHtml(safeUrl)}">${safeLabel}</a>` : safeLabel;
};
