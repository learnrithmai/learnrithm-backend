/**
 * Professor Jerry adaptive orchestrator (sub-project 5). planner → generator →
 * persistence. Mastery-based (no course). IDEMPOTENT: one adaptive assignment per
 * user per local day (idempotencyKey = `adaptive:${userId}:${localDay}`). Returns
 * null gracefully if no learning history or generation fails.
 */
import prisma from '@/config/db/prisma';
import { selectPlan } from '@/services/mastery/adaptivePlanner';
import { generateAssignment } from '@/services/mastery/adaptiveGenerator';
import openAIService from '@/services/openai/openaiService';
import { ADAPTIVE_CONFIG as C } from '@/services/mastery/adaptiveConfig';
import { localDayString } from '@/utils/streakEngine';
import { sendJerryNewAssignmentEmail } from '@/services/mastery/professorJerryComms';
import { sendToDevices } from '@/services/expoNotificationService';
import type { AdaptivePlan, GeneratedAdaptiveAssignment } from '@/services/mastery/adaptiveTypes';

export interface AdaptiveAssignmentResult {
  assignmentId: string;
  created: boolean;                       // false if an existing today's assignment was reused
  plan: AdaptivePlan | null;              // null when reused
  generated: GeneratedAdaptiveAssignment | null;
}

export async function generateAdaptiveAssignment(userId: string): Promise<AdaptiveAssignmentResult | null> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, timezone: true, name: true } });
  const tz = user?.timezone || 'UTC';
  const idempotencyKey = `adaptive:${userId}:${localDayString(new Date(), tz)}`;

  // Idempotent: reuse today's adaptive assignment if it already exists.
  const existing = await prisma.assignment.findFirst({ where: { userId, idempotencyKey } });
  if (existing) return { assignmentId: existing.id, created: false, plan: null, generated: null };

  const plan = await selectPlan(userId);
  if (!plan) return null;

  const generated = await generateAssignment(plan);
  if (!generated) return null;

  const dueDate = new Date(Date.now() + C.DEFAULT_DUE_DAYS * 86_400_000);
  let assignment;
  try {
  assignment = await prisma.assignment.create({
    data: {
      userId,
      userEmail: user?.email ?? '',
      courseId: null,
      courseName: plan.subject,
      courseSubject: plan.subject,
      courseDifficulty: plan.difficulty,
      title: generated.title,
      description: generated.description,
      instructions: generated.learningObjective,
      submissionType: 'mixed',
      maxWords: 0,
      dueDate,
      status: 'assigned',
      generatedUsing: openAIService.getModel(), // actual model, not a hardcoded label
      createdAt: new Date(),
      emailSentAt: new Date(),
      assignmentType: plan.assignmentType,
      reason: plan.reason,
      difficulty: plan.difficulty,
      estimatedMinutes: generated.estimatedMinutes,
      learningObjective: generated.learningObjective,
      readingPassages: generated.passages ?? [],
      promptVersion: plan.promptVersion,
      strategy: plan.strategy,
      sourceType: plan.sourceType,
      sourceIds: plan.sourceIds,
      conceptIds: [plan.conceptId],
      idempotencyKey,
    } as any,
  });
  } catch (err) {
    // Concurrent / multi-instance race: another instance won the unique constraint
    // on [userId, idempotencyKey]. Return that one (idempotent).
    if ((err as any)?.code === 'P2002') {
      const ex = await prisma.assignment.findFirst({ where: { userId, idempotencyKey } });
      if (ex) return { assignmentId: ex.id, created: false, plan: null, generated: null };
    }
    throw err;
  }

  await Promise.all(
    generated.questions.map((q, i) =>
      prisma.assignmentQuestion.create({
        data: {
          assignmentId: assignment.id,
          conceptIds: [plan.conceptId],
          type: q.type,
          prompt: q.prompt,
          options: q.options ?? [],
          correctAnswer: q.correctAnswer ?? null,
          acceptableAnswers: q.acceptableAnswers ?? [],
          points: q.points,
          difficulty: q.difficulty,
          explanation: q.explanation ?? null,
          order: i,
        } as any,
      })
    )
  );

  // Notify the student (fire-and-forget; a comms failure never blocks creation).
  void sendJerryNewAssignmentEmail({
    userEmail: user?.email ?? '',
    userName: user?.name ?? 'there',
    assignmentId: assignment.id,
    assignmentTitle: generated.title,
    topic: plan.topic,
    reason: plan.reason,
    dueDate,
    evidence: plan.evidenceSummary,
    learningObjective: generated.learningObjective,
    estimatedMinutes: generated.estimatedMinutes,
  }).catch(() => { /* swallow */ });

  // Push notification (fire-and-forget; deep-links to the assignment).
  try {
    const devices = await prisma.device.findMany({ where: { userId, isActive: true }, select: { pushToken: true } });
    const tokens = devices.map((d) => d.pushToken).filter(Boolean);
    if (tokens.length) {
      void sendToDevices(tokens, 'Professor Jerry just gave you an assignment', `It targets ${plan.topic} — tap to start it. Professor Jerry will be watching for your score.`, { destination: `assignments/${assignment.id}` }).catch(() => {});
    }
  } catch { /* push never blocks creation */ }

  return { assignmentId: assignment.id, created: true, plan, generated };
}
