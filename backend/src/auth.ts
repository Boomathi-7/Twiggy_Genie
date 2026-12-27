import { NextFunction, Request, Response } from "express";
import jwt, { SignOptions } from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "./db";
import { AppError, serializeProfile } from "./guardrails";
import { AuthenticatedUser, UserProfile } from "./types";

const PLACEHOLDER_SECRETS = new Set([
  "development-only-replace-me",
  "replace-this-with-a-long-random-secret",
  "changeme",
  "secret",
]);
const rawSecret = process.env.JWT_SECRET ?? "";
const isProduction = process.env.NODE_ENV === "production";
if (isProduction && (!rawSecret || PLACEHOLDER_SECRETS.has(rawSecret) || rawSecret.length < 32)) {
  throw new Error("JWT_SECRET must be set to a strong random value (at least 32 characters) in production.");
}
const secret = rawSecret || "development-only-replace-me";
const tokenTtl = process.env.TOKEN_TTL ??
  (isProduction ? "2h" : "30d");
const ttl = tokenTtl as SignOptions["expiresIn"];

export const profileSchema = z.object({
  diet: z.enum(["any", "veg", "egg", "eggetarian", "nonveg", "jain"]).default("any"),
  allergens: z.array(z.string().trim().min(1)).default([]),
  city: z.string().trim().min(1).default("Bengaluru"),
  address: z.string().trim().optional().default(""),
  budget: z.number().int().positive().nullable().optional(),
  lat: z.number().min(-90).max(90).nullable().optional(),
  lng: z.number().min(-180).max(180).nullable().optional(),
}).refine((value) => (value.lat == null) === (value.lng == null), {
  message: "lat and lng must be supplied together.",
});

export type ProfileInput = z.infer<typeof profileSchema>;

function accountDisplayName(name: string | null | undefined, email: string | null | undefined) {
  const savedName = name?.trim();
  if (savedName) return savedName;
  return email?.split("@")[0]
    .split(/[._-]+/)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(" ") ?? "";
}

function profileData(profile: ProfileInput) {
  return {
    diet: profile.diet,
    allergens: JSON.stringify(profile.allergens.map((allergen) => allergen.toLowerCase())),
    city: profile.city,
    address: profile.address,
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
    address: z.string().trim().optional(),
    budget: z.number().int().positive().nullable().optional(),
    lat: z.number().min(-90).max(90).nullable().optional(),
    lng: z.number().min(-180).max(180).nullable().optional(),
  });
  const body = bodySchema.parse(input ?? {});
  const flatProfile = {
    diet: body.diet,
    allergens: body.allergens,
    city: body.city,
    address: body.address,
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
    expiresIn: tokenTtl,
    user: {
      id: user.id,
      profile: serializeProfile(user),
    },
  };
}

export async function register(input: unknown) {
  const schema = z.object({
    email: z.string().trim().email().transform((value) => value.toLowerCase()),
    name: z.string().trim().min(1).max(80).optional(),
    password: z.string().min(8).max(128),
    profile: profileSchema.optional(),
  });
  const body = schema.parse(input);
  const passwordHash = await bcrypt.hash(body.password, 12);
  const profile = profileSchema.parse(body.profile ?? {});
  let user;
  try {
    user = await prisma.user.create({
      data: {
        ...profileData({ ...profile, budget: profile.budget ?? 500 }),
        email: body.email,
        name: body.name ?? accountDisplayName(null, body.email),
        passwordHash,
      },
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new AppError("An account with that email already exists.", 409, "EMAIL_IN_USE");
    }
    throw error;
  }
  return { token: issueToken(user.id), tokenType: "Bearer", user: { id: user.id, email: user.email, name: user.name, profile: serializeProfile(user) } };
}

export async function login(input: unknown) {
  const schema = z.object({ email: z.string().email(), password: z.string().min(1) });
  const body = schema.parse(input);
  const user = await prisma.user.findUnique({ where: { email: body.email.toLowerCase() } });
  if (!user?.passwordHash || !(await bcrypt.compare(body.password, user.passwordHash))) {
    throw new AppError("Invalid email or password.", 401, "INVALID_CREDENTIALS");
  }
  return { token: issueToken(user.id), tokenType: "Bearer", user: { id: user.id, email: user.email, name: accountDisplayName(user.name, user.email), profile: serializeProfile(user) } };
}

export async function getUserProfile(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new AppError("User not found.", 404, "USER_NOT_FOUND");
  return { id: user.id, email: user.email, name: accountDisplayName(user.name, user.email), profile: serializeProfile(user) };
}

export async function updateUserProfile(userId: string, input: unknown) {
  const updateSchema = z.object({
    name: z.string().trim().min(1).max(80).optional(),
    diet: z.enum(["any", "veg", "egg", "eggetarian", "nonveg", "jain"]).optional(),
    allergens: z.array(z.string().trim().min(1)).optional(),
    city: z.string().trim().min(1).optional(),
    address: z.string().trim().optional(),
    budget: z.number().int().positive().nullable().optional(),
    lat: z.number().min(-90).max(90).nullable().optional(),
    lng: z.number().min(-180).max(180).nullable().optional(),
  });
  const update = updateSchema.parse(input ?? {});
  const current = await prisma.user.findUnique({ where: { id: userId } });
  if (!current) throw new AppError("User not found.", 404, "USER_NOT_FOUND");
  const existingProfile = serializeProfile(current);
  const merged = profileSchema.parse({
    diet: update.diet ?? existingProfile.diet,
    allergens: update.allergens ?? existingProfile.allergens,
    city: update.city ?? existingProfile.city,
    address: update.address ?? existingProfile.address,
    budget: Object.prototype.hasOwnProperty.call(update, "budget")
      ? update.budget ?? null
      : existingProfile.budget,
    lat: Object.prototype.hasOwnProperty.call(update, "lat")
      ? update.lat ?? null
      : existingProfile.lat,
    lng: Object.prototype.hasOwnProperty.call(update, "lng")
      ? update.lng ?? null
      : existingProfile.lng,
  });
  const user = await prisma.user.update({
    where: { id: userId },
    data: {
      ...profileData(merged),
      ...(update.name ? { name: update.name } : {}),
    },
  });
  return { id: user.id, email: user.email, name: accountDisplayName(user.name, user.email), profile: serializeProfile(user) };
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

function sessionCookieToken(req: Request) {
  const cookiePrefix = "twiggy_session=";
  const cookie = req.header("cookie")
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(cookiePrefix));
  if (!cookie) return undefined;
  try {
    return decodeURIComponent(cookie.slice(cookiePrefix.length));
  } catch {
    return undefined;
  }
}

export async function authMiddleware(req: Request, res: Response, next: NextFunction) {
  try {
    const header = req.header("authorization");
    if (header !== undefined) {
      const match = /^Bearer\s+(.+)$/i.exec(header);
      if (!match) throw new AppError("A valid bearer token is required.", 401, "UNAUTHORIZED");
      res.locals.user = await authenticateToken(match[1]);
      next();
      return;
    }
    const cookieToken = sessionCookieToken(req);
    if (!cookieToken) throw new AppError("A valid session is required.", 401, "UNAUTHORIZED");
    res.locals.user = await authenticateToken(cookieToken);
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
    address: profile.address,
    budget: profile.budget ?? null,
    lat: profile.lat ?? null,
    lng: profile.lng ?? null,
  };
}
