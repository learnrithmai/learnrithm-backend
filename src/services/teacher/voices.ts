/**
 * Teacher voice per student: picked from the teaching language and the country
 * captured at signup. Every voice costs the same on Cartesia (billing is per
 * character / per second, not per voice), so personalising is free.
 *
 * Cartesia has no Nigerian, Ghanaian or Kenyan English voices, so English-speaking
 * countries without their own accent get the clear British default.
 */

export interface TeacherVoice {
  id: string;
  name: string;
  /** Cartesia language code sent with every TTS request. */
  language: string;
  /** BCP-47 accent, for display / analytics. */
  locale: string;
}

const v = (id: string, name: string, language: string, locale: string): TeacherVoice => ({
  id,
  name,
  language,
  locale,
});

const EN_GB = v("16a4052e-1f11-47ac-95f5-9330bee062f9", "Courtney", "en", "en-GB");
const EN_US = v("9f14cf59-e7e2-4783-b733-dbae49640789", "Sofia", "en", "en-US");
const EN_IE = v("d79d2b77-9192-4e10-9407-5d43ca034803", "Siobhan", "en", "en-IE");
const EN_AU = v("391f4c0a-f1a8-4c21-9aa2-7a07f0a4b0dc", "Bronte", "en", "en-AU");
const EN_IN = v("07bc462a-c644-49f1-baf7-82d5599131be", "Sindhu", "en", "en-IN");
const EN_ZA = v("7348f896-8516-4382-9c8f-ad2aee1ffedc", "Naledi", "en", "en-ZA");
const DE = v("0b66a153-548f-4f2c-b734-09a13b0bd163", "Lorelei", "de", "de-DE");
const FR = v("6acedd3e-bac4-41bc-8c7c-ef560d27e778", "Clémence", "fr", "fr-FR");
const FR_CA = v("bf9d8264-6a49-4baa-8918-842c7b86d0d8", "Nora", "fr", "fr-CA");
const ES = v("e52c4915-8320-4215-9c1f-81bad7ca0d5d", "Julia", "es", "es-ES");
const ES_LATAM = v("4663e61a-a9c2-40e1-94c5-c461ed9d3d31", "Sofía", "es", "es-MX");
const IT = v("526ab945-9cbf-4bd2-9c72-3833d55d4c68", "Fabio", "it", "it-IT");
const PT = v("d9300964-8269-4ca8-9e8e-4ae714fcdc09", "Mariana", "pt", "pt-PT");
const PT_BR = v("a5b0fceb-cc32-4eef-8929-421f55d32e16", "Lorena", "pt", "pt-BR");
const NL = v("225ba8cf-9fc2-4371-a78c-fe38ba38898a", "Anneliese", "nl", "nl-NL");
const PL = v("2a3503b2-b6b6-4534-a224-e8c0679cec4a", "Jakub", "pl", "pl-PL");
const SV = v("f72246fe-1c80-4afc-9db2-54bb905da1e3", "Saga", "sv", "sv-SE");

const LATAM = ["MX", "AR", "CO", "CL", "PE", "VE", "EC", "GT", "CU", "BO", "DO", "HN", "PY", "SV", "NI", "CR", "PA", "UY", "PR"];

/** language → { default voice, per-country overrides } */
const TABLE: Record<string, { fallback: TeacherVoice; byCountry: Record<string, TeacherVoice> }> = {
  en: {
    fallback: EN_GB,
    byCountry: {
      US: EN_US,
      CA: EN_US,
      PH: EN_US,
      IE: EN_IE,
      AU: EN_AU,
      NZ: EN_AU,
      IN: EN_IN,
      ZA: EN_ZA,
    },
  },
  de: { fallback: DE, byCountry: {} },
  fr: { fallback: FR, byCountry: { CA: FR_CA } },
  es: { fallback: ES, byCountry: Object.fromEntries(LATAM.map((c) => [c, ES_LATAM])) },
  it: { fallback: IT, byCountry: {} },
  pt: { fallback: PT_BR, byCountry: { PT: PT, AO: PT, MZ: PT } },
  nl: { fallback: NL, byCountry: {} },
  pl: { fallback: PL, byCountry: {} },
  sv: { fallback: SV, byCountry: {} },
};

/** Country → its main teaching language, for students whose course language is unknown. */
const COUNTRY_LANGUAGE: Record<string, string> = {
  DE: "de",
  AT: "de",
  FR: "fr",
  ES: "es",
  IT: "it",
  PT: "pt",
  BR: "pt",
  NL: "nl",
  PL: "pl",
  SE: "sv",
  ...Object.fromEntries(LATAM.map((c) => [c, "es"])),
};

const COUNTRY_NAMES: Record<string, string> = {
  "united kingdom": "GB",
  uk: "GB",
  "great britain": "GB",
  england: "GB",
  "united states": "US",
  usa: "US",
  ireland: "IE",
  australia: "AU",
  "new zealand": "NZ",
  india: "IN",
  "south africa": "ZA",
  nigeria: "NG",
  ghana: "GH",
  kenya: "KE",
  canada: "CA",
  germany: "DE",
  austria: "AT",
  switzerland: "CH",
  france: "FR",
  belgium: "BE",
  spain: "ES",
  mexico: "MX",
  italy: "IT",
  portugal: "PT",
  brazil: "BR",
  netherlands: "NL",
  poland: "PL",
  sweden: "SE",
  philippines: "PH",
};

/** Accepts "GB", "gb", "United Kingdom" … → "GB" (or undefined). */
export function normaliseCountry(country: string | null | undefined): string | undefined {
  if (!country) return undefined;
  const t = country.trim();
  if (/^[A-Za-z]{2}$/.test(t)) return t.toUpperCase();
  return COUNTRY_NAMES[t.toLowerCase()];
}

/** Normalise "en-GB", "English", "de" … to a language code we teach in, if any. */
export function normaliseLanguage(language: string | null | undefined): string | undefined {
  if (!language) return undefined;
  const t = language.trim().toLowerCase();
  const names: Record<string, string> = {
    english: "en",
    german: "de",
    deutsch: "de",
    french: "fr",
    français: "fr",
    spanish: "es",
    español: "es",
    italian: "it",
    portuguese: "pt",
    dutch: "nl",
    polish: "pl",
    swedish: "sv",
  };
  const code = names[t] ?? t.split(/[-_]/)[0];
  return TABLE[code] ? code : undefined;
}

/**
 * The teacher's voice for a student.
 * Language: the course/profile language when we teach in it, else the country's
 * own language, else English. Voice: the country's accent in that language, else
 * the language default.
 */
export function pickTeacherVoice(opts: { country?: string | null; language?: string | null }): TeacherVoice {
  const country = normaliseCountry(opts.country);
  const language =
    normaliseLanguage(opts.language) ?? (country ? COUNTRY_LANGUAGE[country] : undefined) ?? "en";
  const entry = TABLE[language] ?? TABLE.en;
  return (country && entry.byCountry[country]) || entry.fallback;
}

export const TEACHER_LANGUAGES = Object.keys(TABLE);
