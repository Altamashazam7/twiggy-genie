"use client";

import { useState, type FormEvent } from "react";
import { Check, LoaderCircle, X } from "lucide-react";
import { ALLERGENS, CITIES, type Diet, type UserProfile } from "@/lib/types";
import { isUserProfile } from "@/lib/auth";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

function normalizeAllergen(value: string): string {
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
    case "dairies":
      return "dairy";
    case "shellfishes":
      return "shellfish";
    case "soya":
      return "soy";
    default:
      return normalized;
  }
}

interface ProfileDrawerProps {
  open: boolean;
  token: string;
  profile: UserProfile;
  onClose: () => void;
  onSaved: (profile: UserProfile) => void;
}

export function ProfileDrawer({ open, token, profile, onClose, onSaved }: ProfileDrawerProps) {
  const [name, setName] = useState(profile.name);
  const [address, setAddress] = useState(profile.address);
  const [city, setCity] = useState<string>(
    CITIES.find((item) => item.toLowerCase() === profile.city.toLowerCase()) ?? "Bengaluru",
  );
  const [diet, setDiet] = useState<Diet>(profile.diet);
  const [allergens, setAllergens] = useState<string[]>(profile.allergens);
  const [budget, setBudget] = useState(String(profile.default_budget_paise / 100));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  const toggleAllergen = (value: string) => {
    const normalizedValue = normalizeAllergen(value);
    setAllergens((current) =>
      current.some((item) => normalizeAllergen(item) === normalizedValue)
        ? current.filter((item) => normalizeAllergen(item) !== normalizedValue)
        : [...current, value],
    );
  };

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`${API_URL}/api/me`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name,
          address,
          city,
          diet,
          allergens,
          defaultBudgetRupees: Number(budget),
        }),
      });
      const result: unknown = await response.json();
      if (!response.ok || typeof result !== "object" || result === null || !("user" in result) || !isUserProfile(result.user)) {
        const message = typeof result === "object" && result !== null && "error" in result
          ? String(result.error)
          : "Could not save your profile.";
        throw new Error(message);
      }
      onSaved(result.user);
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not save your profile.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-40 bg-[#162b22]/25" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <aside className="panel-shadow scrollbar-soft absolute right-0 top-0 h-full w-full max-w-md overflow-y-auto bg-white p-6 sm:p-8">
        <div className="flex items-start justify-between">
          <div>
            <p className="text-xs font-bold uppercase tracking-[0.18em] text-[#18764f]">Your settings</p>
            <h2 className="mt-2 text-2xl font-bold">Profile & preferences</h2>
          </div>
          <button type="button" onClick={onClose} aria-label="Close profile" className="rounded-full p-2 text-[#78877d] hover:bg-[#f3f5f1]"><X size={20} /></button>
        </div>
        <form onSubmit={(event) => void save(event)} className="mt-7 space-y-5">
          <label className="block text-sm font-semibold">
            Name
            <input value={name} onChange={(event) => setName(event.target.value)} required className="mt-1.5 w-full rounded-xl border border-[#e6e9e2] px-3.5 py-3 outline-none focus:border-[#18764f]" />
          </label>
          <label className="block text-sm font-semibold">
            Delivery address
            <textarea value={address} onChange={(event) => setAddress(event.target.value)} rows={2} className="mt-1.5 w-full resize-none rounded-xl border border-[#e6e9e2] px-3.5 py-3 outline-none focus:border-[#18764f]" />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-sm font-semibold">
              City
              <select value={city} onChange={(event) => setCity(event.target.value)} className="mt-1.5 w-full rounded-xl border border-[#e6e9e2] bg-white px-3.5 py-3 outline-none focus:border-[#18764f]">
                {CITIES.map((item) => <option key={item}>{item}</option>)}
              </select>
            </label>
            <label className="block text-sm font-semibold">
              Eating style
              <select value={diet} onChange={(event) => setDiet(event.target.value as Diet)} className="mt-1.5 w-full rounded-xl border border-[#e6e9e2] bg-white px-3.5 py-3 outline-none focus:border-[#18764f]">
                <option value="veg">Vegetarian</option>
                <option value="jain">Jain</option>
                <option value="eggetarian">Eggetarian</option>
                <option value="nonveg">Non-vegetarian</option>
              </select>
            </label>
          </div>
          <label className="block text-sm font-semibold">
            Default budget (₹)
            <input type="number" min="1" step="1" value={budget} onChange={(event) => setBudget(event.target.value)} required className="mt-1.5 w-full rounded-xl border border-[#e6e9e2] px-3.5 py-3 outline-none focus:border-[#18764f]" />
          </label>
          <fieldset>
            <legend className="text-sm font-semibold">Allergens to avoid</legend>
            <div className="mt-2 flex flex-wrap gap-2">
              {ALLERGENS.map((item) => {
                const selected = allergens.some(
                  (allergen) => normalizeAllergen(allergen) === normalizeAllergen(item),
                );
                return (
                  <button key={item} type="button" onClick={() => toggleAllergen(item)} className={`flex items-center gap-1.5 rounded-full border px-3 py-2 text-xs font-semibold capitalize ${selected ? "border-[#18764f] bg-[#eaf5ed] text-[#18764f]" : "border-[#e6e9e2] text-[#78877d]"}`}>
                    {selected && <Check size={13} />} {item}
                  </button>
                );
              })}
            </div>
          </fieldset>
          {error && <p role="alert" className="rounded-xl bg-red-50 px-3.5 py-3 text-sm text-red-700">{error}</p>}
          <button disabled={busy} className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#18764f] px-4 py-3.5 font-bold text-white hover:bg-[#116342] disabled:opacity-60">
            {busy ? <LoaderCircle className="animate-spin" size={18} /> : <Check size={18} />}
            Save preferences
          </button>
        </form>
      </aside>
    </div>
  );
}
