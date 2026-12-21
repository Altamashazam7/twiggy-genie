import dotenv from "dotenv";
import path from "node:path";
import { z } from "zod";

dotenv.config({ path: path.resolve(process.cwd(), "../../.env") });

const envSchema = z.object({
  DATABASE_URL: z.string().url(),
  JWT_SECRET: z.string().min(1),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  CORS_ORIGIN: z.string().min(1).default("http://localhost:3000"),
});

const result = envSchema.safeParse(process.env);
if (!result.success) {
  throw new Error(`Invalid server environment:\n${z.prettifyError(result.error)}`);
}

export const env = result.data;
