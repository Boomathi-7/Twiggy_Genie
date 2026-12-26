import cors from "cors";
import express, { NextFunction, Request, Response } from "express";
import { ZodError, z } from "zod";
import { authMiddleware, createEvalToken, getAuthenticatedUser, login, register } from "./auth";
import { AppError } from "./guardrails";
import { handleChat } from "./agent";
import { formatCart } from "./services";
import {
  addToCart,
  cancelOrder,
  createCart,
  getCart,
  getMenu,
  getRestaurant,
  placeOrder,
  previewOrder,
  removeCartItem,
  searchRestaurants,
  searchDishes,
  trackOrder,
  updateCartItem,
} from "./services";

export const app = express();
app.disable("x-powered-by");
app.use(cors());
app.use(express.json({ limit: "1mb" }));

const asyncRoute = (handler: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(handler(req, res)).catch(next);
  };

const queryString = z.string().trim().optional();
const cartIdSchema = z.string().cuid().optional();
const quantitySchema = z.object({ quantity: z.number().int().min(1).max(99) });

app.get("/health", (_req, res) => res.json({ status: "ok" }));
app.post("/api/eval/token", asyncRoute(async (req, res) => {
  res.status(201).json(await createEvalToken(req.body));
}));
app.post("/api/auth/register", asyncRoute(async (req, res) => {
  res.status(201).json(await register(req.body));
}));
app.post("/api/auth/login", asyncRoute(async (req, res) => {
  res.json(await login(req.body));
}));

app.use("/api", authMiddleware);

app.post("/api/chat", asyncRoute(handleChat));

app.post("/api/chat/stream", asyncRoute(async (req, res) => {
  let payload: unknown;
  const capture = {
    locals: res.locals,
    json(value: unknown) {
      payload = value;
      return capture;
    },
  } as unknown as Response;
  await handleChat(req, capture);

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.write(`event: status\ndata: ${JSON.stringify({ status: "thinking" })}\n\n`);

  if (payload && typeof payload === "object") {
    const chatPayload = payload as { toolCalls?: Array<{ name: string }> };
    for (const tool of chatPayload.toolCalls ?? []) {
      res.write(`event: tool\ndata: ${JSON.stringify(tool)}\n\n`);
    }
    res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
  }
  res.write(`event: done\ndata: {}\n\n`);
  res.end();
}));

app.get("/api/restaurants", asyncRoute(async (req, res) => {
  const query = z.object({
    city: queryString,
    cuisine: queryString,
    q: queryString,
    openOnly: z.coerce.boolean().optional(),
    limit: z.coerce.number().int().positive().max(100).optional(),
  }).parse(req.query);
  const restaurants = await searchRestaurants(getAuthenticatedUser(res), {
    city: query.city,
    cuisine: query.cuisine,
    query: query.q,
    openOnly: query.openOnly,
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
    limit: z.coerce.number().int().positive().max(100).optional(),
  }).parse(req.query);
  const dishes = await searchDishes(getAuthenticatedUser(res), {
    query: query.q,
    restaurantId: query.restaurantId,
    city: query.city,
    limit: query.limit,
  });
  res.json({ dishes });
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

app.post("/api/cart/preview", asyncRoute(async (req, res) => {
  const body = z.object({ cartId: cartIdSchema }).parse(req.body ?? {});
  res.json(await previewOrder(getAuthenticatedUser(res), body.cartId));
}));

app.post("/api/orders/place", asyncRoute(async (req, res) => {
  const body = z.object({ confirmationId: z.string().uuid() }).parse(req.body);
  res.status(201).json(await placeOrder(getAuthenticatedUser(res), body.confirmationId));
}));
app.post("/api/orders", asyncRoute(async (req, res) => {
  const body = z.object({ confirmationId: z.string().uuid() }).parse(req.body);
  res.status(201).json(await placeOrder(getAuthenticatedUser(res), body.confirmationId));
}));

app.get("/api/orders/:id", asyncRoute(async (req, res) => {
  res.json(await trackOrder(getAuthenticatedUser(res).id, z.string().parse(req.params.id)));
}));
app.get("/api/orders/:id/track", asyncRoute(async (req, res) => {
  res.json(await trackOrder(getAuthenticatedUser(res).id, z.string().parse(req.params.id)));
}));
app.post("/api/orders/:id/cancel", asyncRoute(async (req, res) => {
  res.json(await cancelOrder(getAuthenticatedUser(res).id, z.string().parse(req.params.id)));
}));

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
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
  console.error(error);
  res.status(500).json({ error: "INTERNAL_ERROR", message: "An unexpected error occurred." });
});
