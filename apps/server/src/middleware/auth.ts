import { createHash } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { pool } from "../db/pool.js";
import { env } from "../config/env.js";
import { normalizeAllergen } from "../services/guardrails.js";

export interface AuthenticatedUser {
  id: string;
  email: string | null;
  name: string;
  address: string;
  city: string;
  diet: string;
  allergens: string[];
  default_budget_paise: number;
  is_eval: boolean;
}

export type AuthUser = AuthenticatedUser;

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

const userColumns = `id, email, name, address, city, diet, allergens,
  default_budget_paise, is_eval`;

function normalizeUserAllergens(user: AuthenticatedUser): AuthenticatedUser {
  return {
    ...user,
    allergens: user.allergens.map(normalizeAllergen).filter(Boolean),
  };
}

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const authorization = req.get("authorization");
  const match = authorization?.match(/^Bearer\s+(\S+)$/i);
  if (!match) {
    res.status(401).json({ error: "Authentication required." });
    return;
  }

  const token = match[1];
  if (!token) {
    res.status(401).json({ error: "Invalid or expired token." });
    return;
  }

  try {
    let userId: string | undefined;
    try {
      const payload = jwt.verify(token, env.JWT_SECRET);
      if (typeof payload === "object" && typeof payload.sub === "string") {
        userId = payload.sub;
      }
    } catch (error) {
      if (!(error instanceof jwt.JsonWebTokenError)) {
        throw error;
      }
    }

    if (userId) {
      const result = await pool.query<AuthenticatedUser>(
        `SELECT ${userColumns} FROM users WHERE id = $1`,
        [userId],
      );
      if (result.rows[0]) {
        req.user = normalizeUserAllergens(result.rows[0]);
        next();
        return;
      }
    } else {
      const tokenHash = createHash("sha256").update(token).digest("hex");
      const result = await pool.query<AuthenticatedUser>(
        `SELECT users.id, users.email, users.name, users.address, users.city,
                users.diet, users.allergens, users.default_budget_paise, users.is_eval
         FROM api_tokens
         JOIN users ON users.id = api_tokens.user_id
         WHERE api_tokens.token_hash = $1 AND api_tokens.expires_at > now()`,
        [tokenHash],
      );
      if (result.rows[0]) {
        req.user = normalizeUserAllergens(result.rows[0]);
        next();
        return;
      }
    }

    res.status(401).json({ error: "Invalid or expired token." });
  } catch (error) {
    next(error);
  }
}
