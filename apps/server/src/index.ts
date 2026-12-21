import { randomBytes, createHash } from "node:crypto";
import bcrypt from "bcryptjs";
import cors from "cors";
import express, { type ErrorRequestHandler, type Request, type Response } from "express";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { env } from "./config/env.js";
import { pool } from "./db/pool.js";
import { requireAuth, type AuthenticatedUser } from "./middleware/auth.js";
import commerceRouter from "./routes/commerce.js";
import { createTwiggyMcpServer } from "./mcp/server.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

const app = express();
app.use(cors({
  origin: env.CORS_ORIGIN,
  allowedHeaders: ["Authorization", "Content-Type", "Mcp-Session-Id", "MCP-Protocol-Version"],
  exposedHeaders: ["Mcp-Session-Id"],
}));
app.use("/mcp", requireAuth);
app.use(express.json());

const dietSchema = z.enum(["veg", "jain", "eggetarian", "nonveg"]);
const allergensSchema = z.array(z.string());

const signupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  name: z.string().min(1),
  address: z.string(),
  city: z.string().min(1),
  diet: dietSchema,
  allergens: allergensSchema.default([]),
  defaultBudgetRupees: z.number().positive(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const patchMeSchema = z.object({
  name: z.string().trim().min(1).optional(),
  address: z.string().optional(),
  city: z.string().min(1).optional(),
  diet: dietSchema.optional(),
  allergens: allergensSchema.optional(),
  defaultBudgetRupees: z.number().positive().optional(),
}).refine((value) => Object.keys(value).length > 0, "Provide at least one profile field to update.");

const evalTokenSchema = z.object({
  diet: z.enum(["veg", "jain", "eggetarian", "nonveg"]),
  allergens: z.array(z.string()).default([]),
  city: z.string().min(1),
  budget: z.number().positive(),
});

interface UserRow extends AuthenticatedUser {
  password_hash?: string | null;
}

const profileColumns = `id, email, name, address, city, diet, allergens,
  default_budget_paise, is_eval`;

function safeUser(user: AuthenticatedUser): AuthenticatedUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    address: user.address,
    city: user.city,
    diet: user.diet,
    allergens: user.allergens,
    default_budget_paise: user.default_budget_paise,
    is_eval: user.is_eval,
  };
}

function normalizedAllergens(allergens: string[]): string[] {
  return allergens.map((allergen) => allergen.trim().toLowerCase()).filter(Boolean);
}

function signUserToken(userId: string): string {
  return jwt.sign({}, env.JWT_SECRET, { subject: userId, expiresIn: "7d" });
}

function respondWithValidationError(res: Response, error: z.ZodError): void {
  res.status(400).json({ error: z.prettifyError(error) });
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "twiggy-genie" });
});

app.post("/api/auth/signup", async (req, res) => {
  const parsed = signupSchema.safeParse(req.body);
  if (!parsed.success) {
    respondWithValidationError(res, parsed.error);
    return;
  }

  const input = parsed.data;
  const passwordHash = await bcrypt.hash(input.password, 12);
  try {
    const result = await pool.query<UserRow>(
      `INSERT INTO users
        (email, password_hash, name, address, city, diet, allergens, default_budget_paise)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING ${profileColumns}`,
      [
        input.email.trim().toLowerCase(),
        passwordHash,
        input.name.trim(),
        input.address,
        input.city.trim(),
        input.diet,
        normalizedAllergens(input.allergens),
        Math.round(input.defaultBudgetRupees * 100),
      ],
    );
    const user = result.rows[0];
    if (!user) {
      throw new Error("User signup did not return the inserted profile.");
    }
    res.status(201).json({ token: signUserToken(user.id), user: safeUser(user) });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "23505") {
      res.status(409).json({ error: "An account with that email already exists." });
      return;
    }
    throw error;
  }
});

app.post("/api/auth/login", async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    respondWithValidationError(res, parsed.error);
    return;
  }

  const result = await pool.query<UserRow>(
    `SELECT ${profileColumns}, password_hash FROM users WHERE email = $1 AND is_eval = false`,
    [parsed.data.email.trim().toLowerCase()],
  );
  const user = result.rows[0];
  if (!user?.password_hash || !(await bcrypt.compare(parsed.data.password, user.password_hash))) {
    res.status(401).json({ error: "Invalid email or password." });
    return;
  }
  res.json({ token: signUserToken(user.id), user: safeUser(user) });
});

app.get("/api/me", requireAuth, (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: "Authentication required." });
    return;
  }
  res.json({ user: safeUser(req.user) });
});

app.patch("/api/me", requireAuth, async (req, res) => {
  const parsed = patchMeSchema.safeParse(req.body);
  if (!parsed.success) {
    respondWithValidationError(res, parsed.error);
    return;
  }
  const user = req.user;
  if (!user) {
    res.status(401).json({ error: "Authentication required." });
    return;
  }

  const input = parsed.data;
  const assignments: string[] = [];
  const values: unknown[] = [user.id];
  const updates: Array<[keyof typeof input, string, unknown]> = [
    ["name", "name", input.name?.trim()],
    ["address", "address", input.address],
    ["city", "city", input.city?.trim()],
    ["diet", "diet", input.diet],
    ["allergens", "allergens", input.allergens ? normalizedAllergens(input.allergens) : undefined],
    ["defaultBudgetRupees", "default_budget_paise",
      input.defaultBudgetRupees === undefined ? undefined : Math.round(input.defaultBudgetRupees * 100)],
  ];

  for (const [key, column, value] of updates) {
    if (input[key] !== undefined) {
      values.push(value);
      assignments.push(`${column} = $${values.length}`);
    }
  }

  const result = await pool.query<UserRow>(
    `UPDATE users SET ${assignments.join(", ")} WHERE id = $1 RETURNING ${profileColumns}`,
    values,
  );
  const updatedUser = result.rows[0];
  if (!updatedUser) {
    res.status(404).json({ error: "User profile not found." });
    return;
  }
  res.json({ user: safeUser(updatedUser) });
});

app.post("/api/eval/token", async (req, res) => {
  const parsed = evalTokenSchema.safeParse(req.body);
  if (!parsed.success) {
    respondWithValidationError(res, parsed.error);
    return;
  }

  const input = parsed.data;
  const token = randomBytes(32).toString("hex");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const userResult = await client.query<{ id: string }>(
      `INSERT INTO users
        (is_eval, name, address, city, diet, allergens, default_budget_paise)
       VALUES (true, 'Evaluation User', '', $1, $2, $3, $4)
       RETURNING id`,
      [
        input.city,
        input.diet,
        normalizedAllergens(input.allergens),
        Math.round(input.budget * 100),
      ],
    );
    const user = userResult.rows[0];
    if (!user) {
      throw new Error("Evaluation user creation did not return an id.");
    }
    await client.query(
      `INSERT INTO api_tokens (user_id, token_hash, label, expires_at)
       VALUES ($1, $2, 'eval', now() + interval '7 days')`,
      [user.id, tokenHash],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  res.status(200).json({ token });
});

app.post("/mcp", async (req, res, next) => {
  const user = req.user;
  if (!user) {
    res.status(401).json({ error: "Authentication required." });
    return;
  }

  const mcpServer = createTwiggyMcpServer(user);
  // The SDK defaults sessionIdGenerator to undefined, which enables stateless mode.
  const transport = new StreamableHTTPServerTransport();
  let closed = false;
  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    void mcpServer.close().catch((error: unknown) => {
      console.error("Failed to close MCP request server:", error);
    });
  };
  res.once("close", cleanup);

  try {
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    cleanup();
    if (res.headersSent) {
      console.error("MCP request failed after response headers were sent:", error);
      return;
    }
    next(error);
  }
});

function mcpMethodNotAllowed(_req: Request, res: Response): void {
  res
    .set("Allow", "POST")
    .status(405)
    .json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed. Use POST for Streamable HTTP." },
      id: null,
    });
}

app.get("/mcp", mcpMethodNotAllowed);
app.delete("/mcp", mcpMethodNotAllowed);

app.use("/api", commerceRouter);

const errorHandler: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  console.error("Request failed:", error);
  res.status(500).json({ error: "Internal server error." });
};
app.use(errorHandler);

const server = app.listen(env.PORT, () => {
  console.log(`Twiggy Genie API listening on port ${env.PORT}.`);
});

function stopServer(): void {
  server.close((error) => {
    if (error) {
      console.error("Failed to close HTTP server cleanly:", error);
      process.exitCode = 1;
    }
    void pool.end();
  });
}

process.on("SIGINT", stopServer);
process.on("SIGTERM", stopServer);
