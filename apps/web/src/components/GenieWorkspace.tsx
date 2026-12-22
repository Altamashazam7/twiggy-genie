"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type KeyboardEvent,
} from "react";
import {
  ArrowDown,
  ArrowRight,
  Bike,
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  Check,
  CloudSun,
  Copy,
  Clipboard,
  Leaf,
  LoaderCircle,
  LogOut,
  MapPin,
  Mic,
  MicOff,
  Send,
  Settings2,
  ShoppingBag,
  Sparkles,
  Sun,
  UserRound,
  Utensils,
  Volume2,
  VolumeX,
  XCircle,
} from "lucide-react";
import { AuthModal } from "@/components/AuthModal";
import { ProfileDrawer } from "@/components/ProfileDrawer";
import { isUserProfile, startDemoSession } from "@/lib/auth";
import { readSseStream, type ServerEvent } from "@/lib/sse";
import { isExplicitOrderConfirmation } from "@/lib/order-confirmation";
import {
  type CartSnapshot,
  type ChatEntry,
  type OrderSummary,
  type ToolTrace,
  type UserProfile,
} from "@/lib/types";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";
const TOKEN_KEY = "twiggy-genie-token";

interface WeatherSuggestion {
  weather: { temperature_c: number; condition: string } | null;
  suggestion: string;
}

interface OrderState {
  order: { id: string; status: string };
  items?: Array<{ name_snapshot: string; quantity: number }>;
  events?: Array<{ status: string; note: string; created_at: string }>;
}

interface SpeechRecognitionResultEvent extends Event {
  results: ArrayLike<ArrayLike<{ transcript: string }>>;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechRecognitionResultEvent) => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
  start(): void;
  stop(): void;
}

type SpeechWindow = Window & {
  SpeechRecognition?: new () => SpeechRecognitionLike;
  webkitSpeechRecognition?: new () => SpeechRecognitionLike;
};

const orderSteps = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCart(value: unknown): CartSnapshot {
  if (
    !isRecord(value) ||
    typeof value.version !== "number" ||
    !Array.isArray(value.items) ||
    typeof value.subtotal_paise !== "number" ||
    typeof value.tax_paise !== "number" ||
    typeof value.delivery_fee_paise !== "number" ||
    typeof value.total_paise !== "number" ||
    typeof value.within_default_budget !== "boolean"
  ) {
    throw new Error("The cart response was incomplete.");
  }
  const items = value.items.map((item): CartSnapshot["items"][number] => {
    if (
      !isRecord(item) ||
      typeof item.menu_item_id !== "string" ||
      typeof item.name !== "string" ||
      typeof item.quantity !== "number" ||
      typeof item.price_paise !== "number"
    ) {
      throw new Error("A cart item response was incomplete.");
    }
    return {
      menu_item_id: item.menu_item_id,
      name: item.name,
      quantity: item.quantity,
      price_paise: item.price_paise,
    };
  });
  let restaurant: CartSnapshot["restaurant"] = null;
  if (value.restaurant !== null) {
    if (!isRecord(value.restaurant) || typeof value.restaurant.name !== "string" || typeof value.restaurant.city !== "string") {
      throw new Error("The restaurant response was incomplete.");
    }
    restaurant = { name: value.restaurant.name, city: value.restaurant.city };
  }
  return {
    version: value.version,
    restaurant,
    items,
    subtotal_paise: value.subtotal_paise,
    tax_paise: value.tax_paise,
    delivery_fee_paise: value.delivery_fee_paise,
    total_paise: value.total_paise,
    within_default_budget: value.within_default_budget,
  };
}

function parseOrders(value: unknown): OrderSummary[] {
  if (!isRecord(value) || !Array.isArray(value.orders)) throw new Error("The order history response was incomplete.");
  return value.orders.map((order): OrderSummary => {
    if (
      !isRecord(order) ||
      typeof order.id !== "string" ||
      typeof order.status !== "string" ||
      typeof order.total_paise !== "number" ||
      typeof order.created_at !== "string" ||
      !Array.isArray(order.items)
    ) {
      throw new Error("An order history item was incomplete.");
    }
    const items = order.items.map((item) => {
      if (!isRecord(item) || typeof item.name_snapshot !== "string" || typeof item.quantity !== "number") {
        throw new Error("An order item response was incomplete.");
      }
      return { name_snapshot: item.name_snapshot, quantity: item.quantity };
    });
    return {
      id: order.id,
      restaurant_name: typeof order.restaurant_name === "string" ? order.restaurant_name : undefined,
      status: order.status,
      total_paise: order.total_paise,
      created_at: order.created_at,
      items,
    };
  });
}

function formatRupees(paise: number): string {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 2,
  }).format(paise / 100);
}

function greeting(): string {
  const hour = new Date().getHours();
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

function prettyToolName(name: string): string {
  return name.replaceAll("_", " ");
}

function orderStatusCopy(status: string): string | undefined {
  switch (status) {
    case "ACCEPTED":
      return "Your order has been accepted by the restaurant.";
    case "PREPARING":
      return "Your food is being prepared.";
    case "OUT_FOR_DELIVERY":
      return "Your order is out for delivery.";
    case "DELIVERED":
      return "Your order has been delivered. Enjoy your meal!";
    case "CANCELLED":
      return "Your order has been cancelled.";
    default:
      return undefined;
  }
}

function renderInlineMarkdown(text: string): ReactNode[] {
  const segments = text.split(/(\*\*[^*\n]+\*\*|\*[^*\n]+\*|`[^`\n]+`)/g);
  return segments.map((segment, index) => {
    if (segment.startsWith("**") && segment.endsWith("**")) {
      return <strong key={index}>{segment.slice(2, -2)}</strong>;
    }
    if (segment.startsWith("*") && segment.endsWith("*")) {
      return <em key={index}>{segment.slice(1, -1)}</em>;
    }
    if (segment.startsWith("`") && segment.endsWith("`")) {
      return (
        <code key={index} className="rounded bg-black/5 px-1 py-0.5 font-mono text-[0.9em]">
          {segment.slice(1, -1)}
        </code>
      );
    }
    return segment;
  });
}

function renderAssistantMarkdown(text: string): ReactNode {
  const lines = text.split(/\r?\n/);
  const blocks: ReactNode[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (!line.trim()) {
      index += 1;
      continue;
    }

    const unordered = line.match(/^\s*[-*•]\s+(.+)$/);
    const ordered = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (unordered || ordered) {
      const isOrdered = Boolean(ordered);
      const items: string[] = [];
      while (index < lines.length) {
        const listLine = lines[index] ?? "";
        const match = isOrdered
          ? listLine.match(/^\s*\d+[.)]\s+(.+)$/)
          : listLine.match(/^\s*[-*•]\s+(.+)$/);
        if (!match) break;
        items.push(match[1] ?? "");
        index += 1;
      }
      const children = items.map((item, itemIndex) => (
        <li key={itemIndex}>{renderInlineMarkdown(item)}</li>
      ));
      blocks.push(
        isOrdered
          ? <ol key={`list-${index}`} className="list-decimal space-y-1 pl-5">{children}</ol>
          : <ul key={`list-${index}`} className="list-disc space-y-1 pl-5">{children}</ul>,
      );
      continue;
    }

    const paragraph: string[] = [];
    while (index < lines.length) {
      const paragraphLine = lines[index] ?? "";
      if (
        !paragraphLine.trim() ||
        /^\s*(?:[-*•]\s+|\d+[.)]\s+)/.test(paragraphLine)
      ) {
        break;
      }
      paragraph.push(paragraphLine);
      index += 1;
    }
    blocks.push(
      <p key={`paragraph-${index}`} className="whitespace-pre-wrap">
        {renderInlineMarkdown(paragraph.join("\n"))}
      </p>,
    );
  }

  return <div className="space-y-2">{blocks}</div>;
}

function lastPreview(entries: ChatEntry[], cartVersion: number, currentTime: number) {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry || entry.role !== "assistant") continue;
    const trace = [...(entry.traces ?? [])].reverse().find((item) => item.name === "preview_order" && item.ok);
    if (!trace || !isRecord(trace.data) || !isRecord(trace.data.data)) continue;
    const preview = trace.data.data;
    if (
      preview.cart_version !== cartVersion ||
      typeof preview.confirmation_id !== "string" ||
      typeof preview.expires_at !== "string" ||
      !currentTime ||
      new Date(preview.expires_at).getTime() <= currentTime
    ) {
      return undefined;
    }
    const confirmations = entries.slice(index + 1).filter(
      (item) => item.role === "user" && isExplicitOrderConfirmation(item.content),
    ).length;
    return {
      required: typeof preview.breakdown === "object" && preview.breakdown !== null &&
        "total_paise" in preview.breakdown && typeof preview.breakdown.total_paise === "number" &&
        preview.breakdown.total_paise > 200000 ? 2 : 1,
      confirmations,
    };
  }
  return undefined;
}

function eventData(event: ServerEvent): Record<string, unknown> | undefined {
  return isRecord(event.data) ? event.data : undefined;
}

export function GenieWorkspace() {
  const [token, setToken] = useState("");
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [messages, setMessages] = useState<ChatEntry[]>([]);
  const [cart, setCart] = useState<CartSnapshot | null>(null);
  const [orders, setOrders] = useState<OrderSummary[]>([]);
  const [weather, setWeather] = useState<WeatherSuggestion | null>(null);
  const [timeGreeting, setTimeGreeting] = useState("Hello");
  const [currentTime, setCurrentTime] = useState(0);
  const [activeOrderId, setActiveOrderId] = useState("");
  const [orderState, setOrderState] = useState<OrderState | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [composer, setComposer] = useState("");
  const [sending, setSending] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [cartError, setCartError] = useState("");
  const [orderError, setOrderError] = useState("");
  const [micAvailable, setMicAvailable] = useState(false);
  const [listening, setListening] = useState(false);
  const [speakReplies, setSpeakReplies] = useState(false);
  const [copiedMessageId, setCopiedMessageId] = useState("");
  const [copyError, setCopyError] = useState("");
  const chatEndRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const cartRefreshSequenceRef = useRef(0);

  const setSession = useCallback((nextToken: string, nextProfile: UserProfile) => {
    cartRefreshSequenceRef.current += 1;
    window.localStorage.setItem(TOKEN_KEY, nextToken);
    setToken(nextToken);
    setProfile(nextProfile);
    setMessages([]);
    setCart(null);
    setOrders([]);
    setActiveOrderId("");
    setOrderState(null);
  }, []);

  const clearSession = useCallback(() => {
    cartRefreshSequenceRef.current += 1;
    window.localStorage.removeItem(TOKEN_KEY);
    setToken("");
    setProfile(null);
    setMessages([]);
    setCart(null);
    setOrders([]);
    setActiveOrderId("");
    setOrderState(null);
  }, []);

  const refreshCart = useCallback(async (authToken = token) => {
    if (!authToken) return;
    const requestSequence = ++cartRefreshSequenceRef.current;
    try {
      const response = await fetch(`${API_URL}/api/cart`, {
        headers: { Authorization: `Bearer ${authToken}` },
        cache: "no-store",
      });
      if (!response.ok) throw new Error(`Cart refresh failed (${response.status}).`);
      const nextCart = parseCart(await response.json());
      if (requestSequence !== cartRefreshSequenceRef.current) return;
      setCart(nextCart);
      setCartError("");
    } catch (caught) {
      if (requestSequence !== cartRefreshSequenceRef.current) return;
      setCartError(caught instanceof Error ? caught.message : "Could not refresh the cart.");
    }
  }, [token]);

  const loadOrders = useCallback(async (authToken = token) => {
    if (!authToken) return;
    try {
      const response = await fetch(`${API_URL}/api/orders`, {
        headers: { Authorization: `Bearer ${authToken}` },
        cache: "no-store",
      });
      if (!response.ok) throw new Error(`Order history failed (${response.status}).`);
      setOrders(parseOrders(await response.json()));
    } catch (caught) {
      setOrderError(caught instanceof Error ? caught.message : "Could not load recent orders.");
    }
  }, [token]);

  useEffect(() => {
    const updateTime = () => {
      setTimeGreeting(greeting());
      setCurrentTime(Date.now());
    };
    updateTime();
    const timer = window.setInterval(updateTime, 15000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const savedToken = window.localStorage.getItem(TOKEN_KEY);
    if (!savedToken) return;
    let active = true;
    void fetch(`${API_URL}/api/me`, {
      headers: { Authorization: `Bearer ${savedToken}` },
      cache: "no-store",
    }).then(async (response) => {
      if (response.status === 401) {
        window.localStorage.removeItem(TOKEN_KEY);
        return;
      }
      if (!response.ok) throw new Error(`Could not restore the saved session (${response.status}).`);
      const payload: unknown = await response.json();
      if (!isRecord(payload) || !isUserProfile(payload.user)) throw new Error("The saved profile response was incomplete.");
      if (active) {
        setToken(savedToken);
        setProfile(payload.user);
      }
    }).catch((caught: unknown) => {
      if (active) {
        setCartError(caught instanceof Error ? caught.message : "Could not restore the saved session.");
      }
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const SpeechRecognitionConstructor =
        (window as SpeechWindow).SpeechRecognition ?? (window as SpeechWindow).webkitSpeechRecognition;
      setMicAvailable(Boolean(SpeechRecognitionConstructor));
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (!profile) return;
    let active = true;
    const loadDashboard = async () => {
      await Promise.all([refreshCart(), loadOrders()]);
      try {
        const response = await fetch(`/api/suggestions?city=${encodeURIComponent(profile.city)}`, { cache: "no-store" });
        if (!response.ok) throw new Error("Suggestions are unavailable.");
        const result: unknown = await response.json();
        if (active && isRecord(result) && typeof result.suggestion === "string" && (result.weather === null || isRecord(result.weather))) {
          setWeather({
            suggestion: result.suggestion,
            weather: isRecord(result.weather) &&
              typeof result.weather.temperature_c === "number" &&
              typeof result.weather.condition === "string"
              ? { temperature_c: result.weather.temperature_c, condition: result.weather.condition }
              : null,
          });
        }
      } catch {
        if (active) {
          setWeather({ weather: null, suggestion: "Tell me what sounds good, and I’ll find a safe favourite nearby." });
        }
      }
    };
    void loadDashboard();
    return () => { active = false; };
  }, [profile, refreshCart, loadOrders]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages]);

  useEffect(() => {
    if (!speakReplies) {
      window.speechSynthesis?.cancel();
    }
    return () => window.speechSynthesis?.cancel();
  }, [speakReplies]);

  useEffect(() => {
    if (!activeOrderId || !token) return;
    const abortController = new AbortController();
    let previousStatus = "";
    void fetch(`${API_URL}/api/orders/${encodeURIComponent(activeOrderId)}/stream`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: abortController.signal,
    }).then(async (response) => {
      if (!response.ok) throw new Error(`Order tracker could not connect (${response.status}).`);
      await readSseStream(response, (event) => {
        const data = eventData(event);
        if (!data) return;
        if (event.event === "error") {
          setOrderError(typeof data.message === "string" ? data.message : "Order tracking stopped.");
          return;
        }
        const order = data.order;
        if (event.event !== "status" || !isRecord(order) || typeof order.id !== "string" || typeof order.status !== "string") return;
        setOrderState({ order: { id: order.id, status: order.status } });
        if (order.status !== previousStatus) {
          previousStatus = order.status;
          if (previousStatus !== "PLACED") {
            const content = orderStatusCopy(previousStatus);
            if (content) {
              setMessages((current) => [
                ...current,
                {
                  id: `order-status:${crypto.randomUUID()}`,
                  role: "assistant",
                  content,
                },
              ]);
            }
          }
        }
      });
      void loadOrders();
    }).catch((caught: unknown) => {
      if (caught instanceof Error && caught.name !== "AbortError") {
        setOrderError(caught.message);
      }
    });
    return () => abortController.abort();
  }, [activeOrderId, token, loadOrders]);

  const authenticate = useCallback((nextToken: string, nextProfile: UserProfile) => {
    setSession(nextToken, nextProfile);
  }, [setSession]);

  const tryDemo = async () => {
    setAuthBusy(true);
    try {
      const session = await startDemoSession();
      setSession(session.token, session.profile);
    } catch (caught) {
      setCartError(caught instanceof Error ? caught.message : "Could not start the demo.");
    } finally {
      setAuthBusy(false);
    }
  };

  const speak = (text: string) => {
    if (!speakReplies || !("speechSynthesis" in window) || !text.trim()) return;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(new SpeechSynthesisUtterance(text));
  };

  const sendMessage = async (explicitText?: string) => {
    const text = (explicitText ?? composer).trim();
    if (!text || sending) return;
    if (!token) {
      setAuthOpen(true);
      return;
    }
    setComposer("");
    setSending(true);
    const userMessage: ChatEntry = { id: crypto.randomUUID(), role: "user", content: text };
    const assistantId = crypto.randomUUID();
    setMessages((current) => [
      ...current,
      userMessage,
      { id: assistantId, role: "assistant", content: "", traces: [] },
    ]);

    let assistantText = "";
    const traces: ToolTrace[] = [];
    const updateAssistant = (update: (entry: ChatEntry) => ChatEntry) => {
      setMessages((current) => current.map((entry) => entry.id === assistantId ? update(entry) : entry));
    };
    const appendAssistantText = (content: string) => {
      assistantText += content;
      updateAssistant((entry) => ({ ...entry, content: entry.content + content }));
    };

    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          message: text,
          history: messages,
          profile: profile
            ? {
                name: profile.name,
                city: profile.city,
                diet: profile.diet,
                allergens: profile.allergens,
                default_budget_paise: profile.default_budget_paise,
              }
            : undefined,
        }),
      });
      if (!response.ok) {
        const result: unknown = await response.json();
        const message = isRecord(result) && typeof result.error === "string" ? result.error : "Chat request failed.";
        throw new Error(message);
      }
      await readSseStream(response, (event) => {
        const data = eventData(event);
        if (!data) return;
        if (event.event === "tool_start" && typeof data.name === "string" && isRecord(data.args)) {
          traces.push({
            name: data.name,
            args: data.args,
            ok: false,
            summary: "Running…",
            data: null,
          });
          updateAssistant((entry) => ({ ...entry, traces: [...traces] }));
        } else if (event.event === "tool_result" && typeof data.name === "string") {
          const index = [...traces].map((trace) => trace.name).lastIndexOf(data.name);
          if (index >= 0) {
            traces[index] = {
              ...traces[index]!,
              ok: data.ok === true,
              summary: typeof data.summary === "string" ? data.summary : "Tool returned.",
              data: data.data,
            };
            updateAssistant((entry) => ({ ...entry, traces: [...traces] }));
          }
        } else if (event.event === "token" && typeof data.text === "string") {
          appendAssistantText(data.text);
        } else if (event.event === "cart_updated") {
          void refreshCart(token);
        } else if (event.event === "order_placed" && typeof data.orderId === "string") {
          setOrderError("");
          setActiveOrderId(data.orderId);
          setOrderState(null);
          void loadOrders(token);
        } else if (event.event === "error" && typeof data.message === "string") {
          appendAssistantText(`${assistantText ? "\n\n" : ""}${data.message}`);
        } else if (event.event === "done") {
          speak(assistantText);
        }
      });
      if (!assistantText) appendAssistantText("I’m ready when you are. What sounds good?");
    } catch (caught) {
      appendAssistantText(caught instanceof Error ? caught.message : "Something went wrong. Please try again.");
    } finally {
      setSending(false);
    }
  };

  const onComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void sendMessage();
    }
  };

  const toggleMicrophone = () => {
    if (listening) {
      recognitionRef.current?.stop();
      setListening(false);
      return;
    }
    const SpeechRecognitionConstructor =
      (window as SpeechWindow).SpeechRecognition ?? (window as SpeechWindow).webkitSpeechRecognition;
    if (!SpeechRecognitionConstructor) return;
    const recognition = new SpeechRecognitionConstructor();
    recognition.lang = "en-IN";
    recognition.continuous = false;
    recognition.interimResults = false;
    recognition.onresult = (event) => {
      const spoken = event.results[0]?.[0]?.transcript;
      if (spoken) setComposer((current) => current ? `${current} ${spoken}` : spoken);
    };
    recognition.onend = () => setListening(false);
    recognition.onerror = () => setListening(false);
    recognitionRef.current = recognition;
    recognition.start();
    setListening(true);
  };

  const cancelOrder = async () => {
    if (!activeOrderId || !token) return;
    setOrderError("");
    try {
      const response = await fetch(`${API_URL}/api/orders/${encodeURIComponent(activeOrderId)}/cancel`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Cancelled from Twiggy Genie." }),
      });
      const result: unknown = await response.json();
      if (!response.ok || !isRecord(result) || !isRecord(result.order)) {
        throw new Error(isRecord(result) && typeof result.message === "string" ? result.message : "Could not cancel this order.");
      }
      setOrderState({ order: { id: activeOrderId, status: String(result.order.status) } });
      void loadOrders();
    } catch (caught) {
      setOrderError(caught instanceof Error ? caught.message : "Could not cancel this order.");
    }
  };

  const copyMessage = async (entry: ChatEntry) => {
    try {
      await navigator.clipboard.writeText(entry.content);
      setCopiedMessageId(entry.id);
      setCopyError("");
    } catch {
      setCopyError("Could not copy this message. Check clipboard permissions and try again.");
    }
  };

  const reusePrompt = (content: string) => {
    setComposer(content);
    composerRef.current?.focus();
  };

  const preview = cart ? lastPreview(messages, cart.version, currentTime) : undefined;
  const canCancel = orderState?.order.status === "PLACED" || orderState?.order.status === "ACCEPTED";
  const budgetRupees = profile ? Math.floor(profile.default_budget_paise / 100) : 500;
  const dietaryLabel = profile?.diet === "jain"
    ? "Jain"
    : profile?.diet === "eggetarian"
      ? "eggetarian"
      : profile?.diet === "nonveg"
        ? "non-vegetarian"
        : "vegetarian";
  const allergenGuidance = profile?.allergens.length
    ? `avoiding ${profile.allergens.join(", ")}`
    : undefined;
  const quickPrompts = [
    `Find a ${dietaryLabel} meal under ₹${budgetRupees} ${allergenGuidance ?? "that fits my food preferences"}`,
    `Thoda spicy ${dietaryLabel} options ${allergenGuidance ?? "that fit my food preferences"}`,
    profile?.diet === "jain"
      ? `Find Jain-friendly comfort food ${allergenGuidance ?? "that fits my food preferences"}`
      : `Find a comforting ${dietaryLabel} dinner under ₹${budgetRupees}`,
  ];
  const greetingName = profile?.is_eval && profile.name === "Evaluation User"
    ? "Guest"
    : profile?.name.split(" ")[0] ?? "foodie";

  return (
    <div className="workspace-shell flex min-h-screen flex-col bg-[#f7f8f4] text-[#20342b] lg:h-screen lg:overflow-hidden">
      <header className="z-30 h-16 shrink-0 border-b border-[#e6e9e2] bg-[#f7f8f4]/90 backdrop-blur-xl">
        <div className="mx-auto flex h-full max-w-[1600px] items-center justify-between px-4 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-[14px] bg-[#18764f] text-white shadow-sm">
              <Leaf size={21} />
            </div>
            <div>
              <p className="text-[17px] font-extrabold leading-tight tracking-tight">twiggy<span className="text-[#e58b50]">.</span></p>
              <p className="text-[10px] font-bold uppercase tracking-[0.17em] text-[#839087]">your food, your way</p>
            </div>
          </div>
          <div className="hidden items-center gap-2 rounded-full border border-[#e6e9e2] bg-white px-3.5 py-2 text-sm font-semibold text-[#526258] sm:flex">
            <MapPin size={15} className="text-[#18764f]" />
            {profile?.city ?? "Bengaluru"}
            <span className="h-1 w-1 rounded-full bg-[#aab5ac]" />
            <span className="text-xs font-medium text-[#89958b]">6 cities</span>
          </div>
          <div className="flex items-center gap-2">
            {profile ? (
              <>
                <button onClick={() => setProfileOpen(true)} className="flex items-center gap-2 rounded-full border border-[#e6e9e2] bg-white p-1.5 pr-3 text-sm font-semibold hover:border-[#c5d7c8]">
                  <span className="flex h-8 w-8 items-center justify-center rounded-full bg-[#eaf5ed] text-[#18764f]"><UserRound size={16} /></span>
                  <span className="hidden max-w-[100px] truncate sm:inline">{profile.is_eval && profile.name === "Evaluation User" ? "Guest" : profile.name}</span>
                  <Settings2 size={15} className="text-[#839087]" />
                </button>
                <button onClick={clearSession} aria-label="Log out" title="Log out" className="rounded-full p-2 text-[#78877d] hover:bg-white"><LogOut size={17} /></button>
              </>
            ) : (
              <>
                <button onClick={() => setAuthOpen(true)} className="shrink-0 whitespace-nowrap rounded-full px-3 py-1.5 text-sm font-bold text-[#526258] hover:bg-white">Log in</button>
                <button onClick={() => void tryDemo()} disabled={authBusy} className="flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full bg-[#18764f] px-3 py-1.5 text-sm font-bold text-white shadow-sm transition hover:bg-[#116342] disabled:opacity-60">
                  {authBusy ? <LoaderCircle size={16} className="animate-spin" /> : <Sparkles size={15} />}
                  Try demo
                </button>
              </>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto grid w-full max-w-[1600px] flex-1 grid-cols-1 gap-4 px-3 py-3 sm:px-5 lg:min-h-0 lg:overflow-hidden lg:grid-cols-[230px_minmax(0,1fr)_280px] xl:grid-cols-[260px_minmax(0,1fr)_320px]">
        <aside className="scrollbar-soft hidden min-h-0 space-y-4 overflow-y-auto lg:block">
          <section className="dot-grid overflow-hidden rounded-[24px] border border-[#e6e9e2] bg-white p-5">
            <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.14em] text-[#18764f]"><Sun size={15} /> A little inspiration</div>
            <h2 className="mt-4 text-xl font-bold leading-snug">{timeGreeting}, {greetingName}.</h2>
            <p className="mt-2 text-sm leading-6 text-[#78877d]">{weather?.suggestion ?? "Tell me what sounds good, and I’ll find a safe favourite nearby."}</p>
            {weather?.weather && (
              <div className="mt-4 inline-flex items-center gap-2 rounded-full bg-[#f0f6ee] px-3 py-2 text-xs font-semibold text-[#526258]">
                <CloudSun size={15} className="text-[#e58b50]" />
                {Math.round(weather.weather.temperature_c)}° · {weather.weather.condition}
              </div>
            )}
            <p className="mt-4 text-[11px] font-medium text-[#99a39b]">Weather by Open-Meteo · {profile?.city ?? "Bengaluru"}</p>
          </section>

          <section className="rounded-[24px] border border-[#e6e9e2] bg-white p-5">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold">Quick cravings</h2>
              <Utensils size={16} className="text-[#e58b50]" />
            </div>
            <div className="mt-3 space-y-2">
              {quickPrompts.map((prompt, index) => (
                <button key={prompt} onClick={() => void sendMessage(prompt)} disabled={sending} className="group flex w-full items-start justify-between gap-2 rounded-xl bg-[#f7f8f4] px-3 py-3 text-left text-xs font-semibold leading-5 text-[#526258] transition hover:bg-[#eaf5ed] hover:text-[#18764f] disabled:opacity-50">
                  <span>{prompt}</span><ArrowRight size={14} className={`mt-0.5 shrink-0 ${index === 1 ? "text-[#e58b50]" : "text-[#a8b2aa]"}`} />
                </button>
              ))}
            </div>
          </section>

          {orders.length > 0 && (
            <section className="rounded-[24px] border border-[#e6e9e2] bg-white p-5">
              <div className="flex items-center gap-2 text-sm font-bold"><ShoppingBag size={16} className="text-[#18764f]" /> A familiar favourite</div>
              <p className="mt-2 text-xs leading-5 text-[#78877d]">Your recent order was from <strong className="text-[#526258]">{orders[0]?.restaurant_name ?? "your favourite"}</strong>.</p>
              <button onClick={() => void sendMessage(`Order my usual from ${orders[0]?.restaurant_name ?? "my recent restaurant"}`)} className="mt-3 text-xs font-bold text-[#18764f] hover:underline">Order your usual <span aria-hidden>→</span></button>
            </section>
          )}

          <div className="rounded-[20px] bg-[#eaf5ed] p-4 text-xs leading-5 text-[#526258]">
            <div className="flex items-center gap-2 font-bold text-[#18764f]"><Leaf size={15} /> Safety comes first</div>
            <p className="mt-2">Your diet and allergens are checked by code—not just by the assistant.</p>
          </div>
        </aside>

        <section className="panel-shadow flex min-h-[520px] min-w-0 flex-col overflow-hidden rounded-[26px] border border-[#e6e9e2] bg-white lg:min-h-0">
          <div className="flex items-center justify-between border-b border-[#edf0eb] px-5 py-4 sm:px-6">
            <div className="flex items-center gap-3">
              <div className="relative flex h-10 w-10 items-center justify-center rounded-[15px] bg-[#fff4e9] text-[#e58b50]"><Sparkles size={19} /><span className="absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-white bg-[#5fb778]" /></div>
              <div>
                <h1 className="text-[15px] font-bold">Chat with Genie</h1>
                <p className="mt-0.5 text-xs text-[#8b978e]">{token ? "Here to make your next meal easy" : "Try a demo or sign in to start ordering"}</p>
              </div>
            </div>
            <div className="flex items-center gap-1">
              <button onClick={() => setSpeakReplies((current) => !current)} aria-label={speakReplies ? "Turn voice replies off" : "Turn voice replies on"} title={speakReplies ? "Voice replies on" : "Voice replies off"} className={`rounded-full p-2.5 ${speakReplies ? "bg-[#eaf5ed] text-[#18764f]" : "text-[#8b978e] hover:bg-[#f4f6f2]"}`}>
                {speakReplies ? <Volume2 size={17} /> : <VolumeX size={17} />}
              </button>
              <button onClick={() => setMessages([])} aria-label="Start a fresh chat" title="New chat" className="rounded-full p-2.5 text-[#8b978e] hover:bg-[#f4f6f2]">
                <ArrowDown size={17} className="rotate-180" />
              </button>
            </div>
          </div>

          <div className="scrollbar-soft flex min-h-0 flex-1 flex-col space-y-5 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
            {messages.length === 0 && (
              <div className="mx-auto my-auto max-w-xl py-4 text-center sm:py-6">
                <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-[24px] bg-[#eaf5ed] text-[#18764f]"><span className="text-3xl">🥗</span></div>
                <p className="mt-3 text-[11px] font-bold uppercase tracking-[0.16em] text-[#18764f]">Your neighbourhood, thoughtfully picked</p>
                <h2 className="mt-2 text-2xl font-extrabold tracking-tight sm:text-3xl">Craving something good?</h2>
                <p className="mx-auto mt-2 max-w-md text-sm leading-5 text-[#78877d]">Tell me what you’re in the mood for. I’ll find a delicious option that fits your preferences and budget.</p>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-[#e4e9e2] bg-white px-3 py-2 text-[11px] font-semibold text-[#526258]">
                    <MapPin size={13} className="text-[#18764f]" /> {profile?.city ?? "Local favourites"}
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-[#e4e9e2] bg-white px-3 py-2 text-[11px] font-semibold capitalize text-[#526258]">
                    <Leaf size={13} className="text-[#18764f]" />
                    {profile ? `${formatRupees(profile.default_budget_paise)} budget · ${profile.diet}` : "Preferences come first"}
                  </span>
                </div>
                {!token && (
                  <button onClick={() => void tryDemo()} disabled={authBusy} className="mt-4 inline-flex items-center gap-2 rounded-full bg-[#18764f] px-5 py-2.5 text-sm font-bold text-white hover:bg-[#116342] disabled:opacity-60">
                    {authBusy ? <LoaderCircle size={16} className="animate-spin" /> : <Sparkles size={15} />}
                    Try Demo · Veg · No Peanuts · ₹500
                  </button>
                )}
              </div>
            )}
            {messages.map((entry) => (
              <article key={entry.id} className={`flex gap-3 ${entry.role === "user" ? "flex-row-reverse" : ""}`}>
                {entry.role === "assistant" ? (
                  <div className="mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#eaf5ed] text-[#18764f]"><Sparkles size={15} /></div>
                ) : (
                  <div className="mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#f3eee7] text-[#99724d]"><UserRound size={15} /></div>
                )}
                <div className={`max-w-[88%] min-w-0 ${entry.role === "user" ? "text-right" : ""}`}>
                  {entry.traces && entry.traces.length > 0 && (
                    <div className="mb-2 flex flex-wrap gap-1.5">
                      {entry.traces.map((trace, index) => (
                        <details key={`${trace.name}-${index}`} className="group relative text-left">
                          <summary className={`flex cursor-pointer list-none items-center gap-1.5 rounded-full border px-2.5 py-1.5 text-[10px] font-bold capitalize ${trace.ok ? "border-[#dceadd] bg-[#f3f8f1] text-[#4c7757]" : trace.data === null ? "border-[#e8e9e4] bg-[#f7f8f4] text-[#89958b]" : "border-red-200 bg-red-50 text-red-700"}`}>
                            {trace.ok ? <CheckCircle2 size={12} /> : trace.data === null ? <LoaderCircle size={12} className="animate-spin" /> : <XCircle size={12} />}
                            {prettyToolName(trace.name)}
                            <ChevronDown size={11} className="transition group-open:rotate-180" />
                          </summary>
                          <div className="absolute left-0 top-full z-20 mt-2 w-[min(360px,80vw)] rounded-2xl border border-[#e6e9e2] bg-white p-3 text-left shadow-xl">
                            <p className={`text-xs font-semibold ${trace.ok ? "text-[#4c7757]" : "text-red-700"}`}>{trace.summary}</p>
                            <p className="mt-2 text-[10px] font-bold uppercase tracking-wider text-[#89958b]">Arguments</p>
                            <pre className="scrollbar-soft mt-1 max-h-24 overflow-auto rounded-lg bg-[#f7f8f4] p-2 text-[10px] leading-4 text-[#526258]">{JSON.stringify(trace.args, null, 2)}</pre>
                            <p className="mt-2 text-[10px] font-bold uppercase tracking-wider text-[#89958b]">Result data</p>
                            <pre className="scrollbar-soft mt-1 max-h-48 overflow-auto rounded-lg bg-[#f7f8f4] p-2 text-[10px] leading-4 text-[#526258]">{JSON.stringify(trace.data, null, 2)?.slice(0, 5000) ?? "Waiting for result…"}</pre>
                          </div>
                        </details>
                      ))}
                    </div>
                  )}
                  <div className="group/message relative pb-8">
                    <div className={`whitespace-pre-wrap rounded-[20px] px-4 py-3 text-left text-sm leading-6 ${entry.role === "user" ? "rounded-tr-md bg-[#18764f] text-white" : "rounded-tl-md bg-[#f5f7f2] text-[#34473b]"}`}>
                      {entry.content
                        ? entry.role === "assistant"
                          ? renderAssistantMarkdown(entry.content)
                          : entry.content
                        : <span className="inline-flex items-center gap-2 text-[#839087]"><span className="flex gap-1"><i className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#94a49a]" /><i className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#94a49a] [animation-delay:120ms]" /><i className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#94a49a] [animation-delay:240ms]" /></span> Genie is thinking…</span>}
                    </div>
                    {entry.content && !entry.id.startsWith("order-status:") && (
                      <div className={`absolute bottom-0 z-10 flex items-center gap-1 rounded-lg border border-[#e6e9e2] bg-white/95 p-1 shadow-sm backdrop-blur transition-opacity group-hover/message:opacity-100 group-focus-within/message:opacity-100 ${entry.role === "user" ? "right-0" : "left-0"} opacity-100 sm:opacity-0`}>
                        <button
                          type="button"
                          onClick={() => void copyMessage(entry)}
                          aria-label={copiedMessageId === entry.id ? "Copied message" : "Copy message"}
                          title={copiedMessageId === entry.id ? "Copied" : "Copy message"}
                          className="flex items-center gap-1 rounded-md px-2 py-1 text-[10px] font-semibold text-[#78877d] hover:bg-[#f2f7f1] hover:text-[#18764f]"
                        >
                          {copiedMessageId === entry.id ? <Check size={12} /> : <Copy size={12} />}
                          {copiedMessageId === entry.id ? "Copied" : "Copy"}
                        </button>
                        {entry.role === "user" && (
                          <button
                            type="button"
                            onClick={() => reusePrompt(entry.content)}
                            aria-label="Reuse this prompt"
                            title="Reuse this prompt"
                            className="flex items-center gap-1 rounded-md px-2 py-1 text-[10px] font-semibold text-[#78877d] hover:bg-[#f2f7f1] hover:text-[#18764f]"
                          >
                            <Clipboard size={12} /> Reuse
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </article>
            ))}
            <div ref={chatEndRef} />
          </div>

          <div className="sticky bottom-0 z-20 shrink-0 border-t border-[#edf0eb] bg-white/95 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur-xl sm:p-4">
            {!token && (
              <div className="mb-3 flex items-center justify-between rounded-xl bg-[#fff7ed] px-3 py-2.5 text-xs text-[#8a6345]">
                <span>Sign in or try the demo to chat with Genie.</span>
                <button onClick={() => setAuthOpen(true)} className="font-bold underline">Sign in</button>
              </div>
            )}
            {copyError && <p role="alert" className="mb-2 text-xs text-red-700">{copyError}</p>}
            <div className="flex items-end gap-2 rounded-[20px] border border-[#e2e8e0] bg-white p-2 shadow-[0_4px_18px_rgba(37,61,43,0.04)] focus-within:border-[#a9cdb1]">
              {micAvailable && (
                <button onClick={toggleMicrophone} title={listening ? "Stop listening" : "Speak your order"} aria-label={listening ? "Stop listening" : "Speak your order"} className={`mb-0.5 rounded-xl p-2.5 ${listening ? "bg-red-50 text-red-600" : "text-[#829087] hover:bg-[#f4f6f2]"}`}>
                  {listening ? <MicOff size={18} /> : <Mic size={18} />}
                </button>
              )}
              <textarea ref={composerRef} value={composer} onChange={(event) => setComposer(event.target.value)} onKeyDown={onComposerKeyDown} rows={1} placeholder={token ? "Craving something?" : "Try demo to chat"} disabled={!token || sending} className="max-h-28 min-h-11 flex-1 resize-none bg-transparent px-2 py-2.5 text-sm leading-normal outline-none placeholder:text-[#a5afa7] disabled:cursor-not-allowed" />
              <button onClick={() => void sendMessage()} disabled={!token || sending || !composer.trim()} aria-label="Send message" className="mb-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-[14px] bg-[#18764f] text-white transition hover:bg-[#116342] disabled:cursor-not-allowed disabled:bg-[#dce5dc]">
                {sending ? <LoaderCircle size={17} className="animate-spin" /> : <Send size={17} />}
              </button>
            </div>
            <p className="mt-2 text-center text-[10px] text-[#a2aca4]">Genie checks diet and allergens before adding anything to your cart.</p>
          </div>
        </section>

        <aside className="scrollbar-soft min-h-0 space-y-4 overflow-y-auto">
          <section className="panel-shadow overflow-hidden rounded-[26px] border border-[#e6e9e2] bg-white">
            <div className="flex items-center justify-between border-b border-[#edf0eb] px-5 py-4">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#fff4e9] text-[#e58b50]"><ShoppingBag size={17} /></div>
                <div><h2 className="text-sm font-bold">Your cart</h2><p className="mt-0.5 text-[11px] text-[#8b978e]">{cart?.items.length ?? 0} {cart?.items.length === 1 ? "item" : "items"} · live total</p></div>
              </div>
              <button onClick={() => void refreshCart()} title="Refresh cart" className="rounded-full p-2 text-[#8b978e] hover:bg-[#f4f6f2]"><ArrowDown size={15} /></button>
            </div>
            <div className="p-5">
              {cartError && <p role="alert" className="mb-3 flex items-center gap-2 rounded-xl bg-red-50 px-3 py-2 text-xs text-red-700"><CircleAlert size={14} />{cartError}</p>}
              {!cart || cart.items.length === 0 ? (
                <div className="rounded-2xl bg-[#f7f8f4] px-4 py-7 text-center">
                  <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-white text-[#9aaa9d]"><ShoppingBag size={20} /></div>
                  <p className="mt-3 text-sm font-bold text-[#526258]">Your cart is taking a breather</p>
                  <p className="mt-1 text-xs leading-5 text-[#8b978e]">Tell Genie what you’re craving to get started.</p>
                </div>
              ) : (
                <>
                  {cart.restaurant && <div className="mb-4 flex items-center gap-2 rounded-xl bg-[#f4f8f2] px-3 py-2.5 text-xs font-bold text-[#49644f]"><MapPin size={14} className="text-[#18764f]" />{cart.restaurant.name}<span className="font-medium text-[#89958b]">· {cart.restaurant.city}</span></div>}
                  <div className="space-y-3">
                    {cart.items.map((item) => (
                      <div key={item.menu_item_id} className="flex items-start justify-between gap-3 text-sm">
                        <div className="flex min-w-0 gap-2.5"><span className="mt-1 h-2 w-2 shrink-0 rounded-full border border-[#18764f]" /><p className="truncate text-[#526258]">{item.name}<span className="ml-1.5 text-xs text-[#9aa49c]">× {item.quantity}</span></p></div>
                        <span className="shrink-0 font-semibold text-[#34473b]">{formatRupees(item.price_paise * item.quantity)}</span>
                      </div>
                    ))}
                  </div>
                  <div className="my-4 border-t border-dashed border-[#dfe5dd]" />
                  <div className="space-y-2 text-xs text-[#78877d]">
                    <div className="flex justify-between"><span>Subtotal</span><span>{formatRupees(cart.subtotal_paise)}</span></div>
                    <div className="flex justify-between"><span>GST · 5%</span><span>{formatRupees(cart.tax_paise)}</span></div>
                    <div className="flex justify-between"><span>Delivery</span><span>{formatRupees(cart.delivery_fee_paise)}</span></div>
                  </div>
                  <div className="my-4 border-t border-[#e6e9e2]" />
                  <div className="flex items-end justify-between">
                    <span className="text-sm font-bold">Total</span>
                    <span className="text-2xl font-extrabold tracking-tight">{formatRupees(cart.total_paise)}</span>
                  </div>
                  <div className={`mt-3 flex items-center justify-between rounded-xl px-3 py-2.5 text-xs font-bold ${cart.within_default_budget ? "bg-[#edf7ed] text-[#397c4b]" : "bg-[#fff3ec] text-[#b56538]"}`}>
                    <span>{cart.within_default_budget ? "Within your usual budget" : "A little over your usual budget"}</span>
                    {cart.within_default_budget ? <CheckCircle2 size={15} /> : <CircleAlert size={15} />}
                  </div>
                  {cart.total_paise > 200000 && <div className="mt-2 flex items-center gap-2 rounded-xl bg-[#fff3ec] px-3 py-2.5 text-xs font-bold text-[#b56538]"><CircleAlert size={15} />Extra confirmation needed above ₹2,000</div>}
                  <button onClick={() => void sendMessage("Preview my cart and show me the full price breakdown.")} disabled={!token || sending} className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl border border-[#cbdccd] bg-white px-4 py-3 text-sm font-bold text-[#18764f] transition hover:bg-[#f2f8f1] disabled:opacity-50">
                    Preview order <ArrowRight size={15} />
                  </button>
                  <button
                    onClick={() => void sendMessage("Yes, place the order.")}
                    disabled={!token || sending || !preview || preview.confirmations >= preview.required}
                    className="mt-2 flex w-full items-center justify-center gap-2 rounded-xl bg-[#18764f] px-4 py-3 text-sm font-bold text-white transition hover:bg-[#116342] disabled:cursor-not-allowed disabled:bg-[#dce5dc] disabled:text-[#89958b]"
                  >
                    {preview?.required === 2 && preview.confirmations > 0 ? "Confirm again · over ₹2,000" : "Send “Yes, place order”"}
                    <ArrowRight size={15} />
                  </button>
                  {!preview && <p className="mt-2 text-center text-[10px] text-[#9aa49c]">Preview first to get a fresh confirmation.</p>}
                </>
              )}
            </div>
          </section>

          <section className="panel-shadow rounded-[26px] border border-[#e6e9e2] bg-white p-5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#eaf5ed] text-[#18764f]"><Bike size={18} /></div>
                <div><h2 className="text-sm font-bold">Live order</h2><p className="mt-0.5 text-[11px] text-[#8b978e]">{activeOrderId ? `#${activeOrderId.slice(0, 8)}` : "Your next delicious thing"}</p></div>
              </div>
              <span className={`rounded-full px-2.5 py-1 text-[9px] font-extrabold uppercase tracking-wider ${orderState ? "bg-[#edf7ed] text-[#397c4b]" : "bg-[#f3f5f1] text-[#8b978e]"}`}>{orderState?.order.status.replaceAll("_", " ") ?? "Waiting"}</span>
            </div>
            {orderError && <p role="alert" className="mt-3 text-xs text-red-700">{orderError}</p>}
            {!activeOrderId ? (
              <div className="mt-4 rounded-2xl bg-[#f7f8f4] px-4 py-5 text-center">
                <p className="text-xs leading-5 text-[#8b978e]">When you place an order, we’ll keep its journey right here.</p>
                {orders.length > 0 && (
                  <button onClick={() => { setActiveOrderId(orders[0]!.id); setOrderState({ order: { id: orders[0]!.id, status: orders[0]!.status } }); }} className="mt-3 text-xs font-bold text-[#18764f] hover:underline">Track your latest order</button>
                )}
              </div>
            ) : (
              <>
                <div className="relative mt-6 space-y-0">
                  {orderSteps.map((step, index) => {
                    const currentIndex = orderSteps.indexOf(orderState?.order.status ?? "PLACED");
                    const completed = currentIndex >= index;
                    return (
                      <div key={step} className="relative flex min-h-[36px] items-start gap-3">
                        {index < orderSteps.length - 1 && <span className={`absolute left-[8px] top-[17px] h-[20px] w-px ${completed && currentIndex > index ? "bg-[#82bc8f]" : "bg-[#e6e9e2]"}`} />}
                        <span className={`relative z-10 mt-0.5 flex h-[17px] w-[17px] items-center justify-center rounded-full border ${completed ? "border-[#18764f] bg-[#18764f] text-white" : "border-[#d9e0d9] bg-white text-transparent"}`}>
                          {completed && <CheckCircle2 size={12} />}
                        </span>
                        <span className={`text-[11px] font-semibold ${completed ? "text-[#34473b]" : "text-[#a1aaa3]"}`}>{step.replaceAll("_", " ")}</span>
                        {orderState?.order.status === step && <span className="ml-auto text-[9px] font-bold uppercase tracking-wider text-[#18764f]">Now</span>}
                      </div>
                    );
                  })}
                </div>
                {orderState?.order.status === "CANCELLED" && <p className="mt-2 flex items-center gap-1.5 text-xs font-semibold text-red-700"><XCircle size={14} />This order was cancelled.</p>}
                {canCancel && <button onClick={() => void cancelOrder()} className="mt-2 text-xs font-bold text-red-600 hover:underline">Cancel order</button>}
              </>
            )}
          </section>

          {orders.length > 0 && (
            <section className="rounded-[22px] border border-[#e6e9e2] bg-white px-5 py-4">
              <div className="flex items-center gap-2 text-xs font-bold text-[#526258]"><ShoppingBag size={14} className="text-[#18764f]" />Recent order</div>
              <div className="mt-2 flex items-center justify-between gap-3">
                <div className="min-w-0"><p className="truncate text-xs font-semibold">{orders[0]?.restaurant_name ?? "Your restaurant"}</p><p className="mt-1 text-[10px] text-[#8b978e]">{orders[0]?.items.map((item) => `${item.quantity}× ${item.name_snapshot}`).join(", ")}</p></div>
                <button onClick={() => { setActiveOrderId(orders[0]!.id); setOrderState({ order: { id: orders[0]!.id, status: orders[0]!.status } }); }} className="shrink-0 text-[10px] font-bold text-[#18764f]">Track</button>
              </div>
            </section>
          )}
        </aside>
      </main>

      <AuthModal open={authOpen} onClose={() => setAuthOpen(false)} onAuth={authenticate} />
      {profile && token && (
        <ProfileDrawer
          key={`${profile.id}-${profile.name}-${profile.address}-${profile.city}-${profile.diet}-${profile.allergens.join(",")}-${profile.default_budget_paise}`}
          open={profileOpen}
          token={token}
          profile={profile}
          onClose={() => setProfileOpen(false)}
          onSaved={(updated) => setProfile(updated)}
        />
      )}
    </div>
  );
}
