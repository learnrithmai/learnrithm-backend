/**
 * Onboarding Sample Question Bank (Phase 1, RC-1)
 *
 * Curated, static, REAL IGCSE/GCSE-level questions. Deliberately NOT AI-generated
 * to avoid an unbounded cost/abuse surface for anonymous users (audit B-8).
 *
 * These questions are non-secret: the mobile client receives the full object
 * (including `correctAnswer` + `explanation`) and grades locally before the
 * paywall. No DB read, no DB write, no auth.
 *
 * Guidelines for future additions:
 *  - Keep `options` length at exactly 4.
 *  - `correctAnswer` is the 0-based index into `options`.
 *  - `subject` MUST match the lowercase `bySubject` key it lives under
 *    (the controller relies on this to satisfy `?subject=<x>` lookups).
 *  - Explanations should be 1-2 sentences, self-contained.
 */

export type OnboardingSampleQuestion = {
  id: string;
  subject: string;
  question: string;
  options: string[];
  correctAnswer: number;
  explanation: string;
  difficulty: "easy" | "medium";
};

export type OnboardingSampleBank = {
  bySubject: Record<string, OnboardingSampleQuestion[]>;
  generic: OnboardingSampleQuestion[];
};

export const ONBOARDING_SAMPLE_QUESTIONS: OnboardingSampleBank = {
  bySubject: {
    maths: [
      {
        id: "maths-001",
        subject: "maths",
        question: "Factorise fully:  x² − 9",
        options: ["(x − 3)(x + 3)", "(x − 9)(x + 1)", "(x + 3)(x + 3)", "(x − 3)(x − 3)"],
        correctAnswer: 0,
        explanation:
          "This is a difference of squares: a² − b² = (a − b)(a + b). Since 9 = 3², the answer is (x − 3)(x + 3).",
        difficulty: "easy",
      },
      {
        id: "maths-002",
        subject: "maths",
        question: "What is the gradient of the line  y = 3x − 4 ?",
        options: ["3", "−4", "4", "1/3"],
        correctAnswer: 0,
        explanation:
          "In the form y = mx + c, the coefficient m is the gradient. Here m = 3, so the gradient is 3.",
        difficulty: "easy",
      },
      {
        id: "maths-003",
        subject: "maths",
        question: "Calculate  15% of 80.",
        options: ["12", "8", "15", "20"],
        correctAnswer: 0,
        explanation: "15% as a decimal is 0.15, and 0.15 × 80 = 12.",
        difficulty: "easy",
      },
    ],
    english: [
      {
        id: "english-001",
        subject: "english",
        question: "Which of the following is a simile?",
        options: [
          "“She ran like the wind.”",
          "“The wind howled through the trees.”",
          "“She was a rocket on the track.”",
          "“Run as quickly as you can.”",
        ],
        correctAnswer: 0,
        explanation:
          "A simile compares two things using ‘like’ or ‘as’. ‘She ran like the wind’ compares her running to the wind using ‘like’.",
        difficulty: "easy",
      },
      {
        id: "english-002",
        subject: "english",
        question: "Which sentence is a compound sentence?",
        options: [
          "“I went home, and I ate dinner.”",
          "“Although I was tired, I kept running.”",
          "“Running quickly down the hill.”",
          "“The big, friendly dog.”",
        ],
        correctAnswer: 0,
        explanation:
          "A compound sentence joins two independent clauses with a coordinating conjunction such as ‘and’, ‘but’ or ‘so’.",
        difficulty: "medium",
      },
      {
        id: "english-003",
        subject: "english",
        question: "What does the prefix ‘un-’ mean in the word ‘unhappy’?",
        options: ["not", "again", "before", "very"],
        correctAnswer: 0,
        explanation:
          "The prefix ‘un-’ means ‘not’, so ‘unhappy’ means ‘not happy’.",
        difficulty: "easy",
      },
    ],
    biology: [
      {
        id: "biology-001",
        subject: "biology",
        question: "Which organelle controls the activities of a cell?",
        options: ["Nucleus", "Cell membrane", "Cytoplasm", "Ribosome"],
        correctAnswer: 0,
        explanation:
          "The nucleus contains the cell’s DNA and controls its activities and inheritance.",
        difficulty: "easy",
      },
      {
        id: "biology-002",
        subject: "biology",
        question: "Photosynthesis is the process by which plants…",
        options: [
          "make food (glucose) using light, carbon dioxide and water",
          "take in oxygen and release carbon dioxide",
          "divide one cell into two identical cells",
          "absorb water through their roots",
        ],
        correctAnswer: 0,
        explanation:
          "Photosynthesis uses light energy to convert carbon dioxide and water into glucose and oxygen.",
        difficulty: "easy",
      },
      {
        id: "biology-003",
        subject: "biology",
        question: "Which blood vessels carry blood AWAY from the heart?",
        options: ["Arteries", "Veins", "Capillaries", "Valves"],
        correctAnswer: 0,
        explanation:
          "Arteries (typically oxygenated) carry blood away from the heart; veins return blood to the heart.",
        difficulty: "easy",
      },
    ],
    chemistry: [
      {
        id: "chemistry-001",
        subject: "chemistry",
        question: "What is the chemical symbol for sodium?",
        options: ["Na", "S", "So", "N"],
        correctAnswer: 0,
        explanation:
          "Sodium’s symbol is Na, from the Latin word ‘natrium’. (‘S’ is sulfur, ‘N’ is nitrogen.)",
        difficulty: "easy",
      },
      {
        id: "chemistry-002",
        subject: "chemistry",
        question: "What is the pH of a neutral solution at 25°C?",
        options: ["7", "0", "1", "14"],
        correctAnswer: 0,
        explanation:
          "Pure water is neutral with a pH of 7 at 25°C. Below 7 is acidic; above 7 is alkaline.",
        difficulty: "easy",
      },
      {
        id: "chemistry-003",
        subject: "chemistry",
        question: "How many protons are in an atom of carbon?",
        options: ["6", "12", "4", "8"],
        correctAnswer: 0,
        explanation:
          "Carbon’s atomic number is 6, meaning every carbon atom has 6 protons. (12 is its mass number.)",
        difficulty: "medium",
      },
    ],
    physics: [
      {
        id: "physics-001",
        subject: "physics",
        question: "What is the SI unit of force?",
        options: ["Newton (N)", "Joule (J)", "Watt (W)", "Kilogram (kg)"],
        correctAnswer: 0,
        explanation:
          "Force is measured in newtons (N). Joule is energy, watt is power, kilogram is mass.",
        difficulty: "easy",
      },
      {
        id: "physics-002",
        subject: "physics",
        question: "Speed is calculated as distance divided by ____ ?",
        options: ["time", "mass", "force", "energy"],
        correctAnswer: 0,
        explanation:
          "Speed = distance ÷ time. The SI unit is metres per second (m/s).",
        difficulty: "easy",
      },
      {
        id: "physics-003",
        subject: "physics",
        question: "Which instrument is used to measure electric current?",
        options: ["Ammeter", "Voltmeter", "Thermometer", "Barometer"],
        correctAnswer: 0,
        explanation:
          "An ammeter measures current (in amperes). A voltmeter measures potential difference (voltage).",
        difficulty: "easy",
      },
    ],
    economics: [
      {
        id: "economics-001",
        subject: "economics",
        question: "‘Opportunity cost’ refers to…",
        options: [
          "the next best alternative given up when making a choice",
          "the total amount of money spent on a good",
          "the profit a business makes in a year",
          "the tax paid on an imported good",
        ],
        correctAnswer: 0,
        explanation:
          "Opportunity cost is the value of the next best alternative that is foregone when a choice is made.",
        difficulty: "easy",
      },
      {
        id: "economics-002",
        subject: "economics",
        question: "According to the law of demand, when the price of a good rises, the quantity demanded…",
        options: ["falls", "rises", "stays exactly the same", "becomes zero for everyone"],
        correctAnswer: 0,
        explanation:
          "The law of demand states that, ceteris paribus, as price increases the quantity demanded decreases.",
        difficulty: "medium",
      },
      {
        id: "economics-003",
        subject: "economics",
        question: "Which of these is the best example of a public good?",
        options: ["National defence", "A loaf of bread", "A private car", "A cinema ticket"],
        correctAnswer: 0,
        explanation:
          "Public goods are non-excludable and non-rivalrous. National defence is the classic example — one person’s use doesn’t reduce another’s.",
        difficulty: "medium",
      },
    ],
  },

  generic: [
    {
      id: "generic-study-001",
      subject: "study-skills",
      question: "The Pomodoro Technique is mainly used to improve…",
      options: [
        "focus and time management",
        "long-term memory storage",
        "reading speed",
        "typing speed",
      ],
      correctAnswer: 0,
      explanation:
        "The Pomodoro Technique breaks work into focused intervals (usually 25 minutes) separated by short breaks to sustain concentration.",
      difficulty: "easy",
    },
    {
      id: "generic-study-002",
      subject: "critical-thinking",
      question: "Which source is usually the MOST reliable for an academic essay?",
      options: [
        "A peer-reviewed journal article",
        "A personal blog post",
        "A social media update",
        "An undated wiki page with no named author",
      ],
      correctAnswer: 0,
      explanation:
        "Peer-reviewed articles have been checked by independent experts for accuracy and evidence, making them the most reliable option listed.",
      difficulty: "easy",
    },
  ],
};
