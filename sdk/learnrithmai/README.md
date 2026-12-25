# learnrithmai

Add the Learnrithm AI tutor (Kito) to your app.

```bash
npm i learnrithmai
```

```js
import Learnrithm from 'learnrithmai';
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

// Keep a conversation going
await kito.ask([
  { role: 'user', content: 'What is a noun?' },
  { role: 'assistant', content: 'A noun names a person, place or thing.' },
  { role: 'user', content: 'Give me three examples.' },
], { user: { id: 'student_42', email: 'ada@example.com', name: 'Ada' }, context: 'Grade 4 English, lesson: parts of speech' });

// Drop-in chat widget: make a token on your server, put it in your page
const { token } = await kito.createSession({ id: 'student_42', name: 'Ada' });
// <script src="https://backend.learnrithm.com/developers/widget.js" data-token="TOKEN"></script>

// Your numbers
await kito.usage();          // messages, tokens and cost per day
await kito.logs();           // every request
await kito.users();          // per student: email, name, messages, tokens, cost
await kito.balance();        // API credits
await kito.addCredits(20);   // returns a checkout_url to pay $20
```

Errors throw a `LearnrithmError` with `.code` (for example `daily_limit`,
`insufficient_credits`, `rate_limited`) and `.status`.
