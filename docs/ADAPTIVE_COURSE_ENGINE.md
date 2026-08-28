# Adaptive Course Engine — architecture & operating notes

Status: implemented, type-checked, 89 tests passing (43 pre-existing mastery + 46 new).
Zero Prisma schema changes (AGENTS.md constraint honoured — everything rides on
`Course.metadata`, `Concept`, `ConceptMastery`, `LearningEvidence`).

## The loop that now exists end-to-end

```
Course request
  → learnerContextService (verified mastery, subject-scoped, budgeted)
  → curriculumPlanner (1 structured LLM call, zod-validated, deterministic fallback)
  → lessonGenerator (per-lesson: objective, concepts, ALREADY-TAUGHT memory,
                     objective-scored YouTube selection with reason)
  → legacy topic/subtopic shape (mobile contract unchanged)
  → learner studies → quizzes/lessons/assignments/AI-teacher emit LearningEvidence
  → masteryEstimator → ConceptMastery
  → next course request is planned against that mastery (loop closes)
  → courseSummaryService (evidence-only report at completion)
  → remediationService (micro-lesson for weakest verified concept)
```

## File map (backend/src/services/course/adaptive/)

| File | Role |
|---|---|
| `prompts.ts` | Versioned prompt registry: course-planner-v2, lesson-generator-v2, remediation-v1 |
| `learnerContextService.ts` | Summarized learner context; subject scoping; teaching-hint derivation; swallow-safe |
| `curriculumPlanner.ts` | CoursePlanSchema (zod), planPersonalizedCourse, analyzePriorKnowledge, fallback plan |
| `lessonGenerator.ts` | Per-lesson generation, video scoring (scoreVideoCandidate), concept registration |
| `adaptiveCourseEngine.ts` | Orchestrator; job-progress contract; AdaptiveGenerationMetadata |
| `remediationService.ts` | Micro-lesson builder (weakest verified concept only, ≥2 attempts) |
| `courseSummaryService.ts` | Evidence-only completion report; 3/7-day review recommendations |

## API surface (all self-scoped to req.user)

| Endpoint | Purpose |
|---|---|
| `POST /api/v2/course/adaptive/remediation` | Build micro-lesson `{subject, courseIdentifier?, parentLessonTitle?}` |
| `GET /api/v2/course/adaptive/next-recommendation?subject=&concept=` | CONTINUE/REVIEW/RETEACH/PRACTICE/CHALLENGE + reason |
| `GET /api/v2/course/:id/report` | Cached-or-fresh personalized course report |

## Non-negotiable rules enforced here (with where)

- No weakness from <2 attempts — `learnerContextService` (weakness filter), `remediationService`
- No mastery from one good score — estimator's confidence saturation + repeated-evidence weighting (pre-existing)
- Lesson completion ≠ understanding — `emitSubtopicCompletedEvent` stays engagement-only
- AI failure never kills generation — planner fallback, lesson placeholder, engine null → legacy pipeline
- Every video has a reason — `selectVideoForLesson` returns `reason`; text-only when nothing clears the bar
- No invented transcripts — captions never touched (YouTube Data API v3 search only)
- Explainable adaptation — `AdaptiveGenerationMetadata.moduleEmphases[].rationale`, next-recommendation `reason`

## New evidence wiring (closing the learner model)

| Path | Now emits |
|---|---|
| In-lesson completion | evidence at SUBTOPIC concept granularity (was topic-level) |
| Essay/course assignment grading | aggregate evidence (score/100, weight 3) onto assignment conceptIds |
| Shared/live quiz submission | per-question evidence + QUIZ_COMPLETED event (was nothing) |
| AI Teacher chat | AI_TEACHER_USED event with classified signal (CONFUSION / EXAMPLE_REQUEST / …) — never evidence |

## Known limitations (honest)

1. Videos scored on title/description/channel metadata only — no transcript analysis
   (captions API requires OAuth we don't have; documented, not attempted).
2. Quiz→concept mapping is still topic-keyed for solo quizzes (subtopic granularity
   landed for lessons). Per-question concept tagging needs quiz generator changes.
3. jobManager is in-memory — a restart mid-generation loses the job (pre-existing;
   course save is client-driven so the app recovers by re-requesting).
4. Comprehensive final quiz on mobile still uses placeholder questions (client-side;
   out of backend scope this pass).
5. `difficultyLevel` now reaches the engine via `selectedLevel` (mobile fix landed),
   but the wizard never asks time-budget/exam-target — those inputs don't exist yet.
