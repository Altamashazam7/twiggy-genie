import type { UserProfile } from "@/lib/types";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isUserProfile(value: unknown): value is UserProfile {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    (typeof value.email === "string" || value.email === null) &&
    typeof value.name === "string" &&
    typeof value.address === "string" &&
    typeof value.city === "string" &&
    (value.diet === "veg" || value.diet === "jain" || value.diet === "eggetarian" || value.diet === "nonveg") &&
    Array.isArray(value.allergens) &&
    value.allergens.every((item) => typeof item === "string") &&
    typeof value.default_budget_paise === "number" &&
    typeof value.is_eval === "boolean"
  );
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json();
  if (!isRecord(body)) throw new Error("The server returned an unexpected response.");
  return body;
}

export async function startDemoSession(): Promise<{ token: string; profile: UserProfile }> {
  const response = await fetch(`${API_URL}/api/eval/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      diet: "veg",
      allergens: ["peanuts"],
      city: "Kolkata",
      budget: 500,
    }),
  });
  const result = await readJson(response);
  if (!response.ok || typeof result.token !== "string") {
    throw new Error(String(result.error ?? "Could not start the demo."));
  }
  const token = result.token;
  const profileResponse = await fetch(`${API_URL}/api/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const profileResult = await readJson(profileResponse);
  if (!profileResponse.ok || !isUserProfile(profileResult.user)) {
    throw new Error(String(profileResult.error ?? "Could not load the demo profile."));
  }
  return { token, profile: profileResult.user };
}

export async function readAuthResult(response: Response): Promise<{ token: string; profile: UserProfile }> {
  const result = await readJson(response);
  if (!response.ok) {
    throw new Error(String(result.error ?? result.message ?? "Could not sign in."));
  }
  if (typeof result.token !== "string" || !isUserProfile(result.user)) {
    throw new Error("The server response did not include a valid user session.");
  }
  return { token: result.token, profile: result.user };
}
