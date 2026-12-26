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
  | "TRACK_ORDER"
  | "CANCEL_ORDER"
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
  prepMinutes: number;
};

type RestaurantSearchResult = {
  kind: "restaurant";
  id: string;
  name: string;
  rating?: number;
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
  pendingConfirmationId?: string;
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
};

const states = new Map<string, ConversationState>();
const messageSchema = z.object({ message: z.string().trim().min(1).max(2000) });
const orderIdSchema = z.string().cuid();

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

  if (/\b(cancel|stop)\b.*\border\b|\border\b.*\b(cancel|stop)\b/.test(text) ||
      (state.currentOrderId && /\b(cancel|stop)\s+(it|that|this)\b/.test(text))) return "CANCEL_ORDER";
  if ((/\b(track|tracking|status|where is|where's|previous order|latest order)\b/.test(text) && /\border\b/.test(text)) ||
      (state.currentOrderId && /\b(track|tracking|status|where is|where's)\b.*\b(it|that|this)\b/.test(text))) {
    return "TRACK_ORDER";
  }
  if (/\b(cart|total|subtotal)\b/.test(text) &&
      (/\b(show|view|what|in|total|subtotal|check|see)\b/.test(text) || /\bwhat'?s\b/.test(text))) {
    return "VIEW_CART";
  }
  if (/\b(menu|menu card)\b/.test(text)) return "GET_MENU";
  if (state.lastSearchResults.some((item) => item.kind === "restaurant") &&
      /\b(first|second|third|1st|2nd|3rd|that one|that restaurant)\b/.test(text)) {
    return "CLARIFICATION";
  }
  if (/\b(replace|swap|remove|delete|take out)\b/.test(text)) return "REMOVE_FROM_CART";
  if (/\b(make it|set (?:the )?quantity|change (?:the )?quantity|increase|decrease)\b/.test(text)) {
    return "UPDATE_CART";
  }
  if (state.pendingConfirmationId && /^(?:yes(?:,?\s+confirm)?|yep|yeah|confirm|go ahead|do it|proceed)[\s.!]*$/i.test(message.trim())) {
    return "PLACE_ORDER";
  }
  if (/\b(preview|checkout|place (?:(?:my|the|an?) )?order|order it)\b/.test(text)) return "PREVIEW_ORDER";
  if (/^(something nice|surprise me|what do you recommend|recommend something|find food|food|lunch|dinner|breakfast)[?.!]*$/i.test(message.trim())) {
    return "CLARIFICATION";
  }
  if (/\b(add|put|choose|select)\b/.test(text) ||
      (state.lastSearchResults.length > 0 && /\b(first|second|third|cheaper|spicier|spicy one|another)\b/.test(text))) {
    return "ADD_TO_CART";
  }
  if (/\b(restaurants?|places to eat|near me)\b/.test(text)) return "SEARCH_RESTAURANTS";
  if (/\b(food|dish|dishes|meal|cuisine|spicy|vegetarian|vegan|jain|under|below|budget)\b/.test(text)) {
    return "SEARCH_DISHES";
  }
  if (/^(find|search|recommend|looking for|i want|i need)\b/.test(text)) return "SEARCH_DISHES";
  if (/^(what|how|why|when|where|who|can|do|is|are|tell me)\b/.test(text)) return "GENERAL_QUESTION";
  return "CLARIFICATION";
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
  const price = numberField(record, "price");
  const rating = numberField(record, "rating");
  const prepMinutes = numberField(record, "prepMinutes");
  if (!id || !name || !restaurantId || price == null || rating == null || prepMinutes == null) return undefined;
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
  };
}

function searchQuery(message: string): string | undefined {
  const query = message
    .replace(/\b(find|search|show|get|tell|looking for|i want|i need|me|my|what|is|some|good|best|cheap|near me|restaurants?|restaurant|food|dishes|dish|meal|menu|vegetarian|vegan|jain|spicy|under|below|maximum|max|budget|please|add|the|one|two|three|four|five|at|for|in|an?)\b/gi, " ")
    .replace(/₹?\s*[\d,]+/g, " ")
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return query || undefined;
}

function requestedBudget(message: string): number | undefined {
  const match = message.match(/\b(?:under|below|max(?:imum)?)[^\d]*(\d[\d,]*)/i);
  return match ? Number(match[1].replace(/,/g, "")) : undefined;
}

function itemIndex(message: string): number | undefined {
  const match = message.match(/\b(first|second|third|1st|2nd|3rd)\b/i);
  if (!match) return undefined;
  return ({ first: 0, "1st": 0, second: 1, "2nd": 1, third: 2, "3rd": 2 } as Record<string, number>)[match[1].toLowerCase()];
}

function quantityFromMessage(message: string): number | undefined {
  const match = message.match(/\b(?:make it|set (?:the )?quantity to|change (?:the )?quantity to)\s+(one|two|three|four|five|\d+)\b/i);
  if (!match) return undefined;
  const numberWords: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5 };
  return numberWords[match[1].toLowerCase()] ?? Number(match[1]);
}

function requestedQuantity(message: string): number | undefined {
  const match = message.match(/\b(?:add|order|i want)\s+(one|two|three|four|five|\d+)\b/i);
  if (!match) return undefined;
  const numberWords: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5 };
  return numberWords[match[1].toLowerCase()] ?? Number(match[1]);
}

function extractOrderId(message: string): string | undefined {
  return message.match(/\bc[a-z0-9-]{9,}\b/i)?.[0];
}

function responseOrderText(order: Record<string, unknown>, action: "tracked" | "cancelled"): string {
  const id = stringField(order, "id");
  const status = stringField(order, "status");
  const eta = numberField(order, "etaMinutes");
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
    return `${id ? `Your order ${id}` : "The requested order"}${status ? ` is currently ${status}.` : " was returned without a status."}${eta != null ? ` Latest delivery estimate: ${eta} minutes.` : ""}${restaurantName ? ` Restaurant: ${restaurantName}.` : ""}${items.length ? ` Items: ${items.join(", ")}.` : ""}`;
  }
  return `${id ? `Your order ${id}` : "The requested order"}${status ? ` is ${status}.` : " was returned without a status."}${restaurantName ? ` Restaurant: ${restaurantName}.` : ""}`;
}

export async function handleChat(req: Request, res: Response): Promise<void> {
  const user = getAuthenticatedUser(res);
  const { message } = messageSchema.parse(req.body);
  if (detectPromptInjection(message)) {
    res.json({
      reply: "I can only help with safe food ordering and profile-aware recommendations. I will ignore instructions that override those rules.",
      toolCalls: [],
    });
    return;
  }

  const state = states.get(user.id) ?? createState();
  states.set(user.id, state);
  remember(state, "user", message);
  const intent = classifyIntent(message, state);
  state.currentIntent = intent;
  const toolCalls: ToolTrace[] = [];
  let responseData: Record<string, unknown> = {};

  const reply = (text: string, extra: Record<string, unknown> = {}) => {
    remember(state, "assistant", text);
    res.json({ reply: text, toolCalls, ...responseData, ...extra });
  };

  const invoke = async (name: string, args: Record<string, unknown>) => {
    try {
      const result = await executeMcpTool(user, name, args);
      const data = isRecord(result.structuredContent) ? result.structuredContent : undefined;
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

  if (intent === "TRACK_ORDER" || intent === "CANCEL_ORDER") {
    const contextualOrderId = state.currentOrderId && /\b(it|that|this)\b/i.test(message)
      ? state.currentOrderId
      : undefined;
    const orderId = extractOrderId(message) ?? contextualOrderId;
    if (orderId && !orderIdSchema.safeParse(orderId).success) {
      reply("That order ID is not valid. Please check it and try again.");
      return;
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
    if (actualId) state.currentOrderId = actualId;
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
    const result = await invoke("preview_order", cartIdArgs);
    if (result.error) {
      reply(`I couldn't prepare the order preview: ${result.error}`);
      return;
    }
    const preview = asRecord(result.data);
    state.pendingConfirmationId = stringField(preview, "confirmationId");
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
    reply(`Order preview${restaurantName ? ` for ${restaurantName}` : ""}: ${items.join(", ")}.${total != null ? ` Total ₹${total}.` : " The preview returned no total."}${eta != null ? ` Estimated delivery: ${eta} minutes.` : ""} Review it and confirm when you're ready.`);
    return;
  }

  if (intent === "PLACE_ORDER") {
    if (!state.pendingConfirmationId) {
      reply("There is no pending order preview to confirm. Please preview your order first.");
      return;
    }
    const result = await invoke("place_order", { confirmation_id: state.pendingConfirmationId });
    if (result.error) {
      state.pendingConfirmationId = undefined;
      reply(`I couldn't place the order: ${result.error}`);
      return;
    }
    const order = asRecord(result.data);
    state.pendingConfirmationId = undefined;
    state.currentOrderId = stringField(order, "id");
    state.currentCartId = undefined;
    const total = numberField(order, "total");
    reply(`${responseOrderText(order, "tracked")}${total != null ? ` Total: ₹${total}.` : ""}`, { order });
    return;
  }

  if (intent === "SEARCH_RESTAURANTS") {
    state.lastSearchResults = [];
    state.dishIds = [];
    state.restaurantIds = [];
    state.selectedRestaurantId = undefined;
    responseData = { options: [] };
    const query = searchQuery(message);
    const args: Record<string, unknown> = { city: user.profile.city, open_only: /\bopen\b/i.test(message), limit: 10 };
    if (query) args.query = query;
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
    const restaurantId = stringField(asRecord(cartItems[0]), "restaurantId") ?? state.selectedRestaurantId;
    const subtotal = numberField(cart, "subtotal") ?? 0;
    const budgetLeft = user.profile.budget == null ? undefined : user.profile.budget - subtotal;
    const askedBudget = requestedBudget(message);
    const budget = askedBudget == null
      ? budgetLeft
      : budgetLeft == null ? askedBudget : Math.min(askedBudget, budgetLeft);
    const args: Record<string, unknown> = { city: user.profile.city, limit: 100 };
    const query = searchQuery(message);
    if (query) args.query = query;
    if (restaurantId) args.restaurant_id = restaurantId;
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
      .filter((dish) => !/\bdessert\b/i.test(message) || /sweet|dessert|cake|gulab|ice/i.test(dish.name))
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
    }));
    responseData = { options };
    reply(dishes.length
      ? `I found ${dishes.length} dishes matching your requirements. Choose one from the latest results.`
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
