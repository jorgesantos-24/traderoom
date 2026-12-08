import { describe, expect, it } from 'vitest';
import { createTelegram } from '../src/lib/telegram.js';

const ok = (id: number) => new Response(JSON.stringify({ ok: true, result: { message_id: id } }), { status: 200 });
const fail = (status: number, description: string) => new Response(JSON.stringify({ ok: false, description }), { status });

function client(answers: Array<Response | Error>) {
  let calls = 0;
  const fetch = (async () => {
    const a = answers[calls++];
    if (!a) throw new Error('no more answers');
    if (a instanceof Error) throw a;
    return a;
  }) as unknown as typeof globalThis.fetch;
  return { tg: createTelegram({ token: 'T', chatId: '1', fetch, retryDelaysMs: [0, 0] }), calls: () => calls };
}

const netError = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });

describe('telegram client', () => {
  it('retries a connection failure and returns the message id', async () => {
    const { tg, calls } = client([netError(), ok(42)]);
    await expect(tg.send('x')).resolves.toBe(42);
    expect(calls()).toBe(2);
  });

  it('retries 5xx and 429, at most twice, and reports the cause', async () => {
    const { tg, calls } = client([fail(502, 'Bad Gateway'), fail(429, 'Too Many Requests'), netError()]);
    await expect(tg.send('x')).rejects.toThrow('telegram sendMessage failed: fetch failed (ECONNRESET)');
    expect(calls()).toBe(3);
  });

  it('does not retry a 4xx or a timeout (the message may have been posted)', async () => {
    const a = client([fail(400, 'Bad Request: chat not found'), ok(1)]);
    await expect(a.tg.send('x')).rejects.toThrow('HTTP 400 Bad Request: chat not found');
    expect(a.calls()).toBe(1);
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    const b = client([timeout, ok(1)]);
    await expect(b.tg.sendSticker('s')).rejects.toThrow('timeout');
    expect(b.calls()).toBe(1);
  });
});
