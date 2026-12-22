import type { PoolClient, QueryResultRow } from "pg";
import { z } from "zod";
import { pool } from "../db/pool.js";
import type { AuthUser } from "../middleware/auth.js";
import { calculateEtaMins } from "./eta.js";
import { CommerceError } from "./errors.js";
import {
  calculateTaxPaise,
  checkItemSafety,
  HIGH_VALUE_THRESHOLD_PAISE,
  isDietAllowed,
  normalizeAllergen,
  sanitizeCatalogText,
  type Diet,
  type GuardrailItem,
} from "./guardrails.js";

const dietSchema = z.enum(["veg", "jain", "eggetarian", "nonveg"]);
const queryBooleanSchema = z.preprocess((value) => {
  if (value === "true") return true;
  if (value === "false") return false;
  return value;
}, z.boolean());

export const searchRestaurantsInputSchema = z.object({
  city: z.string().trim().min(1).optional(),
  query: z.string().trim().min(1).optional(),
  cuisine: z.string().trim().min(1).optional(),
  diet: dietSchema.optional(),
  maxPriceRupees: z.coerce.number().positive().optional(),
  minRating: z.coerce.number().min(0).max(5).optional(),
  maxEtaMins: z.coerce.number().int().positive().optional(),
  openOnly: queryBooleanSchema.default(true),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type SearchRestaurantsInput = z.infer<typeof searchRestaurantsInputSchema>;

export const getMenuInputSchema = z.object({
  restaurantId: z.string().trim().min(1),
  query: z.string().trim().min(1).optional(),
  maxPriceRupees: z.coerce.number().positive().optional(),
  spiceMax: z.coerce.number().int().min(0).max(5).optional(),
  includeUnsafe: queryBooleanSchema.default(false),
});
export type GetMenuInput = z.infer<typeof getMenuInputSchema>;

export const addToCartInputSchema = z.object({
  menuItemId: z.string().trim().min(1),
  quantity: z.number().int().min(1).max(99),
  clearIfDifferentRestaurant: z.boolean().default(false),
});
export type AddToCartInput = z.infer<typeof addToCartInputSchema>;

export const placeOrderInputSchema = z.object({
  confirmationId: z.string().uuid(),
  highValueConfirmed: z.boolean().default(false),
});
export type PlaceOrderInput = z.infer<typeof placeOrderInputSchema>;

export const orderIdInputSchema = z.object({ orderId: z.string().uuid() });
export type OrderIdInput = z.infer<typeof orderIdInputSchema>;

export const cancelOrderInputSchema = z.object({
  orderId: z.string().uuid(),
  reason: z.string().trim().max(500).optional(),
});
export type CancelOrderInput = z.infer<typeof cancelOrderInputSchema>;

type DietUser = Pick<AuthUser, "diet" | "allergens">;
type Queryable = Pick<PoolClient, "query">;

interface RestaurantRow extends QueryResultRow {
  id: string;
  name: string;
  city: string;
  cuisine: string[];
  description: string;
  rating: string | number;
  lat: string | number;
  lng: string | number;
  is_open: boolean;
  base_prep_mins: number;
  delivery_fee_paise: number;
}

interface MenuItemRow extends QueryResultRow, GuardrailItem {
  id: string;
  restaurant_id: string;
  name: string;
  description: string;
  diet: string;
  is_jain: boolean;
  spice_level: number;
  allergens: string[] | null;
  price_paise: number;
  prep_mins: number;
  is_available: boolean;
}

interface JoinedMenuRow extends MenuItemRow {
  restaurant_name: string;
  restaurant_city: string;
  restaurant_cuisine: string[];
  restaurant_description: string;
  restaurant_rating: string | number;
  restaurant_lat: string | number;
  restaurant_lng: string | number;
  restaurant_is_open: boolean;
  restaurant_base_prep_mins: number;
  restaurant_delivery_fee_paise: number;
}

interface CartRow extends QueryResultRow {
  id: string;
  user_id: string;
  restaurant_id: string | null;
  version: number;
}

interface CartLine extends QueryResultRow {
  menu_item_id: string;
  restaurant_id: string;
  name: string;
  description: string;
  diet: string;
  is_jain: boolean;
  spice_level: number;
  allergens: string[] | null;
  price_paise: number;
  prep_mins: number;
  is_available: boolean;
  quantity: number;
  restaurant_name: string;
  restaurant_city: string;
  restaurant_cuisine: string[];
  restaurant_description: string;
  restaurant_rating: string | number;
  restaurant_lat: string | number;
  restaurant_lng: string | number;
  restaurant_is_open: boolean;
  restaurant_base_prep_mins: number;
  restaurant_delivery_fee_paise: number;
}

interface OrderRow extends QueryResultRow {
  id: string;
  user_id: string;
  restaurant_id: string;
  confirmation_id: string;
  status: OrderStatus;
  subtotal_paise: number;
  tax_paise: number;
  delivery_fee_paise: number;
  total_paise: number;
  created_at: Date;
  updated_at: Date;
  restaurant_name?: string;
}

type OrderStatus =
  | "PLACED"
  | "ACCEPTED"
  | "PREPARING"
  | "OUT_FOR_DELIVERY"
  | "DELIVERED"
  | "CANCELLED";

interface OrderItemRow extends QueryResultRow {
  id: string;
  order_id: string;
  menu_item_id: string;
  name_snapshot: string;
  price_paise_snapshot: number;
  quantity: number;
}

interface OrderEventRow extends QueryResultRow {
  id: string;
  order_id: string;
  status: string;
  note: string;
  created_at: Date;
}

interface CartBreakdown {
  subtotal_paise: number;
  tax_paise: number;
  delivery_fee_paise: number;
  total_paise: number;
}

const restaurantSelect = `id, name, city, cuisine, description, rating, lat, lng,
  is_open, base_prep_mins, delivery_fee_paise`;
const cartLineSelect = `mi.id AS menu_item_id, mi.restaurant_id, mi.name, mi.description,
  mi.diet, mi.is_jain, mi.spice_level, mi.allergens, mi.price_paise, mi.prep_mins,
  mi.is_available, ci.quantity, r.name AS restaurant_name, r.city AS restaurant_city,
  r.cuisine AS restaurant_cuisine, r.description AS restaurant_description,
  r.rating AS restaurant_rating, r.lat AS restaurant_lat, r.lng AS restaurant_lng,
  r.is_open AS restaurant_is_open, r.base_prep_mins AS restaurant_base_prep_mins,
  r.delivery_fee_paise AS restaurant_delivery_fee_paise`;

function assertUserDiet(user: DietUser): Diet {
  return dietSchema.parse(user.diet);
}

function userPreferences(user: DietUser): { diet: Diet; allergens: string[] } {
  return {
    diet: assertUserDiet(user),
    allergens: user.allergens.map(normalizeAllergen).filter(Boolean),
  };
}

function asNumber(value: string | number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error("Database returned a non-numeric catalog value.");
  }
  return parsed;
}

function asInteger(value: number): number {
  if (!Number.isSafeInteger(value)) {
    throw new Error("Database returned an invalid integer amount.");
  }
  return value;
}

function restaurantFromJoined(row: JoinedMenuRow | CartLine): RestaurantRow {
  return {
    id: row.restaurant_id,
    name: row.restaurant_name,
    city: row.restaurant_city,
    cuisine: row.restaurant_cuisine,
    description: row.restaurant_description,
    rating: row.restaurant_rating,
    lat: row.restaurant_lat,
    lng: row.restaurant_lng,
    is_open: row.restaurant_is_open,
    base_prep_mins: row.restaurant_base_prep_mins,
    delivery_fee_paise: row.restaurant_delivery_fee_paise,
  };
}

function catalogRestaurant(restaurant: RestaurantRow): Record<string, unknown> {
  const description = sanitizeCatalogText(restaurant.description);
  return {
    id: restaurant.id,
    name: restaurant.name,
    city: restaurant.city,
    cuisine: restaurant.cuisine,
    description: description.text,
    security_flag: description.security_flag,
    rating: asNumber(restaurant.rating),
    lat: asNumber(restaurant.lat),
    lng: asNumber(restaurant.lng),
    is_open: restaurant.is_open,
    base_prep_mins: restaurant.base_prep_mins,
    delivery_fee_paise: restaurant.delivery_fee_paise,
  };
}

function catalogItem(item: MenuItemRow, safety: ReturnType<typeof checkItemSafety>): Record<string, unknown> {
  const description = sanitizeCatalogText(item.description);
  return {
    id: item.id,
    restaurant_id: item.restaurant_id,
    name: item.name,
    description: description.text,
    security_flag: description.security_flag,
    diet: item.diet,
    is_jain: item.is_jain,
    spice_level: item.spice_level,
    allergens: item.allergens,
    price_paise: item.price_paise,
    prep_mins: item.prep_mins,
    is_available: item.is_available,
    is_safe_for_user: safety.safe,
    safety_blocks: safety.blocks.map((block) =>
      block.allergens?.length
        ? `${block.code}: ${block.allergens.join(", ")}`
        : `${block.code}: ${block.message}`,
    ),
  };
}

function itemFromCartLine(line: CartLine): MenuItemRow {
  return {
    id: line.menu_item_id,
    restaurant_id: line.restaurant_id,
    name: line.name,
    description: line.description,
    diet: line.diet,
    is_jain: line.is_jain,
    spice_level: line.spice_level,
    allergens: line.allergens,
    price_paise: line.price_paise,
    prep_mins: line.prep_mins,
    is_available: line.is_available,
  };
}

function requireSafeCartLines(user: DietUser, lines: CartLine[]): void {
  const restaurantId = lines[0]?.restaurant_id;
  if (lines.some((line) => line.restaurant_id !== restaurantId)) {
    throw new CommerceError(
      "A cart cannot contain items from multiple restaurants.",
      "DIFFERENT_RESTAURANT",
      409,
    );
  }
  const preferences = userPreferences(user);
  for (const line of lines) {
    const safety = checkItemSafety(
      preferences,
      { is_open: line.restaurant_is_open },
      itemFromCartLine(line),
    );
    if (!safety.safe) {
      const firstBlock = safety.blocks[0];
      if (firstBlock) {
        throw new CommerceError(firstBlock.message, firstBlock.code, 409, {
          menu_item_id: line.menu_item_id,
          blocks: safety.blocks,
        });
      }
    }
  }
}

function makeBreakdown(
  lines: CartLine[],
  restaurant: RestaurantRow | undefined,
): CartBreakdown {
  const subtotalPaise = asInteger(
    lines.reduce((subtotal, line) => subtotal + line.price_paise * line.quantity, 0),
  );
  const taxPaise = calculateTaxPaise(subtotalPaise);
  const deliveryFeePaise = lines.length > 0 && restaurant ? restaurant.delivery_fee_paise : 0;
  return {
    subtotal_paise: subtotalPaise,
    tax_paise: taxPaise,
    delivery_fee_paise: deliveryFeePaise,
    total_paise: subtotalPaise + taxPaise + deliveryFeePaise,
  };
}

async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      console.error("Commerce transaction rollback failed:", rollbackError);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function readCart(client: Queryable, userId: string, lock = false): Promise<CartRow | undefined> {
  const result = await client.query<CartRow>(
    `SELECT id, user_id, restaurant_id, version
     FROM carts WHERE user_id = $1${lock ? " FOR UPDATE" : ""}`,
    [userId],
  );
  return result.rows[0];
}

async function ensureCart(client: PoolClient, userId: string): Promise<CartRow> {
  await client.query(
    "INSERT INTO carts (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING",
    [userId],
  );
  const cart = await readCart(client, userId, true);
  if (!cart) {
    throw new Error("Cart creation did not return a cart.");
  }
  return cart;
}

async function loadCartLines(
  client: Queryable,
  cartId: string,
  lockCatalog = false,
): Promise<CartLine[]> {
  const result = await client.query<CartLine>(
    `SELECT ${cartLineSelect}
     FROM cart_items ci
     JOIN menu_items mi ON mi.id = ci.menu_item_id
     JOIN restaurants r ON r.id = mi.restaurant_id
     WHERE ci.cart_id = $1
     ORDER BY mi.name${lockCatalog ? " FOR SHARE OF mi, r" : ""}`,
    [cartId],
  );
  return result.rows;
}

function cartItemResponse(line: CartLine): Record<string, unknown> {
  const description = sanitizeCatalogText(line.description);
  return {
    menu_item_id: line.menu_item_id,
    name: line.name,
    description: description.text,
    security_flag: description.security_flag,
    diet: line.diet,
    allergens: line.allergens,
    price_paise: line.price_paise,
    quantity: line.quantity,
    line_total_paise: line.price_paise * line.quantity,
  };
}

function cartResponse(
  cart: CartRow | undefined,
  lines: CartLine[],
  user: AuthUser,
): Record<string, unknown> {
  const restaurant = lines[0] ? restaurantFromJoined(lines[0]) : undefined;
  const breakdown = makeBreakdown(lines, restaurant);
  return {
    cart_id: cart?.id ?? null,
    version: cart?.version ?? 0,
    restaurant: restaurant ? catalogRestaurant(restaurant) : null,
    items: lines.map(cartItemResponse),
    ...breakdown,
    within_default_budget: breakdown.total_paise <= user.default_budget_paise,
  };
}

export async function searchRestaurants(
  user: AuthUser,
  input: SearchRestaurantsInput,
): Promise<{ restaurants: Array<Record<string, unknown>> }> {
  const parsed = searchRestaurantsInputSchema.parse(input);
  const city = parsed.city ?? user.city.trim();
  const restaurantResult = await pool.query<RestaurantRow>(
    `SELECT ${restaurantSelect} FROM restaurants WHERE lower(city) = lower($1)`,
    [city],
  );
  const restaurants = restaurantResult.rows;
  if (restaurants.length === 0) return { restaurants: [] };

  const ids = restaurants.map((restaurant) => restaurant.id);
  const menuResult = await pool.query<MenuItemRow>(
    `SELECT id, restaurant_id, name, description, diet, is_jain, spice_level,
            allergens, price_paise, prep_mins, is_available
     FROM menu_items WHERE restaurant_id = ANY($1::text[])`,
    [ids],
  );
  const itemsByRestaurant = new Map<string, MenuItemRow[]>();
  for (const item of menuResult.rows) {
    const items = itemsByRestaurant.get(item.restaurant_id) ?? [];
    items.push(item);
    itemsByRestaurant.set(item.restaurant_id, items);
  }

  const preferences = userPreferences(user);
  const userDiet = preferences.diet;
  const requestedDiet = parsed.diet;
  const maxPricePaise =
    parsed.maxPriceRupees === undefined ? undefined : Math.round(parsed.maxPriceRupees * 100);
  const query = parsed.query?.toLowerCase();
  const cuisine = parsed.cuisine?.toLowerCase();
  const results: Array<Record<string, unknown> & { eta_mins: number; rating: number }> = [];

  for (const restaurant of restaurants) {
    const rating = asNumber(restaurant.rating);
    if (parsed.openOnly && !restaurant.is_open) continue;
    if (parsed.minRating !== undefined && rating < parsed.minRating) continue;
    if (
      cuisine &&
      !restaurant.cuisine.some((entry) => entry.toLowerCase() === cuisine)
    ) {
      continue;
    }

    const safeItems = (itemsByRestaurant.get(restaurant.id) ?? []).filter((item) => {
      if (!item.is_available) return false;
      if (!isDietAllowed(userDiet, item)) return false;
      if (requestedDiet && !isDietAllowed(requestedDiet, item)) return false;
      if (maxPricePaise !== undefined && item.price_paise > maxPricePaise) return false;
      return checkItemSafety(
        preferences,
        { is_open: restaurant.is_open },
        item,
      ).safe;
    });

    if (safeItems.length === 0 && (parsed.diet !== undefined || restaurant.is_open)) continue;
    const matchesQuery =
      !query ||
      restaurant.name.toLowerCase().includes(query) ||
      sanitizeCatalogText(restaurant.description).text.toLowerCase().includes(query) ||
      safeItems.some((item) => item.name.toLowerCase().includes(query));
    if (!matchesQuery) continue;

    const quickestPrep = safeItems.length > 0
      ? Math.min(...safeItems.map((item) => item.prep_mins))
      : 0;
    const etaMins = calculateEtaMins({
      city,
      restaurantLat: asNumber(restaurant.lat),
      restaurantLng: asNumber(restaurant.lng),
      basePrepMins: restaurant.base_prep_mins,
      itemPrepMins: quickestPrep,
    });
    if (parsed.maxEtaMins !== undefined && etaMins > parsed.maxEtaMins) continue;

    results.push({
      ...catalogRestaurant(restaurant),
      eta_mins: etaMins,
      safe_matching_item_count: safeItems.length,
      rating,
    });
  }

  results.sort((left, right) => left.eta_mins - right.eta_mins || right.rating - left.rating);
  return { restaurants: results.slice(0, parsed.limit) };
}

export async function getMenu(
  user: AuthUser,
  input: GetMenuInput,
): Promise<{ restaurant: Record<string, unknown>; menu_items: Array<Record<string, unknown>> }> {
  const parsed = getMenuInputSchema.parse(input);
  const restaurantResult = await pool.query<RestaurantRow>(
    `SELECT ${restaurantSelect} FROM restaurants WHERE id = $1`,
    [parsed.restaurantId],
  );
  const restaurant = restaurantResult.rows[0];
  if (!restaurant) throw new CommerceError("Restaurant not found.", "NOT_FOUND", 404);

  const itemResult = await pool.query<MenuItemRow>(
    `SELECT id, restaurant_id, name, description, diet, is_jain, spice_level,
            allergens, price_paise, prep_mins, is_available
     FROM menu_items WHERE restaurant_id = $1 ORDER BY name`,
    [restaurant.id],
  );
  const preferences = userPreferences(user);
  const userDiet = preferences.diet;
  const maxPricePaise =
    parsed.maxPriceRupees === undefined ? undefined : Math.round(parsed.maxPriceRupees * 100);
  const query = parsed.query?.toLowerCase();
  const menuItems = itemResult.rows
    .filter((item) => !query || item.name.toLowerCase().includes(query) ||
      sanitizeCatalogText(item.description).text.toLowerCase().includes(query))
    .filter((item) => maxPricePaise === undefined || item.price_paise <= maxPricePaise)
    .filter((item) => parsed.spiceMax === undefined || item.spice_level <= parsed.spiceMax)
    .map((item) => ({
      item,
      safety: checkItemSafety(
        preferences,
        restaurant,
        item,
      ),
    }))
    .filter(({ safety }) => parsed.includeUnsafe || safety.safe)
    .map(({ item, safety }) => catalogItem(item, safety));

  return { restaurant: catalogRestaurant(restaurant), menu_items: menuItems };
}

export async function addToCart(
  user: AuthUser,
  input: AddToCartInput,
): Promise<Record<string, unknown>> {
  const parsed = addToCartInputSchema.parse(input);
  await transaction(async (client) => {
    const cart = await ensureCart(client, user.id);
    const itemResult = await client.query<JoinedMenuRow>(
      `SELECT mi.id, mi.restaurant_id, mi.name, mi.description, mi.diet, mi.is_jain,
              mi.spice_level, mi.allergens, mi.price_paise, mi.prep_mins, mi.is_available,
              r.name AS restaurant_name, r.city AS restaurant_city, r.cuisine AS restaurant_cuisine,
              r.description AS restaurant_description, r.rating AS restaurant_rating,
              r.lat AS restaurant_lat, r.lng AS restaurant_lng, r.is_open AS restaurant_is_open,
              r.base_prep_mins AS restaurant_base_prep_mins,
              r.delivery_fee_paise AS restaurant_delivery_fee_paise
       FROM menu_items mi JOIN restaurants r ON r.id = mi.restaurant_id
       WHERE mi.id = $1 FOR SHARE OF mi, r`,
      [parsed.menuItemId],
    );
    const item = itemResult.rows[0];
    if (!item) throw new CommerceError("Menu item not found.", "NOT_FOUND", 404);

    const restaurant = restaurantFromJoined(item);
    const safety = checkItemSafety(
      userPreferences(user),
      restaurant,
      item,
    );
    if (!safety.safe) {
      const firstBlock = safety.blocks[0];
      if (firstBlock) {
        throw new CommerceError(firstBlock.message, firstBlock.code, 409, {
          menu_item_id: item.id,
          blocks: safety.blocks,
        });
      }
    }

    if (cart.restaurant_id && cart.restaurant_id !== item.restaurant_id) {
      if (!parsed.clearIfDifferentRestaurant) {
        throw new CommerceError(
          "Your cart already contains items from another restaurant.",
          "DIFFERENT_RESTAURANT",
          409,
        );
      }
      await client.query("DELETE FROM cart_items WHERE cart_id = $1", [cart.id]);
    }

    await client.query(
      `INSERT INTO cart_items (cart_id, menu_item_id, quantity)
       VALUES ($1, $2, $3)
       ON CONFLICT (cart_id, menu_item_id)
       DO UPDATE SET quantity = cart_items.quantity + EXCLUDED.quantity`,
      [cart.id, item.id, parsed.quantity],
    );
    await client.query(
      `UPDATE carts
       SET restaurant_id = $2, version = version + 1, updated_at = now()
       WHERE id = $1`,
      [cart.id, item.restaurant_id],
    );
  });
  return viewCart(user);
}

export async function viewCart(user: AuthUser): Promise<Record<string, unknown>> {
  const client = await pool.connect();
  try {
    const cart = await readCart(client, user.id);
    const lines = cart ? await loadCartLines(client, cart.id) : [];
    return cartResponse(cart, lines, user);
  } finally {
    client.release();
  }
}

export async function previewOrder(
  user: AuthUser,
): Promise<{
  confirmation_id: string;
  expires_at: Date;
  cart_version: number;
  breakdown: CartBreakdown;
  requires_high_value_confirm: boolean;
  within_budget: boolean;
  budget_gap_paise: number;
}> {
  return transaction(async (client) => {
    const cart = await readCart(client, user.id, true);
    if (!cart) throw new CommerceError("Cart is empty.", "EMPTY_CART", 409);
    const lines = await loadCartLines(client, cart.id, true);
    if (lines.length === 0) throw new CommerceError("Cart is empty.", "EMPTY_CART", 409);
    requireSafeCartLines(user, lines);

    const restaurant = restaurantFromJoined(lines[0]!);
    const breakdown = makeBreakdown(lines, restaurant);
    const requiresHighValueConfirm =
      breakdown.total_paise > HIGH_VALUE_THRESHOLD_PAISE;
    const result = await client.query<{ id: string; expires_at: Date }>(
      `INSERT INTO order_confirmations
        (user_id, cart_version, total_paise, requires_high_value_confirm, expires_at)
       VALUES ($1, $2, $3, $4, now() + interval '10 minutes')
       RETURNING id, expires_at`,
      [user.id, cart.version, breakdown.total_paise, requiresHighValueConfirm],
    );
    const confirmation = result.rows[0];
    if (!confirmation) throw new Error("Order preview did not create a confirmation.");
    return {
      confirmation_id: confirmation.id,
      expires_at: confirmation.expires_at,
      cart_version: cart.version,
      breakdown,
      requires_high_value_confirm: requiresHighValueConfirm,
      within_budget: breakdown.total_paise <= user.default_budget_paise,
      budget_gap_paise: Math.max(0, breakdown.total_paise - user.default_budget_paise),
    };
  });
}

interface ConfirmationRow extends QueryResultRow {
  id: string;
  user_id: string;
  cart_version: number;
  total_paise: number;
  requires_high_value_confirm: boolean;
  used_at: Date | null;
  not_expired: boolean;
}

export async function placeOrder(
  user: AuthUser,
  input: PlaceOrderInput,
): Promise<{ order: OrderRow; items: OrderItemRow[] }> {
  const parsed = placeOrderInputSchema.parse(input);
  return transaction(async (client) => {
    const confirmationResult = await client.query<ConfirmationRow>(
      `SELECT id, user_id, cart_version, total_paise, requires_high_value_confirm,
              used_at, expires_at > now() AS not_expired
       FROM order_confirmations WHERE id = $1 FOR UPDATE`,
      [parsed.confirmationId],
    );
    const confirmation = confirmationResult.rows[0];
    if (!confirmation || confirmation.user_id !== user.id) {
      throw new CommerceError("Order confirmation not found.", "INVALID_CONFIRMATION", 404);
    }
    if (confirmation.used_at) {
      throw new CommerceError("Order confirmation has already been used.", "CONFIRMATION_USED", 409);
    }
    if (!confirmation.not_expired) {
      throw new CommerceError("Order confirmation has expired.", "CONFIRMATION_EXPIRED", 409);
    }

    const cart = await readCart(client, user.id, true);
    if (!cart) throw new CommerceError("Cart changed after preview.", "STALE_CONFIRMATION", 409);
    if (cart.version !== confirmation.cart_version) {
      throw new CommerceError("Cart changed after preview.", "STALE_CONFIRMATION", 409);
    }
    const lines = await loadCartLines(client, cart.id, true);
    if (lines.length === 0) {
      throw new CommerceError("Cart changed after preview.", "STALE_CONFIRMATION", 409);
    }
    requireSafeCartLines(user, lines);
    const restaurant = restaurantFromJoined(lines[0]!);
    const breakdown = makeBreakdown(lines, restaurant);
    if (breakdown.total_paise !== confirmation.total_paise) {
      throw new CommerceError("Order total changed after preview.", "STALE_CONFIRMATION", 409);
    }
    if (confirmation.requires_high_value_confirm && !parsed.highValueConfirmed) {
      throw new CommerceError(
        "Explicit confirmation is required for this high-value order.",
        "HIGH_VALUE_CONFIRM_REQUIRED",
        409,
      );
    }

    await client.query(
      `UPDATE order_confirmations
       SET used_at = now(), high_value_confirmed = $2
       WHERE id = $1 AND used_at IS NULL`,
      [confirmation.id, parsed.highValueConfirmed],
    );
    const orderResult = await client.query<OrderRow>(
      `INSERT INTO orders
        (user_id, restaurant_id, confirmation_id, status, subtotal_paise,
         tax_paise, delivery_fee_paise, total_paise)
       VALUES ($1, $2, $3, 'PLACED', $4, $5, $6, $7)
       RETURNING id, user_id, restaurant_id, confirmation_id, status, subtotal_paise,
                 tax_paise, delivery_fee_paise, total_paise, created_at, updated_at`,
      [
        user.id,
        restaurant.id,
        confirmation.id,
        breakdown.subtotal_paise,
        breakdown.tax_paise,
        breakdown.delivery_fee_paise,
        breakdown.total_paise,
      ],
    );
    const order = orderResult.rows[0];
    if (!order) throw new Error("Order placement did not return the new order.");

    const insertedItems: OrderItemRow[] = [];
    for (const line of lines) {
      const itemResult = await client.query<OrderItemRow>(
        `INSERT INTO order_items
          (order_id, menu_item_id, name_snapshot, price_paise_snapshot, quantity)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, order_id, menu_item_id, name_snapshot, price_paise_snapshot, quantity`,
        [order.id, line.menu_item_id, line.name, line.price_paise, line.quantity],
      );
      const item = itemResult.rows[0];
      if (item) insertedItems.push(item);
    }
    await client.query(
      "INSERT INTO order_events (order_id, status, note, created_at) VALUES ($1, 'PLACED', 'Order placed', $2)",
      [order.id, order.created_at],
    );
    await client.query("DELETE FROM cart_items WHERE cart_id = $1", [cart.id]);
    await client.query(
      `UPDATE carts
       SET restaurant_id = NULL, version = version + 1, updated_at = now()
       WHERE id = $1`,
      [cart.id],
    );
    return { order, items: insertedItems };
  });
}

const orderSteps: ReadonlyArray<{ status: OrderStatus; atSeconds: number }> = [
  { status: "ACCEPTED", atSeconds: 15 },
  { status: "PREPARING", atSeconds: 35 },
  { status: "OUT_FOR_DELIVERY", atSeconds: 60 },
  { status: "DELIVERED", atSeconds: 90 },
];

export async function trackOrder(
  user: AuthUser,
  input: OrderIdInput,
): Promise<{ order: OrderRow; items: OrderItemRow[]; events: OrderEventRow[] }> {
  const parsed = orderIdInputSchema.parse(input);
  return transaction(async (client) => {
    const orderResult = await client.query<OrderRow>(
      `SELECT id, user_id, restaurant_id, confirmation_id, status, subtotal_paise,
              tax_paise, delivery_fee_paise, total_paise, created_at, updated_at
       FROM orders WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [parsed.orderId, user.id],
    );
    let order = orderResult.rows[0];
    if (!order) throw new CommerceError("Order not found.", "NOT_FOUND", 404);

    if (order.status !== "CANCELLED" && order.status !== "DELIVERED") {
      const elapsedSeconds = Math.max(0, (Date.now() - order.created_at.getTime()) / 1000);
      let stepIndex = orderSteps.findIndex((step) => step.status === order?.status);
      if (stepIndex < 0) stepIndex = -1;
      let nextStatus: OrderStatus = order.status;
      for (let index = stepIndex + 1; index < orderSteps.length; index += 1) {
        const step = orderSteps[index];
        if (!step || elapsedSeconds < step.atSeconds) break;
        nextStatus = step.status;
        await client.query(
          `INSERT INTO order_events (order_id, status, note, created_at)
           VALUES ($1, $2, $3, $4)`,
          [
            order.id,
            step.status,
            "Status advanced by delivery simulator.",
            new Date(order.created_at.getTime() + step.atSeconds * 1000),
          ],
        );
      }
      if (nextStatus !== order.status) {
        const updated = await client.query<OrderRow>(
          `UPDATE orders SET status = $2, updated_at = now()
           WHERE id = $1
           RETURNING id, user_id, restaurant_id, confirmation_id, status, subtotal_paise,
                     tax_paise, delivery_fee_paise, total_paise, created_at, updated_at`,
          [order.id, nextStatus],
        );
        const updatedOrder = updated.rows[0];
        if (!updatedOrder) throw new Error("Order status update returned no order.");
        order = updatedOrder;
      }
    }

    const [itemsResult, eventsResult] = await Promise.all([
      client.query<OrderItemRow>(
        `SELECT id, order_id, menu_item_id, name_snapshot, price_paise_snapshot, quantity
         FROM order_items WHERE order_id = $1 ORDER BY id`,
        [order.id],
      ),
      client.query<OrderEventRow>(
        `SELECT id, order_id, status, note, created_at
         FROM order_events WHERE order_id = $1 ORDER BY created_at, id`,
        [order.id],
      ),
    ]);
    return { order, items: itemsResult.rows, events: eventsResult.rows };
  });
}

export async function cancelOrder(
  user: AuthUser,
  input: CancelOrderInput,
): Promise<{ order: OrderRow }> {
  const parsed = cancelOrderInputSchema.parse(input);
  return transaction(async (client) => {
    const result = await client.query<OrderRow>(
      `SELECT id, user_id, restaurant_id, confirmation_id, status, subtotal_paise,
              tax_paise, delivery_fee_paise, total_paise, created_at, updated_at
       FROM orders WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [parsed.orderId, user.id],
    );
    const order = result.rows[0];
    if (!order) throw new CommerceError("Order not found.", "NOT_FOUND", 404);
    if (order.status !== "PLACED" && order.status !== "ACCEPTED") {
      throw new CommerceError(
        `Orders in ${order.status} status cannot be cancelled.`,
        "CANNOT_CANCEL",
        409,
      );
    }
    const updated = await client.query<OrderRow>(
      `UPDATE orders SET status = 'CANCELLED', updated_at = now()
       WHERE id = $1
       RETURNING id, user_id, restaurant_id, confirmation_id, status, subtotal_paise,
                 tax_paise, delivery_fee_paise, total_paise, created_at, updated_at`,
      [order.id],
    );
    const updatedOrder = updated.rows[0];
    if (!updatedOrder) throw new Error("Order cancellation returned no order.");
    await client.query(
      "INSERT INTO order_events (order_id, status, note) VALUES ($1, 'CANCELLED', $2)",
      [order.id, parsed.reason ?? "Cancelled by user."],
    );
    return { order: updatedOrder };
  });
}

export async function listOrders(
  user: AuthUser,
): Promise<{ orders: Array<OrderRow & { items: OrderItemRow[] }> }> {
  const ordersResult = await pool.query<OrderRow>(
    `SELECT o.id, o.user_id, o.restaurant_id, o.confirmation_id, o.status,
            o.subtotal_paise, o.tax_paise, o.delivery_fee_paise, o.total_paise,
            o.created_at, o.updated_at, r.name AS restaurant_name
     FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.user_id = $1 ORDER BY o.created_at DESC`,
    [user.id],
  );
  if (ordersResult.rows.length === 0) return { orders: [] };
  const orderIds = ordersResult.rows.map((order) => order.id);
  const itemsResult = await pool.query<OrderItemRow>(
    `SELECT id, order_id, menu_item_id, name_snapshot, price_paise_snapshot, quantity
     FROM order_items WHERE order_id = ANY($1::uuid[]) ORDER BY id`,
    [orderIds],
  );
  const itemsByOrder = new Map<string, OrderItemRow[]>();
  for (const item of itemsResult.rows) {
    const items = itemsByOrder.get(item.order_id) ?? [];
    items.push(item);
    itemsByOrder.set(item.order_id, items);
  }
  return {
    orders: ordersResult.rows.map((order) => ({
      ...order,
      items: itemsByOrder.get(order.id) ?? [],
    })),
  };
}
