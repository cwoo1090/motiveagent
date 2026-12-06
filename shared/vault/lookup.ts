import { z } from "zod";

export const connectionLookupSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("holdings"),
    symbol: z
      .string()
      .regex(/^[A-Z0-9.-]{1,16}$/iu)
      .optional(),
    order: z.enum(["value", "loss", "gain"]).optional(),
    limit: z.int().min(1).max(12).optional(),
  }),
  z.strictObject({ operation: z.literal("accounts") }),
  z.strictObject({
    operation: z.literal("repositories"),
    limit: z.int().min(1).max(10).optional(),
  }),
  z.strictObject({ operation: z.literal("profile") }),
  z.strictObject({ operation: z.literal("unavailable") }),
  z.strictObject({ operation: z.literal("store_only") }),
]);
export type ConnectionLookup = z.infer<typeof connectionLookupSchema>;

const operations = {
  holdings: "보유 주식 조회",
  accounts: "계좌 목록 조회",
  repositories: "최근 활동한 저장소 조회",
  profile: "내 프로필 조회",
  unavailable: "요청한 조회",
  store_only: "키 보관",
} satisfies Record<ConnectionLookup["operation"], string>;

const services = [
  {
    name: "토스증권",
    family: "toss",
    tokenExchange: true,
    aliases: ["토스증권", "tosssecurities"],
    credentialKind: "client_credentials",
    reads: ["holdings", "accounts"],
  },
  {
    name: "GitHub",
    family: "github",
    tokenExchange: false,
    aliases: ["github", "깃허브"],
    credentialKind: "api_key",
    reads: ["repositories", "profile"],
  },
  {
    name: "Alpaca Paper",
    aliases: [
      "alpacapaper",
      "alpacapapertrading",
      "알파카모의",
      "알파카모의계좌",
    ],
    family: "alpaca",
    environment: "paper",
    tokenExchange: false,
    credentialKind: "client_credentials",
    reads: ["holdings", "accounts"],
  },
  {
    name: "Alpaca Live",
    aliases: ["alpacalive", "alpacalivetrading", "알파카실계좌", "알파카실전"],
    family: "alpaca",
    environment: "live",
    tokenExchange: false,
    credentialKind: "client_credentials",
    reads: ["holdings", "accounts"],
  },
] as const;

export function credentialService(label: string) {
  const name = label.toLowerCase().replaceAll(/\s/gu, "");
  return services.find((service) =>
    service.aliases.some((alias) => alias === name)
  );
}

export function mentionedCredentialServices(text: string) {
  const normalized = text.toLowerCase().replaceAll(/\s/gu, "");
  return services
    .filter((service) =>
      service.aliases.some((alias) => normalized.includes(alias))
    )
    .map((service) => service.name);
}

export function sameCredentialService(first: string, second: string) {
  return (
    (credentialService(first)?.name ?? first.trim().toLowerCase()) ===
    (credentialService(second)?.name ?? second.trim().toLowerCase())
  );
}
export function supportedLookupLabels(
  service: NonNullable<ReturnType<typeof credentialService>>
) {
  return service.reads.map((op) => operations[op]).join(", ");
}

export function connectionLookupLabel(
  label: string,
  lookup?: ConnectionLookup
) {
  const service = credentialService(label);
  const operation = lookup?.operation ?? service?.reads[0];
  return operation && service?.reads.some((read) => read === operation)
    ? operations[operation]
    : undefined;
}

export const connectionReadSchema = z.object({
  status: z.enum(["ok", "forbidden", "unavailable", "unsupported"]),
  lookup: connectionLookupSchema,
  summary: z.string().min(1).max(3000),
  next: z.string().max(300).optional(),
});
export type ConnectionRead = z.infer<typeof connectionReadSchema>;
