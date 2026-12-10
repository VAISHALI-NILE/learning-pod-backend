const { z } = require("zod");
const { SUBJECTS } = require("../models/pods");
const { ACADEMIC_LEVELS } = require("../models/users");

const trimmed = (max) => z.string().trim().max(max);
const tag = z.string().trim().toLowerCase().min(1).max(30).regex(/^[\p{L}\p{N} +#.\-]+$/u, "Use letters, numbers and spaces only");
const tags = (max) => z.array(tag).max(max).transform((a) => [...new Set(a)]);

const password = z
  .string()
  .min(8, "Use at least 8 characters")
  .max(128, "Use at most 128 characters")
  .refine((p) => /[A-Za-z]/.test(p) && /\d/.test(p), "Include at least one letter and one number");

const email = z.string().trim().toLowerCase().email("Enter a valid email address").max(254);

const signup = z.object({
  first_name: trimmed(60).min(1, "First name is required"),
  last_name: trimmed(60).min(1, "Last name is required"),
  email,
  password,
});

const login = z.object({ email, password: z.string().min(1, "Password is required").max(128) });
const forgot = z.object({ email });
const reset = z.object({ token: z.string().min(20).max(200), password });
const changePassword = z.object({ current_password: z.string().min(1).max(128), new_password: password });

const profile = z
  .object({
    first_name: trimmed(60).min(1, "First name is required"),
    last_name: trimmed(60).min(1, "Last name is required"),
    institution: trimmed(120),
    academic_level: z.enum([...ACADEMIC_LEVELS, ""]),
    bio: trimmed(400),
    interests: tags(12),
    show_institution: z.boolean(),
    discoverable: z.boolean(),
    onboarded: z.boolean(),
  })
  .partial();

const httpUrl = z
  .string()
  .trim()
  .max(2000)
  .url("Enter a full link starting with https://")
  .refine((u) => /^https?:\/\//i.test(u), "Only http(s) links are allowed");

const podFields = {
  name: trimmed(80).min(3, "Give your pod a name (3+ characters)"),
  description: trimmed(1000).min(10, "Describe what the pod is about (10+ characters)"),
  subject: z.enum(SUBJECTS, { errorMap: () => ({ message: "Choose a subject" }) }),
  tags: tags(8).default([]),
  goals: z.array(trimmed(140).min(1)).max(6).default([]),
  max_members: z.coerce.number().int().min(2, "At least 2 members").max(200, "At most 200 members").default(30),
  is_public: z.boolean().default(true),
  join_policy: z.enum(["open", "approval"]).default("approval"),
  schedule: trimmed(120).default(""),
};
const podCreate = z.object(podFields);
const podUpdate = z.object(podFields).partial();

const podQuery = z.object({
  q: trimmed(80).optional(),
  subject: z.enum([...SUBJECTS, ""]).optional(),
  tag: tag.optional(),
  sort: z.enum(["newest", "popular", "name"]).default("newest"),
  page: z.coerce.number().int().min(1).max(500).default(1),
  limit: z.coerce.number().int().min(1).max(48).default(12),
  open_only: z.enum(["true", "false"]).optional(),
});

const sessionFields = {
  title: trimmed(100).min(3, "Give the session a title"),
  topic: trimmed(80).default(""),
  description: trimmed(1000).default(""),
  starts_at: z.coerce.date({ errorMap: () => ({ message: "Pick a valid date and time" }) }),
  duration_minutes: z.coerce.number().int().min(15, "At least 15 minutes").max(480, "At most 8 hours").default(60),
  location: z.union([httpUrl, trimmed(300)]).default(""),
};
const sessionCreate = z.object(sessionFields).refine((s) => s.starts_at.getTime() > Date.now() - 5 * 60000, {
  message: "Sessions must be scheduled in the future",
  path: ["starts_at"],
});
const sessionUpdate = z.object(sessionFields).partial();

const post = z.object({ body: trimmed(2000).min(1, "Write something first"), kind: z.enum(["discussion", "announcement"]).default("discussion") });
const linkResource = z.object({
  title: trimmed(120).min(1, "Add a title"),
  note: trimmed(400).default(""),
  folder: trimmed(40).default("General"),
  url: httpUrl,
});
const fileResource = z.object({ title: trimmed(120).min(1, "Add a title"), note: trimmed(400).default(""), folder: trimmed(40).default("General") });

module.exports = {
  signup, login, forgot, reset, changePassword, profile, podCreate, podUpdate, podQuery,
  sessionCreate, sessionUpdate, post, linkResource, fileResource,
  joinRequest: z.object({ message: trimmed(300).default("") }),
  invite: z.object({ user_id: z.string().regex(/^[a-f\d]{24}$/i, "Invalid user") }),
  checkin: z.object({ note: trimmed(280).default("") }),
  goal: z.object({ title: trimmed(140).min(1, "Write a goal") }),
  goalUpdate: z.object({ title: trimmed(140).min(1).optional(), done: z.boolean().optional() }),
  report: z.object({ reason: trimmed(300).min(3, "Tell us briefly what's wrong") }),
  pagination: z.object({ page: z.coerce.number().int().min(1).max(1000).default(1), limit: z.coerce.number().int().min(1).max(50).default(20) }),
  peopleQuery: z.object({ q: trimmed(80).optional(), interest: tag.optional(), page: z.coerce.number().int().min(1).max(500).default(1), limit: z.coerce.number().int().min(1).max(48).default(18) }),
};
