"use client";

import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { Bell, Bot, ChevronRight, CircleUserRound, Clock3, LogOut, Menu, Mic, Minus, Plus, Send, ShoppingBag, Sparkles, UtensilsCrossed, Volume2 } from "lucide-react";

type PaymentIntent = { paymentId: string; provider: string; amount: number; status: string; label: string };
type Message = { role: "user" | "assistant"; text: string; tools?: string[]; paymentIntent?: PaymentIntent };
type DishOption = { id: string; name: string; price: number; prepMinutes: number; rating: number; restaurantIsOpen: boolean };
type RestaurantOption = { id: string; name: string; cuisine?: string; rating?: number; isOpen?: boolean; etaMinutes?: number };
type Cart = { id?: string; restaurant: { id: string; name: string } | null; items: Array<{ dishId: string; name: string; quantity: number; unitPrice: number }>; subtotal: number };
type GroupCart = Cart & { id: string };
type GroupCartSummary = { shareToken: string; expiresAt: string; role: "OWNER" | "MEMBER"; ownerName: string; memberCount: number; cart: GroupCart };
type Preview = { confirmationId: string; restaurant: { name: string }; items: Array<{ name: string; quantity: number; unitPrice: number }>; subtotal: number; etaMinutes: number; confirmationThreshold: boolean };
type Order = {
  id: string;
  status: string;
  paymentStatus: string;
  subtotal: number;
  total: number;
  etaMinutes: number;
  createdAt: string;
  estimatedDeliveryAt: string | null;
  deliveredAt: string | null;
  restaurant: { id: string; name: string };
  items: Array<{ name: string; quantity: number; unitPrice: number }>;
  statusHistory: Array<{ status: string; createdAt: string }>;
  isGroupOrder?: boolean;
  accessRole?: "OWNER" | "MEMBER";
  groupOwnerName?: string | null;
  groupMemberCount?: number;
};
type AppNotification = { id: string; title: string; message: string; type: string; isRead: boolean; createdAt: string };
type SavedConversation = { id: string; title: string; updatedAt: string };
type UserProfile = { diet: "any" | "veg" | "egg" | "eggetarian" | "nonveg" | "jain"; allergens: string[]; city: string; address: string; budget: number | null; lat: number | null; lng: number | null };
type AuthForm = { name: string; email: string; password: string; diet: UserProfile["diet"]; allergens: string; city: string; address: string; budget: string };
type BrowserSpeechRecognition = {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
};
type SpeechWindow = Window & {
  SpeechRecognition?: new () => BrowserSpeechRecognition;
  webkitSpeechRecognition?: new () => BrowserSpeechRecognition;
};

const API = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3000";
const PENDING_ORDER_TTL_MS = 30 * 60_000;
const orderStages = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];

function formatDateTime(value: string) {
  return new Date(value).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

function statusLabel(status: string) {
  return status.replaceAll("_", " ").toLowerCase().replace(/\b\w/g, (character) => character.toUpperCase());
}

function displayName(name?: string | null, email?: string | null) {
  const savedName = name?.trim();
  if (savedName) return savedName;
  const username = email?.split("@")[0]?.split(/[._-]+/).filter(Boolean).map((part) =>
    `${part.charAt(0).toUpperCase()}${part.slice(1)}`,
  ).join(" ");
  return username || "Your profile";
}

function groupStorageKey(userId: string) {
  return `twiggy-group-order:${userId}`;
}

function statusDescription(status: string) {
  const descriptions: Record<string, string> = {
    PLACED: "Payment verified and order sent to the restaurant.",
    ACCEPTED: "The restaurant has accepted your order.",
    PREPARING: "The restaurant is preparing your food.",
    OUT_FOR_DELIVERY: "Your order has been picked up for delivery.",
    DELIVERED: "Your order has been delivered.",
  };
  return descriptions[status] ?? "Order status updated.";
}

export default function Home() {
  const [token, setToken] = useState("");
  const [tokenStatus, setTokenStatus] = useState<"loading" | "ready" | "error" | "signed-out">("loading");
  const [tokenRetry, setTokenRetry] = useState(0);
  const [tokenError, setTokenError] = useState("");
  const [authMode, setAuthMode] = useState<"login" | "register">("login");
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState("");
  const [profileError, setProfileError] = useState("");
  const [profileSaving, setProfileSaving] = useState(false);
  const [voiceError, setVoiceError] = useState("");
  const [isListening, setIsListening] = useState(false);
  const [timeSuggestions, setTimeSuggestions] = useState<DishOption[]>([]);
  const [groupShareToken, setGroupShareToken] = useState("");
  const [groupRole, setGroupRole] = useState<"OWNER" | "MEMBER" | null>(null);
  const [groupOwnerName, setGroupOwnerName] = useState("");
  const [groupCarts, setGroupCarts] = useState<GroupCartSummary[]>([]);
  const [groupJoinInput, setGroupJoinInput] = useState("");
  const [groupCart, setGroupCart] = useState<GroupCart | null>(null);
  const [groupDishQuery, setGroupDishQuery] = useState("");
  const [groupDishResults, setGroupDishResults] = useState<DishOption[]>([]);
  const [groupNotice, setGroupNotice] = useState("");
  const [groupBusy, setGroupBusy] = useState(false);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [accountId, setAccountId] = useState("");
  const [accountName, setAccountName] = useState("");
  const [accountEmail, setAccountEmail] = useState("");
  const [authForm, setAuthForm] = useState<AuthForm>({
    name: "", email: "", password: "", diet: "veg", allergens: "peanut", city: "Bengaluru", address: "", budget: "500",
  });
  const [messages, setMessages] = useState<Message[]>([{ role: "assistant", text: "Hi! I’m Genie. Tell me what you’re craving, and I’ll find something that fits your dietary and budget preferences." }]);
  const [conversations, setConversations] = useState<SavedConversation[]>([]);
  const [currentConversationId, setCurrentConversationId] = useState<string | null>(null);
  const [conversationError, setConversationError] = useState("");
  const [input, setInput] = useState("");
  const [cart, setCart] = useState<Cart | null>(null);
  const [options, setOptions] = useState<DishOption[]>([]);
  const [restaurantOptions, setRestaurantOptions] = useState<RestaurantOption[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [paymentBusy, setPaymentBusy] = useState(false);
  const [activeView, setActiveView] = useState<"chat" | "orders" | "profile">("chat");
  const [orders, setOrders] = useState<Order[]>([]);
  const [orderTab, setOrderTab] = useState<"ACTIVE" | "DELIVERED" | "CANCELLED">("ACTIVE");
  const [trackedOrderId, setTrackedOrderId] = useState<string | null>(null);
  const [expandedOrderId, setExpandedOrderId] = useState<string | null>(null);
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [ordersError, setOrdersError] = useState("");
  const [trackingError, setTrackingError] = useState("");
  const [clock, setClock] = useState(0);
  const [loading, setLoading] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [cartOpen, setCartOpen] = useState(false);
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const speechRecognizerRef = useRef<BrowserSpeechRecognition | null>(null);
  const speechSubmittedRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    const inviteToken = new URLSearchParams(window.location.search).get("group");

    async function initializeToken() {
      setTokenStatus("loading");
      setTokenError("");
      if (inviteToken && !cancelled) {
        setGroupJoinInput(inviteToken);
        setActiveView("profile");
      }
      try {
        const saved = localStorage.getItem("twiggy-token");
        const response = await fetch(`${API}/api/profile`, {
          headers: saved ? { Authorization: `Bearer ${saved}` } : {},
          credentials: "include",
        });
        if (response.status === 401) {
          localStorage.removeItem("twiggy-token");
          if (!cancelled) setTokenStatus("signed-out");
          return;
        }
        const data = await response.json() as { id?: string; email?: string | null; name?: string | null; profile?: UserProfile; token?: string; message?: string };
        if (!response.ok || !data.profile) throw new Error(data.message || `Backend returned ${response.status}.`);
        const activeToken = data.token ?? saved;
        if (!activeToken) throw new Error("The backend did not return a session token.");
        if (!cancelled) {
          localStorage.setItem("twiggy-token", activeToken);
          setToken(activeToken);
          setAccountId(data.id ?? "");
          setProfile(data.profile);
          setAccountName(displayName(data.name, data.email));
          setAccountEmail(data.email ?? "");
          setTokenStatus("ready");
        }
      } catch (error) {
        if (!cancelled) {
          setTokenStatus("error");
          setTokenError(error instanceof Error
            ? `Could not connect to the backend at ${API}: ${error.message}`
            : `Could not connect to the backend at ${API}.`);
        }
      }
    }

    void initializeToken();
    return () => { cancelled = true; };
  }, [tokenRetry]);

  useEffect(() => {
    const chatScroll = chatScrollRef.current;
    if (chatScroll) chatScroll.scrollTo({ top: chatScroll.scrollHeight, behavior: "smooth" });
  }, [messages, loading]);

  useEffect(() => {
    if (!token) return;
    fetch(`${API}/api/cart`, { headers: { Authorization: `Bearer ${token}` } })
      .then((response) => response.json())
      .then((data) => { if (data.items) setCart(data); })
      .catch(() => undefined);
    fetch(`${API}/api/suggestions`, { headers: { Authorization: `Bearer ${token}` } })
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || "Could not load suggestions.");
        setTimeSuggestions((data.dishes ?? []).map((dish: {
          id: string;
          name: string;
          price: number;
          prepMinutes: number;
          rating: number;
          restaurant?: { isOpen?: boolean };
        }) => ({
          id: dish.id,
          name: dish.name,
          price: dish.price,
          prepMinutes: dish.prepMinutes,
          rating: dish.rating,
          restaurantIsOpen: dish.restaurant?.isOpen ?? false,
        })));
      })
      .catch(() => setTimeSuggestions([]));
  }, [token]);

  const refreshGroupCarts = useCallback(async () => {
    if (!token) return;
    const response = await fetch(`${API}/api/group-carts`, { headers: { Authorization: `Bearer ${token}` } });
    const data = await response.json() as { groupCarts?: GroupCartSummary[] };
    if (response.ok) setGroupCarts(data.groupCarts ?? []);
  }, [token]);

  useEffect(() => {
    if (!token || !accountId) return;
    let cancelled = false;
    fetch(`${API}/api/group-carts`, { headers: { Authorization: `Bearer ${token}` } })
      .then(async (response) => {
        const data = await response.json() as { groupCarts?: GroupCartSummary[] };
        if (!response.ok || cancelled) return;
        const list = data.groupCarts ?? [];
        setGroupCarts(list);
        if (new URLSearchParams(window.location.search).has("group")) return;
        const storageKey = groupStorageKey(accountId);
        const savedShareToken = localStorage.getItem(storageKey);
        const active = (savedShareToken ? list.find((entry) => entry.shareToken === savedShareToken) : undefined) ?? list[0];
        if (savedShareToken && !list.some((entry) => entry.shareToken === savedShareToken)) {
          localStorage.removeItem(storageKey);
        }
        if (active) {
          setGroupShareToken(active.shareToken);
          setGroupRole(active.role);
          setGroupOwnerName(active.ownerName);
          setGroupJoinInput(active.shareToken);
          setGroupCart(active.cart);
          localStorage.setItem(storageKey, active.shareToken);
        }
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [token, accountId]);

  useEffect(() => {
    if (!token || !accountId || !groupShareToken || activeView !== "profile") return;
    let cancelled = false;
    const refreshGroupCart = async () => {
      try {
        const response = await fetch(`${API}/api/group-carts/${encodeURIComponent(groupShareToken)}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const data = await response.json() as { cart?: GroupCart; role?: "OWNER" | "MEMBER"; ownerName?: string; message?: string };
        if (response.status === 403 || response.status === 404) {
          localStorage.removeItem(groupStorageKey(accountId));
          if (!cancelled) {
            setGroupShareToken("");
            setGroupRole(null);
            setGroupOwnerName("");
            setGroupCart(null);
            setGroupNotice(data.message || "This group order is no longer available.");
            void refreshGroupCarts();
          }
          return;
        }
        if (!response.ok || !data.cart) throw new Error(data.message || "Could not refresh the group order.");
        if (!cancelled) {
          setGroupCart(data.cart);
          if (data.role) setGroupRole(data.role);
          if (data.ownerName) setGroupOwnerName(data.ownerName);
        }
      } catch (error) {
        if (!cancelled) setGroupNotice(error instanceof Error ? error.message : "Could not refresh the group order.");
      }
    };
    const interval = window.setInterval(() => void refreshGroupCart(), 5000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [token, accountId, groupShareToken, activeView, refreshGroupCarts]);

  const refreshOrders = useCallback(async () => {
    if (!token) return;
    const response = await fetch(`${API}/api/orders`, { headers: { Authorization: `Bearer ${token}` } });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || "Could not load orders.");
    setOrders(data.orders ?? []);
    setOrdersError("");
  }, [token]);

  const refreshNotifications = useCallback(async () => {
    if (!token) return;
    const response = await fetch(`${API}/api/notifications`, { headers: { Authorization: `Bearer ${token}` } });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || "Could not load notifications.");
    setNotifications(data.notifications ?? []);
  }, [token]);

  const refreshConversations = useCallback(async () => {
    if (!token) return;
    const response = await fetch(`${API}/api/conversations`, { headers: { Authorization: `Bearer ${token}` } });
    const data = await response.json() as { conversations?: SavedConversation[]; message?: string };
    if (!response.ok) throw new Error(data.message || "Could not load recent chats.");
    setConversations(data.conversations ?? []);
    setConversationError("");
  }, [token]);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    fetch(`${API}/api/conversations`, { headers: { Authorization: `Bearer ${token}` } })
      .then(async (response) => {
        const data = await response.json() as { conversations?: SavedConversation[]; message?: string };
        if (!response.ok) throw new Error(data.message || "Could not load recent chats.");
        if (!cancelled) {
          setConversations(data.conversations ?? []);
          setConversationError("");
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setConversationError(error instanceof Error ? error.message : "Could not load recent chats.");
        }
      });
    return () => { cancelled = true; };
  }, [token]);

  async function appendAssistantMessage(text: string) {
    setMessages((current) => [...current, { role: "assistant", text }]);
    if (!token || !currentConversationId) return;
    try {
      const response = await fetch(`${API}/api/conversations/${encodeURIComponent(currentConversationId)}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ text }),
      });
      const data = await response.json() as { message?: string };
      if (!response.ok) throw new Error(data.message || "Could not save the chat update.");
      await refreshConversations();
    } catch (error) {
      setConversationError(error instanceof Error ? error.message : "Could not save the chat update.");
    }
  }

  useEffect(() => {
    if (!token || activeView !== "orders") return;
    let cancelled = false;
    void (async () => {
      try {
        await refreshOrders();
      } catch (error) {
        if (!cancelled) setOrdersError(error instanceof Error ? error.message : "Could not load orders.");
      }
      try {
        await refreshNotifications();
      } catch (error) {
        if (!cancelled) setOrdersError(error instanceof Error ? error.message : "Could not load notifications.");
      }
    })();
    return () => { cancelled = true; };
  }, [token, activeView, refreshOrders, refreshNotifications]);

  useEffect(() => {
    const initial = window.setTimeout(() => setClock(Date.now()), 0);
    const timer = window.setInterval(() => setClock(Date.now()), 30_000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, []);

  const activeTrackedOrderId = trackedOrderId && (() => {
    if (clock === 0) return true;
    const trackedOrder = orders.find((order) => order.id === trackedOrderId);
    if (
      trackedOrder?.paymentStatus === "PENDING" &&
      clock >= new Date(trackedOrder.createdAt).getTime() + PENDING_ORDER_TTL_MS
    ) {
      return false;
    }
    return true;
  })() ? trackedOrderId : null;

  useEffect(() => {
    if (!token || !activeTrackedOrderId) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`${API}/api/orders/${encodeURIComponent(activeTrackedOrderId)}/events`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        if (!response.ok) {
          const data = await response.json();
          throw new Error(data.message || "Could not start live tracking.");
        }
        if (!response.body) throw new Error("Live tracking is unavailable in this browser.");
        setTrackingError("");
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffered = "";
        while (!controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffered += decoder.decode(value, { stream: true });
          const blocks = buffered.split(/\r?\n\r?\n/);
          buffered = blocks.pop() ?? "";
          for (const block of blocks) {
            if (!block.includes("event: order")) continue;
            const dataLine = block.split(/\r?\n/).find((line) => line.startsWith("data: "));
            if (!dataLine) continue;
            const order = JSON.parse(dataLine.slice(6)) as Order;
            setOrders((current) => [
              order,
              ...current.filter((candidate) => candidate.id !== order.id),
            ]);
            setTrackingError("");
            void refreshNotifications().catch((error: unknown) => {
              setTrackingError(error instanceof Error ? error.message : "Could not refresh notifications.");
            });
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setTrackingError(error instanceof Error ? error.message : "Live tracking disconnected.");
        }
      }
    })();
    return () => controller.abort();
  }, [token, activeTrackedOrderId, refreshNotifications]);

  async function submitAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAuthBusy(true);
    setAuthError("");
    try {
      const isRegister = authMode === "register";
      const response = await fetch(`${API}/api/auth/${isRegister ? "register" : "login"}`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(isRegister ? {
          name: authForm.name,
          email: authForm.email,
          password: authForm.password,
          profile: {
            diet: authForm.diet,
            allergens: authForm.allergens.split(",").map((item) => item.trim()).filter(Boolean),
            city: authForm.city,
            address: authForm.address,
            budget: Number(authForm.budget),
          },
        } : { email: authForm.email, password: authForm.password }),
      });
      const data = await response.json() as {
        token?: string;
        user?: { id?: string; email?: string | null; name?: string | null; profile?: UserProfile };
        message?: string;
      };
      if (!response.ok || !data.token || !data.user?.profile) throw new Error(data.message || "Could not authenticate.");
      localStorage.setItem("twiggy-token", data.token);
      setToken(data.token);
      setAccountId(data.user.id ?? "");
      setProfile(data.user.profile);
      setAccountName(displayName(data.user.name, data.user.email ?? authForm.email));
      setAccountEmail(data.user.email ?? authForm.email);
      setTokenStatus("ready");
      setActiveView(new URLSearchParams(window.location.search).has("group") ? "profile" : "chat");
      setAuthForm((current) => ({ ...current, password: "" }));
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Could not authenticate.");
    } finally {
      setAuthBusy(false);
    }
  }

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token || !profile) return;
    setProfileSaving(true);
    setProfileError("");
    try {
      const response = await fetch(`${API}/api/profile`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ ...profile, name: accountName }),
      });
      const data = await response.json() as { name?: string | null; profile?: UserProfile; message?: string };
      if (!response.ok || !data.profile) throw new Error(data.message || "Could not save profile.");
      setProfile(data.profile);
      setAccountName(displayName(data.name, accountEmail));
    } catch (error) {
      setProfileError(error instanceof Error ? error.message : "Could not save profile.");
    } finally {
      setProfileSaving(false);
    }
  }

  async function createGroupOrder() {
    if (!token || !accountId) return;
    setGroupBusy(true);
    setGroupNotice("");
    try {
      const response = await fetch(`${API}/api/group-carts`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(cart?.id ? { cartId: cart.id } : {}),
      });
      const data = await response.json() as { shareToken?: string; role?: "OWNER" | "MEMBER"; ownerName?: string; cart?: GroupCart; message?: string };
      if (!response.ok || !data.shareToken || !data.cart) throw new Error(data.message || "Could not create a group order.");
      setGroupShareToken(data.shareToken);
      setGroupRole(data.role ?? "OWNER");
      setGroupOwnerName(data.ownerName ?? accountName);
      localStorage.setItem(groupStorageKey(accountId), data.shareToken);
      setGroupJoinInput(data.shareToken);
      setGroupCart(data.cart);
      void refreshGroupCarts();
      setGroupNotice("Group order link created. Share it with people who should contribute.");
    } catch (error) {
      setGroupNotice(error instanceof Error ? error.message : "Could not create a group order.");
    } finally {
      setGroupBusy(false);
    }
  }

  async function joinGroupOrder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token || !accountId) return;
    setGroupBusy(true);
    setGroupNotice("");
    try {
      const response = await fetch(`${API}/api/group-carts/join`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ shareToken: groupJoinInput.trim() }),
      });
      const data = await response.json() as { shareToken?: string; role?: "OWNER" | "MEMBER"; ownerName?: string; cart?: GroupCart; message?: string };
      if (!response.ok || !data.shareToken || !data.cart) throw new Error(data.message || "Could not join the group order.");
      setGroupShareToken(data.shareToken);
      setGroupRole(data.role ?? "MEMBER");
      setGroupOwnerName(data.ownerName ?? "");
      localStorage.setItem(groupStorageKey(accountId), data.shareToken);
      setGroupCart(data.cart);
      void refreshGroupCarts();
      setGroupNotice("You joined the group order. Added dishes are checked against every member's restrictions.");
    } catch (error) {
      setGroupNotice(error instanceof Error ? error.message : "Could not join the group order.");
    } finally {
      setGroupBusy(false);
    }
  }

  async function searchGroupDishes(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token || !groupDishQuery.trim()) return;
    setGroupBusy(true);
    setGroupNotice("");
    try {
      const response = await fetch(`${API}/api/dishes/search?q=${encodeURIComponent(groupDishQuery)}&limit=20`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await response.json() as { dishes?: Array<{ id: string; name: string; price: number; prepMinutes: number; rating: number; restaurant?: { isOpen?: boolean } }>; message?: string };
      if (!response.ok) throw new Error(data.message || "Could not search dishes.");
      setGroupDishResults((data.dishes ?? []).map((dish) => ({
        id: dish.id,
        name: dish.name,
        price: dish.price,
        prepMinutes: dish.prepMinutes,
        rating: dish.rating,
        restaurantIsOpen: dish.restaurant?.isOpen ?? false,
      })));
    } catch (error) {
      setGroupNotice(error instanceof Error ? error.message : "Could not search dishes.");
    } finally {
      setGroupBusy(false);
    }
  }

  async function addDishToGroup(dishId: string) {
    if (!token || !groupShareToken) return;
    setGroupBusy(true);
    setGroupNotice("");
    try {
      const response = await fetch(`${API}/api/group-carts/${encodeURIComponent(groupShareToken)}/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ dishId, quantity: 1 }),
      });
      const data = await response.json() as { cart?: GroupCart; message?: string };
      if (!response.ok || !data.cart) throw new Error(data.message || "Could not add the dish.");
      setGroupCart(data.cart);
      setGroupNotice("Dish added to the shared order.");
    } catch (error) {
      setGroupNotice(error instanceof Error ? error.message : "Could not add the dish.");
    } finally {
      setGroupBusy(false);
    }
  }

  async function checkoutGroupCart() {
    if (!token || !groupCart) return;
    setGroupBusy(true);
    setGroupNotice("");
    try {
      const response = await fetch(`${API}/api/cart?cartId=${encodeURIComponent(groupCart.id)}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await response.json() as Cart & { message?: string };
      if (!response.ok) throw new Error(data.message || "Only the group order owner can check out.");
      setCart(data);
      setActiveView("chat");
      setGroupNotice("");
    } catch (error) {
      setGroupNotice(error instanceof Error ? error.message : "Only the group order owner can check out.");
    } finally {
      setGroupBusy(false);
    }
  }

  function startVoiceInput() {
    const speech = window as SpeechWindow;
    const Recognition = speech.SpeechRecognition ?? speech.webkitSpeechRecognition;
    if (!Recognition) {
      setVoiceError("Voice input is not supported by this browser.");
      return;
    }
    setVoiceError("");
    const recognizer = new Recognition();
    recognizer.lang = "en-IN";
    recognizer.interimResults = false;
    recognizer.maxAlternatives = 1;
    speechSubmittedRef.current = false;
    recognizer.onresult = (event) => {
      if (speechSubmittedRef.current) return;
      const transcript = event.results[0]?.[0]?.transcript.trim();
      if (!transcript) return;
      speechSubmittedRef.current = true;
      const message = [input.trim(), transcript].filter(Boolean).join(" ");
      void send(message);
    };
    recognizer.onerror = (event) => {
      setVoiceError(event.error === "not-allowed"
        ? "Microphone access was denied. Allow it to use voice input."
        : `Voice input failed: ${event.error}.`);
    };
    recognizer.onend = () => {
      setIsListening(false);
      speechRecognizerRef.current = null;
    };
    speechRecognizerRef.current = recognizer;
    setIsListening(true);
    recognizer.start();
  }

  function speakReply(text: string) {
    if (!("speechSynthesis" in window)) {
      setVoiceError("Speech output is not supported by this browser.");
      return;
    }
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = "en-IN";
    window.speechSynthesis.speak(utterance);
  }

  async function signOut() {
    try {
      const response = await fetch(`${API}/api/auth/logout`, { method: "POST", credentials: "include" });
      if (!response.ok) throw new Error(`Backend returned ${response.status}.`);
    } catch (error) {
      setProfileError(error instanceof Error ? `Could not sign out: ${error.message}` : "Could not sign out.");
      return;
    }
    localStorage.removeItem("twiggy-token");
    setToken("");
    setProfile(null);
    setAccountId("");
    setAccountName("");
    setAccountEmail("");
    setCart(null);
    setOptions([]);
    setRestaurantOptions([]);
    setPreview(null);
    setMessages([{ role: "assistant", text: "Hi! I’m Genie. Tell me what you’re craving, and I’ll find something that fits your dietary and budget preferences." }]);
    setTimeSuggestions([]);
    setTrackedOrderId(null);
    setExpandedOrderId(null);
    setOrdersError("");
    setTrackingError("");
    setGroupShareToken("");
    setGroupRole(null);
    setGroupOwnerName("");
    setGroupCarts([]);
    setGroupJoinInput("");
    setGroupCart(null);
    setGroupDishQuery("");
    setGroupDishResults([]);
    setGroupNotice("");
    setTokenStatus("signed-out");
    setActiveView("chat");
    setCurrentConversationId(null);
    setConversations([]);
    setConversationError("");
    setOrders([]);
    setNotifications([]);
    speechRecognizerRef.current?.stop();
    window.speechSynthesis?.cancel();
  }

  async function verifyPayment(paymentIntent: PaymentIntent, outcome: "success" | "failure") {
    if (!token) return;
    setPaymentBusy(true);
    try {
      const response = await fetch(`${API}/api/payments/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          paymentId: paymentIntent.paymentId,
          outcome,
          ...(currentConversationId ? { conversationId: currentConversationId } : {}),
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || "Payment verification failed.");
      if (data.status === "SUCCEEDED" && data.order) {
        const order = data.order as Order;
        setCart({ restaurant: null, items: [], subtotal: 0 });
        setPreview(null);
        if (typeof data.remainingBudget === "number" || data.remainingBudget === null) {
          setProfile((current) => current ? { ...current, budget: data.remainingBudget } : current);
        }
        void appendAssistantMessage(`${data.confirmationMessage} Order ID: ${order.id}.`);
        setActiveView("orders");
        setOrderTab("ACTIVE");
        setTrackedOrderId(order.id);
        await refreshOrders().catch((error: unknown) => {
          setOrdersError(error instanceof Error ? error.message : "Order confirmed, but orders could not be refreshed.");
        });
        await refreshNotifications().catch((error: unknown) => {
          setOrdersError(error instanceof Error ? error.message : "Order confirmed, but notifications could not be refreshed.");
        });
      } else {
        void appendAssistantMessage(data.message || "The simulated payment failed. No order was placed.");
      }
    } catch (error) {
      void appendAssistantMessage(error instanceof Error ? error.message : "Payment verification failed.");
    } finally {
      setPaymentBusy(false);
    }
  }

  async function markNotificationRead(notificationId: string) {
    if (!token) return;
    try {
      const response = await fetch(`${API}/api/notifications/${encodeURIComponent(notificationId)}/read`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || "Could not update notification.");
      setNotifications((current) => current.map((item) => item.id === notificationId ? data : item));
    } catch (error) {
      setOrdersError(error instanceof Error ? error.message : "Could not update notification.");
    }
  }

  const visibleOrders = orders.filter((order) => {
    const pendingExpired = order.paymentStatus === "PENDING" &&
      clock > 0 &&
      clock >= new Date(order.createdAt).getTime() + PENDING_ORDER_TTL_MS;
    if (pendingExpired) return false;
    return orderTab === "ACTIVE"
      ? order.status !== "DELIVERED" && order.status !== "CANCELLED"
      : order.status === orderTab;
  });
  const unreadCount = notifications.filter((item) => !item.isRead).length;

  async function changeQuantity(dishId: string, quantity: number) {
    if (!token) return;
    if (quantity < 1) {
      await removeItem(dishId);
      return;
    }
    try {
      const response = await fetch(`${API}/api/cart/items/${encodeURIComponent(dishId)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ quantity }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || "Could not update quantity");
      setCart(data);
      setPreview(null);
    } catch (error) {
      void appendAssistantMessage(error instanceof Error ? error.message : "Could not update the cart.");
    }
  }

  async function removeItem(dishId: string) {
    if (!token) return;
    try {
      const response = await fetch(`${API}/api/cart/items/${encodeURIComponent(dishId)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || "Could not remove item");
      setCart(data);
      setPreview(null);
    } catch (error) {
      void appendAssistantMessage(error instanceof Error ? error.message : "Could not remove the item.");
    }
  }

  async function openConversation(id: string) {
    if (!token) return;
    setConversationError("");
    try {
      const response = await fetch(`${API}/api/conversations/${encodeURIComponent(id)}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await response.json() as {
        id?: string;
        messages?: Array<{ role: string; text: string; tools?: string[] }>;
        message?: string;
      };
      if (!response.ok || !data.id || !data.messages) {
        throw new Error(data.message || "Could not open this chat.");
      }
      setCurrentConversationId(data.id);
      setMessages(data.messages.flatMap((message): Message[] =>
        message.role === "user" || message.role === "assistant"
          ? [{ role: message.role, text: message.text, tools: message.tools }]
          : [],
      ));
      setOptions([]);
      setRestaurantOptions([]);
      setPreview(null);
      setActiveView("chat");
      setSidebarOpen(false);
    } catch (error) {
      setConversationError(error instanceof Error ? error.message : "Could not open this chat.");
    }
  }

  async function send(text: string) {
    if (!text.trim()) return;
    if (!token || tokenStatus !== "ready") {
      setInput(text);
      return;
    }
    setLoading(true);
    setMessages((current) => [...current, { role: "user", text }]);
    setInput("");
    try {
      const response = await fetch(`${API}/api/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          message: text,
          ...(currentConversationId ? { conversationId: currentConversationId } : {}),
        }),
      });
      if (!response.ok) {
        const error = await response.json() as { message?: string };
        throw new Error(error.message || `Request failed (${response.status})`);
      }
      const streamText = await response.text();
      const dataBlock = streamText
        .split(/\n\n/)
        .find((block) => block.startsWith("event: message\n"));
      if (!dataBlock) throw new Error("The chat stream ended without a response.");
      const dataLine = dataBlock.split("\n").find((line) => line.startsWith("data: "));
      if (!dataLine) throw new Error("The chat stream returned an invalid response.");
      const data = JSON.parse(dataLine.slice(6)) as {
        reply: string;
        toolCalls?: Array<{ name: string }>;
        cart?: Cart;
        options?: DishOption[];
        restaurants?: RestaurantOption[];
        preview?: Preview;
        paymentIntent?: PaymentIntent;
        conversationId: string;
      };
      setMessages((current) => [...current, {
        role: "assistant",
        text: data.reply,
        tools: data.toolCalls?.map((tool: { name: string }) => tool.name),
        paymentIntent: data.paymentIntent,
      }]);
      setCurrentConversationId(data.conversationId);
      void refreshConversations().catch((error: unknown) => {
        setConversationError(error instanceof Error ? error.message : "Could not refresh recent chats.");
      });
      if (data.cart) setCart(data.cart);
      if (data.options) setOptions(data.options);
      if (data.restaurants) setRestaurantOptions(data.restaurants);
      else if (data.options?.length) setRestaurantOptions([]);
      if (data.preview) setPreview(data.preview);
    } catch (error) {
      void appendAssistantMessage(error instanceof Error ? error.message : "I could not complete that request.");
    } finally { setLoading(false); }
  }

  const suggested = timeSuggestions.length
    ? timeSuggestions.slice(0, 3).map((dish) => `Search ${dish.name}`)
    : ["Find spicy vegetarian food under ₹300", "A Jain-friendly lunch", "Dessert under ₹150"];
  if (tokenStatus === "signed-out" || (tokenStatus === "error" && !token)) {
    return <main className="auth-screen">
      <form className="account-form auth-form" onSubmit={(event) => void submitAuth(event)}>
        <div className="brand"><div className="brand-mark"><Sparkles size={20} /></div><span>twiggy</span><b>GENIE</b></div>
        <div><span className="eyebrow">YOUR ACCOUNT</span><h1>{authMode === "login" ? "Welcome back" : "Create your account"}</h1><p>Sign in to keep your profile and orders saved.</p></div>
        {authMode === "register" && <label>Your name<input type="text" required maxLength={80} autoComplete="name" value={authForm.name} onChange={(event) => setAuthForm({ ...authForm, name: event.target.value })} /></label>}
        <label>Email<input type="email" required autoComplete="email" value={authForm.email} onChange={(event) => setAuthForm({ ...authForm, email: event.target.value })} /></label>
        <label>Password<input type="password" required minLength={authMode === "register" ? 8 : 1} autoComplete={authMode === "login" ? "current-password" : "new-password"} value={authForm.password} onChange={(event) => setAuthForm({ ...authForm, password: event.target.value })} /></label>
        {authMode === "register" && <>
          <label>Diet preference<select value={authForm.diet} onChange={(event) => setAuthForm({ ...authForm, diet: event.target.value as UserProfile["diet"] })}>
            <option value="any">No restriction</option><option value="veg">Vegetarian</option><option value="egg">Egg</option><option value="eggetarian">Eggetarian</option><option value="nonveg">Non-vegetarian</option><option value="jain">Jain</option>
          </select></label>
          <label>Allergens (comma-separated)<input value={authForm.allergens} onChange={(event) => setAuthForm({ ...authForm, allergens: event.target.value })} placeholder="peanut, dairy" /></label>
          <label>City<input required value={authForm.city} onChange={(event) => setAuthForm({ ...authForm, city: event.target.value })} /></label>
          <label>Delivery address<input value={authForm.address} onChange={(event) => setAuthForm({ ...authForm, address: event.target.value })} /></label>
          <label>Default budget (₹)<input type="number" min="1" step="1" required value={authForm.budget} onChange={(event) => setAuthForm({ ...authForm, budget: event.target.value })} /></label>
        </>}
        {authError && <div className="orders-error" role="alert">{authError}</div>}
        <button className="confirm-button" disabled={authBusy}>{authBusy ? "Please wait…" : authMode === "login" ? "Sign in" : "Create account"}</button>
        <button className="auth-switch" type="button" onClick={() => { setAuthMode(authMode === "login" ? "register" : "login"); setAuthError(""); }}>{authMode === "login" ? "New to Twiggy? Create an account" : "Already have an account? Sign in"}</button>
        {tokenStatus === "error" && <div className="connection-error" role="alert"><span>{tokenError}</span><button type="button" onClick={() => setTokenRetry((attempt) => attempt + 1)}>Retry connection</button></div>}
      </form>
    </main>;
  }
  return (
    <div className="app-shell">
      <aside className={`sidebar ${sidebarOpen ? "sidebar-open" : ""}`}>
        {sidebarOpen && <button className="drawer-close" aria-label="Close menu" onClick={() => setSidebarOpen(false)}>×</button>}
        <div className="brand"><div className="brand-mark"><Sparkles size={20} /></div><span>twiggy</span><b>GENIE</b></div>
        <button className="new-chat" onClick={() => { setCurrentConversationId(null); setConversationError(""); setActiveView("chat"); setSidebarOpen(false); setMessages([{ role: "assistant", text: "Let’s start a fresh order. What would you like?" }]); setOptions([]); setRestaurantOptions([]); setPreview(null); }}><Plus size={18} /> New conversation</button>
        <button className={`history-item orders-nav${activeView === "orders" ? " selected" : ""}`} onClick={() => { setActiveView("orders"); setSidebarOpen(false); }}><ShoppingBag size={16} /><span>My Orders</span></button>
        <button className={`history-item${activeView === "profile" ? " selected" : ""}`} onClick={() => { setActiveView("profile"); setSidebarOpen(false); }}><CircleUserRound size={16} /><span>Profile</span></button>
        <div className="sidebar-label">Recent</div>
        <div className="recent-conversations">
          {conversationError ? <span className="recent-empty" role="alert">{conversationError}</span>
            : conversations.length ? conversations.map((conversation) => <button
                className={`history-item conversation-item${currentConversationId === conversation.id ? " selected" : ""}`}
                key={conversation.id}
                title={conversation.title}
                aria-current={currentConversationId === conversation.id ? "page" : undefined}
                onClick={() => void openConversation(conversation.id)}
              ><Clock3 size={16} /><span>{conversation.title}</span></button>)
                : <span className="recent-empty">Your chats will appear here.</span>}
        </div>
        <button className="profile-card" onClick={() => { setActiveView("profile"); setSidebarOpen(false); }} aria-label={`Open profile for ${accountName || "your account"}`}>
          <span className="profile-avatar">{accountName.charAt(0).toUpperCase() || <CircleUserRound size={20} />}</span>
          <span className="profile-card-details"><strong>{accountName || "Your profile"}</strong><span>{profile ? `${statusLabel(profile.diet)} · ₹${profile.budget ?? "No"} budget` : "Account preferences"}</span></span>
          <ChevronRight size={16} />
        </button>
      </aside>
      <main className="chat-column">
        <header className="mobile-header"><button aria-label="Open menu" onClick={() => setSidebarOpen(true)}><Menu size={22} /></button><div className="brand compact"><div className="brand-mark"><Sparkles size={17} /></div><span>twiggy</span></div><button className="mobile-cart" aria-label="Open cart" onClick={() => setCartOpen(true)}><ShoppingBag size={20} /></button></header>
        {activeView === "orders" ? <section className="orders-view">
          <div className="orders-header">
            <div><span>YOUR ACCOUNT</span><h1>My Orders</h1></div>
            <div className="orders-actions">
              <button onClick={() => { void refreshOrders().catch((error: unknown) => setOrdersError(error instanceof Error ? error.message : "Could not load orders.")); void refreshNotifications().catch((error: unknown) => setOrdersError(error instanceof Error ? error.message : "Could not load notifications.")); }}>Refresh</button>
              <button className="notification-toggle" onClick={() => setNotificationsOpen((open) => !open)} aria-label={`Notifications, ${unreadCount} unread`}><Bell size={17} /> Notifications{unreadCount > 0 && <b>{unreadCount}</b>}</button>
            </div>
          </div>
          <div className="order-tabs" role="tablist" aria-label="Order history">
            {(["ACTIVE", "DELIVERED", "CANCELLED"] as const).map((tab) => <button key={tab} role="tab" aria-selected={orderTab === tab} className={orderTab === tab ? "active" : ""} onClick={() => setOrderTab(tab)}>{statusLabel(tab)}</button>)}
          </div>
          {notificationsOpen && <section className="notifications-panel" aria-label="Notification history">
            <h2>Notifications</h2>
            {!notifications.length ? <p>No notifications yet.</p> : notifications.map((notification) => <button key={notification.id} className={`notification-item${notification.isRead ? "" : " unread"}`} onClick={() => !notification.isRead && void markNotificationRead(notification.id)}>
              <span><strong>{notification.title}</strong><small>{notification.message}</small><time>{formatDateTime(notification.createdAt)}</time></span>{!notification.isRead && <i aria-label="Unread" />}
            </button>)}
          </section>}
          {ordersError && <div className="orders-error" role="alert">{ordersError}</div>}
          {!visibleOrders.length && !ordersError ? <div className="orders-empty">No {orderTab.toLowerCase()} orders to show.</div> : null}
          <div className="orders-list">{visibleOrders.map((order) => {
            const expectedAt = order.estimatedDeliveryAt ? new Date(order.estimatedDeliveryAt) : null;
            const remainingMinutes = expectedAt ? Math.max(0, Math.ceil((expectedAt.getTime() - clock) / 60_000)) : null;
            const pendingMinutes = order.paymentStatus === "PENDING"
              ? Math.max(0, Math.ceil((new Date(order.createdAt).getTime() + PENDING_ORDER_TTL_MS - clock) / 60_000))
              : null;
            const tracking = activeTrackedOrderId === order.id;
            const progress = orderStages.indexOf(order.status);
            return <article className="order-card" key={order.id}>
              <div className="order-card-top"><div><strong>{order.restaurant.name}</strong><span>Order {order.id}{order.isGroupOrder ? ` · Group order${order.accessRole === "MEMBER" && order.groupOwnerName ? ` · Shared by ${order.groupOwnerName} (read-only)` : ""}` : ""}</span></div><span className={`order-status status-${order.status.toLowerCase()}`}>{statusLabel(order.status)}</span></div>
              <div className="order-items-summary">{order.items.map((item) => `${item.quantity} × ${item.name}`).join(" · ")}</div>
              <div className="order-facts">
                <div><span>{order.paymentStatus === "SUCCEEDED" ? "Total paid" : "Order total"}</span><strong>₹{order.total}</strong></div>
                <div><span>Payment</span><strong>{pendingMinutes != null ? `Pending · hides in ${pendingMinutes} min` : statusLabel(order.paymentStatus)}</strong></div>
                <div><span>Ordered</span><strong>{formatDateTime(order.createdAt)}</strong></div>
                <div><span>Delivery estimate</span><strong>{expectedAt && order.status !== "DELIVERED" && order.status !== "CANCELLED" ? `About ${order.etaMinutes} min · ${expectedAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : order.deliveredAt ? formatDateTime(order.deliveredAt) : "Unavailable"}</strong></div>
                {remainingMinutes != null && order.status !== "DELIVERED" && order.status !== "CANCELLED" && <div><span>Time remaining</span><strong>{remainingMinutes === 0 ? "Due now" : `About ${remainingMinutes} min`}</strong></div>}
              </div>
              <div className="order-card-actions">
                <button onClick={() => setTrackedOrderId(tracking ? null : order.id)}>{tracking ? "Stop tracking" : "Track Order"}</button>
                <button className="secondary-action" onClick={() => setExpandedOrderId(expandedOrderId === order.id ? null : order.id)}>{expandedOrderId === order.id ? "Hide Details" : "View Details"}</button>
              </div>
              {tracking && <div className="tracking-panel">
                <div className="tracking-heading"><strong>Live tracking</strong><span>{statusLabel(order.status)}</span></div>
                {trackingError && <p className="tracking-error" role="alert">{trackingError}</p>}
                {expectedAt && <p className="tracking-eta">Expected by approximately {expectedAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}{remainingMinutes != null ? ` · ${remainingMinutes === 0 ? "Due now" : `${remainingMinutes} minutes remaining`}` : ""}</p>}
                {order.status === "CANCELLED" ? <p>This order was cancelled.</p> : <div className="tracking-timeline">
                  {orderStages.map((stage, index) => {
                    const history = order.statusHistory.find((entry) => entry.status === stage);
                    const complete = progress >= index || order.status === "CONFIRMED" && index === 0;
                    return <div className={`timeline-step${complete ? " complete" : ""}`} key={stage}><i /><span><strong>{statusLabel(stage)}</strong><small>{statusDescription(stage)}{history ? ` ${formatDateTime(history.createdAt)}` : ""}</small></span></div>;
                  })}
                </div>}
              </div>}
              {expandedOrderId === order.id && <div className="order-details">
                <h3>Order details</h3>
                {order.items.map((item, index) => <div className="order-detail-item" key={`${item.name}-${index}`}><span>{item.quantity} × {item.name}</span><strong>₹{item.unitPrice * item.quantity}</strong></div>)}
                <div className="order-detail-item total"><span>{order.paymentStatus === "SUCCEEDED" ? "Total paid" : "Order total"}</span><strong>₹{order.total}</strong></div>
                <div className="status-history"><strong>Status history</strong>{order.statusHistory.map((entry, index) => <div key={`${entry.status}-${index}`}><span>{statusLabel(entry.status)}</span><time>{formatDateTime(entry.createdAt)}</time></div>)}</div>
              </div>}
            </article>;
          })}</div>
        </section> : activeView === "profile" ? <section className="profile-view">
          <div className="orders-header"><div><span>YOUR ACCOUNT</span><h1>Profile & preferences</h1></div><button onClick={signOut}><LogOut size={16} /> Sign out</button></div>
          {profile &&           <form className="account-form profile-form" onSubmit={(event) => void saveProfile(event)}>
            <div className="profile-form-intro"><span className="profile-avatar">{accountName.charAt(0).toUpperCase() || <CircleUserRound size={20} />}</span><div><h2>Personal details</h2><p>Update your name and food preferences.</p></div></div>
            <label className="profile-wide-field">Your name<input type="text" required maxLength={80} autoComplete="name" value={accountName} onChange={(event) => setAccountName(event.target.value)} /></label>
            <label>Diet preference<select value={profile.diet} onChange={(event) => setProfile({ ...profile, diet: event.target.value as UserProfile["diet"] })}>
              <option value="any">No restriction</option><option value="veg">Vegetarian</option><option value="egg">Egg</option><option value="eggetarian">Eggetarian</option><option value="nonveg">Non-vegetarian</option><option value="jain">Jain</option>
            </select></label>
            <label>Budget balance (₹)<input type="number" min="0" step="1" value={profile.budget ?? ""} onChange={(event) => setProfile({ ...profile, budget: event.target.value ? Number(event.target.value) : null })} /></label>
            <label>City<input required value={profile.city} onChange={(event) => setProfile({ ...profile, city: event.target.value })} /></label>
            <label>Allergens<input value={profile.allergens.join(", ")} onChange={(event) => setProfile({ ...profile, allergens: event.target.value.split(",").map((item) => item.trim()).filter(Boolean) })} placeholder="For example: peanuts, dairy" /></label>
            <label className="profile-wide-field">Delivery address<input value={profile.address} onChange={(event) => setProfile({ ...profile, address: event.target.value })} /></label>
            {profileError && <div className="orders-error" role="alert">{profileError}</div>}
            <button className="confirm-button profile-save-button" disabled={profileSaving}>{profileSaving ? "Saving…" : "Save changes"}</button>
          </form>}
          <section className="group-order-panel">
            <div><span>SHARED CHECKOUT</span><h2>Group order</h2><p>Invite others to add dishes. Every member&apos;s dietary and allergen restrictions are checked before items are added.</p></div>
            <button type="button" disabled={groupBusy} onClick={() => void createGroupOrder()}>{groupBusy ? "Please wait…" : "Create group order"}</button>
            <form className="group-join-form" onSubmit={(event) => void joinGroupOrder(event)}>
              <label>Invitation code<input value={groupJoinInput} onChange={(event) => setGroupJoinInput(event.target.value)} placeholder="Paste invite code" required /></label>
              <button type="submit" disabled={groupBusy}>{groupBusy ? "Joining…" : "Join group order"}</button>
            </form>
            {groupCarts.length > 0 && <div className="group-cart-summary">
              <strong>Your active group orders</strong>
              {groupCarts.map((entry) => <div className="group-dish-result" key={entry.shareToken}>
                <span>{entry.role === "OWNER" ? "Host" : `Member · ${entry.ownerName}`} · ₹{entry.cart.subtotal} ({entry.cart.items.length} item{entry.cart.items.length === 1 ? "" : "s"})</span>
                <button type="button" onClick={() => {
                  setGroupShareToken(entry.shareToken);
                  setGroupRole(entry.role);
                  setGroupOwnerName(entry.ownerName);
                  setGroupJoinInput(entry.shareToken);
                  setGroupCart(entry.cart);
                  localStorage.setItem(groupStorageKey(accountId), entry.shareToken);
                }}>{groupShareToken === entry.shareToken ? "Viewing" : "Open"}</button>
              </div>)}
            </div>}
            {groupShareToken && <div className="group-share">
              <span>Share this code with contributors</span><code>{groupShareToken}</code>
              <button type="button" onClick={() => {
                const invite = `${window.location.origin}/?group=${encodeURIComponent(groupShareToken)}`;
                if (navigator.clipboard) {
                  void navigator.clipboard.writeText(invite)
                    .then(() => setGroupNotice("Invite link copied."))
                    .catch(() => setGroupNotice(`Copy this invite link: ${invite}`));
                } else {
                  setGroupNotice(`Copy this invite link: ${invite}`);
                }
              }}>Copy invite link</button>
            </div>}
            {groupShareToken && <form className="group-join-form" onSubmit={(event) => void searchGroupDishes(event)}>
              <label>Find a dish<input value={groupDishQuery} onChange={(event) => setGroupDishQuery(event.target.value)} placeholder="Search menu dishes" required /></label>
              <button type="submit" disabled={groupBusy}>Search dishes</button>
            </form>}
            {groupDishResults.map((dish) => <div className="group-dish-result" key={dish.id}>
              <span>{dish.name} · ₹{dish.price}</span><button type="button" disabled={groupBusy || !dish.restaurantIsOpen} onClick={() => void addDishToGroup(dish.id)}>{dish.restaurantIsOpen ? "Add" : "Restaurant closed"}</button>
            </div>)}
            {groupCart && <div className="group-cart-summary">
              <strong>Shared cart · ₹{groupCart.subtotal}{groupRole === "MEMBER" && groupOwnerName ? ` · Host: ${groupOwnerName}` : ""}</strong>
              {groupCart.items.map((item) => <span key={item.dishId}>{item.quantity} × {item.name}</span>)}
              {groupRole === "MEMBER"
                ? <span>Only the host ({groupOwnerName || "group owner"}) can check out and pay. Once placed, this order will appear read-only in My Orders for both accounts.</span>
                : <button type="button" disabled={groupBusy} onClick={() => void checkoutGroupCart()}>Use group cart for checkout</button>}
            </div>}
            {groupNotice && <p className="group-notice" role="status">{groupNotice}</p>}
          </section>
        </section> : <>
          <div className="chat-scroll" ref={chatScrollRef}><div className="chat-inner">
            {messages.map((message, index) => <div key={index} className={`message-row ${message.role}`}>
              {message.role === "assistant" && <div className="genie-avatar"><Bot size={20} /></div>}
              <div className="message-content"><div className="bubble">{message.text}</div>{message.role === "assistant" && <button className="speak-reply" type="button" aria-label="Read reply aloud" onClick={() => speakReply(message.text)}><Volume2 size={14} /> Listen</button>}{message.tools?.length ? <div className="tool-trace">{message.tools.map((tool) => <span key={tool}><ChevronRight size={12} /> {tool}</span>)}</div> : null}
                {message.paymentIntent && <div className="payment-simulator"><strong>{message.paymentIntent.label}</strong><span>Amount: ₹{message.paymentIntent.amount}</span><button disabled={paymentBusy} onClick={() => void verifyPayment(message.paymentIntent!, "success")}>{paymentBusy ? "Verifying…" : "Verify simulated payment"}</button><button className="secondary-action" disabled={paymentBusy} onClick={() => void verifyPayment(message.paymentIntent!, "failure")}>Simulate payment failure</button></div>}
              </div>
            </div>)}
            {messages.length === 1 && <div className="suggestions">{suggested.map((prompt) => <button key={prompt} onClick={() => void send(prompt)}>{prompt}<ChevronRight size={16} /></button>)}</div>}
            {restaurantOptions.length > 0 && <div className="dish-grid">{restaurantOptions.slice(0, 6).map((restaurant, index) => <button className={`dish-card${restaurant.isOpen === false ? " dish-card-closed" : ""}`} key={restaurant.id} aria-label={`View menu for ${restaurant.name}`} onClick={() => void send(`Show me the menu for ${restaurant.id}`)}>
              <div className={`dish-art art-${index % 4}`}><UtensilsCrossed size={24} /></div><div className="dish-info"><strong>{restaurant.name}</strong>{restaurant.isOpen === false && <span className="closed-restaurant-label">Closed</span>}<span>{restaurant.rating != null ? `★ ${restaurant.rating}` : restaurant.id}{restaurant.etaMinutes != null ? ` · ~${restaurant.etaMinutes} min` : ""}</span><b>View menu</b></div>
            </button>)}</div>}
            {options.length > 0 && <div className="dish-grid">{options.map((dish, index) => <button className={`dish-card${dish.restaurantIsOpen ? "" : " dish-card-closed"}`} key={dish.id} disabled={!dish.restaurantIsOpen} aria-label={`${dish.name}${dish.restaurantIsOpen ? "" : " - restaurant closed, cannot order"}`} onClick={() => void send(`Add the ${["first", "second", "third", "fourth", "fifth"][index]} one`)}>
              <div className={`dish-art art-${index % 4}`}><UtensilsCrossed size={26} /></div><div className="dish-info"><strong>{dish.name}</strong>{!dish.restaurantIsOpen && <span className="closed-restaurant-label">Restaurant closed · Cannot order</span>}<span>★ {dish.rating} · {dish.prepMinutes} min</span><b>₹{dish.price}</b></div>
            </button>)}</div>}
            {loading && <div className="message-row assistant"><div className="genie-avatar"><Bot size={20} /></div><div className="typing"><i /><i /><i /></div></div>}
          </div></div>
          <div className="composer-wrap"><form className="composer" onSubmit={(event) => { event.preventDefault(); void send(input); }}><input value={input} onChange={(event) => setInput(event.target.value)} placeholder="Search by dish name or describe what you're craving…" /><button type="button" className={`voice-button${isListening ? " listening" : ""}`} aria-label={isListening ? "Stop voice input" : "Start voice input"} aria-pressed={isListening} onClick={() => isListening ? speechRecognizerRef.current?.stop() : startVoiceInput()}><Mic size={18} /></button><button type="submit" disabled={loading || tokenStatus !== "ready" || !input.trim()} aria-label="Send"><Send size={19} /></button></form>
            {voiceError ? <span className="voice-error" role="status">{voiceError}</span> : tokenStatus === "loading" ? <span className="connection-status" role="status">Connecting to Genie…</span> : tokenStatus === "error" ? <div className="connection-error" role="alert"><span>{tokenError}</span><button type="button" onClick={() => setTokenRetry((attempt) => attempt + 1)}>Retry connection</button></div> : <span>Rule-based ordering assistant backed by live API & MCP tools. Always confirm order details.</span>}
          </div>
        </>}
      </main>
      <aside className={`cart-panel ${cartOpen ? "cart-open" : ""}`}>
        <button className="cart-close" aria-label="Close cart" onClick={() => setCartOpen(false)}>×</button>
        <div className="cart-heading"><div><span>Your order</span><strong>{cart?.items.length ? `${cart.items.length} item${cart.items.length > 1 ? "s" : ""}` : "Cart"}</strong></div><ShoppingBag size={22} /></div>
        {!cart?.items.length ? <div className="empty-cart"><div><ShoppingBag size={30} /></div><strong>Your cart is empty</strong><span>Ask Genie to find your next meal.</span></div> : <>
          {cart.restaurant && <div className="restaurant-name"><div className="restaurant-icon"><UtensilsCrossed size={18} /></div><div><strong>{cart.restaurant.name}</strong><span>{preview ? `ETA ~${preview.etaMinutes} min` : "ETA shown at preview"}</span></div></div>}
          <div className="cart-items">{cart.items.map((item) => <div className="cart-item" key={item.dishId}><div className="cart-thumb"><UtensilsCrossed size={17} /></div><div className="cart-item-main"><strong>{item.name}</strong><span>₹{item.unitPrice} each</span><button className="remove-item" onClick={() => void removeItem(item.dishId)}>Remove</button></div><div className="quantity"><button aria-label={`Decrease ${item.name}`} onClick={() => void changeQuantity(item.dishId, item.quantity - 1)}><Minus size={12} /></button><b>{item.quantity}</b><button aria-label={`Increase ${item.name}`} onClick={() => void changeQuantity(item.dishId, item.quantity + 1)}><Plus size={12} /></button></div></div>)}</div>
          <div className="cart-summary"><div><span>Subtotal</span><b>₹{cart.subtotal}</b></div><div><span>Delivery fee</span><b>Included</b></div>{profile?.budget != null && <div><span>Remaining budget</span><b>₹{Math.max(0, profile.budget - cart.subtotal)}</b></div>}<div className="grand-total"><span>To pay</span><b>₹{cart.subtotal}</b></div></div>
        </>}
        {preview && <div className="preview"><div className="preview-title"><strong>Order preview</strong><span>{preview.etaMinutes} min</span></div>{preview.items.map((item, idx) => <div className="preview-row" key={`${item.name}-${idx}`}><span>{item.quantity}× {item.name}</span><b>₹{item.unitPrice * item.quantity}</b></div>)}{preview.confirmationThreshold && <p className="threshold">This order is over ₹2,000 and needs explicit confirmation.</p>}<button className="confirm-button" onClick={() => void send("Yes, confirm")}>Confirm & place order</button></div>}
          {cart?.items.length && !preview ? <button className="checkout-button" onClick={() => void send("Preview order")}>Preview order <ChevronRight size={17} /></button> : null}
      </aside>
    </div>
  );
}
