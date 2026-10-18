/**
 * Unit tests for the chat answer-language directive (BUG A1).
 *
 * The stored Settings language reaches the chat system prompt through
 * LangChainChatConfig.language → withLanguageDirective. These tests pin the
 * prompt-construction contract; openaiService itself is stubbed.
 */
import { describe, it, expect, vi } from 'vitest';
import {
    withLanguageDirective,
    LangChainChatService,
} from '@/services/langchain/langchain-chat-service';

vi.mock('@/services/openai/openaiService', () => ({
    default: {
        getSystemPrompt: (mode: string) => `BASE_PROMPT_${mode}`,
    },
}));
vi.mock('@/services/langchain/langchain-memory-service', () => ({
    createMongoDBHistory: vi.fn(),
}));
vi.mock('@/config/openai/openaiConfig', () => ({
    openaiConfig: { model: 'gpt-4o-mini', apiKey: 'test', baseUrl: 'http://localhost', temperature: 0.7 },
}));
vi.mock('@/config/respan', () => ({
    getRespanLangChainCallbacks: () => [],
}));
vi.mock('@/utils/chalkLogger', () => ({
    default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('withLanguageDirective', () => {
    it('appends the answer-language instruction to the system prompt', () => {
        const result = withLanguageDirective('BASE', 'French');
        expect(result).toContain('BASE');
        expect(result).toContain('Always respond in French');
    });

    it('returns the base prompt unchanged when no language is set', () => {
        expect(withLanguageDirective('BASE')).toBe('BASE');
        expect(withLanguageDirective('BASE', undefined)).toBe('BASE');
        expect(withLanguageDirective('BASE', '')).toBe('BASE');
        expect(withLanguageDirective('BASE', '   ')).toBe('BASE');
    });

    it('keeps the directive for any non-empty language value', () => {
        expect(withLanguageDirective('BASE', 'es')).toContain(
            'Always respond in es',
        );
    });
});

describe('LangChainChatService language plumbing', () => {
    it('builds the mode system prompt with the language directive', async () => {
        const service = new LangChainChatService();
        // _getSystemPromptForMode is private; exercise it through the public
        // generator's prompt assembly via a typed access.
        const getPrompt = (
            service as unknown as {
                _getSystemPromptForMode: (mode: string, language?: string) => string;
            }
        )._getSystemPromptForMode.bind(service);

        const withLang = getPrompt('study', 'French');
        const withoutLang = getPrompt('study');

        expect(withLang).toContain('BASE_PROMPT_study');
        expect(withLang).toContain('Always respond in French');
        expect(withoutLang).toBe('BASE_PROMPT_study');
    });
});
