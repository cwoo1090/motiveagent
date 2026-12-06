import { isPublicAddress } from "./public-ip";
import { createEnv } from "@t3-oss/env-nextjs";
import { z } from "zod";
import { isE164PhoneNumber } from "@shared/identity/phone-number";
import { databaseUrlSchema } from "@shared/environment/database-url";

export const betterAuthSecretSchema = z
  .string()
  .refine(
    (value) => value.trim().length >= 32,
    "BETTER_AUTH_SECRET must contain at least 32 characters."
  );

export const secretEncryptionKeySchema = z
  .string()
  .refine(
    (value) => Buffer.from(value, "base64").length === 32,
    "SECRET_ENCRYPTION_KEY must be a base64-encoded 32-byte key."
  );

const localDevelopment =
  process.env.NODE_ENV === "development" &&
  process.env.VERCEL_ENV === undefined;
const explicitBetterAuthSecret = hasValue(process.env.BETTER_AUTH_SECRET);
const explicitSecretEncryptionKey = hasValue(process.env.SECRET_ENCRYPTION_KEY);

if (
  localDevelopment &&
  explicitBetterAuthSecret !== explicitSecretEncryptionKey
) {
  throw new Error(
    "Set both BETTER_AUTH_SECRET and SECRET_ENCRYPTION_KEY, or leave both unset for local defaults."
  );
}

const useLocalInstallationDefaults =
  localDevelopment && !explicitBetterAuthSecret && !explicitSecretEncryptionKey;

const requiredValue = z
  .string()
  .refine((value) => value.trim().length > 0, "Required");

const betterAuthUrlSchema = requiredValue.refine(
  (value) => URL.canParse(value),
  "BETTER_AUTH_URL must be an absolute URL"
);

function isHttpsOrigin(value: string) {
  const url = URL.parse(value);
  return (
    url?.protocol === "https:" &&
    !url.username &&
    !url.password &&
    url.pathname === "/" &&
    !url.search &&
    !url.hash
  );
}

function optionalValueWithLocalDefault<T extends z.ZodType<string, string>>(
  schema: T,
  localDefault: z.util.NoUndefined<z.output<T>>
) {
  return localDevelopment ? schema.default(localDefault) : schema.optional();
}

function installationSecretWithLocalDefault<
  T extends z.ZodType<string, string>,
>(schema: T, localDefault: z.util.NoUndefined<z.output<T>>) {
  return useLocalInstallationDefaults
    ? schema.default(localDefault)
    : schema.optional();
}

export const env = createEnv({
  server: {
    // Required
    DATABASE_URL: databaseUrlSchema,
    KERNEL_API_KEY: requiredValue,

    // Optional overrides with local defaults. Vercel deployments provision
    // installation secrets in their connected private Blob store.
    BETTER_AUTH_SECRET: installationSecretWithLocalDefault(
      betterAuthSecretSchema,
      "openinstinct-local-auth-development-secret"
    ),
    BETTER_AUTH_URL: optionalValueWithLocalDefault(
      betterAuthUrlSchema,
      "http://localhost:3000"
    ),
    SECRET_ENCRYPTION_KEY: installationSecretWithLocalDefault(
      secretEncryptionKeySchema,
      "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
    ),

    // Optional
    BLOB_READ_WRITE_TOKEN: requiredValue.optional(),
    BLOB_STORE_ID: requiredValue.optional(),
    GOOGLE_CONNECTOR_UID: requiredValue.default("google/open-instinct"),
    LINQ_CONNECTOR: requiredValue.optional(),
    LINK_CLIENT_ID: requiredValue.optional(),
    LINK_CLIENT_SECRET: requiredValue.optional(),
    STRIPE_PUBLISHABLE_KEY: requiredValue.optional(),
    LINQ_PHONE_NUMBER: requiredValue
      .refine(
        (value) => isE164PhoneNumber(value),
        "LINQ_PHONE_NUMBER must use E.164 format"
      )
      .optional(),
    NODE_ENV: z
      .enum(["development", "production", "test"])
      .default("production"),
    OPENINSTINCT_AGENT_EVAL: z.enum(["0", "1"]).optional(),
    MOTIVE_DEV_NOTES_SNAPSHOT_ID: z.preprocess(
      (value) => (localDevelopment ? value : undefined),
      z
        .string()
        .max(128)
        .regex(/^[a-z0-9]+-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu)
        .optional()
    ),
    MOTIVE_DART_RESEARCH: z.enum(["0", "1"]).optional(),
    DART_API_KEY: z
      .string()
      .regex(/^[!-~]{40}$/u, "Invalid OpenDART API key format")
      .optional(),
    MOTIVE_MEMORY_DREAMING: z.enum(["0", "1"]).optional(),
    MOTIVE_PROACTIVE_REVIEW: z.enum(["0", "1"]).optional(),
    MOTIVE_WEBCHAT_PILOT_USER_ID: z
      .string()
      .regex(
        /^better-auth:[^\s,]+$/u,
        "Expected a single better-auth:<user-id>."
      )
      .optional(),
    EVE_BASE_URL: z.url().optional(),
    DEFAULT_GATEWAY_MODEL: requiredValue.default("google/gemini-2.5-flash"),
    EXA_API_KEY: requiredValue.optional(),
    SEC_EDGAR_USER_AGENT: z
      .string()
      .trim()
      .max(200)
      .regex(/^[\x20-\x7e]+ [^\s@]+@[^\s@]+\.[^\s@]+$/u)
      .optional(),
    MOTIVE_PRICE_WATCHES: z.literal("1").optional(),
    MOTIVE_IR_FEEDS: z
      .string()
      .transform((value, ctx) => {
        try {
          return z
            .record(
              z.string().regex(/^[A-Z0-9][A-Z0-9.-]{0,15}$/u),
              z.url({ protocol: /^https$/u }).refine((url) => {
                const parsed = new URL(url);
                return (
                  !parsed.username &&
                  !parsed.password &&
                  !parsed.port &&
                  !parsed.hash &&
                  /^[a-z][a-z0-9.-]*\.[a-z]{2,}$/u.test(parsed.hostname) &&
                  !parsed.hostname.endsWith(".local")
                );
              })
            )
            .parse(JSON.parse(value));
        } catch {
          ctx.addIssue({
            code: "custom",
            message:
              "Expected public HTTPS issuer RSS URLs keyed by stock symbol.",
          });
          return z.NEVER;
        }
      })
      .optional(),
    OPENROUTER_API_KEY: requiredValue.optional(),
    MARKET_QUOTE_GATEWAY_URL: z
      .url()
      .refine(isHttpsOrigin, "Use the HTTPS origin of the Toss gateway.")
      .optional(),
    MARKET_QUOTE_GATEWAY_TOKEN: requiredValue.optional(),
    MARKET_QUOTE_CLIENT_ID: requiredValue.optional(),
    MARKET_QUOTE_CLIENT_SECRET: requiredValue.optional(),
    TOSS_API_EGRESS_IP: z
      .ipv4()
      .refine(isPublicAddress, "Use the public IPv4 of the Toss gateway.")
      .optional(),
    VERCEL_BRANCH_URL: requiredValue.optional(),
    VERCEL_ENV: z.enum(["production", "preview", "development"]).optional(),
    VERCEL_PROJECT_ID: requiredValue.optional(),
    VERCEL_PROJECT_PRODUCTION_URL: requiredValue.optional(),
    VERCEL_URL: requiredValue.optional(),
  },
  experimental__runtimeEnv: {},
  emptyStringAsUndefined: true,
});

// Read Telegram settings only in the channel and its Mini App routes.
export function readTelegramPilotEnv() {
  return createEnv({
    server: {
      TELEGRAM_BOT_USERNAME: z
        .string()
        .regex(/^[A-Za-z0-9_]{5,32}$/u)
        .optional(),
      TELEGRAM_BOT_TOKEN: requiredValue.optional(),
      TELEGRAM_ALLOWED_USER_IDS: z
        .string()
        .transform((value) => value.split(",").map((id) => id.trim()))
        .pipe(z.array(z.string().regex(/^[1-9]\d{0,15}$/u)))
        .optional(),
      TELEGRAM_PILOT_CHAT_ID: z
        .string()
        .regex(/^[1-9]\d{0,15}$/u)
        .optional(),
      TELEGRAM_WEBHOOK_SECRET_TOKEN: z
        .string()
        .regex(/^[A-Za-z0-9_-]{1,256}$/u)
        .optional(),
      TELEGRAM_MINI_APP_ORIGIN: z
        .url()
        .refine(
          isHttpsOrigin,
          "Use the HTTPS origin hosting the Telegram Mini App."
        )
        .optional(),
    },
    experimental__runtimeEnv: {},
    emptyStringAsUndefined: true,
  });
}

const authHostname = env.BETTER_AUTH_URL
  ? new URL(env.BETTER_AUTH_URL).hostname
  : undefined;

export const localAgentEvalEnabled =
  localDevelopment && env.OPENINSTINCT_AGENT_EVAL === "1";

export const localPhoneAuthBypassEnabled =
  localDevelopment &&
  (authHostname === "localhost" ||
    authHostname?.endsWith(".localhost") === true ||
    authHostname === "127.0.0.1" ||
    authHostname === "[::1]");

function hasValue(value: string | undefined) {
  return value !== undefined && value.trim().length > 0;
}
