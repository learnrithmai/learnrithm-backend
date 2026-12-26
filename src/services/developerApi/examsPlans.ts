/**
 * Exam mode and study plans. Neither calls the model, so neither costs credits.
 *
 *  - Exam: a timed paper drawn from the questions of the partner's documents.
 *    The questions go out WITHOUT answers, so the response is safe to pass to
 *    the student's screen; answers and explanations come back only after the
 *    paper is handed in. One hand-in per exam; it feeds mastery.
 *  - Study plan: a day-by-day timetable up to an exam date, built from what
 *    the student is weak in. Each topic is met first, then brought back after
 *    growing gaps (1, 3, 7, 14 study days), because spaced practice is
 *    remembered far better than the same time spent in one block; the last
 *    days are kept for revision and a mock exam. See
 *    docs/developer-api/learning-engine.md for the research.
 */
import crypto from 'node:crypto';
import { DevApiError } from './guard';
import { localDay, touchStreak, validTimeZone } from './engagement';
import { studentMastery } from './learning';
import { gradeAttempt } from './questions';
import { devStore, newId, type Exam, type LearnQuestion, type StudyPlan, type StudyPlanDay, type StudyTask } from './store';
import { emitWebhook } from './webhooks';

const DAY_MS = 86_400_000;
const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);

// ── Exams ───────────────────────────────────────────────────────────────────
export const EXAM_LIMITS = { maxQuestions: 100, maxDocuments: 10, maxMinutes: 300, graceSeconds: 30 };

function shuffled<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export interface ExamInput {
  title?: string | null;
  exam?: string | null;
  documentIds: string[];
  numQuestions?: number;
  durationMinutes: number;
  passPercent?: number | null;
  shuffle: boolean;
}

export async function createExam(partnerId: string, endUserId: string, input: ExamInput): Promise<Exam> {
  const { questions, exams } = devStore().colls;
  const pool: LearnQuestion[] = [];
  for (const documentId of input.documentIds) {
    pool.push(...((await questions.find({ documentId }, { sort: { order: 1 }, limit: 100 })) as LearnQuestion[]).filter((q) => q.partnerId === partnerId));
  }
  if (!pool.length) throw new DevApiError(400, 'invalid_request', 'These documents have no questions. Create questions with POST /v1/documents first.');
  const wanted = Math.min(input.numQuestions ?? pool.length, pool.length, EXAM_LIMITS.maxQuestions);
  const chosen = (input.shuffle ? shuffled(pool) : pool).slice(0, wanted);
  const now = Date.now();
  const exam: Exam = {
    _id: newId('exam'),
    partnerId,
    endUserId,
    title: input.title || (input.exam ? `${input.exam} practice exam` : 'Practice exam'),
    exam: input.exam ?? null,
    questionIds: chosen.map((q) => q._id),
    durationMinutes: input.durationMinutes,
    passPercent: input.passPercent ?? null,
    startedAt: now,
    endsAt: now + input.durationMinutes * 60_000,
    submittedAt: null,
    result: null,
  };
  await exams.insert(exam);
  return exam;
}

export async function examFor(partnerId: string, id: string): Promise<Exam> {
  const exam = (await devStore().colls.exams.findOne({ _id: id })) as Exam | null;
  if (!exam || exam.partnerId !== partnerId) throw new DevApiError(404, 'exam_not_found', 'No such exam.');
  return exam;
}

async function questionsOf(exam: Exam): Promise<LearnQuestion[]> {
  const { questions } = devStore().colls;
  const rows = await Promise.all(exam.questionIds.map((id) => questions.findOne({ _id: id }) as Promise<LearnQuestion | null>));
  return rows.filter((q): q is LearnQuestion => !!q);
}

const statusOf = (exam: Exam, now: number) => (exam.submittedAt ? 'submitted' : now > exam.endsAt + EXAM_LIMITS.graceSeconds * 1000 ? 'expired' : 'in_progress');

export function examSummary(exam: Exam, now = Date.now()) {
  return {
    exam_id: exam._id,
    user_id: exam.endUserId,
    title: exam.title,
    exam: exam.exam,
    status: statusOf(exam, now),
    questions_total: exam.questionIds.length,
    duration_minutes: exam.durationMinutes,
    pass_percent: exam.passPercent,
    started_at: iso(exam.startedAt),
    ends_at: iso(exam.endsAt),
    seconds_left: exam.submittedAt ? 0 : Math.max(0, Math.round((exam.endsAt - now) / 1000)),
    submitted_at: iso(exam.submittedAt),
    score: exam.result?.score ?? null,
    percent: exam.result?.percent ?? null,
    passed: exam.result?.passed ?? null,
  };
}

/** The paper. While it is being sat, questions carry no answers; after hand-in, the marked paper is included. */
export async function examView(exam: Exam) {
  const now = Date.now();
  const questions = await questionsOf(exam);
  const base = examSummary(exam, now);
  if (!exam.submittedAt) {
    return { ...base, questions: questions.map((q, i) => ({ number: i + 1, id: q._id, question: q.question, options: q.options, difficulty: q.difficulty })) };
  }
  const chosen = new Map((exam.result?.answers ?? []).map((a) => [a.questionId, a.answerIndex]));
  return {
    ...base,
    result: exam.result ? { score: exam.result.score, total: exam.result.total, percent: exam.result.percent, passed: exam.result.passed, unanswered: exam.result.unanswered, timed_out: exam.result.timedOut, time_taken_seconds: exam.result.timeTakenSec, by_concept: exam.result.byConcept } : null,
    review: questions.map((q, i) => {
      const picked = chosen.get(q._id);
      return { number: i + 1, id: q._id, question: q.question, options: q.options, your_answer: picked === undefined || picked === null ? null : q.options[picked], correct_answer: q.options[q.answerIndex], correct: picked === q.answerIndex, explanation: q.explanation, concept: q.concept, video: q.video ?? null };
    }),
  };
}

export async function listExams(partnerId: string, endUserId: string | null, limit: number) {
  const rows = (await devStore().colls.exams.find(endUserId ? { partnerId, endUserId } : { partnerId }, { sort: { startedAt: -1 }, limit })) as Exam[];
  const now = Date.now();
  return rows.map((e) => examSummary(e, now));
}

export async function submitExam(exam: Exam, answers: Array<{ question_id: string; answer: unknown }>) {
  const { exams } = devStore().colls;
  const now = Date.now();
  // Claimed before marking, so two hand-ins at once cannot both count.
  const claimed = await exams.findAndModify({ _id: exam._id, submittedAt: null }, { $set: { submittedAt: now } });
  if (!claimed) throw new DevApiError(409, 'already_submitted', 'This exam has already been handed in.');
  try {
    const questions = await questionsOf(exam);
    const total = exam.questionIds.length;
    // A blank paper is a valid hand-in (time ran out); it scores zero and adds nothing to mastery.
    const graded = answers.length ? await gradeAttempt(exam.partnerId, exam.endUserId, answers, new Set(exam.questionIds)) : null;
    const byId = new Map((graded?.results ?? []).map((r) => [r.question_id, r]));
    const concepts = new Map<string, { concept: string; correct: number; total: number }>();
    for (const q of questions) {
      const row = concepts.get(q.concept) ?? { concept: q.concept, correct: 0, total: 0 };
      row.total += 1;
      if (byId.get(q._id)?.correct) row.correct += 1;
      concepts.set(q.concept, row);
    }
    const score = graded?.score ?? 0;
    const percent = Math.round((score / total) * 100);
    const result: NonNullable<Exam['result']> = {
      score,
      total,
      percent,
      passed: exam.passPercent === null ? null : percent >= exam.passPercent,
      unanswered: total - byId.size,
      timedOut: now > exam.endsAt + EXAM_LIMITS.graceSeconds * 1000,
      timeTakenSec: Math.round((now - exam.startedAt) / 1000),
      byConcept: [...concepts.values()].map((c) => ({ ...c, percent: Math.round((c.correct / c.total) * 100) })).sort((a, b) => a.percent - b.percent),
      answers: questions.map((q) => {
        const r = byId.get(q._id);
        return { questionId: q._id, answerIndex: r ? (r.your_answer === null ? null : q.options.indexOf(r.your_answer)) : null };
      }),
    };
    await exams.findAndModify({ _id: exam._id }, { $set: { result } });
    emitWebhook(exam.partnerId, 'exam.submitted', { exam_id: exam._id, user_id: exam.endUserId, score, total, percent, passed: result.passed, timed_out: result.timedOut });
    return examView({ ...exam, submittedAt: now, result });
  } catch (error) {
    await exams.findAndModify({ _id: exam._id }, { $set: { submittedAt: null } });
    throw error;
  }
}

// ── Study plans ─────────────────────────────────────────────────────────────
export const PLAN_LIMITS = { maxTopics: 60, maxDays: 365, blockMinutes: 25 };
/** Study days between the first meeting of a topic and each time it comes back. */
const SPACING = [1, 3, 7, 14];
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export interface PlanInput {
  title?: string | null;
  exam?: string | null;
  examDate: string; // YYYY-MM-DD
  topics: string[];
  dailyMinutes: number;
  restDays: Weekday[];
  timezone: string;
}

type Standing = 'struggling' | 'new' | 'learning' | 'mastered';
const PRIORITY: Record<Standing, number> = { struggling: 0, new: 1, learning: 2, mastered: 3 };
const FIRST: Record<Standing, { type: StudyTask['type']; reason: string }> = {
  struggling: { type: 'learn', reason: 'You are finding this hard, so it comes early and gets the most returns.' },
  new: { type: 'learn', reason: 'New topic: learn it, then answer a few questions on it.' },
  learning: { type: 'practise', reason: 'You have started this: practise it until it is steady.' },
  mastered: { type: 'review', reason: 'You know this. One look so it stays fresh.' },
};

/**
 * Builds the timetable. Pure: the same inputs always give the same plan.
 * `standing` says how well the student knows each topic (missing = new).
 */
export function buildPlan(input: PlanInput, standing: Map<string, Standing>, today: string): { days: StudyPlanDay[]; unscheduled: string[] } {
  const dates: string[] = [];
  for (let t = Date.parse(`${today}T00:00:00Z`); t < Date.parse(`${input.examDate}T00:00:00Z`) && dates.length < PLAN_LIMITS.maxDays; t += DAY_MS) {
    if (!input.restDays.includes(WEEKDAYS[new Date(t).getUTCDay()])) dates.push(new Date(t).toISOString().slice(0, 10));
  }
  if (!dates.length) throw new DevApiError(400, 'invalid_request', 'There is no study day between today and the exam date. Choose a later exam_date or fewer rest_days.');

  const slots = Math.max(1, Math.floor(input.dailyMinutes / PLAN_LIMITS.blockMinutes));
  const minutes = Math.round(input.dailyMinutes / slots);
  const days: StudyPlanDay[] = dates.map((date) => ({ date, weekday: WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()], tasks: [] }));
  // The last days are for pulling everything together, not for meeting new material.
  const revisionDays = days.length >= 4 ? Math.max(1, Math.round(days.length * 0.15)) : 0;
  const learnDays = days.length - revisionDays;
  // At most half of a day is first meetings, so there is always room for topics coming back.
  const firstsPerDay = Math.max(1, Math.ceil(slots / 2));
  const firsts = new Array<number>(days.length).fill(0);
  const add = (day: number, task: Omit<StudyTask, 'id' | 'minutes'>) => days[day].tasks.push({ ...task, id: `d${day + 1}t${days[day].tasks.length + 1}`, minutes });
  const free = (day: number) => days[day].tasks.length < slots;

  const ordered = [...new Set(input.topics.map((t) => t.trim()).filter(Boolean))]
    .map((topic) => ({ topic, standing: standing.get(topic.toLowerCase()) ?? ('new' as Standing) }))
    .sort((a, b) => PRIORITY[a.standing] - PRIORITY[b.standing]);
  const unscheduled: string[] = [];
  for (const { topic, standing: level } of ordered) {
    let first = -1;
    for (let d = 0; d < learnDays; d++) {
      if (free(d) && firsts[d] < firstsPerDay) {
        first = d;
        break;
      }
    }
    if (first < 0) {
      unscheduled.push(topic);
      continue;
    }
    firsts[first] += 1;
    add(first, { type: FIRST[level].type, topic, reason: FIRST[level].reason });
    // Known topics need fewer returns than new or weak ones.
    const returns = level === 'mastered' ? [] : level === 'learning' ? SPACING.slice(1, 3) : SPACING;
    for (const gap of returns) {
      for (let d = first + gap; d < learnDays; d++) {
        if (free(d)) {
          add(d, { type: 'review', topic, reason: `Back after ${gap} study ${gap === 1 ? 'day' : 'days'}: recalling it again after a gap is what makes it last.` });
          break;
        }
      }
    }
  }
  // A day with nothing planned is a day a streak dies. Days left empty get mixed practice on the weakest topics.
  const drill = ordered.filter((o) => !unscheduled.includes(o.topic) && o.standing !== 'mastered');
  let turn = 0;
  for (let d = 0; d < learnDays && drill.length; d++) {
    if (!days[d].tasks.length) add(d, { type: 'practise', topic: drill[turn++ % drill.length].topic, reason: 'A short mixed practice to keep it moving between new topics.' });
  }
  // Revision: weakest topics first; a mock exam on the last-but-one day when there is room for one.
  const revise = ordered.filter((o) => !unscheduled.includes(o.topic));
  let next = 0;
  for (let d = learnDays; d < days.length; d++) {
    if (days.length >= 7 && d === days.length - 2) {
      days[d].tasks.push({ id: `d${d + 1}t1`, type: 'mock_exam', topic: input.exam || 'All topics', minutes: input.dailyMinutes, reason: 'A full timed paper under exam conditions, with a day left to fix what it shows.' });
      continue;
    }
    while (free(d) && revise.length) {
      add(d, { type: 'revise', topic: revise[next % revise.length].topic, reason: 'Final revision: answer questions from memory, do not just reread.' });
      next += 1;
      if (next >= revise.length * 2) break;
    }
  }
  return { days: days.filter((d) => d.tasks.length), unscheduled };
}

export async function createPlan(partnerId: string, endUserId: string, input: PlanInput): Promise<StudyPlan> {
  const mastery = await studentMastery(partnerId, endUserId);
  const known = new Map(mastery.concepts.map((c) => [c.concept.toLowerCase(), c.status as Standing]));
  // With no topics given, the plan is built from what the student has been working on.
  const topics = (input.topics.length ? input.topics : mastery.concepts.map((c) => c.concept)).slice(0, PLAN_LIMITS.maxTopics);
  if (!topics.length) throw new DevApiError(400, 'invalid_request', 'Send "topics" (or a "document_id"): this student has no tracked topics to plan from yet.');
  const now = Date.now();
  const today = localDay(now, input.timezone);
  if (input.examDate <= today) throw new DevApiError(400, 'invalid_request', 'exam_date must be after today.');
  const built = buildPlan({ ...input, topics }, known, today);
  const plan: StudyPlan = {
    _id: newId('plan'),
    partnerId,
    endUserId,
    title: input.title || (input.exam ? `${input.exam} study plan` : 'Study plan'),
    exam: input.exam ?? null,
    examDate: input.examDate,
    timezone: input.timezone,
    dailyMinutes: input.dailyMinutes,
    restDays: input.restDays,
    topics,
    days: built.days,
    unscheduled: built.unscheduled,
    completed: [],
    createdAt: now,
  };
  await devStore().colls.studyPlans.insert(plan);
  return plan;
}

export async function planFor(partnerId: string, id: string): Promise<StudyPlan> {
  const plan = (await devStore().colls.studyPlans.findOne({ _id: id })) as StudyPlan | null;
  if (!plan || plan.partnerId !== partnerId) throw new DevApiError(404, 'plan_not_found', 'No such study plan.');
  return plan;
}

function planNumbers(plan: StudyPlan, now: number) {
  const today = localDay(now, validTimeZone(plan.timezone) ? plan.timezone : 'UTC');
  const all = plan.days.flatMap((d) => d.tasks.map((t) => ({ ...t, date: d.date })));
  const done = new Set(plan.completed);
  const behind = all.filter((t) => t.date < today && !done.has(t.id)).length;
  return { today, all, done, tasks_total: all.length, tasks_completed: all.filter((t) => done.has(t.id)).length, tasks_behind: behind, days_until_exam: Math.max(0, Math.round((Date.parse(`${plan.examDate}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS)) };
}

export function planSummary(plan: StudyPlan, now = Date.now()) {
  const n = planNumbers(plan, now);
  return {
    plan_id: plan._id,
    user_id: plan.endUserId,
    title: plan.title,
    exam: plan.exam,
    exam_date: plan.examDate,
    days_until_exam: n.days_until_exam,
    daily_minutes: plan.dailyMinutes,
    rest_days: plan.restDays,
    timezone: plan.timezone,
    topics_total: plan.topics.length,
    study_days: plan.days.length,
    progress: { tasks_completed: n.tasks_completed, tasks_total: n.tasks_total, percent: n.tasks_total ? Math.round((n.tasks_completed / n.tasks_total) * 100) : 0, tasks_behind: n.tasks_behind },
    // Topics that did not fit in the time available. More minutes a day, or fewer rest days, makes room.
    unscheduled_topics: plan.unscheduled,
    created_at: iso(plan.createdAt),
  };
}

const taskView = (t: StudyTask, done: Set<string>) => ({ id: t.id, type: t.type, topic: t.topic, minutes: t.minutes, reason: t.reason, completed: done.has(t.id) });

export function planView(plan: StudyPlan) {
  const now = Date.now();
  const { done } = planNumbers(plan, now);
  return { ...planSummary(plan, now), days: plan.days.map((d) => ({ date: d.date, weekday: d.weekday, minutes: d.tasks.reduce((n, t) => n + t.minutes, 0), tasks: d.tasks.map((t) => taskView(t, done)) })) };
}

/** What to do today, plus anything from earlier days that was not done. */
export function planToday(plan: StudyPlan) {
  const now = Date.now();
  const n = planNumbers(plan, now);
  const day = plan.days.find((d) => d.date === n.today);
  return {
    plan_id: plan._id,
    user_id: plan.endUserId,
    date: n.today,
    days_until_exam: n.days_until_exam,
    rest_day: !day && n.today < plan.examDate,
    tasks: (day?.tasks ?? []).map((t) => taskView(t, n.done)),
    catch_up: n.all.filter((t) => t.date < n.today && !n.done.has(t.id)).slice(-5).map((t) => ({ ...taskView(t, n.done), planned_for: t.date })),
    progress: planSummary(plan, now).progress,
  };
}

export async function setTaskDone(plan: StudyPlan, taskId: string, completed: boolean) {
  if (!plan.days.some((d) => d.tasks.some((t) => t.id === taskId))) throw new DevApiError(404, 'task_not_found', 'No such task in this study plan.');
  const done = new Set(plan.completed);
  if (completed) done.add(taskId);
  else done.delete(taskId);
  plan.completed = [...done];
  await devStore().colls.studyPlans.findAndModify({ _id: plan._id }, { $set: { completed: plan.completed } });
  // Finishing a planned task is studying, so it counts toward the streak.
  if (completed) await touchStreak(plan.partnerId, plan.endUserId, { timezone: plan.timezone });
  return { plan_id: plan._id, task_id: taskId, completed, progress: planSummary(plan).progress };
}

export async function listPlans(partnerId: string, endUserId: string | null, limit: number) {
  const rows = (await devStore().colls.studyPlans.find(endUserId ? { partnerId, endUserId } : { partnerId }, { sort: { createdAt: -1 }, limit })) as StudyPlan[];
  const now = Date.now();
  return rows.map((p) => planSummary(p, now));
}
