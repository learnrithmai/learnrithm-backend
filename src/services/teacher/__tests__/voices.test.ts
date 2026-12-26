import { describe, it, expect } from "vitest";
import { pickTeacherVoice, normaliseCountry } from "../voices";

describe("pickTeacherVoice", () => {
  it("gives European countries their own voice in their language", () => {
    expect(pickTeacherVoice({ country: "DE" })).toMatchObject({ name: "Lorelei", language: "de" });
    expect(pickTeacherVoice({ country: "France" })).toMatchObject({ language: "fr", locale: "fr-FR" });
    expect(pickTeacherVoice({ country: "ES" }).locale).toBe("es-ES");
    expect(pickTeacherVoice({ country: "MX" }).locale).toBe("es-MX");
  });

  it("follows the course language when it is set", () => {
    expect(pickTeacherVoice({ country: "DE", language: "en" }).locale).toBe("en-GB");
    expect(pickTeacherVoice({ country: "CA", language: "fr-CA" }).locale).toBe("fr-CA");
  });

  it("uses local English accents where they exist and British English otherwise", () => {
    expect(pickTeacherVoice({ country: "US" }).locale).toBe("en-US");
    expect(pickTeacherVoice({ country: "IE" }).locale).toBe("en-IE");
    expect(pickTeacherVoice({ country: "NG" }).locale).toBe("en-GB");
    expect(pickTeacherVoice({}).locale).toBe("en-GB");
    expect(pickTeacherVoice({ country: "JP", language: "ja" }).locale).toBe("en-GB");
  });

  it("normalises country names and codes", () => {
    expect(normaliseCountry("united kingdom")).toBe("GB");
    expect(normaliseCountry("ng")).toBe("NG");
    expect(normaliseCountry("Atlantis")).toBeUndefined();
  });
});
