import { Request, Response } from "express";
import { z } from "zod";
import { getAuthenticatedUser } from "./auth";
import { detectPromptInjection } from "./guardrails";
import { executeMcpTool } from "./mcp";

type Intent =
  | "SEARCH_RESTAURANTS"
  | "SEARCH_DISHES"
  | "GET_MENU"
  | "ADD_TO_CART"
  | "UPDATE_CART"
  | "REMOVE_FROM_CART"
  | "VIEW_CART"
  | "PREVIEW_ORDER"
  | "PLACE_ORDER"
  | "LIST_ORDERS"
  | "TRACK_ORDER"
  | "CANCEL_ORDER"
  | "USUAL_ORDER"
  | "GENERAL_QUESTION"
  | "CLARIFICATION";

type DishSearchResult = {
  kind: "dish";
  id: string;
  name: string;
  restaurantId: string;
  restaurantName?: string;
  price: number;
  rating: number;
  spiceLevel?: number;
  vegType?: string;
  jainFriendly?: boolean;
  restaurantIsOpen: boolean;
  prepMinutes: number;
};

type RestaurantSearchResult = {
  kind: "restaurant";
  id: string;
  name: string;
  rating?: number;
  cuisine?: string;
  isOpen?: boolean;
  etaMinutes?: number;
};

type SearchResult = DishSearchResult | RestaurantSearchResult;

type ConversationState = {
  history: Array<{ role: "user" | "assistant"; text: string }>;
  lastSearchResults: SearchResult[];
  restaurantIds: string[];
  dishIds: string[];
  selectedRestaurantId?: string;
  selectedDishId?: string;
  currentCartId?: string;
  currentOrderId?: string;
  pendingOrderIds?: string[];
  pendingConfirmationId?: string;
  pendingHighValueConfirmation?: boolean;
  currentIntent?: Intent;
};

type ToolTrace = {
  name: string;
  arguments: Record<string, unknown>;
  status: "completed" | "error";
  result: unknown;
};

type DishOption = {
  id: string;
  name: string;
  restaurantId: string;
  price: number;
  prepMinutes: number;
  rating: number;
  spiceLevel?: number;
  restaurantIsOpen: boolean;
};

const MAX_CONVERSATION_STATES = 500;
const states = new Map<string, ConversationState>();

function getOrCreateState(stateKey: string): ConversationState {
  const existing = states.get(stateKey);
  if (existing) {
    states.delete(stateKey);
    states.set(stateKey, existing);
    return existing;
  }
  if (states.size >= MAX_CONVERSATION_STATES) {
    const oldestKey = states.keys().next().value;
    if (oldestKey !== undefined) states.delete(oldestKey);
  }
  const created = createState();
  states.set(stateKey, created);
  return created;
}
const messageSchema = z.object({
  message: z.string().trim().min(1).max(2000),
  conversationId: z.string().cuid().optional(),
});
const orderIdSchema = z.string().cuid().or(z.string().regex(/^[A-Z]{3}\d{3,}$/i));

export function noteOrderConfirmed(userId: string, orderId: string, conversationId?: string) {
  const stateKey = conversationId ? `${userId}:${conversationId}` : userId;
  const state = states.get(stateKey);
  if (!state) return;
  state.currentOrderId = orderId;
  state.currentCartId = undefined;
  state.pendingConfirmationId = undefined;
  state.pendingHighValueConfirmation = undefined;
  state.pendingOrderIds = undefined;
  state.currentIntent = undefined;
}

function createState(): ConversationState {
  return {
    history: [],
    lastSearchResults: [],
    restaurantIds: [],
    dishIds: [],
  };
}

function remember(state: ConversationState, role: "user" | "assistant", text: string) {
  state.history.push({ role, text });
  if (state.history.length > 40) state.history.splice(0, state.history.length - 40);
}

function classifyIntent(message: string, state: ConversationState): Intent {
  const text = message.toLowerCase();
  if (/\b(usual|regular|order again|same as last time|what do i usually order|your usual)\b/.test(text)) {
    return "USUAL_ORDER";
  }

  if (/\b(cancel|stop)\b.*\border\b|\border\b.*\b(cancel|stop)\b/.test(text) ||
      /\b(order|khana)\b.*\b(cancel|band|rok)\b/.test(text) ||
      (state.currentOrderId && /\b(cancel|stop)\s+(it|that|this)\b/.test(text))) return "CANCEL_ORDER";
  const trackingRequest =
    /\b(track|tracking|status|where is|where's|how long until|when will|payment succeed|did my payment|has .* accepted|out for delivery|kahan hai|kaha hai|kitni der|kab aayega|kab aayegi)\b/.test(text) &&
    /\b(order|food|it|payment|restaurant)\b/.test(text);
  const contextualTracking = Boolean(
    state.currentOrderId && /\b(track|tracking|status|where is|where's)\b.*\b(it|that|this)\b/.test(text),
  );
  const orderChoice = Boolean(
    state.pendingOrderIds?.length &&
    (extractOrderId(message) || /\b(first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th)\b/.test(text)),
  );
  if (trackingRequest || contextualTracking || orderChoice) {
    return "TRACK_ORDER";
  }
  if (/\b(show|list|view|see|dikhao|dikhaiye|batao)\b.*\borders?\b|\bmy orders\b|\b(completed|previous|delivered|cancelled|canceled) orders?\b|\bmere orders\b/.test(text)) {
    return "LIST_ORDERS";
  }
  if (/\b(cart|total|subtotal)\b/.test(text) &&
      (/\b(show|view|what|in|total|subtotal|check|see)\b/.test(text) || /\bwhat'?s\b/.test(text))) {
    return "VIEW_CART";
  }
  if (/\b(menu|menu card)\b/.test(text)) return "GET_MENU";
  if (state.lastSearchResults.some((item) => item.kind === "restaurant") &&
      /\b(first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th|that one|that restaurant)\b/.test(text)) {
    return "CLARIFICATION";
  }
  if (/\b(replace|swap|remove|delete|take out)\b/.test(text)) return "REMOVE_FROM_CART";
  if (/\bmake it\b/.test(text) && !state.selectedDishId && state.lastSearchResults.length === 0) {
    return "CLARIFICATION";
  }
  if (/\b(make it|set (?:the )?quantity|change (?:the )?quantity|increase|decrease)\b/.test(text)) {
    return "UPDATE_CART";
  }
  if (state.pendingConfirmationId && /^(?:yes(?:,?\s+(?:confirm|proceed|go ahead|place (?:it|the order)))?|yep|yeah|confirm|go ahead|do it|proceed|haan(?:,?\s+confirm)?|ha(?:,?\s+confirm)?|kar do|pakka)[\s.!]*$/i.test(message.trim())) {
    return "PLACE_ORDER";
  }
  if (/^(?:yes(?:,?\s+(?:confirm|proceed|go ahead))?|proceed|go ahead|confirm)[\s.!]*$/i.test(message.trim()) && !state.pendingConfirmationId) {
    return "PREVIEW_ORDER";
  }
  if (/\b(preview|checkout|place (?:(?:my|the|an?) )?order|order it)\b/.test(text)) return "PREVIEW_ORDER";
  if (/^(something nice|surprise me|what do you recommend|recommend something|find food|food|lunch|dinner|breakfast)[?.!]*$/i.test(message.trim())) {
    return "CLARIFICATION";
  }
  if (/\b(add|put|choose|select)\b/.test(text) ||
      /\b(add|daal|jod)\s+(?:kar|karo|do)\b/.test(text) ||
      (state.lastSearchResults.length > 0 && /\b(first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th|cheaper|spicier|spicy one|another)\b/.test(text))) {
    return "ADD_TO_CART";
  }
  if (/\b(restaurants?|places to eat|near me)\b/.test(text)) return "SEARCH_RESTAURANTS";
  if (/\b(food|dish|dishes|meal|cuisine|desserts?|sweets?|spicy|vegetarian|vegan|jain|under|below|budget)\b/.test(text)) {
    return "SEARCH_DISHES";
  }
  if (/^(?:(?:can|could) you )?(?:find|search|show|recommend|suggest|look for)\b|^(?:i want|i need|i'd like|i would like|mujhe|mere ko)\b/.test(text) ||
      /\b(chahiye|dikhao|dikhaiye|batao)\b/.test(text)) {
    return "SEARCH_DISHES";
  }
  if (/^(what|how|why|when|where|who|can|do|is|are|tell me)\b/.test(text)) return "GENERAL_QUESTION";
  if (/^(hi|hello|hey|thanks?|thank you|good morning|good evening|help)[?.!]*$/i.test(message.trim())) {
    return "CLARIFICATION";
  }
  return searchQuery(message) ? "SEARCH_DISHES" : "CLARIFICATION";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function asRecords(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  return typeof record[key] === "string" ? record[key] as string : undefined;
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  return typeof record[key] === "number" ? record[key] as number : undefined;
}

function resultMessage(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .filter((item): item is { text: string } => isRecord(item) && typeof item.text === "string")
      .map((item) => item.text)
      .join("\n");
  }
  return "The MCP tool returned no result.";
}

function dishResult(record: Record<string, unknown>): DishSearchResult | undefined {
  const id = stringField(record, "id");
  const name = stringField(record, "name");
  const restaurant = asRecord(record.restaurant);
  const restaurantId = stringField(record, "restaurantId") ?? stringField(restaurant, "id");
  const restaurantIsOpen = typeof restaurant.isOpen === "boolean"
    ? restaurant.isOpen
    : typeof record.restaurantIsOpen === "boolean" ? record.restaurantIsOpen : undefined;
  const price = numberField(record, "price");
  const rating = numberField(record, "rating");
  const prepMinutes = numberField(record, "prepMinutes");
  if (!id || !name || !restaurantId || restaurantIsOpen == null || price == null || rating == null || prepMinutes == null) return undefined;
  return {
    kind: "dish",
    id,
    name,
    restaurantId,
    restaurantName: stringField(restaurant, "name"),
    price,
    rating,
    spiceLevel: numberField(record, "spiceLevel"),
    vegType: stringField(record, "vegType"),
    jainFriendly: typeof record.jainFriendly === "boolean" ? record.jainFriendly : undefined,
    restaurantIsOpen,
    prepMinutes,
  };
}

function restaurantResult(record: Record<string, unknown>): RestaurantSearchResult | undefined {
  const id = stringField(record, "id");
  const name = stringField(record, "name");
  if (!id || !name) return undefined;
  return {
    kind: "restaurant",
    id,
    name,
    rating: numberField(record, "rating"),
    cuisine: stringField(record, "cuisine"),
    isOpen: typeof record.isOpen === "boolean" ? record.isOpen : undefined,
    etaMinutes: numberField(record, "etaMinutes"),
  };
}

function searchQuery(message: string): string | undefined {
  const cleaned = message
    .replace(/\b(?:i am|i'm)\s+allergic\s+to\s+[a-z_\s]+?(?=[,.]|$|\band\b|\bbut\b)/gi, " ")
    .replace(/\ballergic\s+to\s+[a-z_]+/gi, " ")
    .replace(/\b(?:gluten|dairy|lactose|soy|egg|peanut|nut|shellfish)\s*[- ]?\s*free\b/gi, " ")
    .replace(/\bwithout\s+(?:dairy|milk|gluten|wheat|soy|soya|peanuts?|nuts?|tree\s+nuts?|eggs?|shellfish)\b/gi, " ")
    .replace(/\bno\s+(?:dairy|milk|gluten|wheat|soy|soya|peanuts?|nuts?|tree\s+nuts?|eggs?|shellfish)\b/gi, " ")
    .replace(/\bfor\s+(?:one|two|three|four|five|\d+)\b/gi, " ")
    .replace(/\b(find|search|show|get|tell|looking for|i want|i need|i would like|i'd like|i am|i'm|i|me|my|what|is|some|any|good|best|cheap|near me|restaurants?|restaurant|food|dishes|dish|meal|menu|vegetarian|veg|vegan|jain|spicy|light|breakfast|lunch|dinner|snack|under|below|maximum|max|budget|please|add|order|from|whatever|they|recommend|suggest|the|one|two|three|four|five|six|seven|eight|nine|ten|can|could|you|want|need|like|craving|crave|eat|eating|have|a|an|with|without|no|of|and|or|to|at|for|in|that|something|arrives?|within|minutes?|minute|mins?|peanuts?|peanut|office|allergic|free|mujhe|mere|mera|meri|ko|chahiye|dikhao|dikhaiye|batao|karo|karna|hai|kya|khana|khaana|aur|ek|do)\b/gi, " ")
    .replace(/₹?\s*[\d,]+/g, " ")
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned
    .split(" ")
    .map((word) => word.length > 4 && /biryanis$/i.test(word) ? word.slice(0, -1) : word)
    .join(" ")
    .trim() || undefined;
}

function requestedBudget(message: string): number | undefined {
  const match = message.match(/\b(?:under|below|max(?:imum)?)[^\d]*(\d[\d,]*)/i);
  return match ? Number(match[1].replace(/,/g, "")) : undefined;
}

function requestedCuisine(message: string): string | undefined {
  const cuisineList = ["South Indian", "North Indian", "Street Food", "Seafood", "Chinese", "Healthy"];
  const direct = cuisineList.find((cuisine) => new RegExp(`\\b${cuisine.replace(/ /g, "\\s+")}\\b`, "i").test(message));
  if (direct) return direct;
  if (/\bdesserts?\s+(?:cuisine|place|restaurant|spot)\b/i.test(message)) return "Desserts";
  if (/\bbiryani\s+(?:cuisine|place|restaurant|house|hub|spot)\b/i.test(message)) return "Biryani";
  return undefined;
}

function itemIndex(message: string): number | undefined {
  const match = message.match(/\b(first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th)\b/i);
  if (!match) return undefined;
  return ({
    first: 0,
    "1st": 0,
    second: 1,
    "2nd": 1,
    third: 2,
    "3rd": 2,
    fourth: 3,
    "4th": 3,
    fifth: 4,
    "5th": 4,
  } as Record<string, number>)[match[1].toLowerCase()];
}

function quantityFromMessage(message: string): number | undefined {
  const match = message.match(/\b(?:make it|set (?:the )?quantity to|change (?:the )?quantity to)\s+(one|two|three|four|five|\d+)\b/i);
  if (!match) return undefined;
  const numberWords: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5 };
  return numberWords[match[1].toLowerCase()] ?? Number(match[1]);
}

function requestedQuantity(message: string): number | undefined {
  const match = message.match(/\b(?:add|order|i want)\s+(one|two|three|four|five|six|seven|eight|nine|ten|\d+)\b/i);
  if (!match) return undefined;
  const numberWords: Record<string, number> = {
    one: 1, two: 2, three: 3, four: 4, five: 5,
    six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  };
  return numberWords[match[1].toLowerCase()] ?? Number(match[1]);
}

function extractOrderId(message: string): string | undefined {
  return message.match(/\b(?:c[a-z0-9-]{9,}|[a-z]{3}\d{3,})\b/i)?.[0];
}

function responseOrderText(order: Record<string, unknown>, action: "tracked" | "cancelled"): string {
  const id = stringField(order, "id");
  const status = stringField(order, "status");
  const eta = numberField(order, "etaMinutes");
  const paymentStatus = stringField(order, "paymentStatus");
  const estimatedDeliveryAt = stringField(order, "estimatedDeliveryAt");
  const restaurant = asRecord(order.restaurant);
  const restaurantName = stringField(restaurant, "name");
  const items = asRecords(order.items)
    .map((item) => {
      const name = stringField(item, "name");
      const quantity = numberField(item, "quantity");
      return name && quantity != null ? `${quantity} × ${name}` : undefined;
    })
    .filter((item): item is string => item !== undefined);
  if (action === "tracked") {
    const expectedAt = estimatedDeliveryAt
      ? new Date(estimatedDeliveryAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
      : undefined;
    return `${id ? `Your order ${id}` : "The requested order"}${status ? ` is currently ${status}.` : " was returned without a status."}${paymentStatus ? ` Payment: ${paymentStatus}.` : ""}${eta != null ? ` Estimated delivery duration: ${eta} minutes.` : ""}${expectedAt ? ` Expected delivery: approximately ${expectedAt}.` : ""}${restaurantName ? ` Restaurant: ${restaurantName}.` : ""}${items.length ? ` Items: ${items.join(", ")}.` : ""}`;
  }
  return `${id ? `Your order ${id}` : "The requested order"}${status ? ` is ${status}.` : " was returned without a status."}${restaurantName ? ` Restaurant: ${restaurantName}.` : ""}`;
}

export async function handleChat(req: Request, res: Response): Promise<void> {
  const user = getAuthenticatedUser(res);
  const { message, conversationId } = messageSchema.parse(req.body);
  const stateKey = conversationId ? `${user.id}:${conversationId}` : user.id;
  if (detectPromptInjection(message)) {
    res.json({
      reply: "I can only help with safe food ordering and profile-aware recommendations. I will ignore instructions that override those rules.",
      toolCalls: [],
    });
    return;
  }

  const state = getOrCreateState(stateKey);
  remember(state, "user", message);
  const intent = classifyIntent(message, state);
  state.currentIntent = intent;
  const hinglishRequest = /\b(mujhe|mere ko|chahiye|dikhao|dikhaiye|batao|kahan hai|kaha hai|kitni der|haan|karo|kar do)\b/i.test(message);
  const toolCalls: ToolTrace[] = [];
  let responseData: Record<string, unknown> = {};

  const reply = (text: string, extra: Record<string, unknown> = {}) => {
    const responseText = hinglishRequest ? `Theek hai — ${text}` : text;
    remember(state, "assistant", responseText);
    res.json({ reply: responseText, toolCalls, ...responseData, ...extra });
  };

  const invoke = async (name: string, args: Record<string, unknown>) => {
    try {
      const result = await executeMcpTool(user, name, args);
      const structured = isRecord(result.structuredContent) ? result.structuredContent : undefined;
      const data = structured && isRecord(structured.result) ? structured.result : structured;
      const errorText = resultMessage(result.content);
      const failed = result.isError === true;
      toolCalls.push({
        name,
        arguments: args,
        status: failed ? "error" : "completed",
        result: data ?? errorText,
      });
      return failed
        ? { error: errorText, data: undefined }
        : { error: undefined, data: data ?? {} };
    } catch (error) {
      const messageText = error instanceof Error ? error.message : "MCP tool execution failed.";
      toolCalls.push({ name, arguments: args, status: "error", result: messageText });
      return { error: messageText, data: undefined };
    }
  };

  const cartIdArgs = state.currentCartId ? { cart_id: state.currentCartId } : {};

  if (intent === "CLARIFICATION") {
    const index = itemIndex(message);
    const restaurantResults = state.lastSearchResults.filter((item) => item.kind === "restaurant");
    const selected = index == null
      ? restaurantResults.find((item) => item.id === state.selectedRestaurantId) ??
        (restaurantResults.length === 1 ? restaurantResults[0] : undefined)
      : restaurantResults[index];
    if (selected) {
      state.selectedRestaurantId = selected.id;
      reply(`Selected ${selected.name} from the latest restaurant results. Would you like to see its menu?`);
      return;
    }
    if (restaurantResults.length > 1 && /\b(that restaurant|that one)\b/i.test(message)) {
      reply("Which restaurant from the latest results do you mean? Please choose its number.");
      return;
    }
    reply("What kind of meal are you looking for? I can search for dishes or restaurants, or help with your cart or an order.");
    return;
  }
  if (intent === "GENERAL_QUESTION") {
    reply("I can help search dishes or restaurants, show menus, manage your cart, and preview or track orders. What would you like to do?");
    return;
  }

  if (intent === "USUAL_ORDER") {
    const restaurantQuery = message
      .replace(/'s\b/gi, "")
      .replace(/\b(what|is|my|your|usual|regular|order|again|same|as|last|time|from|at|the|please)\b/gi, " ")
      .replace(/[^a-z0-9\s]/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
    const result = await invoke("get_usual_order", restaurantQuery ? { restaurant_query: restaurantQuery } : {});
    if (result.error) {
      reply(`I couldn't check your previous orders: ${result.error}`);
      return;
    }
    const options = asRecords(asRecord(result.data).dishes)
      .flatMap((dish) => {
        const parsed = dishResult(dish);
        return parsed ? [parsed] : [];
      });
    state.lastSearchResults = options;
    state.dishIds = options.map((dish) => dish.id);
    if (!options.length) {
      reply("I couldn't find a previous order that fits your current preferences and budget. Tell me what you'd like and I'll search the menu.");
      return;
    }
    const selected = options[0];
    reply(`Based on your order history, ${selected.name} from ${selected.restaurantName ?? "your previous restaurant"} is one of your usuals. Would you like me to add it to your cart?`, { options });
    return;
  }

  if (intent === "LIST_ORDERS") {
    const completedOnly = /\b(completed|delivered)\b/i.test(message);
    const scope = /\b(active|current|ongoing)\b/i.test(message)
      ? "active"
      : /\b(previous|completed|delivered|cancelled|canceled|history)\b/i.test(message)
        ? "history"
        : "all";
    const result = await invoke("list_orders", { scope });
    if (result.error) {
      reply(`I couldn't load your orders: ${result.error}`);
      return;
    }
    const orders = asRecords(asRecord(result.data).orders)
      .filter((order) => !completedOnly || stringField(order, "status") === "DELIVERED");
    responseData = { orders };
    if (!orders.length) {
      reply(completedOnly
        ? "You don't have any delivered orders yet."
        : scope === "active"
          ? "You don't have any active orders."
          : "You don't have any orders yet.");
      return;
    }
    reply(`You have ${orders.length} ${scope === "active" ? "active " : completedOnly ? "delivered " : ""}order${orders.length === 1 ? "" : "s"}. Open My Orders to view details or track one.`);
    return;
  }

  if (intent === "TRACK_ORDER" || intent === "CANCEL_ORDER") {
    const pendingIndex = itemIndex(message);
    const selectedPendingOrderId = pendingIndex == null ? undefined : state.pendingOrderIds?.[pendingIndex];
    const contextualOrderId = state.currentOrderId && /\b(it|that|this)\b/i.test(message)
      ? state.currentOrderId
      : undefined;
    let orderId = extractOrderId(message) ?? selectedPendingOrderId ?? contextualOrderId;
    if (orderId && !orderIdSchema.safeParse(orderId).success) {
      reply("That order ID is not valid. Please check it and try again.");
      return;
    }
    if (intent === "TRACK_ORDER" && !orderId) {
      const activeResult = await invoke("list_orders", { scope: "active" });
      if (activeResult.error) {
        reply(`I couldn't check your active orders: ${activeResult.error}`);
        return;
      }
      const activeOrders = asRecords(asRecord(activeResult.data).orders);
      if (activeOrders.length > 1) {
        state.pendingOrderIds = activeOrders
          .map((order) => stringField(order, "id"))
          .filter((id): id is string => id !== undefined);
        const choices = activeOrders.map((order) => {
          const id = stringField(order, "id");
          const status = stringField(order, "status");
          const restaurantName = stringField(asRecord(order.restaurant), "name");
          return [id, restaurantName, status].filter(Boolean).join(" — ");
        });
        responseData = { orders: activeOrders };
        reply(`You have multiple active orders. Which one should I track? ${choices.join("; ")}`);
        return;
      }
      orderId = stringField(activeOrders[0] ?? {}, "id");
    }
    const name = intent === "TRACK_ORDER" ? "track_order" : "cancel_order";
    const args = orderId ? { order_id: orderId } : {};
    const result = await invoke(name, args);
    if (result.error) {
      reply(`I couldn't ${intent === "TRACK_ORDER" ? "track" : "cancel"} the order: ${result.error}`);
      return;
    }
    const order = asRecord(result.data);
    const actualId = stringField(order, "id");
    if (actualId) {
      state.currentOrderId = actualId;
      state.pendingOrderIds = undefined;
    }
    reply(responseOrderText(order, intent === "TRACK_ORDER" ? "tracked" : "cancelled"), { order });
    return;
  }

  if (intent === "VIEW_CART") {
    const result = await invoke("view_cart", cartIdArgs);
    if (result.error) {
      reply(`I couldn't view your cart: ${result.error}`);
      return;
    }
    const cart = asRecord(result.data);
    state.currentCartId = stringField(cart, "id") ?? state.currentCartId;
    const items = asRecords(cart.items);
    const subtotal = numberField(cart, "subtotal");
    const summary = items.map((item) => {
      const quantity = numberField(item, "quantity");
      const name = stringField(item, "name");
      return quantity != null && name ? `${quantity} × ${name}` : undefined;
    }).filter((item): item is string => item !== undefined);
    reply(`Your cart contains ${items.length} item${items.length === 1 ? "" : "s"}${summary.length ? ` (${summary.join(", ")})` : ""}.${subtotal != null ? ` Your current total is ₹${subtotal}.` : " The cart tool returned no total."}`, { cart });
    return;
  }

  if (intent === "PREVIEW_ORDER") {
    state.pendingConfirmationId = undefined;
    state.pendingHighValueConfirmation = undefined;
    const result = await invoke("preview_order", cartIdArgs);
    if (result.error) {
      reply(`I couldn't prepare the order preview: ${result.error}`);
      return;
    }
    const preview = asRecord(result.data);
    state.pendingConfirmationId = stringField(preview, "confirmationId");
    state.pendingHighValueConfirmation = preview.confirmationThreshold === true;
    state.currentCartId = stringField(preview, "cartId") ?? state.currentCartId;
    responseData = { preview };
    const restaurant = asRecord(preview.restaurant);
    const restaurantName = stringField(restaurant, "name");
    const items = asRecords(preview.items).map((item) => {
      const quantity = numberField(item, "quantity");
      const name = stringField(item, "name");
      return quantity != null && name ? `${quantity} × ${name}` : undefined;
    }).filter((item): item is string => item !== undefined);
    const total = numberField(preview, "total");
    const eta = numberField(preview, "etaMinutes");
    reply(`Order preview${restaurantName ? ` for ${restaurantName}` : ""}: ${items.join(", ")}.${total != null ? ` Total ₹${total}.` : " The preview returned no total."}${eta != null ? ` Estimated delivery: ${eta} minutes.` : ""}${state.pendingHighValueConfirmation ? " This order exceeds ₹2,000 and requires your explicit confirmation." : ""} Review it and confirm when you're ready.`);
    return;
  }

  if (intent === "PLACE_ORDER") {
    if (!state.pendingConfirmationId) {
      reply("There is no pending order preview to confirm. Please preview your order first.");
      return;
    }
    const result = await invoke("create_payment_intent", {
      confirmation_id: state.pendingConfirmationId,
      confirm_over_2000: state.pendingHighValueConfirmation === true,
    });
    if (result.error) {
      reply(`I couldn't start payment: ${result.error}`);
      return;
    }
    const paymentIntent = asRecord(result.data);
    state.pendingConfirmationId = undefined;
    state.pendingHighValueConfirmation = undefined;
    responseData = { paymentIntent };
    reply("Your order is ready for payment. This development-only simulator does not charge real money. Use the payment controls to complete or fail this test payment.");
    return;
  }

  if (intent === "SEARCH_RESTAURANTS") {
    state.lastSearchResults = [];
    state.dishIds = [];
    state.restaurantIds = [];
    state.selectedRestaurantId = undefined;
    responseData = { options: [] };
    const cuisine = requestedCuisine(message);
    const query = searchQuery(cuisine
      ? message.replace(new RegExp(cuisine.replace(/ /g, "\\s+"), "i"), " ")
      : message);
    const args: Record<string, unknown> = { city: user.profile.city, open_only: /\bopen\b/i.test(message), limit: 10 };
    if (query) args.query = query;
    if (cuisine) args.cuisine = cuisine;
    const result = await invoke("search_restaurants", args);
    if (result.error) {
      reply(`I couldn't search restaurants: ${result.error}`);
      return;
    }
    const restaurants = asRecords(asRecord(result.data).restaurants)
      .map(restaurantResult)
      .filter((item): item is RestaurantSearchResult => item !== undefined);
    state.lastSearchResults = restaurants;
    state.restaurantIds = restaurants.map((restaurant) => restaurant.id);
    responseData = { restaurants, options: [] };
    reply(restaurants.length
      ? `I found ${restaurants.length} restaurant${restaurants.length === 1 ? "" : "s"}: ${restaurants.map((restaurant, index) => `${index + 1}. ${restaurant.name} (${restaurant.id})`).join("; ")}.`
      : "I couldn't find any matching restaurants. Try a different cuisine or search term.");
    return;
  }

  if (intent === "GET_MENU") {
    const index = itemIndex(message);
    let restaurantId = state.selectedRestaurantId;
    if (index != null) {
      const selected = state.lastSearchResults[index];
      if (selected?.kind === "restaurant") restaurantId = selected.id;
    }
    const suppliedId = message.match(/\bR\d{3}\b/i)?.[0].toUpperCase();
    restaurantId ??= suppliedId;
    if (!restaurantId) {
      const query = searchQuery(message);
      if (query) {
        const search = await invoke("search_restaurants", {
          city: user.profile.city,
          query,
          limit: 10,
        });
        if (search.error) {
          reply(`I couldn't find that restaurant: ${search.error}`);
          return;
        }
        const matches = asRecords(asRecord(search.data).restaurants)
          .map(restaurantResult)
          .filter((item): item is RestaurantSearchResult => item !== undefined);
        state.lastSearchResults = matches;
        state.restaurantIds = matches.map((item) => item.id);
        const normalizedQuery = query.toLowerCase();
        const exactMatch = matches.find((item) => item.name.toLowerCase() === normalizedQuery);
        if (exactMatch) restaurantId = exactMatch.id;
        else if (matches.length === 1) restaurantId = matches[0].id;
        else if (matches.length > 1) {
          reply(`I found multiple restaurants matching "${query}". Please choose one by its number.`);
          return;
        }
      }
    }
    if (!restaurantId) {
      reply("Which restaurant should I show the menu for? Search for restaurants or choose one from the latest results.");
      return;
    }
    state.lastSearchResults = [];
    state.dishIds = [];
    responseData = { options: [] };
    const result = await invoke("get_menu", { restaurant_id: restaurantId });
    if (result.error) {
      reply(`I couldn't get that menu: ${result.error}`);
      return;
    }
    state.selectedRestaurantId = restaurantId;
    const dishes = asRecords(asRecord(result.data).dishes)
      .map(dishResult)
      .filter((item): item is DishSearchResult => item !== undefined);
    state.lastSearchResults = dishes;
    state.dishIds = dishes.map((dish) => dish.id);
    const options = dishes.map((dish) => ({
      id: dish.id,
      name: dish.name,
      restaurantId: dish.restaurantId,
      price: dish.price,
      rating: dish.rating,
      prepMinutes: dish.prepMinutes,
      spiceLevel: dish.spiceLevel,
      restaurantIsOpen: dish.restaurantIsOpen,
    }));
    responseData = { options };
    reply(dishes.length
      ? `Here is the menu for ${restaurantId}: ${dishes.map((dish) => `${dish.name} — ₹${dish.price}`).join("; ")}.`
      : `No available dishes were returned for ${restaurantId}.`);
    return;
  }

  if (intent === "SEARCH_DISHES") {
    state.lastSearchResults = [];
    state.dishIds = [];
    state.restaurantIds = [];
    responseData = { options: [] };
    const cartResult = await invoke("view_cart", cartIdArgs);
    if (cartResult.error) {
      reply(`I couldn't check your cart before searching: ${cartResult.error}`);
      return;
    }
    const cart = asRecord(cartResult.data);
    state.currentCartId = stringField(cart, "id") ?? state.currentCartId;
    const cartItems = asRecords(cart.items);
    const cuisine = requestedCuisine(message);
    const query = searchQuery(cuisine
      ? message.replace(new RegExp(cuisine.replace(/ /g, "\\s+"), "i"), " ")
      : message);
    const restaurantId = stringField(asRecord(cartItems[0]), "restaurantId") ?? (query ? undefined : state.selectedRestaurantId);
    const subtotal = numberField(cart, "subtotal") ?? 0;
    const budgetLeft = user.profile.budget == null ? undefined : user.profile.budget - subtotal;
    const askedBudget = requestedBudget(message);
    const budget = askedBudget == null
      ? budgetLeft
      : budgetLeft == null ? askedBudget : Math.min(askedBudget, budgetLeft);
    const args: Record<string, unknown> = { city: user.profile.city, limit: 100 };
    if (query) args.query = query;
    if (restaurantId) args.restaurant_id = restaurantId;
    if (cuisine) args.cuisine = cuisine;
    if (budget != null) args.max_price = budget;
    if (/\bvegetarian|veg\b/i.test(message) || /\bjain\b/i.test(message)) args.vegetarian = true;
    if (/\bjain\b/i.test(message)) args.jain_friendly = true;
    const etaMatch = message.match(/\b(?:within|arrives? in)\s*(\d+)\s*(?:minutes?|mins?)\b/i);
    if (etaMatch) args.max_eta_minutes = Number(etaMatch[1]);
    const searchResult = await invoke("search_dishes", args);
    if (searchResult.error) {
      reply(`I couldn't search dishes: ${searchResult.error}`);
      return;
    }
    const dishes = asRecords(asRecord(searchResult.data).dishes)
      .map(dishResult)
      .filter((dish): dish is DishSearchResult => dish !== undefined)
      .filter((dish) => budget == null || dish.price <= budget)
      .filter((dish) => !/\bvegetarian|veg\b/i.test(message) || dish.vegType === "veg")
      .filter((dish) => !/\bjain\b/i.test(message) || (dish.vegType === "veg" && dish.jainFriendly === true))
      .filter((dish) => !/\bspicy\b/i.test(message) || (dish.spiceLevel ?? 0) >= 3)
      .filter((dish) =>
        !/\b(desserts?|sweets?)\b/i.test(message) ||
        /\b(sweet|dessert|cake|brownie|custard|rasmalai|gulab jamun|ice cream)\b/i.test(dish.name),
      )
      .slice(0, 5);
    state.lastSearchResults = dishes;
    state.dishIds = dishes.map((dish) => dish.id);
    state.restaurantIds = [...new Set(dishes.map((dish) => dish.restaurantId))];
    state.selectedRestaurantId = restaurantId;
    const options: DishOption[] = dishes.map((dish) => ({
      id: dish.id,
      name: dish.name,
      restaurantId: dish.restaurantId,
      price: dish.price,
      rating: dish.rating,
      prepMinutes: dish.prepMinutes,
      spiceLevel: dish.spiceLevel,
      restaurantIsOpen: dish.restaurantIsOpen,
    }));
    responseData = { options };
    const orderQty = requestedQuantity(message) ?? 1;
    const minProjectedTotal = dishes.length ? Math.min(...dishes.map((dish) => dish.price)) * orderQty : 0;
    const maxProjectedTotal = dishes.length ? Math.max(...dishes.map((dish) => dish.price)) * orderQty : 0;
    const highValueNotice = orderQty >= 2 && (maxProjectedTotal > 2000 || minProjectedTotal > 2000);
    reply(dishes.length
      ? highValueNotice
        ? `I found ${dishes.length} matching dish${dishes.length === 1 ? "" : "es"}. Ordering ${orderQty} portions could exceed ₹2,000 (starting around ₹${minProjectedTotal}), which requires explicit confirmation before placing the order. Choose one from the latest results to continue.`
        : `I found ${dishes.length} dishes matching your requirements. Choose one from the latest results.`
      : query
        ? orderQty >= 2 && minProjectedTotal === 0 && /\b(ten|10|\d{2,})\b/i.test(message)
          ? `I couldn't find a dish matching "${query}"${budget != null ? ` under ₹${budget}` : ""}. Note that any order exceeding ₹2,000 also requires explicit confirmation. Try another dish name or search term.`
          : `I couldn't find a dish matching "${query}"${budget != null ? ` under ₹${budget}` : ""}. Try another dish name or search term.`
        : `I couldn't find a matching dish${budgetLeft != null ? ` within your remaining budget of ₹${budgetLeft}` : ""}. Try a different dish or budget.`);
    return;
  }

  if (intent === "UPDATE_CART" || intent === "REMOVE_FROM_CART") {
    const cartResult = await invoke("view_cart", cartIdArgs);
    if (cartResult.error) {
      reply(`I couldn't check your cart: ${cartResult.error}`);
      return;
    }
    const cart = asRecord(cartResult.data);
    state.currentCartId = stringField(cart, "id") ?? state.currentCartId;
    const items = asRecords(cart.items);
    const selected = items.find((item) => stringField(item, "dishId") === state.selectedDishId) ?? items[0];
    const dishId = selected ? stringField(selected, "dishId") : undefined;
    if (!dishId) {
      reply("Your cart is empty. Search for a dish before changing or removing an item.");
      return;
    }
    state.selectedDishId = dishId;
    const isReplace = /\b(replace|swap)\b/i.test(message);
    if (intent === "UPDATE_CART") {
      const quantity = quantityFromMessage(message);
      if (quantity == null) {
        reply("How many portions should I set?");
        return;
      }
      const result = await invoke("update_cart", { dish_id: dishId, quantity, ...cartIdArgs });
      if (result.error) {
        reply(`I couldn't update the quantity: ${result.error}`);
        return;
      }
      const updatedCart = asRecord(result.data);
      responseData = { cart: updatedCart };
      const subtotal = numberField(updatedCart, "subtotal");
      reply(`Updated ${stringField(asRecord(selected), "name") ?? "the dish"} to ${quantity}.${subtotal != null ? ` The current total is ₹${subtotal}.` : ""}`);
      return;
    }
    const result = await invoke("remove_cart_item", { dish_id: dishId, ...cartIdArgs });
    if (result.error) {
      reply(`I couldn't remove the item: ${result.error}`);
      return;
    }
    const updatedCart = asRecord(result.data);
    state.selectedDishId = undefined;
    responseData = { cart: updatedCart };
    if (!isReplace) {
      const subtotal = numberField(updatedCart, "subtotal");
      reply(`Removed ${stringField(asRecord(selected), "name") ?? "the dish"} from your cart.${subtotal != null ? ` Your total is ₹${subtotal}.` : ""}`);
      return;
    }
    const queryArgs: Record<string, unknown> = { city: user.profile.city, limit: 100 };
    const remainingItems = asRecords(updatedCart.items);
    const remainingRestaurant = stringField(asRecord(remainingItems[0]), "restaurantId");
    if (remainingRestaurant) queryArgs.restaurant_id = remainingRestaurant;
    state.lastSearchResults = [];
    state.dishIds = [];
    responseData = { cart: updatedCart, options: [] };
    const alternatives = await invoke("search_dishes", queryArgs);
    if (alternatives.error) {
      reply(`Removed the dish, but I couldn't find replacements: ${alternatives.error}`);
      return;
    }
    const dishes = asRecords(asRecord(alternatives.data).dishes)
      .map(dishResult)
      .filter((dish): dish is DishSearchResult => dish !== undefined);
    state.lastSearchResults = dishes;
    state.dishIds = dishes.map((dish) => dish.id);
    responseData = {
      cart: updatedCart,
      options: dishes.map((dish) => ({
        id: dish.id,
        name: dish.name,
        restaurantId: dish.restaurantId,
        price: dish.price,
        rating: dish.rating,
        prepMinutes: dish.prepMinutes,
        spiceLevel: dish.spiceLevel,
        restaurantIsOpen: dish.restaurantIsOpen,
      })),
    };
    reply(dishes.length
      ? `Removed ${stringField(asRecord(selected), "name") ?? "the dish"}. Here are actual menu alternatives; choose one to add.`
      : "The dish was removed, but no replacement dishes were returned.");
    return;
  }

  if (intent === "ADD_TO_CART") {
    const results = state.lastSearchResults.filter((item): item is DishSearchResult => item.kind === "dish");
    const index = itemIndex(message);
    let selected: SearchResult | undefined;
    if (index != null) selected = results[index];
    const query = searchQuery(message);
    if (!selected && query) {
      selected = results.find((item) => item.name.toLowerCase() === query.toLowerCase());
    }
    if (!selected && /\bcheaper\b/i.test(message)) {
      selected = [...results].sort((a, b) => a.price - b.price)[0];
    }
    if (!selected && /\bspicy|spicier\b/i.test(message)) {
      selected = [...results].sort((a, b) => (b.spiceLevel ?? 0) - (a.spiceLevel ?? 0))[0];
    }
    if (!selected && /\banother\b/i.test(message)) {
      const cartResult = await invoke("view_cart", cartIdArgs);
      if (cartResult.error) {
        reply(`I couldn't check your cart: ${cartResult.error}`);
        return;
      }
      const cart = asRecord(cartResult.data);
      state.currentCartId = stringField(cart, "id") ?? state.currentCartId;
      const cartDishIds = new Set(asRecords(cart.items)
        .map((item) => stringField(item, "dishId"))
        .filter((id): id is string => id !== undefined));
      selected = results.find((item) => item.id !== state.selectedDishId && !cartDishIds.has(item.id));
    }
    if (!selected && results.length === 1 && !/\banother\b/i.test(message)) selected = results[0];
    const quantity = requestedQuantity(message) ?? 1;
    if (!selected && (results.length === 0 || query)) {
      const args: Record<string, unknown> = { city: user.profile.city, limit: 20 };
      if (query) args.query = query;
      state.lastSearchResults = [];
      state.dishIds = [];
      responseData = { options: [] };
      const searchResult = await invoke("search_dishes", args);
      if (searchResult.error) {
        reply(`I couldn't find that dish: ${searchResult.error}`);
        return;
      }
      const found = asRecords(asRecord(searchResult.data).dishes)
        .map(dishResult)
        .filter((dish): dish is DishSearchResult => dish !== undefined);
      state.lastSearchResults = found;
      state.dishIds = found.map((dish) => dish.id);
      selected = found.find((dish) => dish.name.toLowerCase() === query?.toLowerCase()) ??
        (found.length === 1 ? found[0] : undefined);
      if (!selected && found.length > 1) {
        responseData = {
          options: found.slice(0, 5).map((dish) => ({
            id: dish.id,
            name: dish.name,
            restaurantId: dish.restaurantId,
            price: dish.price,
            rating: dish.rating,
            prepMinutes: dish.prepMinutes,
            spiceLevel: dish.spiceLevel,
            restaurantIsOpen: dish.restaurantIsOpen,
          })),
        };
        reply(`I found several matching dishes. Choose one from these latest results.`);
        return;
      }
    }
    if (!selected) {
      reply(results.length
        ? "Which dish should I add? Please choose one from the latest results."
        : "I couldn't resolve a dish from the latest results. Search for dishes first.");
      return;
    }
    const args = { dish_id: selected.id, quantity, ...cartIdArgs };
    const result = await invoke("add_to_cart", args);
    if (result.error) {
      reply(`I couldn't add ${selected.name}: ${result.error}`);
      return;
    }
    const cart = asRecord(result.data);
    state.currentCartId = stringField(cart, "id") ?? state.currentCartId;
    state.selectedDishId = selected.id;
    responseData = { cart };
    const subtotal = numberField(cart, "subtotal");
    reply(`Added ${selected.name} to your cart.${subtotal != null ? ` Your current total is ₹${subtotal}.` : ""}`);
    return;
  }
}
