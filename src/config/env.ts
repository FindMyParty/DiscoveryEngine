import { z } from "zod";

const DEFAULT_PORT = "3004";
const DEFAULT_MATCH_RETRY_DELAY_MS = "30000";
const DEFAULT_MATCH_RETRY_MAX_ATTEMPTS = "5";
const DEFAULT_DISCOVERY_BATCH_SIZE = "50";
const DEFAULT_DISLIKE_RESUGGEST_AFTER_DAYS = "30";
const MINIMUM_DISLIKE_RESUGGEST_AFTER_DAYS = 1;

function positiveInteger(defaultValue: string) {
  return z
    .string()
    .default(defaultValue)
    .transform(Number)
    .pipe(z.number().int().positive());
}

const envSchema = z.object({
  PORT: positiveInteger(DEFAULT_PORT),
  DATABASE_URL: z.string().url(),
  RABBITMQ_URL: z.string().url(),
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace"])
    .default("info"),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().url(),
  SENTRY_DSN: z.string().url().optional().or(z.literal("")),
  MATCH_RETRY_DELAY_MS: positiveInteger(DEFAULT_MATCH_RETRY_DELAY_MS),
  MATCH_RETRY_MAX_ATTEMPTS: positiveInteger(DEFAULT_MATCH_RETRY_MAX_ATTEMPTS),
  DISCOVERY_BATCH_SIZE: positiveInteger(DEFAULT_DISCOVERY_BATCH_SIZE),
  DISLIKE_RESUGGEST_AFTER_DAYS: z
    .string()
    .default(DEFAULT_DISLIKE_RESUGGEST_AFTER_DAYS)
    .transform(Number)
    .pipe(z.number().int().min(MINIMUM_DISLIKE_RESUGGEST_AFTER_DAYS)),
});

function loadEnv() {
  const result = envSchema.safeParse(process.env);

  if (!result.success) {
    const formatted = result.error.flatten().fieldErrors;
    console.error("Invalid environment variables:", formatted);
    process.exit(1);
  }

  return Object.freeze(result.data);
}

export const env = loadEnv();
