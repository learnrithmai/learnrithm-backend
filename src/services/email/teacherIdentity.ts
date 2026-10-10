/**
 * Teacher identity pool for outbound "from your teacher" email.
 *
 * 100 personas share the sending load across cron-driven emails so no single
 * mailbox (and no single From header pattern) carries the whole volume.
 *
 * Pick policy — RANDOM PER SEND (crypto-uniform): each outgoing email draws a
 * random teacher, spreading per-address volume/complaints across 100
 * mailboxes. Every identity replies to team@ so replies never scatter across
 * 100 dead mailboxes. The From addresses do NOT need to exist as real inboxes
 * — the sending domain just has to be verified with ZeptoMail (it is).
 */

import { randomInt } from "crypto";

export const TEACHER_MAIL_DOMAIN = "learnrithm.com";
export const TEACHER_REPLY_TO = "team@learnrithm.com";

const FIRST_NAMES: readonly string[] = [
  "Rita", "Stacy", "Amara", "Chidi", "Ngozi", "Tunde", "Folake", "Emeka", "Zainab", "Kunle",
  "Aisha", "Musa", "Halima", "Obinna", "Adaeze", "Femi", "Bisi", "Yusuf", "Chiamaka", "Ibrahim",
  "Grace", "Samuel", "Deborah", "Esther", "Daniel", "Ruth", "Joseph", "Naomi", "Caleb", "Hannah",
  "Michael", "Sarah", "David", "Rachel", "Joshua", "Abigail", "Stephen", "Mary", "Peter", "Anna",
  "Kofi", "Ama", "Kwame", "Abena", "Kojo", "Efua", "Yaw", "Adwoa", "Kwesi", "Akosua",
  "Chinedu", "Ifeoma", "Nnamdi", "Ogechi", "Uche", "Amaka", "Kelechi", "Nneka", "Tochukwu", "Chinaza",
  "Sade", "Wale", "Bola", "Remi", "Tayo", "Lara", "Dapo", "Yemi", "Segun", "Nike",
  "Fatima", "Aliyu", "Zara", "Basir", "Laila", "Idris", "Amina", "Sani", "Hadiza", "Bala",
  "Joy", "Victor", "Blessing", "Samson", "Precious", "Austin", "Faith", "Collins", "Mercy", "Prince",
  "Ella", "Noah", "Lily", "Leo", "Maya", "Ethan", "Ivy", "Owen", "Ruby", "Finn",
];

export interface TeacherIdentity {
  /** Display first name — "Rita" */
  name: string;
  /** rita@learnrithm.com */
  email: string;
  /** "Rita from Learnrithm AI <rita@learnrithm.com>" */
  from: string;
  /** team@learnrithm.com — every identity replies centrally */
  replyTo: string;
}

export const TEACHER_POOL: readonly TeacherIdentity[] = FIRST_NAMES.map((name) => {
  const email = `${name.toLowerCase()}@${TEACHER_MAIL_DOMAIN}`;
  return { name, email, from: `${name} from Learnrithm AI <${email}>`, replyTo: TEACHER_REPLY_TO };
});

/** FNV-1a — deterministic, well-distributed, no deps. Same key → same teacher. */
function hash32(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** RANDOM teacher per send (crypto-uniform) — the default for cron sends. */
export function pickRandomTeacher(): TeacherIdentity {
  return TEACHER_POOL[randomInt(TEACHER_POOL.length)];
}

/** Stable teacher for a recipient — available if per-user consistency is ever
 *  preferred (same student always sees the same teacher). */
export function pickTeacherForKey(recipientKey: string): TeacherIdentity {
  return TEACHER_POOL[hash32(recipientKey) % TEACHER_POOL.length];
}
