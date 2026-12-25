# The learning engine: what it does and the research behind it

Code: `src/services/developerApi/masteryModel.ts` (the model, a pure function)
and `learning.ts` (evidence, snapshots, insights). Checked end to end by
`scripts/developer-api-e2e.ts`.

Every answer a student gives is one row of evidence on a concept. From those
rows the engine reports three separate things, because one "score" hides the
difference between them:

| Output | Question it answers |
|---|---|
| `learned` | Has the student got it? |
| `retention` | Do they still remember it today? |
| `mastery` | `min(learned, spacing cap) × retention`: learned, proven across days, and still remembered |

plus `next_review_at`, `review_due`, `spaced_days`, `confidence`, `trend`,
and a `next_step` recommendation.

## Each rule and where it comes from

"Verified" means the source was opened and read while building this.
"Reported" means it was confirmed only from an abstract, a search summary or
a secondary source. "Our default" means the number is an engineering choice,
not a published value.

| Rule in the engine | What the research says | Source | Status |
|---|---|---|---|
| `learned` is updated per answer with Bayesian Knowledge Tracing: prior, learn rate, slip, guess | A student's knowledge of a skill is a hidden yes/no state; each answer updates its probability, allowing for guesses and slips | Corbett & Anderson (1995), *Knowledge tracing* | Equations verified (Wikipedia's statement of the model). The 1995 paper itself was not opened |
| One right answer gives about 0.55; three in a row about 0.96 | Tutors that use this model treat about 0.95 as mastered; ASSISTments uses "3 right in a row" | Corbett & Anderson; Kelly et al. (2015) | Reported. The arithmetic is ours and is tested |
| Guess chance is 1 in k for a k-option question (0.25 for four options) | Chance level on multiple choice is 1/k | Standard test theory (the guessing parameter in item response theory) | Textbook result; not re-checked against a source |
| Prior 0.2, learn rate 0.15, slip 0.1, guess 0.2 when the format is unknown | The original work bounded guess below 0.3 and slip below 0.1 | Corbett & Anderson, as summarised in a University of Pennsylvania lecture | Bounds reported. The exact values are our defaults |
| One wrong answer after a run of right ones barely moves `learned`; repeated wrong answers collapse it | Follows from the slip parameter in the model | Same model | Verified by test |
| `retention = (1 + (19/81)·t/S)^-0.5`, so retention is 90% after `S` days | The forgetting curve used by the FSRS scheduler: a power curve, steep at first and flattening | FSRS, as documented by F. Borretti, *Implementing FSRS in 100 lines* | Formula verified |
| Stability `S` grows on a correct answer after a gap, most when the memory had faded; it halves on a wrong answer | Reviews strengthen memory more when recall is harder; lapses weaken it | FSRS; Settles & Meeder (2016), half-life regression | Direction verified (FSRS). The growth rule is our simplification, not FSRS itself |
| Repeats in the same sitting do not strengthen memory; a new "day" needs 20 hours | Spaced practice beats massed practice; the best gap grows with how long you need to remember | Cepeda et al. (2008), 1,350+ participants | Reported (PubMed abstract). The 20-hour figure is our default |
| Mastery is capped at 0.6 after one day of correct answers, 0.75 after two, uncapped after three | One correct recall in each of three spaced sessions beat three correct recalls in one session (68% vs 26% a week later). Same-session performance overstates learning | Rawson et al. (2018); Roediger & Karpicke (2006) | Reported. The cap values are our defaults |
| `next_review_at` is when retention is predicted to reach 90% | Reviewing at about 90% predicted recall is the usual scheduling target | FSRS | Verified |
| A learned concept that has faded is "review due", not "struggling" | Forgetting is not the same as never having learned | Follows from keeping `learned` and `retention` apart | Design choice |
| Kito teaches in steps and asks a check question before moving on | Practice testing is among the most effective study techniques | Dunlosky et al. (2013) | Reported |
| Every wrong answer comes back with an explanation | Explanatory feedback helps more than right/wrong alone | Shute (2008); Hattie & Timperley (2007) | Reported. Effect sizes not verified |
| No adapting to "learning styles" | No adequate evidence that matching teaching to a style helps | Pashler et al. (2008) | Reported (abstract) |

## Study plans and flashcards

| Rule | Where it comes from | Standing |
| --- | --- | --- |
| A topic returns 1, 3, 7 and 14 study days after it is first met (`SPACING` in `examsPlans.ts`) | The spacing effect: practice spread over time is remembered longer than the same time in one block (Cepeda et al. 2006, meta-analysis). Expanding gaps are a common schedule; the evidence that expanding beats equal gaps is mixed (Karpicke & Roediger 2007) | The effect is well established; these exact gaps are our default |
| The last 15% of days hold no new material, with a timed mock exam on the last-but-one day | Retrieval practice under test conditions improves later performance (Roediger & Karpicke 2006) | The effect is established; the 15% share is our default |
| At most half of a day is new topics | Leaves room for returns; interleaving old and new material helps (Rohrer & Taylor 2007) | Our default |
| A flashcard is due when its concept is being failed or its predicted retention has dropped below 90% | The same forgetting curve as `retention` above | Same standing as the retention rule |
| Flashcard ratings map to evidence scores: again 0, hard 0.6, good 1, easy 1 | None | Our default |

## What this does not prove

- The constants are defaults. They have not been fitted to real students of
  ours, and no study has been run on whether this engine improves outcomes.
  Once partners send data, compare predicted `retention` with what students
  actually get right at review time and tune the numbers.
- The research describes what helps on average. It does not guarantee that
  any one student understands.
- A concept is whatever name a question or partner gives it. Two names for one
  idea are tracked as two concepts.

## Not built yet (suggested by the same research)

- A misconception flag when a student picks the same wrong option twice
  (needs the chosen option stored per answer).
- Worked examples for low mastery that fade to plain problems as it rises
  (expertise-reversal effect; Kalyuga 2007).

## The Learnrithm apps

The apps still use the older estimator in `src/services/mastery/`. Moving them
to this model would lower existing learners' scores (one right answer would no
longer show 100%), so that needs a side-by-side run on real history first.
