/** Reproduce the POST /course 500 from the bug004 run with the app's exact payload shape. */
import jwt from "jsonwebtoken";
import prisma from "./src/config/db/prisma";

const BASE = "http://127.0.0.1:5000";

async function main() {
  const email = process.env.BUG004_EMAIL!;
  const user = await prisma.user.findUnique({ where: { email } });
  const token = jwt.sign({ user: { id: user!.id } }, process.env.JWT_SECRET as string, { expiresIn: "1h" });

  const topics = [
    {
      title: "Introduction to Photosynthesis",
      subtopics: [
        { title: "What is Photosynthesis", theory: "Test theory content for E2E-TEST. ".repeat(20), youtube: "", image: "", done: false },
        { title: "The Leaf Structure", theory: "More test content. ".repeat(20), youtube: "", image: "", done: false },
      ],
    },
  ];
  const body = {
    title: "E2E-TEST BUG004 persist probe",
    description: "probe",
    mainTopic: "Photosynthesis",
    subtopic: "Introduction to Photosynthesis",
    difficulty: "Intermediate",
    educationLevel: "High School",
    content: JSON.stringify({ sections: topics }),
    selectedSubtopics: JSON.stringify(topics),
    metadata: { courseName: "Photosynthesis", e2eTest: true },
  };
  const res = await fetch(`${BASE}/api/v2/course`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  console.log(`HTTP ${res.status}: ${text.slice(0, 400)}`);
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
