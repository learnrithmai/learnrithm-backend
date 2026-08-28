import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/openai/openaiService', () => ({
  default: { chatCompletion: vi.fn().mockResolvedValue({ content: '', model: 'gpt-4o-mini', usage: {} }) },
}));
vi.mock('@/services/openai/costTracker', () => ({ default: { track: vi.fn() } }));
vi.mock('@/services/youtube/youtubeService', () => ({
  default: { searchYouTubeVideos: vi.fn().mockResolvedValue({ videos: [] }) },
}));
vi.mock('@/services/concept/conceptService', () => ({
  resolveOrCreateConcept: vi.fn().mockResolvedValue({ id: 'concept-1' }),
}));

import openAIService from '@/services/openai/openaiService';
import youtubeService from '@/services/youtube/youtubeService';
import { resolveOrCreateConcept } from '@/services/concept/conceptService';
import { generateLessonContent, scoreVideoCandidate, selectVideoForLesson, registerLessonConcepts } from '../lessonGenerator';

const baseLearner = { isNewLearner: true, concepts: [], strengths: [], weaknesses: [], teachingHint: 'balanced' } as any;
const lesson = {
  title: 'Bayes Theorem',
  objective: 'Calculate posterior probability using Bayes Theorem',
  concepts: ['Bayes Theorem'],
  estimatedMinutes: 12,
  difficulty: 'medium' as const,
};

beforeEach(() => vi.clearAllMocks());

describe('scoreVideoCandidate (Phase 26: quality filter)', () => {
  it('scores concept-in-title educational videos highest', () => {
    const good = scoreVideoCandidate(
      { videoId: 'a', title: 'Bayes Theorem explained with worked examples', description: 'posterior probability', channelTitle: 'SomeChannel' },
      lesson,
    );
    const bad = scoreVideoCandidate(
      { videoId: 'b', title: 'Funny probability prank shorts', description: '', channelTitle: 'Random' },
      lesson,
    );
    expect(good).toBeGreaterThan(bad);
    expect(bad).toBeLessThan(0);
  });

  it('boosts reputable educational channels', () => {
    const khan = scoreVideoCandidate(
      { videoId: 'a', title: 'Bayes Theorem tutorial', description: '', channelTitle: 'Khan Academy' },
      lesson,
    );
    const rando = scoreVideoCandidate(
      { videoId: 'b', title: 'Bayes Theorem tutorial', description: '', channelTitle: 'RandomDude' },
      lesson,
    );
    expect(khan).toBeGreaterThan(rando);
  });
});

describe('selectVideoForLesson (Phase 25/69/125)', () => {
  it('selects nothing when no candidate clears the bar → text-only lesson', async () => {
    (youtubeService.searchYouTubeVideos as any).mockResolvedValue({
      videos: [{ videoId: 'x', title: 'unrelated gaming video', description: '', channelTitle: 'Gamer' }],
    });
    const result = await selectVideoForLesson(lesson, 'Probability', 'High School');
    expect(result).toBeNull();
  });

  it('query built from concept + objective, not raw topic match', async () => {
    (youtubeService.searchYouTubeVideos as any).mockResolvedValue({ videos: [] });
    await selectVideoForLesson(lesson, 'Probability', 'High School');
    const query = (youtubeService.searchYouTubeVideos as any).mock.calls[0][0];
    expect(query).toContain('Bayes Theorem');
    expect(query).toContain('Probability');
  });

  it('returns a selection reason tied to the objective', async () => {
    (youtubeService.searchYouTubeVideos as any).mockResolvedValue({
      videos: [
        { videoId: 'good', title: 'Bayes Theorem explained tutorial 12 min', description: 'posterior probability worked', channelTitle: 'Khan Academy' },
        { videoId: 'meh', title: 'probability lecture', description: '', channelTitle: 'X' },
      ],
    });
    const result = await selectVideoForLesson(lesson, 'Probability', 'High School');
    expect(result).not.toBeNull();
    expect(result!.videoId).toBe('good');
    expect(result!.reason).toContain('Bayes Theorem');
  });
});

describe('generateLessonContent (Phase 105: AI failure fallback)', () => {
  it('returns a placeholder lesson with objective when AI fails — never throws', async () => {
    (openAIService.chatCompletion as any).mockRejectedValue(new Error('timeout'));
    const result = await generateLessonContent({
      userId: 'u1', mainTopic: 'Probability', moduleTitle: 'Advanced', lesson,
      educationLevel: 'High School', language: 'English', learnerContext: baseLearner, alreadyTaught: [],
    });
    expect(result.theory).toContain('Bayes Theorem');
    expect(result.objective).toContain('posterior probability');
    expect(result.generation.model).toBe('fallback');
  });

  it('embeds ALREADY TAUGHT course memory in the prompt (Phase 61)', async () => {
    (openAIService.chatCompletion as any).mockResolvedValue({
      content: '## Bayes Theorem\n\nLong enough lesson body text to clear the length threshold for real content usage in this test.',
      model: 'gpt-4o-mini', usage: {},
    });
    await generateLessonContent({
      userId: 'u1', mainTopic: 'Probability', moduleTitle: 'Advanced', lesson,
      educationLevel: 'High School', language: 'English', learnerContext: baseLearner,
      alreadyTaught: [{ concept: 'Conditional Probability', where: 'Module 2' }],
    });
    const userPrompt = (openAIService.chatCompletion as any).mock.calls[0][0][1].content;
    expect(userPrompt).toContain('ALREADY TAUGHT');
    expect(userPrompt).toContain('Conditional Probability (Module 2)');
  });

  it('marks lesson generation metadata with prompt version', async () => {
    (openAIService.chatCompletion as any).mockResolvedValue({
      content: '## Bayes Theorem\n\nLong enough lesson body text to clear the length threshold for real content usage.',
      model: 'gpt-4o-mini', usage: {},
    });
    const result = await generateLessonContent({
      userId: 'u1', mainTopic: 'Probability', moduleTitle: 'Advanced', lesson,
      educationLevel: 'High School', language: 'English', learnerContext: baseLearner, alreadyTaught: [],
    });
    expect(result.generation.promptVersion).toBe('lesson-generator-v2');
  });
});

describe('registerLessonConcepts', () => {
  it('resolves each concept through the shared registry', async () => {
    const ids = await registerLessonConcepts({ subject: 'Probability', topic: 'Probability', concepts: ['Bayes Theorem', 'Prior Probability'] });
    expect(ids).toEqual(['concept-1', 'concept-1']);
    expect(resolveOrCreateConcept).toHaveBeenCalledTimes(2);
  });
});
