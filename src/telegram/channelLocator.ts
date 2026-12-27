/** Compare public names and direct Telegram channel links as one subscription.
 * Invite tokens are case-sensitive. A post link is not a channel. */
export function channelLocator(input: string): string | undefined {
  const value = input.trim();
  const name = /^(?:@|https:\/\/(?:t\.me|telegram\.me)\/)?([a-z][a-z0-9_]{3,31})\/?$/i.exec(value)?.[1];
  if (name && !/^(?:joinchat|share|addstickers|proxy|socks|login|addemoji|iv)$/i.test(name)) return '@' + name.toLowerCase();
  if (/^-100[1-9]\d*$/u.test(value)) return value;
  const invite = /^https:\/\/(?:t\.me|telegram\.me)\/(?:\+|joinchat\/)([a-z0-9_-]+)\/?$/i.exec(value);
  return invite ? 'https://t.me/+' + invite[1] : undefined;
}
