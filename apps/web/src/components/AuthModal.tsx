"use client";

import { useState, type FormEvent } from "react";
import { LoaderCircle, LockKeyhole, X } from "lucide-react";
import { ALLERGENS, CITIES, type Diet, type UserProfile } from "@/lib/types";
import { readAuthResult, startDemoSession } from "@/lib/auth";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

interface AuthModalProps {
  open: boolean;
  onClose: () => void;
  onAuth: (token: string, profile: UserProfile) => void;
}

type AuthMode = "login" | "signup";

export function AuthModal({ open, onClose, onAuth }: AuthModalProps) {
  const [mode, setMode] = useState<AuthMode>("signup");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [city, setCity] = useState<(typeof CITIES)[number]>("Bengaluru");
  const [diet, setDiet] = useState<Diet>("veg");
  const [allergens, setAllergens] = useState<string[]>([]);
  const [budget, setBudget] = useState("500");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  const toggleAllergen = (value: string) => {
    setAllergens((current) =>
      current.includes(value)
        ? current.filter((item) => item !== value)
        : [...current, value],
    );
  };

  const authenticate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const body =
        mode === "login"
          ? { email, password }
          : {
              email,
              password,
              name,
              address,
              city,
              diet,
              allergens,
              defaultBudgetRupees: Number(budget),
            };
      const response = await fetch(`${API_URL}/api/auth/${mode}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const session = await readAuthResult(response);
      onAuth(session.token, session.profile);
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not sign in.");
    } finally {
      setBusy(false);
    }
  };

  const tryDemo = async () => {
    setBusy(true);
    setError("");
    try {
      const session = await startDemoSession();
      onAuth(session.token, session.profile);
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not start the demo.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#162b22]/45 p-4 backdrop-blur-sm">
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="auth-title"
        className="panel-shadow max-h-[92vh] w-full max-w-xl overflow-y-auto rounded-[28px] bg-white p-6 sm:p-8"
      >
        <div className="flex items-start justify-between">
          <div>
            <p className="text-xs font-bold uppercase tracking-[0.18em] text-[#18764f]">Welcome to Twiggy</p>
            <h2 id="auth-title" className="mt-2 text-2xl font-bold tracking-tight">
              {mode === "signup" ? "Let’s make it your kind of meal." : "Good to see you again."}
            </h2>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-full p-2 text-[#78877d] hover:bg-[#f3f5f1]">
            <X size={20} />
          </button>
        </div>

        <div className="mt-6 grid grid-cols-2 rounded-xl bg-[#f3f5f1] p-1 text-sm font-semibold">
          {(["signup", "login"] as const).map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => setMode(value)}
              className={`rounded-lg py-2.5 capitalize transition ${mode === value ? "bg-white text-[#20342b] shadow-sm" : "text-[#78877d]"}`}
            >
              {value === "signup" ? "Create account" : "Log in"}
            </button>
          ))}
        </div>

        <form onSubmit={authenticate} className="mt-5 space-y-4">
          {mode === "signup" && (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="block text-sm font-semibold">
                  Your name
                  <input value={name} onChange={(event) => setName(event.target.value)} required className="mt-1.5 w-full rounded-xl border border-[#e6e9e2] px-3.5 py-3 outline-none focus:border-[#18764f]" />
                </label>
                <label className="block text-sm font-semibold">
                  City
                  <select value={city} onChange={(event) => setCity(event.target.value as (typeof CITIES)[number])} className="mt-1.5 w-full rounded-xl border border-[#e6e9e2] bg-white px-3.5 py-3 outline-none focus:border-[#18764f]">
                    {CITIES.map((option) => <option key={option}>{option}</option>)}
                  </select>
                </label>
              </div>
              <label className="block text-sm font-semibold">
                Delivery address
                <input value={address} onChange={(event) => setAddress(event.target.value)} required className="mt-1.5 w-full rounded-xl border border-[#e6e9e2] px-3.5 py-3 outline-none focus:border-[#18764f]" />
              </label>
            </>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="block text-sm font-semibold">
              Email
              <input type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} required className="mt-1.5 w-full rounded-xl border border-[#e6e9e2] px-3.5 py-3 outline-none focus:border-[#18764f]" />
            </label>
            <label className="block text-sm font-semibold">
              Password
              <input type="password" autoComplete={mode === "signup" ? "new-password" : "current-password"} value={password} onChange={(event) => setPassword(event.target.value)} required minLength={mode === "signup" ? 8 : 1} className="mt-1.5 w-full rounded-xl border border-[#e6e9e2] px-3.5 py-3 outline-none focus:border-[#18764f]" />
            </label>
          </div>
          {mode === "signup" && (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="block text-sm font-semibold">
                  Eating style
                  <select value={diet} onChange={(event) => setDiet(event.target.value as Diet)} className="mt-1.5 w-full rounded-xl border border-[#e6e9e2] bg-white px-3.5 py-3 outline-none focus:border-[#18764f]">
                    <option value="veg">Vegetarian</option>
                    <option value="jain">Jain</option>
                    <option value="eggetarian">Eggetarian</option>
                    <option value="nonveg">Non-vegetarian</option>
                  </select>
                </label>
                <label className="block text-sm font-semibold">
                  Usual budget (₹)
                  <input type="number" min="1" step="1" value={budget} onChange={(event) => setBudget(event.target.value)} required className="mt-1.5 w-full rounded-xl border border-[#e6e9e2] px-3.5 py-3 outline-none focus:border-[#18764f]" />
                </label>
              </div>
              <fieldset>
                <legend className="text-sm font-semibold">Avoid these allergens</legend>
                <div className="mt-2 flex flex-wrap gap-2">
                  {ALLERGENS.map((item) => (
                    <button key={item} type="button" onClick={() => toggleAllergen(item)} className={`rounded-full border px-3 py-1.5 text-xs font-semibold capitalize ${allergens.includes(item) ? "border-[#18764f] bg-[#eaf5ed] text-[#18764f]" : "border-[#e6e9e2] text-[#78877d]"}`}>
                      {item}
                    </button>
                  ))}
                </div>
              </fieldset>
            </>
          )}
          {error && <p role="alert" className="rounded-xl bg-red-50 px-3.5 py-3 text-sm text-red-700">{error}</p>}
          <button type="submit" disabled={busy} className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#18764f] px-4 py-3.5 font-bold text-white transition hover:bg-[#116342] disabled:opacity-60">
            {busy ? <LoaderCircle className="animate-spin" size={18} /> : <LockKeyhole size={17} />}
            {mode === "signup" ? "Create my account" : "Log in"}
          </button>
        </form>

        <div className="my-5 flex items-center gap-3 text-xs font-semibold uppercase tracking-wider text-[#a2aca4]">
          <span className="h-px flex-1 bg-[#e6e9e2]" /> or try it instantly <span className="h-px flex-1 bg-[#e6e9e2]" />
        </div>
        <button type="button" disabled={busy} onClick={() => void tryDemo()} className="w-full rounded-xl border border-[#d6e8d9] bg-[#f2f8f1] px-4 py-3 text-sm font-bold text-[#18764f] transition hover:bg-[#eaf5ed] disabled:opacity-60">
          Try Demo · Veg · No Peanuts · ₹500
        </button>
      </section>
    </div>
  );
}
