import cors from "cors";
import { createHmac, timingSafeEqual } from "node:crypto";
import express, { NextFunction, Request, Response } from "express";
import { ZodError, z } from "zod";
import { OrderStatus, Prisma } from "@prisma/client";
import { prisma } from "./db";
import { authMiddleware, createEvalToken, getAuthenticatedUser, getUserProfile, issueToken, login, register, updateUserProfile } from "./auth";
import { AppError } from "./guardrails";
import { handleChat, noteOrderConfirmed } from "./agent";
import { subscribeToOrder } from "./orderEvents";
import { formatCart } from "./services";
import {
  addGroupCartItem,
  addToCart,
  applyOrderStatusUpdate,
  cancelOrder,
  clearCart,
  createCart,
  createPaymentIntent,
  getCart,
  createGroupCart,
  getMenu,
  getOrderTracking,
  getRestaurant,
  getTimeAwareSuggestions,
  listGroupCarts,
  listNotifications,
  listOrders,
  joinGroupCart,
  markNotificationRead,
  previewOrder,
  removeCartItem,
  searchRestaurants,
  searchDishes,
  trackOrder,
  viewGroupCart,
  unreadNotificationCount,
  verifyDevelopmentPayment,
  updateCartItem,
} from "./services";

declare global {
  namespace Express {
    interface Request {
      rawBody?: Buffer;
    }
  }
}

export const app = express();
app.disable("x-powered-by");

const allowedOrigins = (process.env.FRONTEND_ORIGIN ?? "http://localhost:3001")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), geolocation=(), microphone=(self)");
  if (process.env.NODE_ENV === "production") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
});

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes("*") || allowedOrigins.includes(origin)) {
      callback(null, true);
      return;
    }
    callback(null, false);
  },
  credentials: true,
  allowedHeaders: ["Content-Type", "Authorization", "Mcp-Session-Id", "Accept", "x-order-status-signature"],
  exposedHeaders: ["Mcp-Session-Id"],
}));
app.use(express.json({
  limit: "1mb",
  verify: (req, _res, buffer) => {
    (req as Request).rawBody = Buffer.from(buffer);
  },
}));

const rateBuckets = new Map<string, { count: number; resetAt: number }>();
function createRateLimiter(options: { keyPrefix: string; windowMs: number; max: number }) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (process.env.NODE_ENV === "test") {
      next();
      return;
    }
    const now = Date.now();
    if (rateBuckets.size > 5000) {
      for (const [key, bucket] of rateBuckets) {
        if (bucket.resetAt <= now) rateBuckets.delete(key);
      }
    }
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const bucketKey = `${options.keyPrefix}:${ip}`;
    const existing = rateBuckets.get(bucketKey);
    if (!existing || existing.resetAt <= now) {
      rateBuckets.set(bucketKey, { count: 1, resetAt: now + options.windowMs });
      next();
      return;
    }
    existing.count += 1;
    if (existing.count > options.max) {
      res.setHeader("Retry-After", String(Math.ceil((existing.resetAt - now) / 1000)));
      res.status(429).json({ error: "RATE_LIMITED", message: "Too many requests. Please slow down and try again." });
      return;
    }
    next();
  };
}
const authRateLimiter = createRateLimiter({
  keyPrefix: "auth",
  windowMs: 60_000,
  max: Number(process.env.AUTH_RATE_LIMIT_MAX ?? 60),
});
const apiRateLimiter = createRateLimiter({
  keyPrefix: "api",
  windowMs: 60_000,
  max: Number(process.env.RATE_LIMIT_MAX ?? 300),
});

const asyncRoute = (handler: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(handler(req, res)).catch(next);
  };

const configuredSameSite = process.env.COOKIE_SAME_SITE;
const isCrossSiteProd = process.env.NODE_ENV === "production" &&
  (process.env.FRONTEND_ORIGIN ?? "").startsWith("https://");
const cookieSameSite: "lax" | "none" | "strict" =
  configuredSameSite === "none" || configuredSameSite === "strict" || configuredSameSite === "lax"
    ? configuredSameSite
    : isCrossSiteProd ? "none" : "lax";
const sessionCookieOptions = {
  httpOnly: true,
  sameSite: cookieSameSite,
  secure: process.env.NODE_ENV === "production" || cookieSameSite === "none",
  path: "/",
};
const setSessionCookie = (res: Response, token: string) => {
  res.cookie("twiggy_session", token, { ...sessionCookieOptions, maxAge: 30 * 24 * 60 * 60 * 1000 });
};

const queryString = z.string().trim().optional();
const cartIdSchema = z.string().cuid().optional();
const quantitySchema = z.object({ quantity: z.number().int().min(0).max(99) });
const chatRequestSchema = z.object({
  message: z.string().trim().min(1).max(2000),
  conversationId: z.string().cuid().optional(),
});

function conversationTitle(message: string) {
  const title = message.replace(/\s+/g, " ").trim();
  return title.length > 60 ? `${title.slice(0, 57).trimEnd()}…` : title;
}

function toolNamesFrom(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (typeof entry === "object" && entry !== null && "name" in entry && typeof entry.name === "string") {
      return [entry.name];
    }
    return [];
  });
}

function parseToolNames(value: string): string[] {
  const parsed: unknown = JSON.parse(value);
  return Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === "string") : [];
}

async function runPersistentChat(req: Request, res: Response) {
  const input = chatRequestSchema.parse(req.body);
  const user = getAuthenticatedUser(res);
  const conversation = input.conversationId
    ? await prisma.chatConversation.findFirst({ where: { id: input.conversationId, userId: user.id } })
    : await prisma.chatConversation.create({
      data: { userId: user.id, title: conversationTitle(input.message) },
    });
  if (!conversation) throw new AppError("Conversation not found.", 404, "CONVERSATION_NOT_FOUND");

  await prisma.chatMessage.create({
    data: { conversationId: conversation.id, role: "USER", content: input.message },
  });
  let payload: unknown;
  const capture = {
    locals: res.locals,
    json(value: unknown) {
      payload = value;
      return capture;
    },
  } as unknown as Response;
  await handleChat({ ...req, body: { message: input.message, conversationId: conversation.id } } as Request, capture);

  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new AppError("The chat service returned an invalid response.", 502, "INVALID_CHAT_RESPONSE");
  }
  const chatPayload = payload as Record<string, unknown>;
  if (typeof chatPayload.reply !== "string") {
    throw new AppError("The chat service returned no reply.", 502, "INVALID_CHAT_RESPONSE");
  }
  await prisma.$transaction([
    prisma.chatMessage.create({
      data: {
        conversationId: conversation.id,
        role: "ASSISTANT",
        content: chatPayload.reply,
        toolNames: JSON.stringify(toolNamesFrom(chatPayload.toolCalls)),
      },
    }),
    prisma.chatConversation.update({
      where: { id: conversation.id },
      data: { updatedAt: new Date() },
    }),
  ]);
  return { ...chatPayload, conversationId: conversation.id };
}

app.get("/health", async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: "ok", database: "connected" });
  } catch {
    res.status(503).json({ status: "error", database: "disconnected" });
  }
});
app.post("/api/eval/token", authRateLimiter, asyncRoute(async (req, res) => {
  if (process.env.NODE_ENV === "production" && process.env.ALLOW_EVAL_TOKEN === "false") {
    throw new AppError("Evaluation token minting is disabled.", 403, "EVAL_TOKEN_DISABLED");
  }
  res.status(201).json(await createEvalToken(req.body));
}));
app.post("/api/auth/register", authRateLimiter, asyncRoute(async (req, res) => {
  const result = await register(req.body);
  setSessionCookie(res, result.token);
  res.status(201).json(result);
}));
app.post("/api/auth/login", authRateLimiter, asyncRoute(async (req, res) => {
  const result = await login(req.body);
  setSessionCookie(res, result.token);
  res.json(result);
}));
app.post("/api/auth/logout", (_req, res) => {
  res.clearCookie("twiggy_session", sessionCookieOptions);
  res.status(204).end();
});

app.use("/api", apiRateLimiter, authMiddleware);

app.get("/api/profile", asyncRoute(async (_req, res) => {
  const user = await getUserProfile(getAuthenticatedUser(res).id);
  const token = issueToken(user.id);
  setSessionCookie(res, token);
  res.json({ ...user, token });
}));

app.patch("/api/profile", asyncRoute(async (req, res) => {
  res.json(await updateUserProfile(getAuthenticatedUser(res).id, req.body));
}));

app.get("/api/conversations", asyncRoute(async (_req, res) => {
  const conversations = await prisma.chatConversation.findMany({
    where: { userId: getAuthenticatedUser(res).id },
    orderBy: { updatedAt: "desc" },
    take: 20,
    select: { id: true, title: true, createdAt: true, updatedAt: true },
  });
  res.json({ conversations });
}));

app.get("/api/conversations/:id", asyncRoute(async (req, res) => {
  const { id } = z.object({ id: z.string().cuid() }).parse(req.params);
  const conversation = await prisma.chatConversation.findFirst({
    where: { id, userId: getAuthenticatedUser(res).id },
    include: { messages: { orderBy: { createdAt: "asc" } } },
  });
  if (!conversation) throw new AppError("Conversation not found.", 404, "CONVERSATION_NOT_FOUND");
  res.json({
    id: conversation.id,
    title: conversation.title,
    messages: conversation.messages.map((message) => ({
      role: message.role.toLowerCase(),
      text: message.content,
      tools: parseToolNames(message.toolNames),
    })),
  });
}));

app.post("/api/conversations/:id/messages", asyncRoute(async (req, res) => {
  const { id } = z.object({ id: z.string().cuid() }).parse(req.params);
  const body = z.object({
    text: z.string().trim().min(1).max(4000),
    tools: z.array(z.string().min(1)).max(20).optional(),
  }).parse(req.body);
  const conversation = await prisma.chatConversation.findFirst({
    where: { id, userId: getAuthenticatedUser(res).id },
    select: { id: true },
  });
  if (!conversation) throw new AppError("Conversation not found.", 404, "CONVERSATION_NOT_FOUND");
  const [message] = await prisma.$transaction([
    prisma.chatMessage.create({
      data: {
        conversationId: id,
        role: "ASSISTANT",
        content: body.text,
        toolNames: JSON.stringify(body.tools ?? []),
      },
    }),
    prisma.chatConversation.update({ where: { id }, data: { updatedAt: new Date() } }),
  ]);
  res.status(201).json({
    message: { role: message.role.toLowerCase(), text: message.content, tools: parseToolNames(message.toolNames) },
  });
}));

app.post("/webhooks/order-status", asyncRoute(async (req, res) => {
  const secret = process.env.ORDER_STATUS_WEBHOOK_SECRET;
  if (!secret) {
    throw new AppError("Order status callback is not configured.", 503, "STATUS_WEBHOOK_UNAVAILABLE");
  }
  const signature = req.header("x-order-status-signature") ?? "";
  const expected = `sha256=${createHmac("sha256", secret).update(req.rawBody ?? Buffer.from(JSON.stringify(req.body))).digest("hex")}`;
  const receivedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (receivedBuffer.length !== expectedBuffer.length || !timingSafeEqual(receivedBuffer, expectedBuffer)) {
    throw new AppError("Invalid order status callback signature.", 401, "INVALID_WEBHOOK_SIGNATURE");
  }
  const body = z.object({
    orderId: z.string().cuid(),
    status: z.nativeEnum(OrderStatus),
  }).parse(req.body);
  const order = await applyOrderStatusUpdate(body.orderId, body.status);
  res.json({ order });
}));

app.post("/api/chat", asyncRoute(async (req, res) => {
  res.json(await runPersistentChat(req, res));
}));

app.post("/api/chat/stream", asyncRoute(async (req, res) => {
  chatRequestSchema.parse(req.body);
  const payload = await runPersistentChat(req, res);

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();
  res.write(`event: status\ndata: ${JSON.stringify({ status: "thinking" })}\n\n`);

  const chatPayload = payload as { toolCalls?: Array<{ name: string }> };
  for (const tool of chatPayload.toolCalls ?? []) {
    res.write(`event: tool\ndata: ${JSON.stringify(tool)}\n\n`);
  }
  res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
  res.write(`event: done\ndata: {}\n\n`);
  res.end();
}));

app.get("/api/restaurants", asyncRoute(async (req, res) => {
  const query = z.object({
    city: queryString,
    cuisine: queryString,
    q: queryString,
    openOnly: z.coerce.boolean().optional(),
    vegetarian: z.coerce.boolean().optional(),
    minRating: z.coerce.number().min(0).max(5).optional(),
    maxPriceBand: z.coerce.number().int().min(1).max(4).optional(),
    maxEtaMinutes: z.coerce.number().int().positive().optional(),
    limit: z.coerce.number().int().positive().max(100).optional(),
  }).parse(req.query);
  const restaurants = await searchRestaurants(getAuthenticatedUser(res), {
    city: query.city,
    cuisine: query.cuisine,
    query: query.q,
    openOnly: query.openOnly,
    vegetarian: query.vegetarian,
    minRating: query.minRating,
    maxPriceBand: query.maxPriceBand,
    maxEtaMinutes: query.maxEtaMinutes,
    limit: query.limit,
  });
  res.json({ restaurants });
}));

app.get("/api/restaurants/:id", asyncRoute(async (req, res) => {
  res.json(await getRestaurant(z.string().parse(req.params.id)));
}));

app.get("/api/restaurants/:id/availability", asyncRoute(async (req, res) => {
  const restaurant = await getRestaurant(z.string().parse(req.params.id));
  res.json({ id: restaurant.id, isOpen: restaurant.isOpen, openHours: restaurant.openHours });
}));

app.get("/api/restaurants/:id/menu", asyncRoute(async (req, res) => {
  const query = z.object({ q: queryString }).parse(req.query);
  const restaurantId = z.string().parse(req.params.id);
  const dishes = await getMenu(restaurantId, getAuthenticatedUser(res), query.q);
  res.json({ restaurantId, dishes });
}));

app.get("/api/dishes/search", asyncRoute(async (req, res) => {
  const query = z.object({
    q: queryString,
    restaurantId: queryString,
    city: queryString,
    cuisine: queryString,
    vegetarian: z.coerce.boolean().optional(),
    jainFriendly: z.coerce.boolean().optional(),
    minPrice: z.coerce.number().int().nonnegative().optional(),
    maxPrice: z.coerce.number().int().nonnegative().optional(),
    minRating: z.coerce.number().min(0).max(5).optional(),
    maxEtaMinutes: z.coerce.number().int().positive().optional(),
    limit: z.coerce.number().int().positive().max(100).optional(),
  }).parse(req.query);
  if (query.minPrice != null && query.maxPrice != null && query.minPrice > query.maxPrice) {
    throw new AppError("Minimum price must not exceed maximum price.", 400, "INVALID_PRICE_RANGE");
  }
  const dishes = await searchDishes(getAuthenticatedUser(res), {
    query: query.q,
    restaurantId: query.restaurantId,
    city: query.city,
    cuisine: query.cuisine,
    vegetarian: query.vegetarian,
    jainFriendly: query.jainFriendly,
    minPrice: query.minPrice,
    maxPrice: query.maxPrice,
    minRating: query.minRating,
    maxEtaMinutes: query.maxEtaMinutes,
    limit: query.limit,
  });
  res.json({ dishes });
}));

app.get("/api/suggestions", asyncRoute(async (_req, res) => {
  res.json(await getTimeAwareSuggestions(getAuthenticatedUser(res)));
}));

app.post("/api/cart", asyncRoute(async (_req, res) => {
  const cart = await createCart(getAuthenticatedUser(res).id);
  res.status(201).json(formatCart(cart));
}));

app.get("/api/cart", asyncRoute(async (req, res) => {
  const query = z.object({ cartId: cartIdSchema }).parse(req.query);
  const cart = await getCart(getAuthenticatedUser(res).id, query.cartId);
  res.json(formatCart(cart));
}));

app.delete("/api/cart", asyncRoute(async (req, res) => {
  const query = z.object({ cartId: cartIdSchema }).parse(req.query);
  const cart = await clearCart(getAuthenticatedUser(res).id, query.cartId);
  res.json(formatCart(cart));
}));

app.post("/api/cart/items", asyncRoute(async (req, res) => {
  const body = z.object({
    dishId: z.string().min(1),
    quantity: z.number().int().min(1).max(99).default(1),
    cartId: cartIdSchema,
  }).parse(req.body);
  const cart = await addToCart(getAuthenticatedUser(res), body.dishId, body.quantity, body.cartId);
  res.json(formatCart(cart));
}));

app.put("/api/cart/items/:dishId", asyncRoute(async (req, res) => {
  const body = quantitySchema.extend({ cartId: cartIdSchema }).parse(req.body);
  const cart = await updateCartItem(getAuthenticatedUser(res), z.string().parse(req.params.dishId), body.quantity, body.cartId);
  res.json(formatCart(cart));
}));

app.delete("/api/cart/items/:dishId", asyncRoute(async (req, res) => {
  const query = z.object({ cartId: cartIdSchema }).parse(req.query);
  const cart = await removeCartItem(getAuthenticatedUser(res).id, z.string().parse(req.params.dishId), query.cartId);
  res.json(formatCart(cart));
}));

app.get("/api/group-carts", asyncRoute(async (_req, res) => {
  res.json({ groupCarts: await listGroupCarts(getAuthenticatedUser(res).id) });
}));

app.post("/api/group-carts", asyncRoute(async (req, res) => {
  const body = z.object({ cartId: cartIdSchema }).parse(req.body ?? {});
  res.status(201).json(await createGroupCart(getAuthenticatedUser(res), body.cartId));
}));

app.post("/api/group-carts/join", asyncRoute(async (req, res) => {
  const body = z.object({ shareToken: z.string().uuid() }).parse(req.body);
  res.json(await joinGroupCart(getAuthenticatedUser(res), body.shareToken));
}));

app.get("/api/group-carts/:shareToken", asyncRoute(async (req, res) => {
  const shareToken = z.string().uuid().parse(req.params.shareToken);
  res.json(await viewGroupCart(getAuthenticatedUser(res).id, shareToken));
}));

app.post("/api/group-carts/:shareToken/items", asyncRoute(async (req, res) => {
  const shareToken = z.string().uuid().parse(req.params.shareToken);
  const body = z.object({
    dishId: z.string().min(1),
    quantity: z.number().int().min(1).max(99).default(1),
  }).parse(req.body);
  res.json({ cart: await addGroupCartItem(getAuthenticatedUser(res), shareToken, body.dishId, body.quantity) });
}));

app.post("/api/cart/preview", asyncRoute(async (req, res) => {
  const body = z.object({ cartId: cartIdSchema }).parse(req.body ?? {});
  res.json(await previewOrder(getAuthenticatedUser(res), body.cartId));
}));

app.post("/api/payments/intent", asyncRoute(async (req, res) => {
  const body = z.object({
    confirmationId: z.string().uuid(),
    confirmOver2000: z.boolean().optional(),
  }).parse(req.body);
  res.status(201).json(await createPaymentIntent(
    getAuthenticatedUser(res),
    body.confirmationId,
    body.confirmOver2000,
  ));
}));
app.post("/api/payments/verify", asyncRoute(async (req, res) => {
  const body = z.object({
    paymentId: z.string().cuid(),
    outcome: z.enum(["success", "failure"]),
    conversationId: z.string().cuid().optional(),
  }).parse(req.body);
  const user = getAuthenticatedUser(res);
  const result = await verifyDevelopmentPayment(user, body.paymentId, body.outcome);
  if ("order" in result && result.status === "SUCCEEDED") {
    noteOrderConfirmed(user.id, result.order.id, body.conversationId);
  }
  res.json(result);
}));
const rejectUnpaidOrderCreation = asyncRoute(async () => {
  throw new AppError("An order is created only after successful backend payment verification.", 409, "PAYMENT_REQUIRED");
});
app.post("/api/orders/place", rejectUnpaidOrderCreation);
app.post("/api/orders", rejectUnpaidOrderCreation);

app.get("/api/orders", asyncRoute(async (_req, res) => {
  res.json({ orders: await listOrders(getAuthenticatedUser(res).id) });
}));
app.get("/api/orders/active", asyncRoute(async (_req, res) => {
  res.json({ orders: await listOrders(getAuthenticatedUser(res).id, "active") });
}));
app.get("/api/orders/history", asyncRoute(async (_req, res) => {
  res.json({ orders: await listOrders(getAuthenticatedUser(res).id, "history") });
}));
app.get("/api/notifications", asyncRoute(async (_req, res) => {
  const userId = getAuthenticatedUser(res).id;
  const [notifications, unreadCount] = await Promise.all([
    listNotifications(userId),
    unreadNotificationCount(userId),
  ]);
  res.json({
    notifications,
    unreadCount,
  });
}));
app.patch("/api/notifications/:id/read", asyncRoute(async (req, res) => {
  res.json(await markNotificationRead(
    getAuthenticatedUser(res).id,
    z.string().cuid().parse(req.params.id),
  ));
}));

app.get("/api/orders/:id/events", asyncRoute(async (req, res) => {
  const user = getAuthenticatedUser(res);
  const orderId = z.string().cuid().parse(req.params.id);
  const initialOrder = await getOrderTracking(user.id, orderId);
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();
  res.write(`event: order\ndata: ${JSON.stringify(initialOrder)}\n\n`);
  const sendUpdate = async () => {
    const order = await getOrderTracking(user.id, orderId);
    res.write(`event: order\ndata: ${JSON.stringify(order)}\n\n`);
  };
  const unsubscribe = subscribeToOrder(initialOrder.userId, orderId, () => {
    void sendUpdate().catch((error: unknown) => {
      console.error("Order event stream update failed.", error);
      res.end();
    });
  });
  const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), 20_000);
  res.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}));

app.get("/api/orders/:id/track", asyncRoute(async (req, res) => {
  res.json(await getOrderTracking(getAuthenticatedUser(res).id, z.string().parse(req.params.id)));
}));
app.get("/api/orders/:id", asyncRoute(async (req, res) => {
  res.json(await trackOrder(getAuthenticatedUser(res).id, z.string().parse(req.params.id)));
}));
app.post("/api/orders/:id/cancel", asyncRoute(async (req, res) => {
  res.json(await cancelOrder(getAuthenticatedUser(res).id, z.string().parse(req.params.id)));
}));

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof SyntaxError && "body" in error) {
    res.status(400).json({ error: "INVALID_JSON", message: "Malformed JSON request body." });
    return;
  }
  if (error instanceof ZodError) {
    res.status(400).json({
      error: "VALIDATION_ERROR",
      message: "Request validation failed.",
      details: error.issues.map(({ path, message }) => ({ path: path.join("."), message })),
    });
    return;
  }
  if (error instanceof AppError) {
    res.status(error.statusCode).json({ error: error.code, message: error.message });
    return;
  }
  if (
    error instanceof Prisma.PrismaClientInitializationError ||
    (error instanceof Prisma.PrismaClientKnownRequestError &&
      ["P1001", "P1002", "P1008", "P1017"].includes(error.code))
  ) {
    console.error("Database connectivity error:", error.name, error instanceof Prisma.PrismaClientKnownRequestError ? error.code : "");
    res.status(503).json({
      error: "DATABASE_UNAVAILABLE",
      message: "The database is temporarily unavailable. Please try again.",
    });
    return;
  }
  console.error("Unhandled request error:", error instanceof Error ? error.message : "Unknown error");
  res.status(500).json({ error: "INTERNAL_ERROR", message: "An unexpected error occurred." });
});
