// Minimal Telegram Bot API client: sends HTML messages to a channel the bot administers.

export interface TelegramClient {
  /** Returns the message id. Throws on any API error. */
  send(text: string, opts?: { replyTo?: number | null }): Promise<number>;
  /** Photo by public URL (Telegram downloads it) with an HTML caption of up to 1024 characters. */
  sendPhoto(photoUrl: string, caption: string): Promise<number>;
  /** Sticker by file_id (one the bot has received), optionally as a reply. */
  sendSticker(fileId: string, opts?: { replyTo?: number | null }): Promise<number>;
}

/**
 * Retry pauses after a failure that left the message unsent: the connection failing before any answer
 * (undici's "fetch failed": reset, DNS, refused), HTTP 5xx and 429. A timeout is not retried: Telegram
 * may have posted the message already.
 */
const RETRY_DELAYS_MS = [1_000, 2_000];

export function createTelegram(opts: {
  token: string;
  chatId: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  retryDelaysMs?: number[];
}): TelegramClient {
  const f = opts.fetch ?? fetch;
  const delays = opts.retryDelaysMs ?? RETRY_DELAYS_MS;
  const api = (method: string) => `https://api.telegram.org/bot${opts.token}/${method}`;
  async function once(method: string, body: Record<string, unknown>): Promise<{ id: number } | { error: Error; retry: boolean }> {
    let res: Response;
    try {
      res = await f(api(method), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
      });
    } catch (err) {
      const e = err as Error & { cause?: { code?: string; message?: string } };
      const timeout = e.name === 'TimeoutError' || e.name === 'AbortError';
      // Never include the URL: it carries the bot token.
      const cause = e.cause?.code ?? e.cause?.message;
      return { error: new Error(`telegram ${method} failed: ${e.message}${cause ? ` (${cause})` : ''}`), retry: !timeout };
    }
    const json = (await res.json().catch(() => null)) as { ok?: boolean; description?: string; result?: { message_id?: number } } | null;
    if (!res.ok || !json?.ok || typeof json.result?.message_id !== 'number') {
      return {
        error: new Error(`telegram ${method} failed: HTTP ${res.status} ${json?.description ?? ''}`.trim()),
        retry: res.status >= 500 || res.status === 429,
      };
    }
    return { id: json.result.message_id };
  }
  async function call(method: string, body: Record<string, unknown>): Promise<number> {
    for (let attempt = 0; ; attempt++) {
      const r = await once(method, body);
      if ('id' in r) return r.id;
      if (!r.retry || attempt >= delays.length) throw r.error;
      await new Promise((ok) => setTimeout(ok, delays[attempt]));
    }
  }
  return {
    sendPhoto: (photoUrl, caption) => call('sendPhoto', { chat_id: opts.chatId, photo: photoUrl, caption, parse_mode: 'HTML' }),
    async sendSticker(fileId, o = {}) {
      const body: Record<string, unknown> = { chat_id: opts.chatId, sticker: fileId };
      if (o.replyTo) body.reply_parameters = { message_id: o.replyTo, allow_sending_without_reply: true };
      return call('sendSticker', body);
    },
    async send(text, o = {}) {
      const body: Record<string, unknown> = {
        chat_id: opts.chatId,
        text,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      };
      if (o.replyTo) body.reply_parameters = { message_id: o.replyTo, allow_sending_without_reply: true };
      return call('sendMessage', body);
    },
  };
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
