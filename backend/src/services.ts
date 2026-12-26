import { randomUUID } from "node:crypto";
import {
  Cart,
  CartItem,
  OrderStatus,
  Prisma,
  Restaurant,
} from "@prisma/client";
import { prisma } from "./db";
import {
  AppError,
  checkDish,
  dishInclude,
  ensureBudget,
  getSubtotal,
  snapshotItems,
  totalForSnapshot,
} from "./guardrails";
import { deliveryCoordinates, travelMinutes } from "./geo";
import { AuthenticatedUser } from "./types";

const CART_INCLUDE = {
  items: { include: dishInclude, orderBy: { createdAt: "asc" as const } },
};

type CartWithItems = Prisma.CartGetPayload<{ include: typeof CART_INCLUDE }>;
type ItemWithDish = CartWithItems["items"][number];

export async function searchRestaurants(
  user: AuthenticatedUser,
  options: { city?: string; cuisine?: string; query?: string; openOnly?: boolean; limit?: number } = {},
) {
  const where: Prisma.RestaurantWhereInput = {};
  const city = options.city ?? user.profile.city;
  if (city) where.city = { equals: city };
  if (options.cuisine) where.cuisine = { contains: options.cuisine };
  if (options.query) {
    where.OR = [
      { name: { contains: options.query } },
      { cuisine: { contains: options.query } },
    ];
  }
  if (options.openOnly) where.isOpen = true;
  return prisma.restaurant.findMany({
    where,
    orderBy: [{ rating: "desc" }, { id: "asc" }],
    take: Math.min(Math.max(options.limit ?? 50, 1), 100),
  });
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
  await getRestaurant(restaurantId);
  const dishes = await prisma.dish.findMany({
    where: {
      restaurantId,
      ...(query ? { name: { contains: query } } : {}),
    },
    orderBy: [{ name: "asc" }, { id: "asc" }],
  });
  return dishes.filter((dish) => {
    try {
      checkDish(dish, user.profile);
      return true;
    } catch {
      return false;
    }
  });
}

export async function searchDishes(
  user: AuthenticatedUser,
  options: { query?: string; restaurantId?: string; city?: string; limit?: number } = {},
) {
  const restaurantsWhere: Prisma.RestaurantWhereInput = {};
  const city = options.city ?? user.profile.city;
  if (city) restaurantsWhere.city = { equals: city };
  const dishes = await prisma.dish.findMany({
    where: {
      ...(options.query ? { name: { contains: options.query } } : {}),
      ...(options.restaurantId ? { restaurantId: options.restaurantId } : {}),
      restaurant: restaurantsWhere,
    },
    include: { restaurant: true },
    orderBy: [{ rating: "desc" }, { id: "asc" }],
    take: Math.min(Math.max(options.limit ?? 50, 1), 100),
  });
  return dishes.filter((dish) => {
    try {
      checkDish(dish, user.profile);
      return true;
    } catch {
      return false;
    }
  });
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

function validateRestaurant(cart: Cart, items: ItemWithDish[], restaurant: Restaurant) {
  if (!restaurant.isOpen) {
    throw new AppError("This restaurant is currently closed and cannot accept orders.", 422, "RESTAURANT_CLOSED");
  }
  if (items.some((item) => item.dish.restaurantId !== restaurant.id)) {
    throw new AppError("A cart can contain dishes from only one restaurant.", 422, "MULTIPLE_RESTAURANTS");
  }
  if (cart.status !== "ACTIVE") throw new AppError("This cart is not active.", 409, "CART_NOT_ACTIVE");
}

function validateCart(cart: CartWithItems, user: AuthenticatedUser) {
  if (cart.items.length === 0) throw new AppError("Your cart is empty.", 422, "EMPTY_CART");
  const restaurant = cart.items[0].dish.restaurant;
  validateRestaurant(cart, cart.items, restaurant);
  for (const item of cart.items) checkDish(item.dish, user.profile);
  const subtotal = getSubtotal(cart.items);
  ensureBudget(subtotal, user.profile);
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
  const cart = await getActiveCartFor(user.id, cartId);
  const dish = await prisma.dish.findUnique({
    where: { id: dishId },
    include: { restaurant: true },
  });
  if (!dish) throw new AppError("Dish not found.", 404, "NOT_FOUND");
  checkDish(dish, user.profile);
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
  ensureBudget(total, user.profile);

  await prisma.cartItem.upsert({
    where: { cartId_dishId: { cartId: cart.id, dishId } },
    create: { cartId: cart.id, dishId, quantity },
    update: { quantity: nextQuantity },
  });
  return getCartById(user.id, cart.id);
}

export async function updateCartItem(
  user: AuthenticatedUser,
  dishId: string,
  quantity: number,
  cartId?: string,
) {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
    throw new AppError("Quantity must be an integer from 1 to 99.", 422, "INVALID_QUANTITY");
  }
  const cart = await getActiveCartFor(user.id, cartId);
  const item = cart.items.find((candidate) => candidate.dishId === dishId);
  if (!item) throw new AppError("Dish is not in this cart.", 404, "NOT_FOUND");
  checkDish(item.dish, user.profile);
  if (!item.dish.restaurant.isOpen) {
    throw new AppError("This restaurant is currently closed and cannot accept orders.", 422, "RESTAURANT_CLOSED");
  }
  const total = getSubtotal([
    ...cart.items.filter((candidate) => candidate.dishId !== dishId),
    { quantity, dish: item.dish },
  ]);
  ensureBudget(total, user.profile);
  await prisma.cartItem.update({ where: { id: item.id }, data: { quantity } });
  return getCartById(user.id, cart.id);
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

export async function previewOrder(user: AuthenticatedUser, cartId?: string) {
  const cart = await getActiveCartFor(user.id, cartId);
  const { restaurant, subtotal } = validateCart(cart, user);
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

export async function placeOrder(user: AuthenticatedUser, confirmationId: string) {
  try {
    return await prisma.$transaction(async (tx) => {
      const confirmation = await tx.confirmation.findUnique({
        where: { id: confirmationId },
        include: { cart: { include: CART_INCLUDE } },
      });
      if (!confirmation || confirmation.userId !== user.id) {
        throw new AppError("Confirmation not found.", 404, "CONFIRMATION_NOT_FOUND");
      }
      if (confirmation.consumedAt) {
        throw new AppError("This confirmation has already been used.", 409, "CONFIRMATION_USED");
      }
      if (confirmation.expiresAt.getTime() <= Date.now()) {
        throw new AppError("This confirmation has expired. Preview your order again.", 410, "CONFIRMATION_EXPIRED");
      }
      const cart = confirmation.cart;
      if (cart.status !== "ACTIVE") throw new AppError("This cart is no longer active.", 409, "CART_NOT_ACTIVE");
      const { restaurant, subtotal } = validateCart(cart, user);
      if (confirmation.cartId !== cart.id) throw new AppError("Cart changed after preview.", 409, "CART_CHANGED");
      const currentSnapshot = totalForSnapshot(snapshotItems(cart.items), restaurant.id);
      if (currentSnapshot !== confirmation.snapshot) {
        throw new AppError("Cart changed after preview. Preview it again before placing your order.", 409, "CART_CHANGED");
      }

      const consumed = await tx.confirmation.updateMany({
        where: { id: confirmationId, userId: user.id, consumedAt: null, expiresAt: { gt: new Date() } },
        data: { consumedAt: new Date() },
      });
      if (consumed.count !== 1) {
        throw new AppError("Confirmation was already used or expired.", 409, "CONFIRMATION_USED");
      }

      const location = deliveryCoordinates(user.profile.city, user.profile.lat, user.profile.lng);
      const etaMinutes = Math.max(
        1,
        Math.max(...cart.items.map((item) => item.dish.prepMinutes)) +
          travelMinutes(restaurant, location),
      );
      const order = await tx.order.create({
        data: {
          userId: user.id,
          cartId: cart.id,
          restaurantId: restaurant.id,
          total: subtotal,
          etaMinutes,
          deliveryLat: location.lat,
          deliveryLng: location.lng,
          items: {
            create: cart.items.map((item) => ({
              dishId: item.dishId,
              name: item.dish.name,
              unitPrice: item.dish.price,
              quantity: item.quantity,
            })),
          },
        },
        include: { restaurant: true, items: true },
      });
      await tx.cart.update({ where: { id: cart.id }, data: { status: "ORDERED" } });
      await tx.confirmation.update({ where: { id: confirmationId }, data: { orderId: order.id } });
      return {
        id: order.id,
        status: order.status,
        total: order.total,
        currency: "INR",
        etaMinutes: order.etaMinutes,
        restaurant: { id: order.restaurant.id, name: order.restaurant.name },
        items: order.items,
        createdAt: order.createdAt,
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw error;
  }
}

const STATUS_ORDER: OrderStatus[] = [
  OrderStatus.PLACED,
  OrderStatus.ACCEPTED,
  OrderStatus.CONFIRMED,
  OrderStatus.PREPARING,
  OrderStatus.OUT_FOR_DELIVERY,
  OrderStatus.DELIVERED,
];

function simulatedStatus(createdAt: Date): OrderStatus {
  const elapsedSeconds = Math.max(0, (Date.now() - createdAt.getTime()) / 1000);
  if (elapsedSeconds >= 60) return OrderStatus.DELIVERED;
  if (elapsedSeconds >= 40) return OrderStatus.OUT_FOR_DELIVERY;
  if (elapsedSeconds >= 20) return OrderStatus.PREPARING;
  if (elapsedSeconds >= 10) return OrderStatus.CONFIRMED;
  if (elapsedSeconds >= 5) return OrderStatus.ACCEPTED;
  return OrderStatus.PLACED;
}

export async function trackOrder(userId: string, orderId: string) {
  const order = await prisma.order.findFirst({
    where: { id: orderId, userId },
    include: { restaurant: true, items: true },
  });
  if (!order) throw new AppError("Order not found.", 404, "NOT_FOUND");
  if (order.status !== OrderStatus.CANCELLED) {
    const target = simulatedStatus(order.createdAt);
    const currentIndex = STATUS_ORDER.indexOf(order.status);
    const targetIndex = STATUS_ORDER.indexOf(target);
    if (targetIndex > currentIndex) {
      return prisma.order.update({
        where: { id: order.id },
        data: { status: target },
        include: { restaurant: true, items: true },
      });
    }
  }
  return order;
}

export async function trackLatestOrder(userId: string) {
  const order = await prisma.order.findFirst({
    where: { userId },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  if (!order) throw new AppError("No previous order was found.", 404, "NOT_FOUND");
  return trackOrder(userId, order.id);
}

export async function cancelOrder(userId: string, orderId: string) {
  return prisma.$transaction(async (tx) => {
    const order = await tx.order.findFirst({ where: { id: orderId, userId } });
    if (!order) throw new AppError("Order not found.", 404, "NOT_FOUND");
    const current = order.status === OrderStatus.CANCELLED ? order : {
      ...order,
      status: simulatedStatus(order.createdAt),
    };
    if (current.status === OrderStatus.OUT_FOR_DELIVERY || current.status === OrderStatus.DELIVERED) {
      throw new AppError("This order can no longer be cancelled.", 409, "CANCELLATION_UNAVAILABLE");
    }
    if (order.status === OrderStatus.CANCELLED) return order;
    return tx.order.update({
      where: { id: order.id },
      data: { status: OrderStatus.CANCELLED, cancelledAt: new Date() },
      include: { restaurant: true, items: true },
    });
  });
}

export async function cancelLatestOrder(userId: string) {
  const order = await prisma.order.findFirst({
    where: { userId },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  if (!order) throw new AppError("No previous order was found.", 404, "NOT_FOUND");
  return cancelOrder(userId, order.id);
}
