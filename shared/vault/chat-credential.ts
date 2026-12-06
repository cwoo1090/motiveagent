import type { z } from "zod";
import { issuedCredentialSchema } from "./schema";
import { requestsNoRetention } from "@shared/personal-memory/retention";

export const chatCredentialSchema = issuedCredentialSchema.shape.credential;
export const credentialFormats = [
  ["Telegram", /\b\d{6,16}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/gu],
  ["GitHub", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/gu],
  ["Anthropic", /\bsk-ant-[A-Za-z0-9_-]{16,}/gu],
  ["OpenRouter", /\bsk-or-v1-[A-Za-z0-9_-]{16,}/gu],
  ["OpenAI", /\bsk-(?!(?:ant-|or-v1-))[A-Za-z0-9_-]{16,}/gu],
  ["Google", /\bAIza[A-Za-z0-9_-]{35}/gu],
  ["Stripe", /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/gu],
] as const;
const opaque = /^[A-Za-z0-9_.+=~/-]{16,4096}$/u;
const field =
  /(?:^|[\s,{&])["']?(client[ _-]?id|(?:apca[ _-]?)?api[ _-]?key[ _-]?id|app[ _-]?key|client[ _-]?secret|app[ _-]?secret|(?:apca[ _-]?)?api[ _-]?secret(?:[ _-]?key)?|secret(?:[ _-]?key)?|api[ _-]?(?:key|키)|클라이언트\s*(?:id|아이디|secret|시크릿)|시크릿(?:\s*키)?)["']?\s*[:=]\s*["']?([A-Za-z0-9_.+=~/-]{4,4096})(?=["',}&\s]|$)/giu;
export function pastedCredential(text: string) {
  const recognized = credentialFormats.flatMap(([issuer, pattern]) =>
    [...text.matchAll(pattern)].map((match) => ({ issuer, value: match[0] }))
  );
  const known = recognized.map((match) => match.value);
  const labels = [...text.matchAll(field)];
  const ids = labels.filter((m) => /id|아이디|app[ _-]?key/iu.test(m[1] ?? ""));
  const secrets = labels.filter((m) => /secret|시크릿/iu.test(m[1] ?? ""));
  const apiKeys = labels.filter((m) =>
    /^api[ _-]?(?:key|키)$/iu.test(m[1] ?? "")
  );
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(
      (line) =>
        opaque.test(line) &&
        !line.match(field) &&
        /\d|[_+=]/u.test(line) &&
        /[a-z]/iu.test(line) &&
        !line.includes("://")
    );
  let value: z.infer<typeof issuedCredentialSchema>["credential"] | undefined;
  let service: string | undefined;
  let unordered = false;
  const candidates = new Set([
    ...known,
    ...labels.flatMap((m) => (m[2] ? [m[2]] : [])),
    ...lines,
  ]);
  if (
    candidates.size === 1 &&
    (known.length || apiKeys.length || lines.length === 1)
  ) {
    const single = [...candidates][0];
    if (single) value = { kind: "api_key", value: single };
    if (known.length) service = recognized[0]?.issuer;
  } else if (candidates.size === 2) {
    const first = ids[0]?.[2] ?? apiKeys[0]?.[2] ?? lines[0];
    const second = secrets[0]?.[2] ?? lines[1];
    if (
      first &&
      second &&
      first !== second &&
      (((ids.length === 1 || apiKeys.length === 1) && secrets.length === 1) ||
        lines.length === 2)
    ) {
      const tossId = [first, second].find((v) =>
        /^tsck_(?:live|test)_/u.test(v)
      );
      const identifier = tossId ?? first;
      value = {
        kind: "client_credentials",
        client_id: identifier,
        client_secret: identifier === first ? second : first,
      };
      unordered = !tossId && ids.length === 0 && secrets.length === 0;
      if (tossId) service = "토스증권";
    }
  }
  if (!value)
    return secrets.length || known.length || apiKeys.length || lines.length >= 2
      ? { kind: "ambiguous" as const }
      : undefined;
  if (requestsNoRetention(text)) return { kind: "discard" as const };
  let remainder = text;
  for (const secret of [...candidates].toSorted((a, b) => b.length - a.length))
    remainder = remainder.replaceAll(secret, "〈비공개 값〉");
  return { kind: "credential" as const, value, service, unordered, remainder };
}
