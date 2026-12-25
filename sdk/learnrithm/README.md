# learnrithm

Add the Learnrithm AI tutor (Kito) to your app.

```bash
npm i learnrithm
```

```js
import Learnrithm from 'learnrithm';
const kito = new Learnrithm(process.env.LEARNRITHM_API_KEY);
const { reply } = await kito.ask('What is photosynthesis?', { user: 'student_42' });
```

That's it. `user` is any stable id for the student in your app; it is how you
see usage per student later.

Run this on your **server**. Your API key is a secret: never put it in browser
or mobile app code.

## More

```js
// Stream the answer as it is written
for await (const text of kito.stream('Explain fractions', { user: 'student_42' })) process.stdout.write(text);

// Keep a conversation going: give it a session id and Kito remembers the rest
const turn = await kito.ask("I'm weak in photosynthesis, teach me", {
  user: { id: 'student_42', email: 'ada@example.com', name: 'Ada' },
  session: 'sess_abc',
  level: 'JAMB',
});
turn.reply;             // Kito teaches one step and asks a check question
turn.suggested_topics;  // ['Chloroplast structure', 'Light-dependent reactions']
turn.weak_topics;       // ['photosynthesis'] remembered for this student
await kito.ask('It happens in the chloroplast?', { user: 'student_42', session: 'sess_abc' });

await kito.session('sess_abc');        // the saved messages
await kito.weakTopics('student_42');   // what this student finds hard

// Notes in, practice questions out (PDF, DOCX, TXT or MD, or plain text)
const set = await kito.createQuestions({ file: fs.readFileSync('notes.pdf'), filename: 'notes.pdf' }, { user: 'student_42', questions: 10, level: 'JAMB' });
const result = await kito.submitAnswers('student_42', [{ question_id: set.questions[0].id, answer: 'B' }]);
result.score; result.results[0].explanation;

// Results from your own tests count too
await kito.recordResults('student_42', [{ concept: 'Quadratic equations', correct: false, choices: 4 }]);

// The learning engine: what the student has learned, still remembers, and should do next
const m = await kito.mastery('student_42');
m.next_step;      // { concept: 'Calvin cycle', action: 'reteach', difficulty: 'easy', reason: '…' }
m.review_due;     // learned concepts that are fading and should be practised today
// A whole course, written for this student (takes a minute or two)
const { course_id } = await kito.createCourse('student_42', { topic: 'Quadratic equations', level: 'WAEC' });
const course = await kito.course(course_id);          // poll until course.status === 'ready'
await kito.completeLesson(course_id, 'm1l1', { answer: 'B' });

// Flashcards, a photo of a question, a timed exam, a study plan
const deck = await kito.createFlashcards('student_42', { topic: 'Photosynthesis', num_cards: 12 });
const { cards } = await kito.dueFlashcards('student_42');
await kito.reviewFlashcard(cards[0].id, 'good');
const solved = await kito.snap(await readFile('question.jpg'), { user: 'student_42' });   // { question, steps, answer }
const paper = await kito.startExam('student_42', { document_ids: [document_id], duration_minutes: 30, exam: 'JAMB' });
const marked = await kito.submitExam(paper.exam_id, [{ question_id: paper.questions[0].id, answer: 'B' }]);
const plan = await kito.createStudyPlan('student_42', { exam_date: '2027-05-14', topics: ['Algebra', 'Geometry'], daily_minutes: 60 });

// Streaks, assignments and what to tell each student
await kito.streak('student_42');                       // { current: 6, at_risk: true, ... }
const hw = await kito.createAssignment({ title: 'Week 3 homework', document_id, user_ids: ['student_42', 'student_43'], due_at: '2027-01-15T17:00:00Z' });
await kito.submitAssignment(hw.assignment_id, 'student_42', [{ question_id: 'q_19ab', answer: 'B' }]);
const { notifications } = await kito.notifications('student_42');   // send these with your own push or email

await kito.insights();  // across all your students: hardest concepts, who needs help

// Drop-in chat widget: make a token on your server, put it in your page
const { token } = await kito.createWidgetToken({ id: 'student_42', name: 'Ada' });
// <script src="https://api.learnrithm.com/widget.js" data-token="TOKEN"></script>

// Your numbers
await kito.usage();          // messages, tokens and cost per day
await kito.logs();           // every request
await kito.users();          // per student: email, name, messages, tokens, cost
await kito.balance();        // API credits
await kito.addCredits(20);   // returns a checkout_url to pay $20
```

Errors throw a `LearnrithmError` with `.code` (for example `daily_limit`,
`insufficient_credits`, `rate_limited`) and `.status`.
