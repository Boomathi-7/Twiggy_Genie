import { NextFunction, Request, Response } from "express";
import jwt, { SignOptions } from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { prisma } from "./db";
import { AppError, serializeProfile } from "./guardrails";
import { AuthenticatedUser, UserProfile } from "./types";

const secret = process.env.JWT_SECRET ??
  (process.env.NODE_ENV === "production" ? "" : "development-only-replace-me");
if (!secret) throw new Error("JWT_SECRET must be set in production.");
const ttl = (process.env.TOKEN_TTL ?? "2h") as SignOptions["expiresIn"];

export const profileSchema = z.object({
  diet: z.enum(["any", "veg", "egg", "eggetarian", "nonveg", "jain"]).default("any"),
  allergens: z.array(z.string().trim().min(1)).default([]),
  city: z.string().trim().min(1).default("Bengaluru"),
  budget: z.number().int().positive().nullable().optional(),
  lat: z.number().min(-90).max(90).nullable().optional(),
  lng: z.number().min(-180).max(180).nullable().optional(),
}).refine((value) => (value.lat == null) === (value.lng == null), {
  message: "lat and lng must be supplied together.",
});

export type ProfileInput = z.infer<typeof profileSchema>;

function profileData(profile: ProfileInput) {
  return {
    diet: profile.diet,
    allergens: JSON.stringify(profile.allergens.map((allergen) => allergen.toLowerCase())),
    city: profile.city,
    budget: profile.budget ?? null,
    lat: profile.lat ?? null,
    lng: profile.lng ?? null,
  };
}

export function issueToken(userId: string) {
  return jwt.sign({}, secret, { subject: userId, expiresIn: ttl });
}

export async function createEvalToken(input: unknown) {
  const bodySchema = z.object({
    profile: profileSchema.optional(),
    diet: z.enum(["any", "veg", "egg", "eggetarian", "nonveg", "jain"]).optional(),
    allergens: z.array(z.string().trim().min(1)).optional(),
    city: z.string().trim().min(1).optional(),
    budget: z.number().int().positive().nullable().optional(),
    lat: z.number().min(-90).max(90).nullable().optional(),
    lng: z.number().min(-180).max(180).nullable().optional(),
  });
  const body = bodySchema.parse(input ?? {});
  const flatProfile = {
    diet: body.diet,
    allergens: body.allergens,
    city: body.city,
    budget: body.budget,
    lat: body.lat,
    lng: body.lng,
  };
  const merged = body.profile ?? profileSchema.parse(
    Object.fromEntries(Object.entries(flatProfile).filter(([, value]) => value !== undefined)),
  );
  const user = await prisma.user.create({
    data: profileData(profileSchema.parse(merged)),
  });
  return {
    token: issueToken(user.id),
    tokenType: "Bearer",
    expiresIn: process.env.TOKEN_TTL ?? "2h",
    user: {
      id: user.id,
      profile: serializeProfile(user),
    },
  };
}

export async function register(input: unknown) {
  const schema = z.object({
    email: z.string().email().transform((value) => value.toLowerCase()),
    password: z.string().min(8),
    profile: profileSchema.optional(),
  });
  const body = schema.parse(input);
  const passwordHash = await bcrypt.hash(body.password, 12);
  const user = await prisma.user.create({
    data: {
      ...profileData(profileSchema.parse(body.profile ?? {})),
      email: body.email,
      passwordHash,
    },
  });
  return { token: issueToken(user.id), tokenType: "Bearer", user: { id: user.id, profile: serializeProfile(user) } };
}

export async function login(input: unknown) {
  const schema = z.object({ email: z.string().email(), password: z.string().min(1) });
  const body = schema.parse(input);
  const user = await prisma.user.findUnique({ where: { email: body.email.toLowerCase() } });
  if (!user?.passwordHash || !(await bcrypt.compare(body.password, user.passwordHash))) {
    throw new AppError("Invalid email or password.", 401, "INVALID_CREDENTIALS");
  }
  return { token: issueToken(user.id), tokenType: "Bearer", user: { id: user.id, profile: serializeProfile(user) } };
}

export async function authenticateToken(token: string): Promise<AuthenticatedUser> {
  let claims: jwt.JwtPayload;
  try {
    const decoded = jwt.verify(token, secret);
    if (typeof decoded === "string" || typeof decoded.sub !== "string") {
      throw new Error("Missing subject");
    }
    claims = decoded;
  } catch {
    throw new AppError("A valid bearer token is required.", 401, "UNAUTHORIZED");
  }
  const user = await prisma.user.findUnique({ where: { id: claims.sub } });
  if (!user) throw new AppError("A valid bearer token is required.", 401, "UNAUTHORIZED");
  return { id: user.id, profile: serializeProfile(user) };
}

export async function authMiddleware(req: Request, res: Response, next: NextFunction) {
  try {
    const header = req.header("authorization") ?? "";
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) throw new AppError("A valid bearer token is required.", 401, "UNAUTHORIZED");
    res.locals.user = await authenticateToken(match[1]);
    next();
  } catch (error) {
    next(error);
  }
}

export function getAuthenticatedUser(res: Response): AuthenticatedUser {
  return res.locals.user as AuthenticatedUser;
}

export function toProfile(profile: ProfileInput): UserProfile {
  return {
    diet: profile.diet,
    allergens: profile.allergens.map((allergen) => allergen.toLowerCase()),
    city: profile.city,
    budget: profile.budget ?? null,
    lat: profile.lat ?? null,
    lng: profile.lng ?? null,
  };
}
