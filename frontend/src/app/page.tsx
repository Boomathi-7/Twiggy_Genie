"use client";

import { useEffect, useRef, useState } from "react";
import { Bot, ChevronRight, CircleUserRound, Clock3, Menu, Minus, Plus, Send, ShoppingBag, Sparkles, UtensilsCrossed } from "lucide-react";

type Message = { role: "user" | "assistant"; text: string; tools?: string[] };
type DishOption = { id: string; name: string; price: number; prepMinutes: number; rating: number };
type Cart = { restaurant: { id: string; name: string } | null; items: Array<{ dishId: string; name: string; quantity: number; unitPrice: number }>; subtotal: number };
type Preview = { confirmationId: string; restaurant: { name: string }; items: Array<{ name: string; quantity: number; unitPrice: number }>; subtotal: number; etaMinutes: number; confirmationThreshold: boolean };

const API = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3000";

export default function Home() {
  const [token, setToken] = useState("");
  const [messages, setMessages] = useState<Message[]>([{ role: "assistant", text: "Hi! I’m Genie. Tell me what you’re craving, and I’ll find something that fits your dietary and budget preferences." }]);
  const [input, setInput] = useState("");
  const [cart, setCart] = useState<Cart | null>(null);
  const [options, setOptions] = useState<DishOption[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [cartOpen, setCartOpen] = useState(false);
  const chatScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const saved = localStorage.getItem("twiggy-token");
    if (saved) { setToken(saved); return; }
    fetch(`${API}/api/eval/token`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 }) })
      .then((response) => response.json())
      .then((data) => { if (data.token) { localStorage.setItem("twiggy-token", data.token); setToken(data.token); } })
      .catch(() => undefined);
  }, []);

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
  }, [token]);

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
      setMessages((current) => [...current, { role: "assistant", text: error instanceof Error ? error.message : "Could not update the cart." }]);
    }
  }

  async function removeItem(dishId: string) {
    if (!token) return;
    try {
      const response = await fetch(`${API}/api/cart/items/${encodeURIComponent(dishId)}?`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || "Could not remove item");
      setCart(data);
      setPreview(null);
    } catch (error) {
      setMessages((current) => [...current, { role: "assistant", text: error instanceof Error ? error.message : "Could not remove the item." }]);
    }
  }

  async function send(text: string) {
    if (!text.trim() || !token) return;
    setLoading(true);
    setMessages((current) => [...current, { role: "user", text }]);
    setInput("");
    try {
      const response = await fetch(`${API}/api/chat/stream`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ message: text }) });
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
        preview?: Preview;
        order?: unknown;
      };
      setMessages((current) => [...current, { role: "assistant", text: data.reply, tools: data.toolCalls?.map((tool: { name: string }) => tool.name) }]);
      if (data.cart) setCart(data.cart);
      if (data.options) setOptions(data.options);
      if (data.preview) setPreview(data.preview);
      if (data.order) setPreview(null);
    } catch (error) {
      setMessages((current) => [...current, { role: "assistant", text: error instanceof Error ? error.message : "I could not complete that request." }]);
    } finally { setLoading(false); }
  }

  const suggested = ["Find spicy vegetarian food under ₹300", "A Jain-friendly lunch", "Dessert under ₹150"];
  return (
    <div className="app-shell">
      <aside className={`sidebar ${sidebarOpen ? "sidebar-open" : ""}`}>
        {sidebarOpen && <button className="drawer-close" aria-label="Close menu" onClick={() => setSidebarOpen(false)}>×</button>}
        <div className="brand"><div className="brand-mark"><Sparkles size={20} /></div><span>twiggy</span><b>GENIE</b></div>
        <button className="new-chat" onClick={() => { setMessages([{ role: "assistant", text: "Let’s start a fresh order. What would you like?" }]); setOptions([]); setPreview(null); }}><Plus size={18} /> New conversation</button>
        <div className="sidebar-label">Recent</div>
        <button className="history-item"><Clock3 size={16} /><span>Lunch near me</span></button>
        <button className="history-item"><Clock3 size={16} /><span>Vegetarian dinner</span></button>
        <div className="profile-card"><CircleUserRound size={34} /><div><strong>Vegetarian</strong><span>Peanut-free · ₹500 budget</span></div></div>
      </aside>
      <main className="chat-column">
        <header className="mobile-header"><button aria-label="Open menu" onClick={() => setSidebarOpen(true)}><Menu size={22} /></button><div className="brand compact"><div className="brand-mark"><Sparkles size={17} /></div><span>twiggy</span></div><button className="mobile-cart" aria-label="Open cart" onClick={() => setCartOpen(true)}><ShoppingBag size={20} /></button></header>
        <div className="chat-scroll" ref={chatScrollRef}><div className="chat-inner">
          {messages.map((message, index) => <div key={index} className={`message-row ${message.role}`}>
            {message.role === "assistant" && <div className="genie-avatar"><Bot size={20} /></div>}
            <div className="message-content"><div className="bubble">{message.text}</div>{message.tools?.length ? <div className="tool-trace">{message.tools.map((tool) => <span key={tool}><ChevronRight size={12} /> {tool}</span>)}</div> : null}</div>
          </div>)}
          {messages.length === 1 && <div className="suggestions">{suggested.map((prompt) => <button key={prompt} onClick={() => void send(prompt)}>{prompt}<ChevronRight size={16} /></button>)}</div>}
          {options.length > 0 && <div className="dish-grid">{options.map((dish, index) => <button className="dish-card" key={dish.id} onClick={() => void send(`Add the ${["first", "second", "third", "fourth", "fifth"][index]} one`)}>
            <div className={`dish-art art-${index % 4}`}><UtensilsCrossed size={26} /></div><div className="dish-info"><strong>{dish.name}</strong><span>★ {dish.rating} · {dish.prepMinutes} min</span><b>₹{dish.price}</b></div>
          </button>)}</div>}
          {loading && <div className="message-row assistant"><div className="genie-avatar"><Bot size={20} /></div><div className="typing"><i /><i /><i /></div></div>}
        </div></div>
        <div className="composer-wrap"><form className="composer" onSubmit={(event) => { event.preventDefault(); void send(input); }}><input value={input} onChange={(event) => setInput(event.target.value)} placeholder="Ask Genie for something delicious…" /><button type="submit" disabled={loading || !input.trim()} aria-label="Send"><Send size={19} /></button></form><span>Genie can make mistakes. Confirm important order details.</span></div>
      </main>
      <aside className={`cart-panel ${cartOpen ? "cart-open" : ""}`}>
        <button className="cart-close" aria-label="Close cart" onClick={() => setCartOpen(false)}>×</button>
        <div className="cart-heading"><div><span>Your order</span><strong>{cart?.items.length ? `${cart.items.length} item${cart.items.length > 1 ? "s" : ""}` : "Cart"}</strong></div><ShoppingBag size={22} /></div>
        {!cart?.items.length ? <div className="empty-cart"><div><ShoppingBag size={30} /></div><strong>Your cart is empty</strong><span>Ask Genie to find your next meal.</span></div> : <>
          {cart.restaurant && <div className="restaurant-name"><div className="restaurant-icon"><UtensilsCrossed size={18} /></div><div><strong>{cart.restaurant.name}</strong><span>Open · 30–40 min</span></div></div>}
          <div className="cart-items">{cart.items.map((item) => <div className="cart-item" key={item.dishId}><div className="cart-thumb"><UtensilsCrossed size={17} /></div><div className="cart-item-main"><strong>{item.name}</strong><span>₹{item.unitPrice} each</span><button className="remove-item" onClick={() => void removeItem(item.dishId)}>Remove</button></div><div className="quantity"><button aria-label={`Decrease ${item.name}`} onClick={() => void changeQuantity(item.dishId, item.quantity - 1)}><Minus size={12} /></button><b>{item.quantity}</b><button aria-label={`Increase ${item.name}`} onClick={() => void changeQuantity(item.dishId, item.quantity + 1)}><Plus size={12} /></button></div></div>)}</div>
          <div className="cart-summary"><div><span>Subtotal</span><b>₹{cart.subtotal}</b></div><div><span>Delivery fee</span><b>Included</b></div><div className="grand-total"><span>To pay</span><b>₹{cart.subtotal}</b></div></div>
        </>}
        {preview && <div className="preview"><div className="preview-title"><strong>Order preview</strong><span>{preview.etaMinutes} min</span></div>{preview.items.map((item) => <div className="preview-row" key={item.name}><span>{item.quantity}× {item.name}</span><b>₹{item.unitPrice * item.quantity}</b></div>)}{preview.confirmationThreshold && <p className="threshold">This order is over ₹2,000 and needs explicit confirmation.</p>}<button className="confirm-button" onClick={() => void send("Yes, confirm")}>Confirm & place order</button></div>}
          {cart?.items.length && !preview ? <button className="checkout-button" onClick={() => void send("Preview order")}>Preview order <ChevronRight size={17} /></button> : null}
      </aside>
    </div>
  );
}
