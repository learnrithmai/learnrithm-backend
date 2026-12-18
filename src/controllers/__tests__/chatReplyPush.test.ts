import { describe, it, expect, vi } from 'vitest';
vi.mock('@/lib/prisma', () => ({ default: {}, prisma: {} }));
import { shouldPushChatReply } from '@/controllers/chat-controller';

const req = (ua: string, destroyed = false) => ({ headers: { 'user-agent': ua }, socket: { destroyed } }) as never;
const res = (ended = false) => ({ destroyed: false, writableEnded: ended }) as never;

describe('Kito replied push', () => {
  it('always for app chats (iOS keeps a backgrounded connection open)', () => {
    expect(shouldPushChatReply(req('LearnrithmAi/11 CFNetwork/3896 Darwin/25'), res())).toBe(true);
    expect(shouldPushChatReply(req('okhttp/4.12.0'), res())).toBe(true);
  });
  it('for web chats only when the browser left', () => {
    expect(shouldPushChatReply(req('Mozilla/5.0 Chrome/131'), res())).toBe(false);
    expect(shouldPushChatReply(req('Mozilla/5.0 Chrome/131', true), res())).toBe(true);
  });
});
