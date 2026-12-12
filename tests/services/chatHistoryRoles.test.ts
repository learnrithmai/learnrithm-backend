// AI Helper history: streamed replies (AIMessageChunk) must be stored as
// "assistant", and the per-turn reference material must not be stored as part
// of the user's message.
import { describe, it, expect, vi } from 'vitest';
vi.mock('@/config/db/prisma', () => ({ default: {} }));
import { AIMessage, AIMessageChunk, HumanMessage, SystemMessage } from '@langchain/core/messages';
import { roleForMessage } from '@/services/langchain/langchain-memory-service';

describe('roleForMessage', () => {
  it('maps streamed AI chunks to assistant (was saved as user)', () => {
    expect(roleForMessage(new AIMessageChunk('hi'))).toBe('assistant');
    expect(roleForMessage(new AIMessage('hi'))).toBe('assistant');
    expect(roleForMessage(new HumanMessage('hi'))).toBe('user');
    expect(roleForMessage(new SystemMessage('hi'))).toBe('system');
  });
});
