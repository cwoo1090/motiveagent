import { createHmac, timingSafeEqual } from "node:crypto";

const callbackPath = /^\/eve\/v1\/connections\/[^/]+\/callback\/[^/]+\/[^/]+$/u;
const parameter = "telegram_callback";
const lifetimeMs = 15 * 60_000;

export function isTelegramGoogleCallback(
  url: Pick<URL, "pathname" | "searchParams">
) {
  return callbackPath.test(url.pathname) && url.searchParams.has(parameter);
}

// The private chat's OAuth challenge carries proof of ownership of this one
// pending callback. Eve still validates and consumes its authorization attempt.
export function signTelegramGoogleCallback(
  rawUrl: string,
  userId: string,
  secret: string
) {
  const url = new URL(rawUrl);
  if (
    !/^telegram:[1-9]\d*$/u.test(userId) ||
    !callbackPath.test(url.pathname)
  ) {
    throw new Error("Invalid Telegram Google authorization callback.");
  }
  const expires = String(Date.now() + lifetimeMs);
  const signature = sign(url, userId, expires, secret).toString("hex");
  url.searchParams.set(parameter, [userId, expires, signature].join("."));
  return url.href;
}

export function telegramGoogleCallbackUser(url: URL, secret: string) {
  if (!isTelegramGoogleCallback(url)) return undefined;
  const match = /^(telegram:[1-9]\d*)\.(\d{1,16})\.([0-9a-f]{64})$/u.exec(
    url.searchParams.get(parameter) ?? ""
  );
  if (!match) return undefined;
  const [, userId, expires, signature] = match;
  if (!userId || !expires || !signature) return undefined;
  const now = Date.now();
  if (Number(expires) <= now || Number(expires) > now + lifetimeMs)
    return undefined;
  return timingSafeEqual(
    sign(url, userId, expires, secret),
    Buffer.from(signature, "hex")
  )
    ? userId
    : undefined;
}

function sign(url: URL, userId: string, expires: string, secret: string) {
  return createHmac("sha256", secret)
    .update(
      JSON.stringify([
        "telegram-google-callback",
        url.origin,
        url.pathname,
        userId,
        expires,
      ])
    )
    .digest();
}
