import { readFile } from "node:fs/promises";
import path from "node:path";
import { pool } from "./pool.js";

type DataRow = Record<string, unknown>;

interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string[];
  description: string;
  rating: number;
  lat: number;
  lng: number;
  isOpen: boolean;
  basePrepMins: number;
  deliveryFeePaise: number;
}

interface MenuItem {
  id: string;
  restaurantId: string;
  name: string;
  description: string;
  diet: "veg" | "jain" | "eggetarian" | "nonveg";
  isJain: boolean;
  spiceLevel: number;
  allergens: string[];
  pricePaise: number;
  prepMins: number;
  isAvailable: boolean;
}

interface Dataset {
  restaurants: Restaurant[];
  menuItems: MenuItem[];
}

function asRecord(value: unknown): DataRow {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Official dataset contains a row that is not an object.");
  }
  return value as DataRow;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Official dataset row is missing ${label}.`);
  }
  return value;
}

function numberValue(value: unknown, label: string): number {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number)) {
    throw new Error(`Official dataset has an invalid ${label}.`);
  }
  return number;
}

function requiredBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") {
    throw new Error(`Official dataset has an invalid ${label}.`);
  }
  return value;
}

function parseRows(content: string, label: string): DataRow[] {
  const parsed: unknown = JSON.parse(content);
  if (!Array.isArray(parsed)) {
    throw new Error(`Official ${label} dataset must be a JSON array.`);
  }
  return parsed.map(asRecord);
}

function validateIds(rows: DataRow[], prefix: "R" | "D", count: number): void {
  const ids = rows.map((row) => requiredString(row.id, `${prefix} id`));
  const expected = new Set(
    Array.from({ length: count }, (_, index) =>
      `${prefix}${String(index + 1).padStart(prefix === "R" ? 3 : 4, "0")}`,
    ),
  );
  if (
    ids.length !== count ||
    new Set(ids).size !== count ||
    ids.some((id) => !expected.has(id))
  ) {
    throw new Error(`Official dataset must contain exactly ${count} unique ${prefix}-prefixed IDs.`);
  }
}

function toRestaurant(row: DataRow): Restaurant {
  const cuisine = requiredString(row.cuisine, "cuisine");
  const description = requiredString(row.description, "restaurant description");
  return {
    id: requiredString(row.id, "restaurant id"),
    name: requiredString(row.name, "restaurant name"),
    city: requiredString(row.city, "restaurant city"),
    cuisine: [cuisine],
    description,
    rating: numberValue(row.rating, "restaurant rating"),
    lat: numberValue(row.lat, "restaurant latitude"),
    lng: numberValue(row.lng, "restaurant longitude"),
    isOpen: requiredBoolean(row.is_open, "restaurant open status"),
    basePrepMins: 20,
    deliveryFeePaise: 3000,
  };
}

function toMenuItem(row: DataRow): MenuItem {
  const vegType = requiredString(row.veg_type, "dish veg_type");
  if (vegType !== "veg" && vegType !== "egg" && vegType !== "nonveg") {
    throw new Error(`Official dataset has an unsupported veg_type: ${vegType}.`);
  }
  const isJain = requiredBoolean(row.jain_friendly, "dish jain_friendly");
  const mappedDiet = vegType === "egg" ? "eggetarian" : vegType;
  const diet = isJain && vegType === "veg" ? "jain" : mappedDiet;
  const allergenValues = row.allergens;
  if (!Array.isArray(allergenValues) || allergenValues.some((allergen) => typeof allergen !== "string")) {
    throw new Error("Official dataset has invalid dish allergens.");
  }
  const allergens = allergenValues.map((allergen) => requiredString(allergen, "dish allergen"));
  const spiceLevel = numberValue(row.spice_level ?? 0, "dish spice level");
  if (!Number.isInteger(spiceLevel) || spiceLevel < 0 || spiceLevel > 5) {
    throw new Error(`Official dataset has an invalid spice level: ${spiceLevel}.`);
  }

  return {
    id: requiredString(row.id, "dish id"),
    restaurantId: requiredString(row.restaurant_id, "dish restaurant_id"),
    name: requiredString(row.name, "dish name"),
    description: "",
    diet,
    isJain,
    spiceLevel,
    allergens,
    pricePaise: Math.round(numberValue(row.price, "dish price") * 100),
    prepMins: Math.round(numberValue(row.prep_minutes, "dish prep_minutes")),
    isAvailable: true,
  };
}

async function loadOfficialDataset(dataDirectory: string): Promise<Dataset> {
  const [restaurantsContent, dishesContent] = await Promise.all([
    readFile(path.join(dataDirectory, "restaurants.json"), "utf8"),
    readFile(path.join(dataDirectory, "dishes.json"), "utf8"),
  ]);
  const restaurants = parseRows(restaurantsContent, "restaurants");
  const dishes = parseRows(dishesContent, "dishes");
  validateIds(restaurants, "R", 120);
  validateIds(dishes, "D", 3000);

  const dataset = {
    restaurants: restaurants.map(toRestaurant),
    menuItems: dishes.map(toMenuItem),
  };
  const restaurantIds = new Set(dataset.restaurants.map((restaurant) => restaurant.id));
  if (dataset.menuItems.some((item) => !restaurantIds.has(item.restaurantId))) {
    throw new Error("Official dish dataset references a restaurant outside the official dataset.");
  }
  return dataset;
}

function valuePlaceholders(rowCount: number, columnCount: number): string {
  return Array.from({ length: rowCount }, (_, rowIndex) => {
    const firstParameter = rowIndex * columnCount + 1;
    return `(${Array.from({ length: columnCount }, (_, columnIndex) =>
      `$${firstParameter + columnIndex}`,
    ).join(",")})`;
  }).join(",");
}

function flattenRows(rows: unknown[][]): unknown[] {
  return rows.flat();
}

async function upsertDataset(dataset: Dataset): Promise<void> {
  const restaurantIds = dataset.restaurants.map((restaurant) => restaurant.id);
  const itemIds = dataset.menuItems.map((item) => item.id);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await client.query(
      `DELETE FROM cart_items
       WHERE menu_item_id IN (
         SELECT id FROM menu_items WHERE NOT (id = ANY($1::text[]))
       )`,
      [itemIds],
    );
    await client.query(
      `DELETE FROM order_items
       WHERE menu_item_id IN (
         SELECT id FROM menu_items WHERE NOT (id = ANY($1::text[]))
       )`,
      [itemIds],
    );
    await client.query(
      `DELETE FROM orders
       WHERE restaurant_id IN (
         SELECT id FROM restaurants WHERE NOT (id = ANY($1::text[]))
       )`,
      [restaurantIds],
    );
    await client.query(
      `UPDATE carts SET restaurant_id = NULL, version = version + 1
       WHERE restaurant_id IN (
         SELECT id FROM restaurants WHERE NOT (id = ANY($1::text[]))
       )`,
      [restaurantIds],
    );
    await client.query(
      "DELETE FROM menu_items WHERE NOT (id = ANY($1::text[]))",
      [itemIds],
    );
    await client.query(
      "DELETE FROM restaurants WHERE NOT (id = ANY($1::text[]))",
      [restaurantIds],
    );

    const restaurantColumns = 11;
    for (let offset = 0; offset < dataset.restaurants.length; offset += 250) {
      const batch = dataset.restaurants.slice(offset, offset + 250);
      const values = batch.map((restaurant) => [
        restaurant.id,
        restaurant.name,
        restaurant.city,
        restaurant.cuisine,
        restaurant.description,
        restaurant.rating,
        restaurant.lat,
        restaurant.lng,
        restaurant.isOpen,
        restaurant.basePrepMins,
        restaurant.deliveryFeePaise,
      ]);
      await client.query(
        `INSERT INTO restaurants
          (id, name, city, cuisine, description, rating, lat, lng, is_open, base_prep_mins, delivery_fee_paise)
         VALUES ${valuePlaceholders(batch.length, restaurantColumns)}
         ON CONFLICT (id) DO UPDATE SET
          name=EXCLUDED.name, city=EXCLUDED.city, cuisine=EXCLUDED.cuisine,
          description=EXCLUDED.description, rating=EXCLUDED.rating, lat=EXCLUDED.lat,
          lng=EXCLUDED.lng, is_open=EXCLUDED.is_open, base_prep_mins=EXCLUDED.base_prep_mins,
          delivery_fee_paise=EXCLUDED.delivery_fee_paise`,
        flattenRows(values),
      );
    }

    const menuItemColumns = 11;
    for (let offset = 0; offset < dataset.menuItems.length; offset += 250) {
      const batch = dataset.menuItems.slice(offset, offset + 250);
      const values = batch.map((item) => [
        item.id,
        item.restaurantId,
        item.name,
        item.description,
        item.diet,
        item.isJain,
        item.spiceLevel,
        item.allergens,
        item.pricePaise,
        item.prepMins,
        item.isAvailable,
      ]);
      await client.query(
        `INSERT INTO menu_items
          (id, restaurant_id, name, description, diet, is_jain, spice_level, allergens,
           price_paise, prep_mins, is_available)
         VALUES ${valuePlaceholders(batch.length, menuItemColumns)}
         ON CONFLICT (id) DO UPDATE SET
          restaurant_id=EXCLUDED.restaurant_id, name=EXCLUDED.name, description=EXCLUDED.description,
          diet=EXCLUDED.diet, is_jain=EXCLUDED.is_jain, spice_level=EXCLUDED.spice_level,
          allergens=EXCLUDED.allergens, price_paise=EXCLUDED.price_paise,
          prep_mins=EXCLUDED.prep_mins, is_available=EXCLUDED.is_available`,
        flattenRows(values),
      );
    }

    const verification = await client.query<{
      restaurant_count: string;
      menu_item_count: string;
    }>(
      `SELECT
         (SELECT count(*)::text FROM restaurants) AS restaurant_count,
         (SELECT count(*)::text FROM menu_items) AS menu_item_count`,
    );
    const counts = verification.rows[0];
    if (
      !counts ||
      Number(counts.restaurant_count) !== dataset.restaurants.length ||
      Number(counts.menu_item_count) !== dataset.menuItems.length
    ) {
      throw new Error("Database catalog counts do not match the official dataset.");
    }

    await client.query("COMMIT");
    console.log(`Seeded ${counts.restaurant_count} restaurants and ${counts.menu_item_count} menu items.`);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function seed(): Promise<void> {
  const dataDirectory = path.resolve(process.cwd(), "../../data");
  const dataset = await loadOfficialDataset(dataDirectory);
  await upsertDataset(dataset);
}

void seed()
  .catch((error: unknown) => {
    console.error("Database seed failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
