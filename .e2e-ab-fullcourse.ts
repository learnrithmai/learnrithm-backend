// A/B: full course generation (ALL topics + ALL subtopics selected), thinking
// ON vs OFF. Run once per env state; tsx watch reloads between runs when the
// .env is flipped. Times create → completed end-to-end like the app does.
import jwt from "jsonwebtoken";
import prisma from "./src/config/db/prisma";

const API = "http://127.0.0.1:5000/api/v2";
const COURSE_SUBJECT = "Photosynthesis";
const TAG = process.argv[2] || "run";

async function main() {
  const email = `e2e-abtest-${Math.random().toString(36).slice(2, 9)}@learnrithm.test`;
  const user = await prisma.user.create({
    data: {
      email,
      name: `E2E-TEST AB ${TAG}`,
      country: "Nigeria",
      coursesGeneratedCount: 0,
      createdAt: new Date(),
      lastLogin: new Date(),
      isVerified: true,
      method: "email",
      plan: "free",
    } as any,
  });
  const token = jwt.sign({ user: { id: user.id } }, process.env.JWT_SECRET as string, { expiresIn: "1h" });
  const api = async (method: string, path: string, body?: any) => {
    const t0 = Date.now();
    const res = await fetch(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, ms: Date.now() - t0, data: await res.json().catch(() => ({})) };
  };

  const t0 = Date.now();
  const topicsRes = await api("POST", "/ai/generate-topics", {
    courseName: COURSE_SUBJECT,
    description: "Focus areas: Plant cells, Light reactions, Calvin cycle",
    educationLevel: "High School",
    numberOfTopics: 5,
    focusAreas: ["Plant cells", "Light reactions", "Calvin cycle"],
  });
  console.log(`[${TAG}] generate-topics: HTTP ${topicsRes.status} in ${(topicsRes.ms / 1000).toFixed(1)}s`);
  const topics: any[] = (topicsRes.data as any).topics ?? [];
  // ALL topics, ALL subtopics — the "select everything" case Peter asked for
  const selected = topics.map((t, i) => ({
    id: `ai-topic-${i}`,
    name: t.title ?? `Topic ${i + 1}`,
    subtopics: (t.subtopics ?? []).map((s: any, j: number) => (typeof s === "string" ? s : s.title ?? `Subtopic ${j + 1}`)),
  }));
  const lessonCount = selected.reduce((n: number, t: any) => n + t.subtopics.length, 0);
  console.log(`[${TAG}] selected ALL: ${selected.length} topics, ${lessonCount} subtopics`);

  const genRes = await api("POST", "/ai/generate-course", {
    course: COURSE_SUBJECT,
    subtopic: selected.map((t) => t.name).join(", "),
    educationLevel: "High School",
    selectedLevel: "Intermediate",
    language: "English",
    selectedTopics: selected,
    learningMaterials: undefined,
    country: "Nigeria",
    school: "E2E-TEST High School",
    curriculum: "National",
  });
  const jobId = (genRes.data as any).jobId;
  if (genRes.status !== 202 || !jobId) {
    console.log(`[${TAG}] generate-course failed: HTTP ${genRes.status} ${JSON.stringify(genRes.data).slice(0, 200)}`);
    await prisma.user.delete({ where: { id: user.id } });
    return;
  }

  let status = "";
  let polls = 0;
  const pollStart = Date.now();
  while (Date.now() - pollStart < 12 * 60 * 1000) {
    await new Promise((r) => setTimeout(r, 2000));
    polls++;
    const st = await api("GET", `/ai/jobs/${jobId}`);
    status = (st.data as any)?.status ?? "?";
    if (status === "completed" || status === "failed") break;
  }
  const wall = (Date.now() - t0) / 1000;
  console.log(`[${TAG}] FULL COURSE (${lessonCount} lessons): ${status} in ${wall.toFixed(1)}s wall, ${polls} polls`);
  console.log(`[${TAG}] thinking=${process.env.OPENAI_GLM_THINKING} model=${process.env.OPENAI_MODEL}`);

  // cleanup: user + any audit rows
  await prisma.auditLog.deleteMany({ where: { userId: user.id } } as any);
  await prisma.user.delete({ where: { id: user.id } });
  console.log(`[${TAG}] cleaned up ${email}`);
  await prisma.$disconnect();
}
main().catch(async (e) => {
  console.error("ERR:", e?.message || e);
  await prisma.$disconnect();
  process.exit(1);
});
