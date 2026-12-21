export const CITIES = [
  "Bengaluru",
  "Mumbai",
  "Delhi",
  "Hyderabad",
  "Chennai",
  "Kolkata",
] as const;

export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export const ALLERGENS = [
  "peanuts",
  "dairy",
  "gluten",
  "shellfish",
  "soy",
  "tree nuts",
  "eggs",
] as const;

export type Diet = (typeof DIETS)[number];

export interface UserProfile {
  id: string;
  email: string | null;
  name: string;
  address: string;
  city: string;
  diet: Diet;
  allergens: string[];
  default_budget_paise: number;
  is_eval: boolean;
}

export interface ToolTrace {
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  summary: string;
  data: unknown;
}

export interface ChatEntry {
  id: string;
  role: "user" | "assistant";
  content: string;
  traces?: ToolTrace[];
}

export interface CartItem {
  menu_item_id: string;
  name: string;
  quantity: number;
  price_paise: number;
}

export interface CartSnapshot {
  version: number;
  restaurant: { name: string; city: string } | null;
  items: CartItem[];
  subtotal_paise: number;
  tax_paise: number;
  delivery_fee_paise: number;
  total_paise: number;
  within_default_budget: boolean;
}

export interface OrderSummary {
  id: string;
  restaurant_name?: string;
  status: string;
  total_paise: number;
  created_at: string;
  items: Array<{ name_snapshot: string; quantity: number }>;
}
