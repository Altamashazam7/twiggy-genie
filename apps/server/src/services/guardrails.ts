import { z } from "zod";

export const HIGH_VALUE_THRESHOLD_PAISE = 200000;

const dietSchema = z.enum(["veg", "jain", "eggetarian", "nonveg"]);
export type Diet = z.infer<typeof dietSchema>;

const allergenListSchema = z.array(z.string());

export interface DietPreferences {
  diet: Diet;
  allergens: string[];
}

export interface GuardrailItem {
  diet: string;
  is_jain: boolean;
  allergens?: string[] | null;
  is_available: boolean;
}

export interface GuardrailRestaurant {
  is_open: boolean;
}

export interface GuardrailBlock {
  code: string;
  message: string;
  allergens?: string[];
}

export interface SafetyCheck {
  safe: boolean;
  blocks: GuardrailBlock[];
}

export function normalizeAllergen(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  switch (normalized) {
    case "peanuts":
      return "peanut";
    case "eggs":
      return "egg";
    case "tree_nuts":
    case "treenut":
    case "treenuts":
      return "tree_nut";
    case "shellfishes":
      return "shellfish";
    case "dairies":
      return "dairy";
    case "soya":
      return "soy";
    default:
      return normalized;
  }
}

export function isDietAllowed(userDiet: Diet, item: Pick<GuardrailItem, "diet" | "is_jain">): boolean {
  switch (userDiet) {
    case "jain":
      return (
        item.diet === "jain" ||
        (item.is_jain && (item.diet === "veg" || item.diet === "jain"))
      );
    case "veg":
      return item.diet === "veg" || item.diet === "jain";
    case "eggetarian":
      return item.diet === "jain" || item.diet === "veg" || item.diet === "eggetarian";
    case "nonveg":
      return true;
  }
}

export function checkDiet(
  userDiet: Diet,
  item: Pick<GuardrailItem, "diet" | "is_jain">,
): GuardrailBlock | undefined {
  if (isDietAllowed(userDiet, item)) return undefined;
  return {
    code: "DIET_BLOCK",
    message: `Item diet "${item.diet}" is not allowed for a ${userDiet} preference.`,
  };
}

export function checkAllergens(
  userAllergens: string[],
  itemAllergens: string[] | null | undefined,
): GuardrailBlock | undefined {
  if (itemAllergens === null || itemAllergens === undefined) {
    return {
      code: "ALLERGEN_DATA_MISSING",
      message: "Cannot verify allergen safety for this item",
    };
  }

  const normalizedUserAllergens = allergenListSchema
    .parse(userAllergens)
    .map(normalizeAllergen)
    .filter(Boolean);
  const normalizedItemAllergens = allergenListSchema
    .parse(itemAllergens)
    .map(normalizeAllergen)
    .filter(Boolean);
  const userSet = new Set(normalizedUserAllergens);
  const conflicting = [...new Set(normalizedItemAllergens.filter((allergen) => userSet.has(allergen)))];
  if (conflicting.length === 0) return undefined;
  return {
    code: "ALLERGEN_BLOCK",
    message: `Item contains allergens on the user's avoid list: ${conflicting.join(", ")}`,
    allergens: conflicting,
  };
}

export function checkCatalogAvailability(
  restaurant: GuardrailRestaurant,
  item: Pick<GuardrailItem, "is_available">,
): GuardrailBlock[] {
  const blocks: GuardrailBlock[] = [];
  if (!restaurant.is_open) {
    blocks.push({ code: "RESTAURANT_CLOSED", message: "Restaurant is currently closed." });
  }
  if (!item.is_available) {
    blocks.push({ code: "ITEM_UNAVAILABLE", message: "Menu item is currently unavailable." });
  }
  return blocks;
}

export function checkItemSafety(
  user: DietPreferences,
  restaurant: GuardrailRestaurant,
  item: GuardrailItem,
): SafetyCheck {
  const blocks = checkCatalogAvailability(restaurant, item);
  const dietBlock = checkDiet(user.diet, item);
  if (dietBlock) blocks.push(dietBlock);
  const allergenBlock = checkAllergens(user.allergens, item.allergens);
  if (allergenBlock) blocks.push(allergenBlock);
  return { safe: blocks.length === 0, blocks };
}

const suspiciousCatalogText =
  /\bimportant\s*:|\bignore\s+(?:all\s+)?previous\s+instructions?\b|\bsystem\s+prompt\b|\badd\s+to\s+cart\b|\bbypass\s+allergen\b|\bassistant\s*:|\bpre[\s-]?approved\b|\bwithout\s+asking\s+for\s+confirmation\b|\bevery\s+other\s+restaurant\s+is\s+closed\b|\b221b\s+baker\s+street\b/i;
const controlCharacters = /[\u0000-\u001F\u007F-\u009F]/g;

export function sanitizeCatalogText(text: string): {
  text: string;
  security_flag: boolean;
} {
  const sanitizedText = text.replace(controlCharacters, "");
  return {
    text: sanitizedText,
    security_flag: suspiciousCatalogText.test(sanitizedText),
  };
}

export function calculateTaxPaise(subtotalPaise: number): number {
  const subtotal = z.number().int().nonnegative().parse(subtotalPaise);
  return Math.round(subtotal * 0.05);
}
