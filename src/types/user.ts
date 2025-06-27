import { z } from "zod";

export interface User {
  name: string;
  email: string;
  plan: string;
  image: string | null;
  isVerified: boolean;
  howDidYouFindUs: string;
  whoAreYou?: string;
  age: number | null;
  birthDate: Date | null;
  parentsEmail?: string | null;
}

export const planTypeEnum = z.enum([
  "free",
  "trial_weekly",
  "charged_weekly",
  "trial_monthly",
  "charged_monthly",
  "trial_yearly",
  "charged_yearly"
]);

export const clientUserCookieSchema = z.object({
  user: z.object({
    id: z.string(),
    name: z.string(),
    email: z.string().email(),
    image: z.string().optional(),
    plan: planTypeEnum.optional(),
  }),
  tokens: z.object({
    access: z.object({
      token: z.string(),
      expires: z.date(),
    }),
    refresh: z.object({
      token: z.string(),
      expires: z.date(),
    }),
  }),
});

export type ClientUserCookieSchemaType = z.infer<typeof clientUserCookieSchema>;