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

  // Total steps: validate (1) + generate chunks (N) + merge (1) + complete (1)
  const chunkCount = Math.ceil(totalTopics / CHUNK_SIZE);
  const totalSteps = 1 + chunkCount + 1 + 1;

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
      jobManager.failJob(jobId, "All topic generation attempts failed");
      return;
    }

    // ---- Merge & Re-index ----
    jobManager.updateProgress(jobId, {
      step: totalSteps - 1,
      totalSteps,
      currentStepName: "Finalizing course",
      percentage: 90,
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

  // Fire all chunks in parallel
  const results = await Promise.allSettled(
    chunks.map(async (chunk, i) => {
      const prompt = buildChunkPrompt(
        contextBlock,
        chunk.count,
        chunk.startIndex + 1,
      );

      const startTime = Date.now();
      const result = await openaiService.chatCompletion(
        [
          {
            role: "system",
            content:
              "You are an expert curriculum designer. Generate structured course topics with statistical metadata. Return valid JSON only.",
          },
          { role: "user", content: prompt },
        ],
        {
          responseFormat: "json",
          maxTokens: 4096,
          timeoutMs: 90000 + chunk.count * 15000,
          retries: 1,
        },
      );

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
  for (const r of results) {
    if (r.status === "fulfilled" && r.value.length > 0) {
      allTopics.push(...r.value);
    }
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
  const result = await openaiService.chatCompletion(
    [
      {
        role: "system",
        content:
          "You are an expert curriculum designer. Analyze documents and create structured courses. Return valid JSON only.",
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

  return parseTopicsFromResponse(result.content, 0);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

Return JSON:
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
    const parsed = JSON.parse(content);
    const topics: GeneratedTopic[] = [];

    const raw = parsed.topics || parsed.data || [];
    if (!Array.isArray(raw)) return [];

    for (let i = 0; i < raw.length; i++) {
      const topic = raw[i];
      if (!topic.title) continue;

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

    return topics;
  } catch {
    logger.error("CourseGeneration", "Failed to parse OpenAI response as JSON");
    return [];
  }
}
