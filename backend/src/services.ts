import { randomUUID } from "node:crypto";
import {
  Cart,
  CartItem,
  DeliveryReminderStatus,
  NotificationType,
  OrderStatus,
  PaymentStatus,
  Prisma,
  Restaurant,
} from "@prisma/client";
import { ciContains, ciEquals, prisma, withSerializableRetry } from "./db";
import {
  AppError,
  checkDish,
  dishInclude,
  ensureBudget,
  getSubtotal,
  serializeProfile,
  snapshotItems,
  totalForSnapshot,
} from "./guardrails";
import { deliveryCoordinates, travelMinutes } from "./geo";
import { publishOrderUpdate } from "./orderEvents";
import { AuthenticatedUser, UserProfile } from "./types";

const CART_INCLUDE = {
  items: { include: dishInclude, orderBy: { createdAt: "asc" as const } },
};
const ORDER_INCLUDE = {
  restaurant: true,
  items: { orderBy: { id: "asc" as const } },
  payment: true,
  statusHistory: { orderBy: { createdAt: "asc" as const } },
  reminder: true,
  cart: {
    select: {
      groupCart: {
        select: {
          ownerUserId: true,
          owner: { select: { name: true, email: true } },
          members: { select: { userId: true } },
        },
      },
    },
  },
};

function safeOwnerName(owner: { name: string | null; email: string | null } | undefined): string {
  const saved = owner?.name?.trim();
  if (saved) return saved;
  return owner?.email?.split("@")[0]
    .split(/[._-]+/)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(" ") || "Group host";
}

function presentOrder(order: OrderWithDetails, viewerUserId: string) {
  const { cart, ...rest } = order;
  const groupCart = cart?.groupCart ?? null;
  const isOwner = order.userId === viewerUserId;
  const accessRole = isOwner ? "OWNER" : "MEMBER";
  return {
    ...rest,
    ...(isOwner ? {} : { deliveryAddress: "", deliveryLat: null, deliveryLng: null }),
    isGroupOrder: Boolean(groupCart),
    accessRole,
    groupOwnerName: groupCart ? safeOwnerName(groupCart.owner) : null,
    groupMemberCount: groupCart ? groupCart.members.length : 0,
  };
}

function orderAccessWhere(userId: string): Prisma.OrderWhereInput {
  return {
    OR: [
      { userId },
      { cart: { groupCart: { members: { some: { userId } } } } },
    ],
  };
}
const GROUP_CART_INCLUDE = {
  cart: { include: CART_INCLUDE },
  owner: true,
  members: { include: { user: true } },
};

type CartWithItems = Prisma.CartGetPayload<{ include: typeof CART_INCLUDE }>;
type ItemWithDish = CartWithItems["items"][number];
type OrderWithDetails = Prisma.OrderGetPayload<{ include: typeof ORDER_INCLUDE }>;
type GroupCartWithDetails = Prisma.GroupCartGetPayload<{ include: typeof GROUP_CART_INCLUDE }>;

export async function searchRestaurants(
  user: AuthenticatedUser,
  options: {
    city?: string;
    cuisine?: string;
    query?: string;
    openOnly?: boolean;
    vegetarian?: boolean;
    minRating?: number;
    maxPriceBand?: number;
    maxEtaMinutes?: number;
    limit?: number;
  } = {},
) {
  const where: Prisma.RestaurantWhereInput = {};
  const city = options.city ?? user.profile.city;
  if (city) where.city = ciEquals(city);
  if (options.cuisine) where.cuisine = ciContains(options.cuisine);
  if (options.query) {
    where.OR = [
      { name: ciContains(options.query) },
      { cuisine: ciContains(options.query) },
    ];
  }
  if (options.openOnly) where.isOpen = true;
  if (options.minRating != null) where.rating = { gte: options.minRating };
  if (options.maxPriceBand != null) where.priceBand = { lte: options.maxPriceBand };
  if (options.vegetarian) {
    where.dishes = { some: { vegType: "veg" } };
  }
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
  const restaurants = await prisma.restaurant.findMany({
    where,
    include: {
      dishes: {
        select: { prepMinutes: true, price: true, vegType: true },
      },
    },
    orderBy: [{ rating: "desc" }, { id: "asc" }],
    take: options.maxEtaMinutes != null ? 120 : limit,
  });
  const location = deliveryCoordinates(user.profile.city, user.profile.lat, user.profile.lng);
  const enriched = restaurants.map(({ dishes, ...restaurant }) => {
    const travel = travelMinutes(restaurant, location);
    const avgPrep = dishes.length
      ? Math.round(dishes.reduce((sum, d) => sum + d.prepMinutes, 0) / dishes.length)
      : 15;
    const minPrice = dishes.length ? Math.min(...dishes.map((d) => d.price)) : null;
    const maxPrice = dishes.length ? Math.max(...dishes.map((d) => d.price)) : null;
    const hasVeg = dishes.some((d) => d.vegType === "veg");
    return {
      ...restaurant,
      etaMinutes: avgPrep + travel,
      travelMinutes: travel,
      minPrice,
      maxPrice,
      hasVeg,
    };
  });
  const filtered = options.maxEtaMinutes != null
    ? enriched.filter((restaurant) => restaurant.etaMinutes <= options.maxEtaMinutes!)
    : enriched;
  return filtered.slice(0, limit);
}

export async function getRestaurant(id: string) {
  const restaurant = await prisma.restaurant.findUnique({ where: { id } });
  if (!restaurant) throw new AppError("Restaurant not found.", 404, "NOT_FOUND");
  return restaurant;
}

export async function getMenu(
  restaurantId: string,
  user: AuthenticatedUser,
  query?: string,
) {
  const restaurant = await getRestaurant(restaurantId);
  const dishes = await prisma.dish.findMany({
    where: {
      restaurantId,
      ...(query ? { name: ciContains(query) } : {}),
    },
    orderBy: [{ name: "asc" }, { id: "asc" }],
  });
  return dishes
    .filter((dish) => {
      try {
        checkDish(dish, user.profile);
        return true;
      } catch {
        return false;
      }
    })
    .map((dish) => ({ ...dish, restaurantIsOpen: restaurant.isOpen }));
}

function searchWords(value: string): string[] {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/)
    .filter(Boolean)
    .map((word) => word.length > 4 && word.endsWith("s") ? word.slice(0, -1) : word);
}

function isOneEditAway(left: string, right: string): boolean {
  if (Math.abs(left.length - right.length) > 1) return false;
  let leftIndex = 0;
  let rightIndex = 0;
  let edits = 0;
  while (leftIndex < left.length && rightIndex < right.length) {
    if (left[leftIndex] === right[rightIndex]) {
      leftIndex++;
      rightIndex++;
      continue;
    }
    if (++edits > 1) return false;
    if (left.length > right.length) leftIndex++;
    else if (right.length > left.length) rightIndex++;
    else {
      leftIndex++;
      rightIndex++;
    }
  }
  return edits + Number(leftIndex < left.length || rightIndex < right.length) <= 1;
}

function matchesDishName(name: string, query: string): boolean {
  const queryWords = searchWords(query);
  const nameWords = searchWords(name);
  return queryWords.length > 0 && queryWords.every((queryWord) =>
    nameWords.some((nameWord) =>
      nameWord === queryWord || (queryWord.length >= 4 && isOneEditAway(queryWord, nameWord)),
    ),
  );
}

function matchesDessertName(name: string): boolean {
  return /\b(sweet|dessert|cake|brownie|custard|rasmalai|gulab jamun|ice cream)\b/i.test(name);
}

export async function searchDishes(
  user: AuthenticatedUser,
  options: {
    query?: string;
    restaurantId?: string;
    city?: string;
    cuisine?: string;
    vegetarian?: boolean;
    jainFriendly?: boolean;
    minPrice?: number;
    maxPrice?: number;
    minRating?: number;
    maxEtaMinutes?: number;
    limit?: number;
  } = {},
) {
  const restaurantsWhere: Prisma.RestaurantWhereInput = {};
  const city = options.city ?? user.profile.city;
  if (city) restaurantsWhere.city = ciEquals(city);
  if (options.cuisine) restaurantsWhere.cuisine = ciContains(options.cuisine);
  const query = options.query;
  const where: Prisma.DishWhereInput = {
    ...(options.restaurantId ? { restaurantId: options.restaurantId } : {}),
    ...(options.vegetarian ? { vegType: "veg" } : {}),
    ...(options.jainFriendly ? { jainFriendly: true, vegType: "veg" } : {}),
    ...(options.minPrice != null || options.maxPrice != null ? {
      price: {
        ...(options.minPrice != null ? { gte: options.minPrice } : {}),
        ...(options.maxPrice != null ? { lte: options.maxPrice } : {}),
      },
    } : {}),
    ...(options.minRating != null ? { rating: { gte: options.minRating } } : {}),
    restaurant: restaurantsWhere,
  };
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
  const dessertSearch = query != null && /^(desserts?|sweets?)$/i.test(query.trim());
  const dishes = await prisma.dish.findMany({
    where: {
      ...where,
      ...(query ? { name: ciContains(query) } : {}),
    },
    include: { restaurant: true },
    orderBy: [{ rating: "desc" }, { id: "asc" }],
    take: limit,
  });
  let results: typeof dishes;
  if (dessertSearch || (query && dishes.length === 0 && searchWords(query).some((word) => word.length >= 4))) {
    const candidates = await prisma.dish.findMany({
      where,
      include: { restaurant: true },
      orderBy: [{ rating: "desc" }, { id: "asc" }],
    });
    results = candidates
      .filter((dish) => dessertSearch ? matchesDessertName(dish.name) : matchesDishName(dish.name, query ?? ""))
      .filter((dish) => {
        try {
          checkDish(dish, user.profile);
          return true;
        } catch {
          return false;
        }
      })
      .slice(0, limit);
  } else {
    results = dishes.filter((dish) => {
      try {
        checkDish(dish, user.profile);
        return true;
      } catch {
        return false;
      }
    });
  }
  if (options.maxEtaMinutes == null) return results.slice(0, limit);
  const location = deliveryCoordinates(user.profile.city, user.profile.lat, user.profile.lng);
  return results
    .filter((dish) => dish.prepMinutes + travelMinutes(dish.restaurant, location) <= options.maxEtaMinutes!)
    .slice(0, limit);
}

export async function getOrCreateCart(userId: string): Promise<CartWithItems> {
  const existing = await prisma.cart.findFirst({
    where: { userId, status: "ACTIVE" },
    include: CART_INCLUDE,
    orderBy: { createdAt: "desc" },
  });
  if (existing) return existing;
  return prisma.cart.create({ data: { userId }, include: CART_INCLUDE });
}

export async function createCart(userId: string): Promise<CartWithItems> {
  return prisma.cart.create({ data: { userId }, include: CART_INCLUDE });
}

export function formatCart(cart: CartWithItems) {
  const subtotal = getSubtotal(cart.items);
  const restaurant = cart.items[0]?.dish.restaurant ?? null;
  return {
    id: cart.id,
    status: cart.status,
    restaurant,
    items: cart.items.map((item) => ({
      id: item.id,
      dishId: item.dishId,
      name: item.dish.name,
      quantity: item.quantity,
      unitPrice: item.dish.price,
      lineTotal: item.quantity * item.dish.price,
      allergens: parseDishAllergens(item),
      restaurantId: item.dish.restaurantId,
    })),
    subtotal,
  };
}

function parseDishAllergens(item: ItemWithDish): string[] | null {
  try {
    if (item.dish.allergens == null) return null;
    const parsed: unknown = JSON.parse(item.dish.allergens);
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : null;
  } catch {
    return null;
  }
}

async function loadCart(cartId: string, userId: string): Promise<CartWithItems> {
  const cart = await prisma.cart.findFirst({
    where: { id: cartId, userId, status: "ACTIVE" },
    include: CART_INCLUDE,
  });
  if (!cart) throw new AppError("Active cart not found.", 404, "CART_NOT_FOUND");
  return cart;
}

async function getActiveCartFor(userId: string, cartId?: string) {
  return cartId ? loadCart(cartId, userId) : getOrCreateCart(userId);
}

async function cartGuardrailProfiles(
  user: AuthenticatedUser,
  cartId: string,
  client: Prisma.TransactionClient | typeof prisma = prisma,
) {
  const group = await client.groupCart.findUnique({
    where: { cartId },
    include: GROUP_CART_INCLUDE,
  });
  if (!group) return [user.profile];
  if (!group.active || group.expiresAt <= new Date()) {
    if (group.active) await client.groupCart.update({ where: { id: group.id }, data: { active: false } });
    return [user.profile];
  }
  if (group.ownerUserId !== user.id && !group.members.some((member) => member.userId === user.id)) {
    throw new AppError("Join this group order before editing it.", 403, "GROUP_CART_MEMBERSHIP_REQUIRED");
  }
  return [
    serializeProfile(group.owner),
    ...group.members
      .filter((member) => member.userId !== user.id)
      .map((member) => serializeProfile(member.user)),
    user.profile,
  ];
}

function validateRestaurant(cart: Cart, items: ItemWithDish[], restaurant: Restaurant) {
  if (!restaurant.isOpen) {
    throw new AppError("This restaurant is currently closed and cannot accept orders.", 422, "RESTAURANT_CLOSED");
  }
  if (items.some((item) => item.dish.restaurantId !== restaurant.id)) {
    throw new AppError("A cart can contain dishes from only one restaurant.", 422, "MULTIPLE_RESTAURANTS");
  }
  if (cart.status !== "ACTIVE") throw new AppError("This cart is not active.", 409, "CART_NOT_ACTIVE");
}

async function validateCart(
  cart: CartWithItems,
  user: AuthenticatedUser,
  client: Prisma.TransactionClient | typeof prisma = prisma,
) {
  if (cart.items.length === 0) throw new AppError("Your cart is empty.", 422, "EMPTY_CART");
  const restaurant = cart.items[0].dish.restaurant;
  validateRestaurant(cart, cart.items, restaurant);
  const subtotal = getSubtotal(cart.items);
  const profiles = await cartGuardrailProfiles(user, cart.id, client);
  for (const profile of profiles) {
    for (const item of cart.items) checkDish(item.dish, profile);
    ensureBudget(subtotal, profile);
  }
  return { restaurant, subtotal };
}

export async function addToCart(
  user: AuthenticatedUser,
  dishId: string,
  quantity = 1,
  cartId?: string,
) {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
    throw new AppError("Quantity must be an integer from 1 to 99.", 422, "INVALID_QUANTITY");
  }
  const activeCart = await getActiveCartFor(user.id, cartId);
  return withSerializableRetry(() => prisma.$transaction(async (tx) => {
    const cart = await tx.cart.findFirst({
      where: { id: activeCart.id, userId: user.id, status: "ACTIVE" },
      include: CART_INCLUDE,
    });
    if (!cart) throw new AppError("Active cart not found.", 404, "CART_NOT_FOUND");
    const profiles = await cartGuardrailProfiles(user, cart.id, tx);
    const dish = await tx.dish.findUnique({
      where: { id: dishId },
      include: { restaurant: true },
    });
    if (!dish) throw new AppError("Dish not found.", 404, "NOT_FOUND");
    for (const profile of profiles) checkDish(dish, profile);
    if (!dish.restaurant.isOpen) {
      throw new AppError("This restaurant is currently closed and cannot accept orders.", 422, "RESTAURANT_CLOSED");
    }
    if (cart.items.some((item) => item.dish.restaurantId !== dish.restaurantId)) {
      throw new AppError("A cart can contain dishes from only one restaurant.", 422, "MULTIPLE_RESTAURANTS");
    }

    const prior = cart.items.find((item) => item.dishId === dishId);
    const nextQuantity = (prior?.quantity ?? 0) + quantity;
    if (nextQuantity > 99) {
      throw new AppError("Total quantity for a dish cannot exceed 99.", 422, "INVALID_QUANTITY");
    }
    const total = getSubtotal([
      ...cart.items.filter((item) => item.dishId !== dishId),
      { quantity: nextQuantity, dish },
    ]);
    for (const profile of profiles) ensureBudget(total, profile);

    await tx.cartItem.upsert({
      where: { cartId_dishId: { cartId: cart.id, dishId } },
      create: { cartId: cart.id, dishId, quantity },
      update: { quantity: nextQuantity },
    });
    const updated = await tx.cart.findFirst({
      where: { id: cart.id, userId: user.id, status: "ACTIVE" },
      include: CART_INCLUDE,
    });
    if (!updated) throw new AppError("Active cart not found.", 404, "CART_NOT_FOUND");
    return updated;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}

export async function updateCartItem(
  user: AuthenticatedUser,
  dishId: string,
  quantity: number,
  cartId?: string,
) {
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > 99) {
    throw new AppError("Quantity must be an integer from 0 to 99.", 422, "INVALID_QUANTITY");
  }
  if (quantity === 0) {
    return removeCartItem(user.id, dishId, cartId);
  }
  const activeCart = await getActiveCartFor(user.id, cartId);
  return withSerializableRetry(() => prisma.$transaction(async (tx) => {
    const cart = await tx.cart.findFirst({
      where: { id: activeCart.id, userId: user.id, status: "ACTIVE" },
      include: CART_INCLUDE,
    });
    if (!cart) throw new AppError("Active cart not found.", 404, "CART_NOT_FOUND");
    const item = cart.items.find((candidate) => candidate.dishId === dishId);
    if (!item) throw new AppError("Dish is not in this cart.", 404, "NOT_FOUND");
    const profiles = await cartGuardrailProfiles(user, cart.id, tx);
    for (const profile of profiles) checkDish(item.dish, profile);
    if (!item.dish.restaurant.isOpen) {
      throw new AppError("This restaurant is currently closed and cannot accept orders.", 422, "RESTAURANT_CLOSED");
    }
    const total = getSubtotal([
      ...cart.items.filter((candidate) => candidate.dishId !== dishId),
      { quantity, dish: item.dish },
    ]);
    for (const profile of profiles) ensureBudget(total, profile);
    await tx.cartItem.update({ where: { id: item.id }, data: { quantity } });
    const updated = await tx.cart.findFirst({
      where: { id: cart.id, userId: user.id, status: "ACTIVE" },
      include: CART_INCLUDE,
    });
    if (!updated) throw new AppError("Active cart not found.", 404, "CART_NOT_FOUND");
    return updated;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}

export async function clearCart(userId: string, cartId?: string) {
  const cart = await getActiveCartFor(userId, cartId);
  await prisma.cartItem.deleteMany({ where: { cartId: cart.id } });
  return getCartById(userId, cart.id);
}

export async function removeCartItem(userId: string, dishId: string, cartId?: string) {
  const cart = await getActiveCartFor(userId, cartId);
  const item = cart.items.find((candidate) => candidate.dishId === dishId);
  if (!item) throw new AppError("Dish is not in this cart.", 404, "NOT_FOUND");
  await prisma.cartItem.delete({ where: { id: item.id } });
  return getCartById(userId, cart.id);
}

export async function getCart(userId: string, cartId?: string) {
  return getActiveCartFor(userId, cartId);
}

export async function getCartById(userId: string, cartId: string) {
  return loadCart(cartId, userId);
}

function groupProfiles(group: GroupCartWithDetails) {
  return [serializeProfile(group.owner), ...group.members.map((member) => serializeProfile(member.user))];
}

async function loadGroupCartForUser(shareToken: string, userId: string) {
  const group = await prisma.groupCart.findUnique({
    where: { shareToken },
    include: GROUP_CART_INCLUDE,
  });
  if (!group || !group.active || group.expiresAt <= new Date()) {
    if (group?.active) await prisma.groupCart.update({ where: { id: group.id }, data: { active: false } });
    throw new AppError("This group order link is invalid or expired.", 404, "GROUP_CART_NOT_FOUND");
  }
  if (group.ownerUserId !== userId && !group.members.some((member) => member.userId === userId)) {
    throw new AppError("Join this group order before viewing or editing it.", 403, "GROUP_CART_MEMBERSHIP_REQUIRED");
  }
  return group;
}

function validateGroupCartProfiles(cart: CartWithItems, profiles: UserProfile[]) {
  const subtotal = getSubtotal(cart.items);
  for (const profile of profiles) {
    for (const item of cart.items) checkDish(item.dish, profile);
    ensureBudget(subtotal, profile);
  }
}

export async function listGroupCarts(userId: string) {
  const now = new Date();
  const groups = await prisma.groupCart.findMany({
    where: {
      active: true,
      expiresAt: { gt: now },
      OR: [
        { ownerUserId: userId },
        { members: { some: { userId } } },
      ],
    },
    include: GROUP_CART_INCLUDE,
    orderBy: { createdAt: "desc" },
  });
  return groups.map((group) => ({
    shareToken: group.shareToken,
    expiresAt: group.expiresAt,
    role: group.ownerUserId === userId ? "OWNER" as const : "MEMBER" as const,
    ownerName: safeOwnerName(group.owner),
    memberCount: group.members.length,
    cart: formatCart(group.cart),
  }));
}

export async function createGroupCart(user: AuthenticatedUser, cartId?: string) {
  const cart = await getActiveCartFor(user.id, cartId);
  if (cart.items.length) await validateCart(cart, user);
  const existing = await prisma.groupCart.findUnique({
    where: { cartId: cart.id },
    include: GROUP_CART_INCLUDE,
  });
  if (existing?.active && existing.expiresAt > new Date()) {
    return {
      shareToken: existing.shareToken,
      expiresAt: existing.expiresAt,
      role: "OWNER" as const,
      ownerName: safeOwnerName(existing.owner),
      memberCount: existing.members.length,
      cart: formatCart(existing.cart),
    };
  }
  const shareToken = randomUUID();
  const expiresAt = new Date(Date.now() + 24 * 60 * 60_000);
  const group = await prisma.$transaction(async (tx) => {
    if (existing) {
      await tx.groupCartMember.deleteMany({ where: { groupCartId: existing.id } });
      return tx.groupCart.update({
        where: { id: existing.id },
        data: { shareToken, active: true, expiresAt, ownerUserId: user.id },
        include: GROUP_CART_INCLUDE,
      });
    }
    return tx.groupCart.create({
      data: { cartId: cart.id, ownerUserId: user.id, shareToken, expiresAt },
      include: GROUP_CART_INCLUDE,
    });
  });
  return {
    shareToken: group.shareToken,
    expiresAt: group.expiresAt,
    role: "OWNER" as const,
    ownerName: safeOwnerName(group.owner),
    memberCount: group.members.length,
    cart: formatCart(group.cart),
  };
}

export async function joinGroupCart(user: AuthenticatedUser, shareToken: string) {
  const group = await prisma.groupCart.findUnique({
    where: { shareToken },
    include: GROUP_CART_INCLUDE,
  });
  if (!group || !group.active || group.expiresAt <= new Date()) {
    if (group?.active) await prisma.groupCart.update({ where: { id: group.id }, data: { active: false } });
    throw new AppError("This group order link is invalid or expired.", 404, "GROUP_CART_NOT_FOUND");
  }
  const profiles = [...groupProfiles(group), user.profile];
  validateGroupCartProfiles(group.cart, profiles);
  if (group.ownerUserId !== user.id) {
    await prisma.groupCartMember.upsert({
      where: { groupCartId_userId: { groupCartId: group.id, userId: user.id } },
      create: { groupCartId: group.id, userId: user.id },
      update: {},
    });
  }
  const refreshed = await prisma.groupCart.findUnique({
    where: { id: group.id },
    include: GROUP_CART_INCLUDE,
  });
  const active = refreshed ?? group;
  return {
    shareToken,
    expiresAt: active.expiresAt,
    role: active.ownerUserId === user.id ? "OWNER" as const : "MEMBER" as const,
    ownerName: safeOwnerName(active.owner),
    memberCount: active.members.length,
    cart: formatCart(active.cart),
  };
}

export async function viewGroupCart(userId: string, shareToken: string) {
  const group = await loadGroupCartForUser(shareToken, userId);
  return {
    shareToken,
    expiresAt: group.expiresAt,
    role: group.ownerUserId === userId ? "OWNER" as const : "MEMBER" as const,
    ownerName: safeOwnerName(group.owner),
    memberCount: group.members.length,
    cart: formatCart(group.cart),
  };
}

export async function addGroupCartItem(
  user: AuthenticatedUser,
  shareToken: string,
  dishId: string,
  quantity = 1,
) {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
    throw new AppError("Quantity must be an integer from 1 to 99.", 422, "INVALID_QUANTITY");
  }
  const group = await loadGroupCartForUser(shareToken, user.id);
  const dish = await prisma.dish.findUnique({ where: { id: dishId }, include: { restaurant: true } });
  if (!dish) throw new AppError("Dish not found.", 404, "NOT_FOUND");
  if (!dish.restaurant.isOpen) {
    throw new AppError("This restaurant is currently closed and cannot accept orders.", 422, "RESTAURANT_CLOSED");
  }
  if (group.cart.items.some((item) => item.dish.restaurantId !== dish.restaurantId)) {
    throw new AppError("A cart can contain dishes from only one restaurant.", 422, "MULTIPLE_RESTAURANTS");
  }
  const profiles = [
    serializeProfile(group.owner),
    ...group.members.filter((member) => member.userId !== user.id).map((member) => serializeProfile(member.user)),
    user.profile,
  ];
  for (const profile of profiles) checkDish(dish, profile);
  const prior = group.cart.items.find((item) => item.dishId === dishId);
  const nextQuantity = (prior?.quantity ?? 0) + quantity;
  if (nextQuantity > 99) throw new AppError("Total quantity for a dish cannot exceed 99.", 422, "INVALID_QUANTITY");
  const subtotal = getSubtotal([
    ...group.cart.items.filter((item) => item.dishId !== dishId),
    { quantity: nextQuantity, dish },
  ]);
  for (const profile of profiles) ensureBudget(subtotal, profile);
  await prisma.cartItem.upsert({
    where: { cartId_dishId: { cartId: group.cartId, dishId } },
    create: { cartId: group.cartId, dishId, quantity },
    update: { quantity: nextQuantity },
  });
  const updatedCart = await prisma.cart.findUnique({
    where: { id: group.cartId },
    include: CART_INCLUDE,
  });
  if (!updatedCart) throw new AppError("Group cart no longer exists.", 404, "GROUP_CART_NOT_FOUND");
  return formatCart(updatedCart);
}

export async function previewOrder(user: AuthenticatedUser, cartId?: string) {
  const cart = await getActiveCartFor(user.id, cartId);
  const { restaurant, subtotal } = await validateCart(cart, user);
  const location = deliveryCoordinates(user.profile.city, user.profile.lat, user.profile.lng);
  const etaMinutes = Math.max(
    1,
    Math.max(...cart.items.map((item) => item.dish.prepMinutes)) +
      travelMinutes(restaurant, location),
  );
  const confirmationId = randomUUID();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  const snapshot = totalForSnapshot(snapshotItems(cart.items), restaurant.id);
  await prisma.confirmation.create({
    data: {
      id: confirmationId,
      userId: user.id,
      cartId: cart.id,
      snapshot,
      expiresAt,
    },
  });
  return {
    confirmationId,
    expiresAt: expiresAt.toISOString(),
    requiresConfirmation: true,
    restaurant: { id: restaurant.id, name: restaurant.name },
    items: cart.items.map((item) => ({
      dishId: item.dishId,
      name: item.dish.name,
      quantity: item.quantity,
      unitPrice: item.dish.price,
      lineTotal: item.quantity * item.dish.price,
    })),
    subtotal,
    total: subtotal,
    currency: "INR",
    etaMinutes,
    confirmationThreshold: subtotal > 2000,
    message:
      subtotal > 2000
        ? "This order exceeds ₹2000. Explicit confirmation is required before placing it."
        : "Review the order and confirm before placing it.",
  };
}

type ConfirmationWithCart = Prisma.ConfirmationGetPayload<{
  include: { cart: { include: typeof CART_INCLUDE } };
}>;

async function assertValidConfirmation(
  confirmation: ConfirmationWithCart,
  user: AuthenticatedUser,
  now: Date,
  client: Prisma.TransactionClient | typeof prisma = prisma,
) {
  if (confirmation.userId !== user.id) {
    throw new AppError("Confirmation not found.", 404, "CONFIRMATION_NOT_FOUND");
  }
  if (confirmation.consumedAt) {
    throw new AppError("This confirmation has already been used.", 409, "CONFIRMATION_USED");
  }
  if (confirmation.expiresAt.getTime() <= now.getTime()) {
    throw new AppError("This confirmation has expired. Preview your order again.", 410, "CONFIRMATION_EXPIRED");
  }
  if (confirmation.cart.status !== "ACTIVE") {
    throw new AppError("This cart is no longer active.", 409, "CART_NOT_ACTIVE");
  }
  const { restaurant, subtotal } = await validateCart(confirmation.cart, user, client);
  const snapshot = totalForSnapshot(snapshotItems(confirmation.cart.items), restaurant.id);
  if (snapshot !== confirmation.snapshot) {
    throw new AppError("Cart changed after preview. Preview it again before paying.", 409, "CART_CHANGED");
  }
  return { restaurant, subtotal };
}

function requireDevelopmentPaymentSimulator() {
  if (process.env.NODE_ENV === "production" && process.env.ALLOW_DEV_PAYMENT_SIMULATOR !== "true") {
    throw new AppError(
      "No production payment provider is configured. The development simulator is disabled.",
      503,
      "PAYMENT_PROVIDER_UNAVAILABLE",
    );
  }
}

export async function createPaymentIntent(
  user: AuthenticatedUser,
  confirmationId: string,
  confirmedOver2000 = false,
) {
  requireDevelopmentPaymentSimulator();
  const now = new Date();
  const confirmation = await prisma.confirmation.findUnique({
    where: { id: confirmationId },
    include: { cart: { include: CART_INCLUDE } },
  });
  if (!confirmation) throw new AppError("Confirmation not found.", 404, "CONFIRMATION_NOT_FOUND");
  const { subtotal } = await assertValidConfirmation(confirmation, user, now);
  if (subtotal > 2000 && !confirmedOver2000) {
    throw new AppError("This order exceeds ₹2000 and requires explicit confirmation before payment.", 409, "HIGH_VALUE_CONFIRMATION_REQUIRED");
  }
  const existing = await prisma.payment.findFirst({
    where: { confirmationId, status: PaymentStatus.PENDING },
    orderBy: { createdAt: "desc" },
  });
  const payment = existing ?? await prisma.payment.create({
    data: {
      confirmationId,
      provider: "DEVELOPMENT_SIMULATOR",
      providerPaymentId: randomUUID(),
      amount: subtotal,
    },
  });
  return {
    paymentId: payment.id,
    providerPaymentId: payment.providerPaymentId,
    provider: payment.provider,
    amount: payment.amount,
    currency: "INR",
    status: payment.status,
    label: "Development payment simulator — no real charge",
  };
}

export async function verifyDevelopmentPayment(
  user: AuthenticatedUser,
  paymentId: string,
  outcome: "success" | "failure",
) {
  requireDevelopmentPaymentSimulator();
  const ownedPayment = await prisma.payment.findFirst({
    where: { id: paymentId, confirmation: { userId: user.id } },
    include: { order: { include: ORDER_INCLUDE } },
  });
  if (!ownedPayment) throw new AppError("Payment not found.", 404, "PAYMENT_NOT_FOUND");
  if (ownedPayment.status === PaymentStatus.SUCCEEDED && ownedPayment.order) {
    return {
      status: PaymentStatus.SUCCEEDED,
      paymentId: ownedPayment.id,
      order: presentOrder(ownedPayment.order, user.id),
      confirmationMessage: `Your order has been confirmed! Your food is expected to arrive in approximately ${ownedPayment.order.etaMinutes} minutes.`,
    };
  }
  if (ownedPayment.status === PaymentStatus.FAILED) {
    if (outcome === "failure") {
      return {
        status: PaymentStatus.FAILED,
        paymentId: ownedPayment.id,
        message: "The simulated payment failed. No order was placed.",
      };
    }
    throw new AppError("A failed payment cannot be verified again. Start a new payment attempt.", 409, "PAYMENT_FAILED");
  }

  if (outcome === "failure") {
    const result = await prisma.$transaction(async (tx) => {
      await tx.payment.updateMany({
        where: { id: ownedPayment.id, status: PaymentStatus.PENDING },
        data: { status: PaymentStatus.FAILED, verifiedAt: new Date() },
      });
      return tx.payment.findUnique({
        where: { id: ownedPayment.id },
        include: { order: { include: ORDER_INCLUDE } },
      });
    });
    if (!result) throw new AppError("Payment not found.", 404, "PAYMENT_NOT_FOUND");
    if (result.status === PaymentStatus.SUCCEEDED && result.order) {
      return {
        status: PaymentStatus.SUCCEEDED,
        paymentId: result.id,
        order: presentOrder(result.order, user.id),
        confirmationMessage: `Your order has been confirmed! Your food is expected to arrive in approximately ${result.order.etaMinutes} minutes.`,
      };
    }
    if (result.status !== PaymentStatus.FAILED) {
      throw new AppError("Payment verification did not reach a terminal state.", 409, "PAYMENT_STATUS_CONFLICT");
    }
    return { status: PaymentStatus.FAILED, paymentId: result.id, message: "The simulated payment failed. No order was placed." };
  }

  const orderResult = await withSerializableRetry(() => prisma.$transaction(async (tx) => {
    const payment = await tx.payment.findUnique({
      where: { id: ownedPayment.id },
      include: {
        confirmation: { include: { cart: { include: CART_INCLUDE } } },
        order: { include: ORDER_INCLUDE },
      },
    });
    if (!payment || payment.confirmation.userId !== user.id) {
      throw new AppError("Payment not found.", 404, "PAYMENT_NOT_FOUND");
    }
    if (payment.status === PaymentStatus.SUCCEEDED && payment.order) return payment.order;
    if (payment.status !== PaymentStatus.PENDING) {
      throw new AppError("This payment is no longer pending.", 409, "PAYMENT_NOT_PENDING");
    }

    const now = new Date();
    const confirmation = payment.confirmation;
    const { restaurant, subtotal } = await assertValidConfirmation(confirmation, user, now, tx);
    if (payment.amount !== subtotal) {
      throw new AppError("The payment amount does not match the current order total.", 409, "PAYMENT_AMOUNT_MISMATCH");
    }
    const dbUser = await tx.user.findUnique({ where: { id: user.id }, select: { budget: true } });
    if (!dbUser) throw new AppError("User not found.", 404, "USER_NOT_FOUND");
    let remainingBudget: number | null = dbUser.budget;
    if (dbUser.budget !== null) {
      const deducted = await tx.user.updateMany({
        where: { id: user.id, budget: { gte: subtotal } },
        data: { budget: { decrement: subtotal } },
      });
      if (deducted.count !== 1) {
        throw new AppError(`Cart total ₹${subtotal} exceeds your remaining budget of ₹${dbUser.budget}.`, 422, "BUDGET_EXCEEDED");
      }
      remainingBudget = dbUser.budget - subtotal;
    }
    const consumed = await tx.confirmation.updateMany({
      where: { id: confirmation.id, userId: user.id, consumedAt: null, expiresAt: { gt: now } },
      data: { consumedAt: now },
    });
    if (consumed.count !== 1) {
      throw new AppError("Confirmation was already used or expired.", 409, "CONFIRMATION_USED");
    }

    const location = deliveryCoordinates(user.profile.city, user.profile.lat, user.profile.lng);
    const etaMinutes = Math.max(
      1,
      Math.max(...confirmation.cart.items.map((item) => item.dish.prepMinutes)) +
        travelMinutes(restaurant, location),
    );
    const preparationMinutes = Math.max(...confirmation.cart.items.map((item) => item.dish.prepMinutes));
    const travelTimeMinutes = travelMinutes(restaurant, location);
    const estimatedDeliveryAt = new Date(now.getTime() + etaMinutes * 60_000);
    const createdOrder = await tx.order.create({
      data: {
        userId: user.id,
        cartId: confirmation.cart.id,
        restaurantId: restaurant.id,
        status: OrderStatus.PLACED,
        subtotal,
        deliveryFee: 0,
        tax: 0,
        total: subtotal,
        paymentStatus: PaymentStatus.SUCCEEDED,
        etaMinutes,
        preparationMinutes,
        travelMinutes: travelTimeMinutes,
        estimatedDeliveryAt,
        deliveryAddress: user.profile.address,
        deliveryLat: location.lat,
        deliveryLng: location.lng,
        createdAt: now,
        items: {
          create: confirmation.cart.items.map((item) => ({
            dishId: item.dishId,
            name: item.dish.name,
            unitPrice: item.dish.price,
            quantity: item.quantity,
          })),
        },
      },
    });
    await tx.cart.update({ where: { id: confirmation.cart.id }, data: { status: "ORDERED" } });
    await tx.confirmation.update({ where: { id: confirmation.id }, data: { orderId: createdOrder.id } });
    await tx.payment.update({
      where: { id: payment.id },
      data: {
        orderId: createdOrder.id,
        status: PaymentStatus.SUCCEEDED,
        verifiedAt: now,
      },
    });
    await tx.payment.updateMany({
      where: {
        confirmationId: confirmation.id,
        id: { not: payment.id },
        status: PaymentStatus.PENDING,
      },
      data: { status: PaymentStatus.FAILED, verifiedAt: now },
    });
    await tx.orderStatusHistory.create({
      data: { orderId: createdOrder.id, status: OrderStatus.PLACED, createdAt: now },
    });
    await tx.deliveryReminder.create({
      data: {
        orderId: createdOrder.id,
        scheduledAt: new Date(estimatedDeliveryAt.getTime() - 2 * 60_000),
      },
    });
    await tx.notification.create({
      data: {
        userId: user.id,
        orderId: createdOrder.id,
        title: "Order confirmed",
        message: `Your order has been confirmed! Your food is expected to arrive in approximately ${etaMinutes} minutes.`,
        type: NotificationType.ORDER_CONFIRMED,
        createdAt: now,
      },
    });
    const result = await tx.order.findUnique({
      where: { id: createdOrder.id },
      include: ORDER_INCLUDE,
    });
    if (!result) throw new AppError("The order could not be loaded after payment.", 500, "ORDER_LOAD_FAILED");
    return { order: result, remainingBudget };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));

  const order = "order" in orderResult ? orderResult.order : orderResult;
  const remainingBudget = "remainingBudget" in orderResult
    ? orderResult.remainingBudget
    : (await prisma.user.findUnique({ where: { id: user.id }, select: { budget: true } }))?.budget ?? null;
  publishOrderUpdate(user.id, order.id);
  return {
    status: PaymentStatus.SUCCEEDED,
    paymentId: ownedPayment.id,
    order: presentOrder(order, user.id),
    remainingBudget,
    confirmationMessage: `Your order has been confirmed! Your food is expected to arrive in approximately ${order.etaMinutes} minutes.`,
  };
}

export async function trackOrder(userId: string, orderId: string) {
  const order = await prisma.order.findFirst({
    where: {
      id: orderId,
      ...orderAccessWhere(userId),
    },
    include: ORDER_INCLUDE,
  });
  if (!order) throw new AppError("Order not found.", 404, "NOT_FOUND");
  return presentOrder(order, userId);
}

export type OrderScope = "all" | "active" | "history";

export async function listOrders(userId: string, scope: OrderScope = "all", now = new Date()) {
  const where: Prisma.OrderWhereInput = {
    AND: [
      orderAccessWhere(userId),
      {
        OR: [
          { paymentStatus: { not: PaymentStatus.PENDING } },
          { createdAt: { gte: new Date(now.getTime() - 30 * 60_000) } },
        ],
      },
    ],
  };
  if (scope === "active") {
    where.status = { notIn: [OrderStatus.DELIVERED, OrderStatus.CANCELLED] };
  } else if (scope === "history") {
    where.status = { in: [OrderStatus.DELIVERED, OrderStatus.CANCELLED] };
  }
  const orders = await prisma.order.findMany({
    where,
    include: ORDER_INCLUDE,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  return orders.map((order) => presentOrder(order, userId));
}

export async function getUsualDishes(user: AuthenticatedUser, restaurantQuery?: string, targetHour?: number) {
  const orders = await prisma.order.findMany({
    where: {
      userId: user.id,
      paymentStatus: PaymentStatus.SUCCEEDED,
      status: { not: OrderStatus.CANCELLED },
      ...(restaurantQuery ? { restaurant: { name: ciContains(restaurantQuery) } } : {}),
    },
    include: { items: true },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 100,
  });
  const similarTimeOrders = targetHour == null ? [] : orders.filter((order) => {
    const difference = Math.abs(order.createdAt.getUTCHours() - targetHour);
    return Math.min(difference, 24 - difference) <= 2;
  });
  const historyOrders = similarTimeOrders.length ? similarTimeOrders : orders;
  const totals = new Map<string, { orderCount: number; quantity: number; latestAt: Date }>();
  for (const order of historyOrders) {
    for (const item of order.items) {
      const current = totals.get(item.dishId) ?? { orderCount: 0, quantity: 0, latestAt: order.createdAt };
      current.orderCount++;
      current.quantity += item.quantity;
      totals.set(item.dishId, current);
    }
  }
  const ranked = [...totals.entries()].sort((left, right) =>
    right[1].orderCount - left[1].orderCount ||
    right[1].quantity - left[1].quantity ||
    right[1].latestAt.getTime() - left[1].latestAt.getTime(),
  );
  const dishes = await prisma.dish.findMany({
    where: { id: { in: ranked.map(([id]) => id) } },
    include: { restaurant: true },
  });
  const byId = new Map(dishes.map((dish) => [dish.id, dish]));
  const recommendations = ranked.flatMap(([id, history]) => {
    const dish = byId.get(id);
    if (!dish || !dish.restaurant.isOpen || (user.profile.budget != null && dish.price > user.profile.budget)) return [];
    try {
      checkDish(dish, user.profile);
    } catch {
      return [];
    }
    return [{
      ...dish,
      orderCount: history.orderCount,
      typicalQuantity: Math.max(1, Math.round(history.quantity / history.orderCount)),
    }];
  }).slice(0, 5);
  return {
    dishes: recommendations,
    source: targetHour == null || !similarTimeOrders.length ? "your_order_history" : "orders_at_a_similar_time",
  };
}

export async function getTimeAwareSuggestions(user: AuthenticatedUser, now = new Date()) {
  return getUsualDishes(user, undefined, now.getUTCHours());
}

export async function getOrderTracking(userId: string, orderId: string, now = new Date()) {
  const order = await trackOrder(userId, orderId);
  const remainingSeconds = order.estimatedDeliveryAt
    ? Math.max(0, Math.ceil((order.estimatedDeliveryAt.getTime() - now.getTime()) / 1000))
    : null;
  return { ...order, remainingSeconds };
}

export async function trackLatestOrder(userId: string) {
  const order = await prisma.order.findFirst({
    where: orderAccessWhere(userId),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true },
  });
  if (!order) throw new AppError("No previous order was found.", 404, "NOT_FOUND");
  return trackOrder(userId, order.id);
}

async function createOrderNotification(
  tx: Prisma.TransactionClient,
  userId: string,
  orderId: string,
  type: NotificationType,
  title: string,
  message: string,
  createdAt = new Date(),
) {
  await tx.notification.create({
    data: { userId, orderId, type, title, message, createdAt },
  });
}

export async function applyOrderStatusUpdate(orderId: string, nextStatus: OrderStatus) {
  const nextByCurrent: Partial<Record<OrderStatus, OrderStatus[]>> = {
    [OrderStatus.PLACED]: [OrderStatus.ACCEPTED, OrderStatus.CANCELLED],
    [OrderStatus.ACCEPTED]: [OrderStatus.PREPARING, OrderStatus.CANCELLED],
    [OrderStatus.CONFIRMED]: [OrderStatus.PREPARING, OrderStatus.CANCELLED],
    [OrderStatus.PREPARING]: [OrderStatus.OUT_FOR_DELIVERY, OrderStatus.CANCELLED],
    [OrderStatus.OUT_FOR_DELIVERY]: [OrderStatus.DELIVERED],
  };
  const notifications: Partial<Record<OrderStatus, {
    type: NotificationType;
    title: string;
    message: string;
  }>> = {
    [OrderStatus.ACCEPTED]: {
      type: NotificationType.RESTAURANT_ACCEPTED,
      title: "Restaurant accepted your order",
      message: "The restaurant has accepted your order.",
    },
    [OrderStatus.PREPARING]: {
      type: NotificationType.PREPARING,
      title: "Your food is being prepared",
      message: "The restaurant has started preparing your food.",
    },
    [OrderStatus.OUT_FOR_DELIVERY]: {
      type: NotificationType.OUT_FOR_DELIVERY,
      title: "Your order is out for delivery",
      message: "Your order has been picked up and is on its way.",
    },
    [OrderStatus.DELIVERED]: {
      type: NotificationType.DELIVERED,
      title: "Order delivered",
      message: "Your order has been delivered. Enjoy your meal!",
    },
    [OrderStatus.CANCELLED]: {
      type: NotificationType.CANCELLED,
      title: "Order cancelled",
      message: "The restaurant or delivery partner has cancelled your order.",
    },
  };
  const result = await withSerializableRetry(() => prisma.$transaction(async (tx) => {
    const current = await tx.order.findUnique({ where: { id: orderId } });
    if (!current) throw new AppError("Order not found.", 404, "NOT_FOUND");
    if (current.status === nextStatus) {
      const unchanged = await tx.order.findUnique({ where: { id: orderId }, include: ORDER_INCLUDE });
      if (!unchanged) throw new AppError("Order not found.", 404, "NOT_FOUND");
      return { order: unchanged, changed: false };
    }
    if (!nextByCurrent[current.status]?.includes(nextStatus)) {
      throw new AppError(`Order cannot move from ${current.status} to ${nextStatus}.`, 409, "INVALID_ORDER_TRANSITION");
    }
    const notification = notifications[nextStatus];
    if (!notification) throw new AppError("Unsupported order status update.", 400, "INVALID_ORDER_STATUS");

    const now = new Date();
    const updated = await tx.order.updateMany({
      where: { id: orderId, status: current.status },
      data: {
        status: nextStatus,
        ...(nextStatus === OrderStatus.DELIVERED ? { deliveredAt: now } : {}),
        ...(nextStatus === OrderStatus.CANCELLED ? { cancelledAt: now } : {}),
      },
    });
    if (updated.count !== 1) {
      throw new AppError("Order status changed concurrently.", 409, "ORDER_STATUS_CONFLICT");
    }
    await tx.orderStatusHistory.create({ data: { orderId, status: nextStatus, createdAt: now } });
    await createOrderNotification(
      tx,
      current.userId,
      orderId,
      notification.type,
      notification.title,
      notification.message,
      now,
    );
    if (nextStatus === OrderStatus.CANCELLED && current.paymentStatus === PaymentStatus.SUCCEEDED) {
      await tx.user.updateMany({
        where: { id: current.userId, budget: { not: null } },
        data: { budget: { increment: current.total } },
      });
    }
    if (nextStatus === OrderStatus.DELIVERED || nextStatus === OrderStatus.CANCELLED) {
      await tx.deliveryReminder.updateMany({
        where: { orderId, status: DeliveryReminderStatus.SCHEDULED },
        data: { status: DeliveryReminderStatus.SKIPPED },
      });
    }
    const order = await tx.order.findUnique({ where: { id: orderId }, include: ORDER_INCLUDE });
    if (!order) throw new AppError("Order not found.", 404, "NOT_FOUND");
    return { order, changed: true };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));

  if (result.changed) publishOrderUpdate(result.order.userId, result.order.id);
  return presentOrder(result.order, result.order.userId);
}

export async function cancelOrder(userId: string, orderId: string) {
  const result = await withSerializableRetry(() => prisma.$transaction(async (tx) => {
    const order = await tx.order.findFirst({
      where: { id: orderId, userId },
      include: ORDER_INCLUDE,
    });
    if (!order) throw new AppError("Order not found.", 404, "NOT_FOUND");
    if (order.status === OrderStatus.CANCELLED) return { order, changed: false };
    if (order.status === OrderStatus.OUT_FOR_DELIVERY || order.status === OrderStatus.DELIVERED) {
      throw new AppError("This order can no longer be cancelled.", 409, "CANCELLATION_UNAVAILABLE");
    }

    const now = new Date();
    const updated = await tx.order.updateMany({
      where: { id: order.id, userId, status: order.status },
      data: { status: OrderStatus.CANCELLED, cancelledAt: now },
    });
    if (updated.count !== 1) {
      throw new AppError("Order status changed concurrently.", 409, "ORDER_STATUS_CONFLICT");
    }
    await tx.orderStatusHistory.create({
      data: { orderId: order.id, status: OrderStatus.CANCELLED, createdAt: now },
    });
    await tx.deliveryReminder.updateMany({
      where: { orderId: order.id, status: DeliveryReminderStatus.SCHEDULED },
      data: { status: DeliveryReminderStatus.SKIPPED },
    });
    if (order.paymentStatus === PaymentStatus.SUCCEEDED) {
      await tx.user.updateMany({
        where: { id: userId, budget: { not: null } },
        data: { budget: { increment: order.total } },
      });
    }
    await createOrderNotification(
      tx,
      userId,
      order.id,
      NotificationType.CANCELLED,
      "Order cancelled",
      "Your order has been cancelled.",
      now,
    );
    const cancelled = await tx.order.findUnique({ where: { id: order.id }, include: ORDER_INCLUDE });
    if (!cancelled) throw new AppError("Order not found.", 404, "NOT_FOUND");
    return { order: cancelled, changed: true };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));

  if (result.changed) publishOrderUpdate(userId, orderId);
  return presentOrder(result.order, userId);
}

export async function cancelLatestOrder(userId: string) {
  const order = await prisma.order.findFirst({
    where: {
      userId,
      status: { notIn: [OrderStatus.CANCELLED, OrderStatus.DELIVERED] },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true },
  });
  if (!order) throw new AppError("No active order was found.", 404, "NOT_FOUND");
  return cancelOrder(userId, order.id);
}

export async function listNotifications(userId: string) {
  return prisma.notification.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
}

export async function unreadNotificationCount(userId: string) {
  return prisma.notification.count({ where: { userId, isRead: false } });
}

export async function markNotificationRead(userId: string, notificationId: string) {
  const notification = await prisma.notification.findFirst({
    where: { id: notificationId, userId },
  });
  if (!notification) throw new AppError("Notification not found.", 404, "NOT_FOUND");
  if (notification.isRead) return notification;
  return prisma.notification.update({
    where: { id: notificationId },
    data: { isRead: true },
  });
}
