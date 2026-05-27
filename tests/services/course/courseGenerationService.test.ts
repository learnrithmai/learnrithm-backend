import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock the modules at the very top
vi.mock('../../../src/services/openai/openaiService', () => ({
  default: {
    chatCompletion: vi.fn(),
    generateSubtopicContent: vi.fn()
  }
}));

vi.mock('../../../src/services/openai/costTracker', () => ({
  default: {
    track: vi.fn()
  }
}));

vi.mock('../../../src/services/jobs/jobManager', () => ({
  default: {
    updateProgress: vi.fn(),
    completeJob: vi.fn(),
    failJob: vi.fn()
  }
}));

vi.mock('../../../src/utils/chalkLogger', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    success: vi.fn()
  }
}));

// Now import the service after mocking
import { runCourseGeneration } from '../../../src/services/course/courseGenerationService';

// Mock references (direct access to mocked functions)
import _mockOpenaiService from '../../../src/services/openai/openaiService';
import _mockCostTracker from '../../../src/services/openai/costTracker';
import _mockJobManager from '../../../src/services/jobs/jobManager';
import _mockLogger from '../../../src/utils/chalkLogger';

const mockOpenaiService = _mockOpenaiService as any;
const mockCostTracker = _mockCostTracker as any;
const mockJobManager = _mockJobManager as any;
const mockLogger = _mockLogger as any;

// Test data
const mockJobId = 'test-job-123';
const mockUserId = 'user-123';
const mockInput = {
  course: 'Mathematics',
  subtopic: 'Algebra',
  educationLevel: 'High School',
  language: 'English',
  selectedLevel: 'medium',
  topicCount: 6,
  learningMaterials: { pdf: true, video: false, text: true },
  country: 'USA',
  school: 'Test High School',
  curriculum: 'Common Core'
};

describe('Course Generation Service - Integration Tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Setup default mocks
    mockJobManager.updateProgress.mockImplementation((jobId, progress) => {
      console.log(`Progress update for ${jobId}:`, progress);
    });

    mockJobManager.completeJob.mockImplementation((jobId, result) => {
      console.log(`Job completed for ${jobId}:`, result);
    });

    mockJobManager.failJob.mockImplementation((jobId, error) => {
      console.log(`Job failed for ${jobId}:`, error);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Parallel Topic Generation', () => {
    it('should generate topics in parallel chunks', async () => {
      // Mock successful OpenAI responses for all chunks
      const mockChunk1Response = {
        content: JSON.stringify({
          topics: [
            {
              title: 'Introduction to Algebra',
              subtopics: [{ title: 'Basic Concepts', theory: '', youtube: '', image: '', done: false }],
              order: 1,
              learning_objectives: ['Understand basic algebraic concepts']
            },
            {
              title: 'Linear Equations',
              subtopics: [{ title: 'Solving Equations', theory: '', youtube: '', image: '', done: false }],
              order: 2,
              learning_objectives: ['Solve linear equations']
            }
          ]
        }),
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 }
      };

      const mockChunk2Response = {
        content: JSON.stringify({
          topics: [
            {
              title: 'Quadratic Equations',
              subtopics: [{ title: 'Factoring', theory: '', youtube: '', image: '', done: false }],
              order: 3,
              learning_objectives: ['Factor quadratic expressions']
            },
            {
              title: 'Polynomials',
              subtopics: [{ title: 'Operations', theory: '', youtube: '', image: '', done: false }],
              order: 4,
              learning_objectives: ['Perform polynomial operations']
            }
          ]
        }),
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 }
      };

      const mockChunk3Response = {
        content: JSON.stringify({
          topics: [
            {
              title: 'Advanced Algebra',
              subtopics: [{ title: 'Functions', theory: '', youtube: '', image: '', done: false }],
              order: 5,
              learning_objectives: ['Understand function concepts']
            },
            {
              title: 'Applications',
              subtopics: [{ title: 'Real-world Problems', theory: '', youtube: '', image: '', done: false }],
              order: 6,
              learning_objectives: ['Apply algebra to real problems']
            }
          ]
        }),
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 }
      };

      // Setup mock responses for different chunks
      mockOpenaiService.chatCompletion
        .mockResolvedValueOnce(mockChunk1Response)
        .mockResolvedValueOnce(mockChunk2Response)
        .mockResolvedValueOnce(mockChunk3Response);

      // Mock cost tracking
      mockCostTracker.track.mockResolvedValue();

      // Mock subtopic content generation
      mockOpenaiService.generateSubtopicContent.mockResolvedValue({
        content: 'Generated subtopic content',
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 50, completion_tokens: 100, total_tokens: 150 }
      });

      // Execute the test
      await runCourseGeneration(mockJobId, mockUserId, mockInput);

      // Verify job completion
      expect(mockJobManager.completeJob).toHaveBeenCalledWith(
        mockJobId,
        expect.objectContaining({
          success: true,
          mainTopic: 'mathematics',
          type: 'Text & Image Course',
          language: 'English',
          educationLevel: 'High School',
          selectedLevel: 'medium',
          isDocumentBased: false,
          data: {
            mathematics: expect.arrayContaining([
              expect.objectContaining({
                title: 'Introduction to Algebra',
                order: 1
              }),
              expect.objectContaining({
                title: 'Linear Equations',
                order: 2
              }),
              expect.objectContaining({
                title: 'Quadratic Equations',
                order: 3
              }),
              expect.objectContaining({
                title: 'Polynomials',
                order: 4
              }),
              expect.objectContaining({
                title: 'Advanced Algebra',
                order: 5
              }),
              expect.objectContaining({
                title: 'Applications',
                order: 6
              })
            ])
          }
        })
      );

      // Verify progress updates were called
      expect(mockJobManager.updateProgress).toHaveBeenCalledTimes(9); // 1 validate + 3 chunks + 1 content + 1 complete + finalizer + batch progress

      // Verify cost tracking was called for each chunk and subtopic
      expect(mockCostTracker.track).toHaveBeenCalledTimes(9);

      // Verify subtopic content generation was called
      expect(mockOpenaiService.generateSubtopicContent).toHaveBeenCalledTimes(6);
    });

    it('should handle partial failure in parallel chunks', async () => {
      // Mock mixed results - some chunks succeed, some fail
      const mockChunk1Response = {
        content: JSON.stringify({
          topics: [
            {
              title: 'Successful Chunk 1',
              subtopics: [{ title: 'Concept 1', theory: '', youtube: '', image: '', done: false }],
              order: 1,
              learning_objectives: ['Objective 1']
            }
          ]
        }),
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 }
      };

      // Chunk 2 fails with OpenAI error
      mockOpenaiService.chatCompletion
        .mockResolvedValueOnce(mockChunk1Response)
        .mockRejectedValueOnce(new Error('OpenAI API timeout'))
        .mockResolvedValueOnce({
          content: JSON.stringify({
            topics: [
              {
                title: 'Successful Chunk 3',
                subtopics: [{ title: 'Concept 3', theory: '', youtube: '', image: '', done: false }],
                order: 2,
                learning_objectives: ['Objective 3']
              }
            ]
          }),
          model: 'gpt-4o-mini',
          usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 }
        });

      // Mock cost tracking for successful chunks
      mockCostTracker.track.mockResolvedValue();

      // Mock subtopic content generation
      mockOpenaiService.generateSubtopicContent.mockResolvedValue({
        content: 'Generated subtopic content',
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 50, completion_tokens: 100, total_tokens: 150 }
      });

      // Execute the test
      await runCourseGeneration(mockJobId, mockUserId, mockInput);

      // Verify job still completes successfully with partial results
      expect(mockJobManager.completeJob).toHaveBeenCalledWith(
        mockJobId,
        expect.objectContaining({
          success: true,
          mainTopic: 'mathematics',
          data: {
            mathematics: expect.arrayContaining([
              expect.objectContaining({
                title: 'Successful Chunk 1',
                order: 1
              }),
              expect.objectContaining({
                title: 'Successful Chunk 3',
                order: 2
              })
            ])
          }
        })
      );

      // Verify error was logged
      expect(mockLogger.error).toHaveBeenCalledWith(
        'CourseGeneration',
        expect.stringContaining('Chunk 1 failed')
      );
    });

    it('should handle empty responses from OpenAI', async () => {
      // Mock empty response
      mockOpenaiService.chatCompletion.mockResolvedValue({
        content: '',
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
      });

      // Mock cost tracking
      mockCostTracker.track.mockResolvedValue();

      // Execute the test
      await runCourseGeneration(mockJobId, mockUserId, mockInput);

      // Should fall back to fallback topics when AI generation fails
      expect(mockJobManager.completeJob).toHaveBeenCalledWith(
        mockJobId,
        expect.objectContaining({
          success: true,
          mainTopic: 'mathematics',
          data: {
            mathematics: expect.arrayContaining([
              expect.objectContaining({
                title: expect.stringMatching(/Introduction|Fundamentals|Intermediate/)
              })
            ])
          }
        })
      );

      // Verify fallback warning was logged
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'CourseGeneration',
        expect.stringContaining('fallback structure')
      );
    });
  });

  describe('Document-based Generation', () => {
    it('should generate topics from document content', async () => {
      const documentInput = {
        ...mockInput,
        documentContent: 'This is a test document about advanced mathematics. It covers algebra, calculus, and statistics. Additional content to make it longer than 100 characters to trigger document-based generation flow successfully.',
        learningMaterials: { pdf: true, video: false, text: true }
      };

      const mockDocumentResponse = {
        content: JSON.stringify({
          topics: [
            {
              title: 'Document-based Topic 1',
              subtopics: [{ title: 'Concept from Doc', theory: '', youtube: '', image: '', done: false }],
              order: 1,
              learning_objectives: ['Learn from document']
            }
          ]
        }),
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 200, completion_tokens: 300, total_tokens: 500 }
      };

      mockOpenaiService.chatCompletion.mockResolvedValue(mockDocumentResponse);
      mockCostTracker.track.mockResolvedValue();

      mockOpenaiService.generateSubtopicContent.mockResolvedValue({
        content: 'Generated subtopic content',
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 50, completion_tokens: 100, total_tokens: 150 }
      });

      await runCourseGeneration(mockJobId, mockUserId, documentInput);

      expect(mockJobManager.completeJob).toHaveBeenCalledWith(
        mockJobId,
        expect.objectContaining({
          success: true,
          isDocumentBased: true,
          mainTopic: 'mathematics',
          data: {
            mathematics: expect.arrayContaining([
              expect.objectContaining({
                title: 'Document-based Topic 1',
                order: 1
              })
            ])
          }
        })
      );
    });
  });

  describe('Content Generation for Subtopics', () => {
    it('should generate content for subtopics in parallel', async () => {
      const mockTopics = [
        {
          title: 'Topic 1',
          subtopics: [
            { title: 'Subtopic 1.1', theory: '', youtube: '', image: '', done: false },
            { title: 'Subtopic 1.2', theory: '', youtube: '', image: '', done: false }
          ],
          order: 1,
          learning_objectives: ['Objective 1']
        },
        {
          title: 'Topic 2',
          subtopics: [
            { title: 'Subtopic 2.1', theory: '', youtube: '', image: '', done: false }
          ],
          order: 2,
          learning_objectives: ['Objective 2']
        }
      ];

      // Mock subtopic content generation
      mockOpenaiService.generateSubtopicContent.mockImplementation(({ subtopicTitle }) => {
        return Promise.resolve({
          content: `Generated content for ${subtopicTitle}`,
          model: 'gpt-4o-mini',
          usage: { prompt_tokens: 50, completion_tokens: 100, total_tokens: 150 }
        });
      });

      mockCostTracker.track.mockResolvedValue();

      // Mock the topics generation to return our test topics
      mockOpenaiService.chatCompletion.mockResolvedValue({
        content: JSON.stringify({
          topics: mockTopics.map(topic => ({
            title: topic.title,
            subtopics: topic.subtopics,
            order: topic.order,
            learning_objectives: topic.learning_objectives
          }))
        }),
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 }
      });

      await runCourseGeneration(mockJobId, mockUserId, { ...mockInput, topicCount: 2 });

      // Verify subtopic content was generated
      expect(mockOpenaiService.generateSubtopicContent).toHaveBeenCalledTimes(3);
      expect(mockCostTracker.track).toHaveBeenCalledTimes(4); // 3 subtopics + 1 chunk = 4 API calls
    });

    it('should handle subtopic generation failures gracefully', async () => {
      const mockTopics = [
        {
          title: 'Topic 1',
          subtopics: [
            { title: 'Subtopic 1.1', theory: '', youtube: '', image: '', done: false },
            { title: 'Subtopic 1.2', theory: '', youtube: '', image: '', done: false }
          ],
          order: 1,
          learning_objectives: ['Objective 1']
        }
      ];

      // Mock subtopic content generation with mixed success/failure
      mockOpenaiService.generateSubtopicContent
        .mockResolvedValueOnce({
          content: 'Successful content',
          model: 'gpt-4o-mini',
          usage: { prompt_tokens: 50, completion_tokens: 100, total_tokens: 150 }
        })
        .mockRejectedValueOnce(new Error('Generation failed'))
        .mockResolvedValueOnce({
          content: 'Another successful content',
          model: 'gpt-4o-mini',
          usage: { prompt_tokens: 50, completion_tokens: 100, total_tokens: 150 }
        });

      mockCostTracker.track.mockResolvedValue();

      mockOpenaiService.chatCompletion.mockResolvedValue({
        content: JSON.stringify({
          topics: mockTopics.map(topic => ({
            title: topic.title,
            subtopics: topic.subtopics,
            order: topic.order,
            learning_objectives: topic.learning_objectives
          }))
        }),
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 }
      });

      await runCourseGeneration(mockJobId, mockUserId, { ...mockInput, topicCount: 2 });

      // Job should still complete even with some subtopic failures
      expect(mockJobManager.completeJob).toHaveBeenCalledWith(
        mockJobId,
        expect.objectContaining({
          success: true
        })
      );

      // Verify error was logged
      expect(mockLogger.error).toHaveBeenCalledWith(
        'CourseGeneration',
        expect.stringContaining('Failed to generate content')
      );
    });
  });

  describe('Progress Updates', () => {
    it('should call progress updates at correct intervals', async () => {
      const mockResponse = {
        content: JSON.stringify({
          topics: [
            {
              title: 'Test Topic',
              subtopics: [{ title: 'Test Subtopic', theory: '', youtube: '', image: '', done: false }],
              order: 1,
              learning_objectives: ['Test Objective']
            }
          ]
        }),
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 }
      };

      mockOpenaiService.chatCompletion.mockResolvedValue(mockResponse);
      mockCostTracker.track.mockResolvedValue();

      mockOpenaiService.generateSubtopicContent.mockResolvedValue({
        content: 'Generated subtopic content',
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 50, completion_tokens: 100, total_tokens: 150 }
      });

      await runCourseGeneration(mockJobId, mockUserId, { ...mockInput, topicCount: 2 });

      // Verify specific progress updates were called
      const progressCalls = mockJobManager.updateProgress.mock.calls;
      expect(progressCalls.length).toBeGreaterThanOrEqual(5); // validate + generate + content batches + complete

      // Check that progress percentages are increasing
      const percentages = progressCalls.map(call => call[1].percentage);
      expect(percentages).toContain(5);
      expect(percentages).toContain(15);
      expect(percentages).toContain(70);
      expect(percentages).toContain(92);
      expect(percentages).toContain(100);
    });
  });

  describe('Error Handling', () => {
    it('should handle OpenAI API failures gracefully', async () => {
      const documentInput = {
        ...mockInput,
        documentContent: 'This is a test document about advanced mathematics. It covers algebra, calculus, and statistics. Additional content to make it longer than 100 characters to trigger document-based generation flow successfully.',
      };

      // Mock OpenAI service to throw an error
      mockOpenaiService.chatCompletion.mockRejectedValue(new Error('API Error: Rate limit exceeded'));

      await runCourseGeneration(mockJobId, mockUserId, documentInput);

      // Verify job was marked as failed
      expect(mockJobManager.failJob).toHaveBeenCalledWith(
        mockJobId,
        expect.stringContaining('API Error')
      );

      // Verify error was logged
      expect(mockLogger.error).toHaveBeenCalledWith(
        'CourseGeneration',
        expect.stringContaining('failed')
      );
    });

    it('should handle invalid JSON responses from OpenAI', async () => {
      // Mock invalid JSON response
      mockOpenaiService.chatCompletion.mockResolvedValue({
        content: 'This is not valid JSON',
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 }
      });

      mockCostTracker.track.mockResolvedValue();

      await runCourseGeneration(mockJobId, mockUserId, mockInput);

      // Should fall back to fallback topics
      expect(mockJobManager.completeJob).toHaveBeenCalledWith(
        mockJobId,
        expect.objectContaining({
          success: true
        })
      );
    });
  });
});