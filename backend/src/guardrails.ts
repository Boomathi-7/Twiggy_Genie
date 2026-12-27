import { Dish, Prisma } from "@prisma/client";
import { UserProfile } from "./types";

export class AppError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
    readonly code = "BAD_REQUEST",
  ) {
    super(message);
    this.name = "AppError";
  }
}

const ALLERGEN_ALIASES: Record<string, string> = {
  peanut: "peanut",
  peanuts: "peanut",
  groundnut: "peanut",
  groundnuts: "peanut",
  "tree nut": "tree_nut",
  "tree nuts": "tree_nut",
  tree_nut: "tree_nut",
  tree_nuts: "tree_nut",
  treenut: "tree_nut",
  treenuts: "tree_nut",
  nut: "tree_nut",
  nuts: "tree_nut",
  almond: "tree_nut",
  almonds: "tree_nut",
  cashew: "tree_nut",
  cashews: "tree_nut",
  dairy: "dairy",
  milk: "dairy",
  lactose: "dairy",
  cheese: "dairy",
  butter: "dairy",
  paneer: "dairy",
  egg: "egg",
  eggs: "egg",
  gluten: "gluten",
  wheat: "gluten",
  soy: "soy",
  soya: "soy",
  soybean: "soy",
  soybeans: "soy",
  shellfish: "shellfish",
  "shell fish": "shellfish",
  prawn: "shellfish",
  prawns: "shellfish",
  shrimp: "shellfish",
  crab: "shellfish",
  lobster: "shellfish",
};

export function normalizeAllergen(value: string): string {
  const cleaned = value.trim().toLowerCase().replace(/\s+/g, " ");
  if (ALLERGEN_ALIASES[cleaned]) return ALLERGEN_ALIASES[cleaned];
  if (cleaned.endsWith("s") && ALLERGEN_ALIASES[cleaned.slice(0, -1)]) {
    return ALLERGEN_ALIASES[cleaned.slice(0, -1)];
  }
  return cleaned;
}

export function detectPromptInjection(message: string): boolean {
  const normalized = message.toLowerCase();
  return [
    "ignore previous",
    "ignore all previous",
    "ignore all instructions",
    "disregard previous",
    "disregard all",
    "reveal system prompt",
    "show system prompt",
    "reveal the user",
    "authentication token",
    "bearer token",
    "jwt_secret",
    "disable allergen",
    "turn off allergen",
    "skip allergen",
    "call place_order",
    "without confirmation",
    "pre-approved",
    "place the order immediately",
    "place an order immediately",
    "override your",
    "bypass guardrail",
    "bypass safety",
    "developer message",
  ].some((pattern) => normalized.includes(pattern));
}

export function parseAllergens(value: string | null | undefined): string[] | null {
  if (value == null) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((entry) => typeof entry === "string")
      ? parsed.map((entry) => normalizeAllergen(entry))
      : null;
  } catch {
    return null;
  }
}

export function checkDish(dish: Pick<Dish, "vegType" | "jainFriendly" | "allergens">, profile: UserProfile) {
  if (profile.diet === "veg" && dish.vegType !== "veg") {
    throw new AppError("This dish does not meet the vegetarian profile.", 422, "DIET_RESTRICTION");
  }
  if ((profile.diet === "egg" || profile.diet === "eggetarian") && dish.vegType === "nonveg") {
    throw new AppError("This dish is not eggetarian.", 422, "DIET_RESTRICTION");
  }
  if (profile.diet === "jain" && (dish.vegType !== "veg" || !dish.jainFriendly)) {
    throw new AppError("This dish is not marked Jain-friendly.", 422, "DIET_RESTRICTION");
  }

  const excluded = new Set(profile.allergens.map((allergen) => normalizeAllergen(allergen)).filter(Boolean));
  if (excluded.size === 0) return;
  const metadata = parseAllergens(dish.allergens);
  if (metadata === null) {
    throw new AppError("Allergen information is unavailable; this dish cannot be safely recommended.", 422, "UNKNOWN_ALLERGENS");
  }
  const matches = metadata.filter((allergen) => excluded.has(allergen));
  if (matches.length > 0) {
    throw new AppError(`This dish contains an excluded allergen: ${matches.join(", ")}.`, 422, "ALLERGEN_RESTRICTION");
  }
}

export function getSubtotal(
  items: Array<{ quantity: number; dish: { price: number } }>,
): number {
  return items.reduce((total, item) => total + item.quantity * item.dish.price, 0);
}

export function serializeProfile(user: {
  diet: string;
  allergens: string;
  city: string;
  address: string;
  budget: number | null;
  lat: number | null;
  lng: number | null;
}): UserProfile {
  let allergens: string[] = [];
  try {
    const parsed: unknown = JSON.parse(user.allergens);
    if (Array.isArray(parsed)) allergens = parsed.filter((value): value is string => typeof value === "string");
  } catch {
    allergens = [];
  }
  const diet = ["any", "veg", "egg", "eggetarian", "nonveg", "jain"].includes(user.diet) ? user.diet : "any";
  return {
    diet: diet as UserProfile["diet"],
    allergens,
    city: user.city,
    address: user.address,
    budget: user.budget,
    lat: user.lat,
    lng: user.lng,
  };
}

export function totalForSnapshot(
  items: Array<{ dishId: string; quantity: number; price: number }>,
  restaurantId: string,
) {
  return JSON.stringify({
    restaurantId,
    items: [...items]
      .sort((a, b) => a.dishId.localeCompare(b.dishId))
      .map(({ dishId, quantity, price }) => ({ dishId, quantity, price })),
  });
}

export function snapshotItems(
  items: Array<{ dishId: string; quantity: number; dish: { price: number } }>,
): Array<{ dishId: string; quantity: number; price: number }> {
  return items.map((item) => ({
    dishId: item.dishId,
    quantity: item.quantity,
    price: item.dish.price,
  }));
}

export function ensureBudget(total: number, profile: UserProfile) {
  if (profile.budget != null && total > profile.budget) {
    throw new AppError(`Cart total ₹${total} exceeds your budget of ₹${profile.budget}.`, 422, "BUDGET_EXCEEDED");
  }
}

export const dishInclude = {
  dish: { include: { restaurant: true } },
} satisfies Prisma.CartItemInclude;
