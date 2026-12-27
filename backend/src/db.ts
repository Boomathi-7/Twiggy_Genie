import { Prisma, PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as { __twiggyPrisma?: PrismaClient };

export const prisma = globalForPrisma.__twiggyPrisma ?? new PrismaClient({
  log: process.env.NODE_ENV === "production" ? ["error", "warn"] : ["error"],
});

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.__twiggyPrisma = prisma;
}

export const isPostgres = /^postgres(ql)?:\/\//i.test(process.env.DATABASE_URL ?? "");

export function ciContains(value: string) {
  return isPostgres
    ? { contains: value, mode: "insensitive" as const }
    : { contains: value };
}

export function ciEquals(value: string) {
  return isPostgres
    ? { equals: value, mode: "insensitive" as const }
    : { equals: value };
}

export async function withSerializableRetry<T>(
  operation: () => Promise<T>,
  maxAttempts = 3,
): Promise<T> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const isSerializationConflict =
        error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034";
      if (!isSerializationConflict || attempt === maxAttempts) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 25 * attempt + Math.floor(Math.random() * 25)));
    }
  }
  throw new Error("Serializable transaction retry loop exited unexpectedly.");
}
