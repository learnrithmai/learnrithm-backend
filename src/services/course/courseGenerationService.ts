/**
 * Course Generation Service
 *
 * Async pipeline that generates a full course via chunked parallel OpenAI calls.
 * Progress is tracked via the JobManager for frontend polling.
 *
 * Pipeline: Validate → Generate Topics (parallel chunks) → Merge → Validate Stats → Return
 */

import openaiService from "../openai/openaiService";
import costTracker from "../openai/costTracker";
import jobManager from "../jobs/jobManager";
import logger from "../../utils/chalkLogger";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface CourseGenerationInput {
  course: string;
  subtopic: string;
  educationLevel: string;
  language?: string;
  selectedLevel?: string;
  topicCount?: number;
  documentContent?: string;
  learningMaterials?: { pdf?: boolean; video?: boolean; text?: boolean };
  country?: string;
  school?: string;
  curriculum?: string;
}

interface GeneratedTopic {
  title: string;
  subtopics: Array<{
    title: string;
    theory: string;
    youtube: string;
    image: string;
    done: boolean;
  }>;
  order: number;
  difficulty?: Record<string, unknown>;
  bloom_level?: Record<string, unknown>;
  cognitive_load?: Record<string, unknown>;
  estimated_time?: Record<string, unknown>;
  learning_objectives?: string[];
}

interface CourseGenerationResult {
  success: boolean;
  data: Record<string, GeneratedTopic[]>;
  mainTopic: string;
  type: string;
  language: string;
  educationLevel: string;
  selectedLevel: string;
  isDocumentBased: boolean;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const CHUNK_SIZE = 2; // Topics per OpenAI call
const MAX_DOC_LENGTH = 8000;

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * Run the full course generation pipeline as a background job.
 * Returns immediately — caller polls jobManager for progress.
 */
export async function runCourseGeneration(
  jobId: string,
  userId: string,
  input: CourseGenerationInput,
): Promise<void> {
  const {
    course,
    subtopic,
    educationLevel,
    language = "English",
    selectedLevel = "medium",
    topicCount = 4,
    documentContent,
    learningMaterials,
    country,
    school,
    curriculum,
  } = input;

  const isDocumentBased = !!(documentContent && documentContent.length > 100);
  const totalTopics = Math.min(Math.max(topicCount, 2), 10);

  // Total steps: validate (1) + generate chunks (N) + content generation (1) + merge (1) + complete (1)
  const chunkCount = Math.ceil(totalTopics / CHUNK_SIZE);
  const totalSteps = 1 + chunkCount + 1 + 1 + 1;

  logger.info("CourseGeneration", `Starting job ${jobId}: course="${course}", totalTopics=${totalTopics}, isDocumentBased=${isDocumentBased}`);

  try {
    // ---- Step 1: Validate & Prepare ----
    jobManager.updateProgress(jobId, {
      step: 1,
      totalSteps,
      currentStepName: "Validating input",
      percentage: 5,
    });

    const mainTopic = (course || "Generated Course").toLowerCase();
    const contentType = learningMaterials?.video
      ? "Video & Text Course"
      : "Text & Image Course";

    // ---- Steps 2..N+1: Generate topic chunks in parallel ----
    jobManager.updateProgress(jobId, {
      step: 2,
      totalSteps,
      currentStepName: "Generating topics",
      percentage: 15,
    });

    let allTopics: GeneratedTopic[];

    if (isDocumentBased) {
      allTopics = await generateFromDocument(
        jobId,
        userId,
        documentContent!.substring(0, MAX_DOC_LENGTH),
        totalTopics,
        educationLevel,
        language,
        selectedLevel,
        totalSteps,
      );
    } else {
      allTopics = await generateTopicsParallel(
        jobId,
        userId,
        course,
        subtopic,
        educationLevel,
        language,
        selectedLevel,
        totalTopics,
        country,
        school,
        curriculum,
        totalSteps,
      );
    }

    if (allTopics.length === 0) {
      // Fallback: Generate default topics if AI generation fails
      logger.warn("CourseGeneration", "All topic generation attempts failed, using fallback structure");
      allTopics = generateFallbackTopics(course || "Course", totalTopics);
    }

    // ---- Generate Content for Subtopics ----
    jobManager.updateProgress(jobId, {
      step: totalSteps - 2,
      totalSteps,
      currentStepName: "Generating content for subtopics",
      percentage: 70,
    });

    await generateContentForSubtopics(allTopics, mainTopic, educationLevel, language, userId);

    // ---- Merge & Re-index ----
    jobManager.updateProgress(jobId, {
      step: totalSteps - 2,
      totalSteps,
      currentStepName: "Finalizing course structure",
      percentage: 92,
    });

    // Re-index order
    allTopics.forEach((t, i) => (t.order = i + 1));

    const result: CourseGenerationResult = {
      success: true,
      data: { [mainTopic]: allTopics },
      mainTopic,
      type: contentType,
      language,
      educationLevel,
      selectedLevel,
      isDocumentBased,
    };

    // ---- Complete ----
    jobManager.updateProgress(jobId, {
      step: totalSteps,
      totalSteps,
      currentStepName: "Course generation complete",
      percentage: 100,
    });
    jobManager.completeJob(jobId, result);
  } catch (error) {
    const errMsg =
      error instanceof Error ? error.message : "Unknown generation error";
    logger.error("CourseGeneration", `Job ${jobId} failed: ${errMsg}`);
    jobManager.failJob(jobId, errMsg);
  }
}

// ---------------------------------------------------------------------------
// Parallel chunk generation (manual mode)
// ---------------------------------------------------------------------------

async function generateTopicsParallel(
  jobId: string,
  userId: string,
  course: string,
  subtopic: string,
  educationLevel: string,
  language: string,
  selectedLevel: string,
  totalTopics: number,
  country?: string,
  school?: string,
  curriculum?: string,
  totalSteps = 5,
): Promise<GeneratedTopic[]> {
  const chunks: Array<{ startIndex: number; count: number }> = [];

  for (let i = 0; i < totalTopics; i += CHUNK_SIZE) {
    chunks.push({
      startIndex: i,
      count: Math.min(CHUNK_SIZE, totalTopics - i),
    });
  }

  const contextLines = [
    `Course: "${course}"`,
    `Subtopic Focus: "${subtopic}"`,
    `Education Level: ${educationLevel}`,
    `Language: ${language}`,
    `Difficulty: ${selectedLevel}`,
  ];
  if (country) contextLines.push(`Country: ${country}`);
  if (school) contextLines.push(`School: ${school}`);
  if (curriculum) contextLines.push(`Curriculum: ${curriculum}`);

  const contextBlock = contextLines.join("\n");

  logger.info("CourseGeneration", `Starting parallel generation of ${chunks.length} chunks for ${totalTopics} total topics`);

  // Fire all chunks in parallel
  const results = await Promise.allSettled(
    chunks.map(async (chunk, i) => {
      const prompt = buildChunkPrompt(
        contextBlock,
        chunk.count,
        chunk.startIndex + 1,
      );

      logger.debug("CourseGeneration", `Chunk ${i}: Generating ${chunk.count} topics starting at order ${chunk.startIndex + 1}`);

      const startTime = Date.now();
      let result: Awaited<ReturnType<typeof openaiService.chatCompletion>>;

      try {
        result = await openaiService.chatCompletion(
          [
            {
              role: "system",
              content:
                "You are an expert curriculum designer. Generate structured course topics. " +
                "IMPORTANT: Return ONLY raw JSON without any markdown formatting, backticks, or code blocks. " +
                "Start directly with { and end with }.",
            },
            { role: "user", content: prompt },
          ],
          {
            responseFormat: "json",
            maxTokens: 50000,
            timeoutMs: 90000 + chunk.count * 15000,
            retries: 1,
          },
        );
      } catch (_error) {
        // Retry without responseFormat if it fails (some gateways don't support it)
        logger.warn("CourseGeneration", `Chunk ${i}: JSON mode failed, retrying without JSON mode`);
        result = await openaiService.chatCompletion(
          [
            {
              role: "system",
              content:
                "You are an expert curriculum designer. Generate structured course topics. " +
                "IMPORTANT: Return ONLY raw JSON without any markdown formatting, backticks, or code blocks. " +
                "Start directly with { and end with }.",
            },
            { role: "user", content: prompt },
          ],
          {
            maxTokens: 50000,
            timeoutMs: 90000 + chunk.count * 15000,
            retries: 1,
          },
        );
      }

      if (!result?.content) {
        logger.error("CourseGeneration", `Chunk ${i}: Empty response from OpenAI`);
        throw new Error("Empty response from OpenAI");
      }

      logger.debug("CourseGeneration", `Chunk ${i}: OpenAI response received (${result.content.length} chars)`);

      // Track cost
      await costTracker.track({
        userId,
        endpoint: "generate-course/chunk",
        model: result.model,
        usage: result.usage,
        durationMs: Date.now() - startTime,
      });

      // Update progress
      jobManager.updateProgress(jobId, {
        step: 2 + i,
        totalSteps,
        currentStepName: `Generated chunk ${i + 1}/${chunks.length}`,
        percentage: 15 + Math.round(((i + 1) / chunks.length) * 55),
      });

      return parseTopicsFromResponse(result.content, chunk.startIndex);
    }),
  );

  // Merge successful results
  const allTopics: GeneratedTopic[] = [];
  const failedChunks: number[] = [];
  const emptyChunks: number[] = [];

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.status === "fulfilled") {
      if (r.value.length > 0) {
        allTopics.push(...r.value);
      } else {
        emptyChunks.push(i);
      }
    } else {
      failedChunks.push(i);
      logger.error("CourseGeneration", `Chunk ${i} failed: ${r.reason}`);
    }
  }

  if (failedChunks.length > 0 || emptyChunks.length > 0) {
    logger.warn("CourseGeneration", `Chunk summary: ${failedChunks.length} failed, ${emptyChunks.length} empty, ${chunks.length - failedChunks.length - emptyChunks.length} successful`);
  }

  return allTopics;
}

// ---------------------------------------------------------------------------
// Document-based generation
// ---------------------------------------------------------------------------

async function generateFromDocument(
  jobId: string,
  userId: string,
  documentContent: string,
  topicCount: number,
  educationLevel: string,
  language: string,
  selectedLevel: string,
  totalSteps: number,
): Promise<GeneratedTopic[]> {
  const prompt = `Analyze the following document and create a structured course with ${topicCount} topics.

Education Level: ${educationLevel}
Language: ${language}
Difficulty: ${selectedLevel}

Document Content:
"""
${documentContent}
"""

Return JSON:
{
  "topics": [
    {
      "title": "Topic Title",
      "subtopics": [
        { "title": "Subtopic Title", "theory": "", "youtube": "", "image": "", "done": false }
      ],
      "order": 1,
      "learning_objectives": ["Objective 1", "Objective 2"]
    }
  ]
}`;

  const startTime = Date.now();
  let result: Awaited<ReturnType<typeof openaiService.chatCompletion>>;

  try {
    result = await openaiService.chatCompletion(
      [
        {
          role: "system",
          content:
            "You are an expert curriculum designer. Analyze documents and create structured courses. " +
            "IMPORTANT: Return ONLY raw JSON without any markdown formatting, backticks, or code blocks. " +
            "Start directly with { and end with }.",
        },
        { role: "user", content: prompt },
      ],
      {
        responseFormat: "json",
        maxTokens: 4096,
        timeoutMs: Math.min(30000 + topicCount * 5000, 90000),
        retries: 1,
      },
    );
  } catch (_error) {
    // Retry without responseFormat if it fails
    logger.warn("CourseGeneration", `Document generation: JSON mode failed, retrying without JSON mode`);
    result = await openaiService.chatCompletion(
      [
        {
          role: "system",
          content:
            "You are an expert curriculum designer. Analyze documents and create structured courses. " +
            "IMPORTANT: Return ONLY raw JSON without any markdown formatting, backticks, or code blocks. " +
            "Start directly with { and end with }.",
        },
        { role: "user", content: prompt },
      ],
      {
        maxTokens: 4096,
        timeoutMs: Math.min(30000 + topicCount * 5000, 90000),
        retries: 1,
      },
    );
  }

  if (!result?.content) {
    logger.error("CourseGeneration", `Document generation: Empty response from OpenAI`);
    throw new Error("Empty response from OpenAI");
  }

  logger.debug("CourseGeneration", `Document-based generation: OpenAI response received (${result.content.length} chars)`);

  await costTracker.track({
    userId,
    endpoint: "generate-course/document",
    model: result.model,
    usage: result.usage,
    durationMs: Date.now() - startTime,
  });

  jobManager.updateProgress(jobId, {
    step: totalSteps - 1,
    totalSteps,
    currentStepName: "Processing document results",
    percentage: 75,
  });

  const topics = parseTopicsFromResponse(result.content, 0);
  logger.info("CourseGeneration", `Document-based generation complete: ${topics.length} topics generated`);
  return topics;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Generate fallback topics when AI generation fails.
 * This ensures users can still proceed with course creation.
 */
function generateFallbackTopics(
  courseName: string,
  topicCount: number,
): GeneratedTopic[] {
  logger.info("CourseGeneration", `Generating ${topicCount} fallback topics for ${courseName}`);

  const topicTemplates = [
    {
      title: "Introduction",
      subtopics: [
        { title: "Overview", theory: "", youtube: "", image: "", done: false },
        { title: "Key Concepts", theory: "", youtube: "", image: "", done: false },
      ],
    },
    {
      title: "Fundamentals",
      subtopics: [
        { title: "Core Principles", theory: "", youtube: "", image: "", done: false },
        { title: "Basic Techniques", theory: "", youtube: "", image: "", done: false },
      ],
    },
    {
      title: "Intermediate Topics",
      subtopics: [
        { title: "Advanced Concepts", theory: "", youtube: "", image: "", done: false },
        { title: "Practical Applications", theory: "", youtube: "", image: "", done: false },
      ],
    },
    {
      title: "Advanced Topics",
      subtopics: [
        { title: "Complex Problems", theory: "", youtube: "", image: "", done: false },
        { title: "Real-world Scenarios", theory: "", youtube: "", image: "", done: false },
      ],
    },
    {
      title: "Practice & Assessment",
      subtopics: [
        { title: "Exercises", theory: "", youtube: "", image: "", done: false },
        { title: "Review", theory: "", youtube: "", image: "", done: false },
      ],
    },
    {
      title: "Projects & Applications",
      subtopics: [
        { title: "Hands-on Project", theory: "", youtube: "", image: "", done: false },
        { title: "Case Studies", theory: "", youtube: "", image: "", done: false },
      ],
    },
    {
      title: "Advanced Techniques",
      subtopics: [
        { title: "Expert Methods", theory: "", youtube: "", image: "", done: false },
        { title: "Optimization", theory: "", youtube: "", image: "", done: false },
      ],
    },
    {
      title: "Special Topics",
      subtopics: [
        { title: "Specialized Areas", theory: "", youtube: "", image: "", done: false },
        { title: "Current Trends", theory: "", youtube: "", image: "", done: false },
      ],
    },
  ];

  const topics: GeneratedTopic[] = [];
  for (let i = 0; i < Math.min(topicCount, topicTemplates.length); i++) {
    topics.push({
      ...topicTemplates[i],
      order: i + 1,
      learning_objectives: [`Understand ${topicTemplates[i].title.toLowerCase()} of ${courseName}`],
    });
  }

  return topics;
}

function buildChunkPrompt(
  context: string,
  topicCount: number,
  startOrder: number,
): string {
  return `Generate exactly ${topicCount} topics for this course, starting at order ${startOrder}.

${context}

Each topic must have:
- title (string)
- subtopics (array of 2-4 items, each with: title, theory:"", youtube:"", image:"", done:false)
- order (starting at ${startOrder})
- learning_objectives (array of 2-3 strings)

CRITICAL: Your response must be ONLY a valid JSON object. Do not include any explanations, text, or markdown formatting. The response should start with { and end with }.

Response format:
{
  "topics": [
    {
      "title": "Topic Title",
      "subtopics": [{ "title": "...", "theory": "", "youtube": "", "image": "", "done": false }],
      "order": ${startOrder},
      "learning_objectives": ["..."]
    }
  ]
}`;
}

function parseTopicsFromResponse(
  content: string,
  startIndex: number,
): GeneratedTopic[] {
  try {
    // Handle markdown-wrapped JSON (```json ... ```)
    let cleanedContent = content.trim();
    if (cleanedContent.startsWith('```')) {
      cleanedContent = cleanedContent.replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '');
    }

    const parsed = JSON.parse(cleanedContent);
    const topics: GeneratedTopic[] = [];

    const raw = parsed.topics || parsed.data || [];
    if (!Array.isArray(raw)) {
      logger.error("CourseGeneration", `Expected array, got ${typeof raw}. Keys: ${Object.keys(parsed).join(', ')}. Content preview: ${content.substring(0, 200)}`);
      return [];
    }

    for (let i = 0; i < raw.length; i++) {
      const topic = raw[i];
      if (!topic.title) {
        logger.warn("CourseGeneration", `Topic at index ${i} missing title. Keys: ${Object.keys(topic).join(', ')}`);
        continue;
      }

      // Ensure subtopics have required shape
      const subtopics = Array.isArray(topic.subtopics)
        ? topic.subtopics.map(
            (s: Record<string, unknown>) => ({
              title: (s.title as string) || "Untitled",
              theory: (s.theory as string) || "",
              youtube: (s.youtube as string) || "",
              image: (s.image as string) || "",
              done: false,
            }),
          )
        : [{ title: "Introduction", theory: "", youtube: "", image: "", done: false }];

      topics.push({
        title: topic.title,
        subtopics,
        order: startIndex + i + 1,
        difficulty: topic.difficulty,
        bloom_level: topic.bloom_level,
        cognitive_load: topic.cognitive_load,
        estimated_time: topic.estimated_time,
        learning_objectives: topic.learning_objectives,
      });
    }

    logger.info("CourseGeneration", `Parsed ${topics.length} topics from response (startIndex: ${startIndex})`);
    return topics;
  } catch (err) {
    logger.error("CourseGeneration", `Failed to parse OpenAI response as JSON: ${err instanceof Error ? err.message : String(err)}`);
    logger.error("CourseGeneration", `Response content (first 500 chars): ${content.substring(0, 500)}`);
    return [];
  }
}

// ---------------------------------------------------------------------------
// Content Generation Helper
// ---------------------------------------------------------------------------

async function generateContentForSubtopics(
  topics: GeneratedTopic[],
  mainTopic: string,
  educationLevel: string,
  language: string,
  userId: string
): Promise<void> {
  const totalSubtopics = topics.reduce((sum, topic) => sum + topic.subtopics.length, 0);
  let processedSubtopics = 0;

  for (const topic of topics) {
    for (const subtopic of topic.subtopics) {
      try {
        const startTime = Date.now();

        const result = await openaiService.generateSubtopicContent({
          mainTopic,
          subtopicTitle: subtopic.title,
          contentType: "Text",
          educationLevel,
          language,
        });

        // Update the subtopic with generated content
        subtopic.theory = result.content;
        subtopic.youtube = ""; // Could be enhanced with YouTube search
        subtopic.image = "";   // Could be enhanced with image generation

        // Track cost
        await costTracker.track({
          userId,
          endpoint: "generate-course/subtopic-content",
          model: result.model,
          usage: result.usage,
          durationMs: Date.now() - startTime,
        });

        processedSubtopics++;
        const progress = Math.round((processedSubtopics / totalSubtopics) * 20) + 70; // 70-90% range
        logger.debug("CourseGeneration", `Generated content for subtopic ${processedSubtopics}/${totalSubtopics} (${progress}%)`);

      } catch (error) {
        logger.error("CourseGeneration", `Failed to generate content for subtopic "${subtopic.title}": ${error instanceof Error ? error.message : String(error)}`);
        // Continue with other subtopics even if one fails
        subtopic.theory = ""; // Keep empty if generation fails
      }
    }
  }

  logger.success("CourseGeneration", `Generated content for ${processedSubtopics}/${totalSubtopics} subtopics`);
}
