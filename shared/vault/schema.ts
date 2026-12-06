import {
  connectionLookupSchema,
  connectionReadSchema,
  credentialService,
} from "./lookup";
import creditCardType from "credit-card-type";
import { z } from "zod";

export const vaultItemKinds = [
  "login",
  "payment",
  "address",
  "contact",
  "phone",
  "identity",
  "token",
] as const;

export const vaultItemKindSchema = z.enum(vaultItemKinds);

const vaultCreateItemKindSchema = vaultItemKindSchema.extract([
  "login",
  "payment",
  "address",
  "contact",
  "token",
]);

const apiKeyServiceSchema = z
  .string()
  .trim()
  .regex(/^[\p{L}\d][\p{L}\d ._-]{0,59}$/u, "Enter the service name.")
  .refine((name) => !/[\w-]{24,}/u.test(name), "Enter only the service name.");
export const apiKeyValueSchema = z.string().min(1).max(4096).regex(/^\S+$/u);
export const apiKeyRotationHint = "교체 필요";

export const issuedCredentialSchema = z
  .strictObject({
    issuanceId: z.uuid(),
    service: apiKeyServiceSchema,
    credential: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("api_key"), value: apiKeyValueSchema }),
      z.strictObject({
        kind: z.literal("client_credentials"),
        client_id: apiKeyValueSchema,
        client_secret: apiKeyValueSchema,
      }),
    ]),
  })
  .refine(
    ({ service, credential }) => {
      const values =
        credential.kind === "api_key"
          ? [credential.value]
          : [credential.client_id, credential.client_secret];
      return values.every((value) => !service.includes(value));
    },
    { path: ["service"], message: "Use a public service name." }
  );

export const credentialKindSchema = z.union([
  issuedCredentialSchema.shape.credential.options[0].shape.kind,
  issuedCredentialSchema.shape.credential.options[1].shape.kind,
]);

export const credentialDeliverySetupSchema = z.strictObject({
  service: apiKeyServiceSchema,
  saveBy: z.literal("browser_worker").optional(),
  credentialKind: credentialKindSchema,
});

export const credentialDeliveryRefSchema = z.strictObject({
  requestId: z
    .string()
    .max(1024)
    .regex(/^v1\.[\w-]{16}\.[\w-]{22}\.[\w-]+$/u),
});

const vaultItemSchema = z.object({
  account: z.string(),
  createdAt: z.string(),
  hasSecret: z.boolean(),
  id: z.string(),
  kind: vaultItemKindSchema,
  label: z.string(),
  updatedAt: z.string(),
});

const boundedValue = z.string().trim().min(1).max(20_000);
const optionalBoundedValue = z
  .string()
  .trim()
  .max(20_000)
  .optional()
  .transform((value) => (value?.length ? value : undefined));

export const loginIdentifierTypeSchema = z.enum(["email", "phone", "username"]);

export const loginOriginSchema = z.url().refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return ["http:", "https:"].includes(url.protocol) && url.origin === value;
}, "Enter a website origin such as https://www.ubereats.com.");

const loginIdentifierValueSchema = z
  .string()
  .trim()
  .min(1, "Enter the sign-in identifier.")
  .max(300);

export const loginIdentifierSchema = z
  .object({
    type: loginIdentifierTypeSchema,
    value: loginIdentifierValueSchema,
  })
  .superRefine((identifier, context) => {
    if (
      identifier.type === "email" &&
      !z.email().safeParse(identifier.value).success
    ) {
      context.addIssue({
        code: "custom",
        message: "Enter a valid email identifier.",
        path: ["value"],
      });
    }
  });

const loginAuthenticationSchema = z.discriminatedUnion("type", [
  z.object({
    password: z.string().min(1).max(20_000),
    type: z.literal("password"),
  }),
  z.object({ type: z.literal("email_otp") }),
  z.object({ type: z.literal("sms_otp") }),
]);

const loginVaultPayloadBaseSchema = z.object({
  authentication: loginAuthenticationSchema,
  identifier: loginIdentifierSchema,
  kind: z.literal("login"),
});

const legacyLoginVaultPayloadSchema = loginVaultPayloadBaseSchema
  .extend({
    version: z.literal(1),
  })
  .superRefine(validateLoginVaultPayload);

export const loginVaultPayloadSchema = loginVaultPayloadBaseSchema
  .extend({
    origin: loginOriginSchema,
    version: z.literal(2),
  })
  .superRefine(validateLoginVaultPayload);

const readableLoginVaultPayloadSchema = z.union([
  loginVaultPayloadSchema,
  legacyLoginVaultPayloadSchema,
]);

function validateLoginVaultPayload(
  payload: z.infer<typeof loginVaultPayloadBaseSchema>,
  context: z.RefinementCtx
) {
  if (
    payload.authentication.type === "email_otp" &&
    payload.identifier.type !== "email"
  ) {
    context.addIssue({
      code: "custom",
      message: "Email OTP requires an email identifier.",
      path: ["identifier", "type"],
    });
  }
  if (
    payload.authentication.type === "sms_otp" &&
    payload.identifier.type !== "phone"
  ) {
    context.addIssue({
      code: "custom",
      message: "SMS OTP requires a phone identifier.",
      path: ["identifier", "type"],
    });
  }
}

export const addressVaultPayloadSchema = z.object({
  city: boundedValue,
  countryCode: z
    .string()
    .trim()
    .min(2)
    .max(2)
    .transform((value) => value.toUpperCase()),
  kind: z.literal("address"),
  line1: boundedValue,
  line2: optionalBoundedValue,
  postalCode: boundedValue,
  recipientName: boundedValue,
  region: boundedValue,
  version: z.literal(1),
});

export const contactVaultPayloadSchema = z
  .object({
    dateOfBirth: z.iso.date().optional(),
    email: optionalBoundedValue,
    fullName: optionalBoundedValue,
    kind: z.literal("contact"),
    phone: optionalBoundedValue,
    version: z.literal(1),
  })
  .superRefine((payload, context) => {
    if (payload.email && !z.email().safeParse(payload.email).success) {
      context.addIssue({
        code: "custom",
        message: "Enter a valid contact email.",
        path: ["email"],
      });
    }
  })
  .refine(
    (payload) =>
      [
        payload.dateOfBirth,
        payload.email,
        payload.fullName,
        payload.phone,
      ].some(Boolean),
    { message: "Enter at least one contact value." }
  );

export const loginVaultPayloadStringSchema = serializedPayloadSchema(
  loginVaultPayloadSchema,
  "Enter complete login details."
);
export const addressVaultPayloadStringSchema = serializedPayloadSchema(
  addressVaultPayloadSchema,
  "Enter a complete address."
);
export const contactVaultPayloadStringSchema = serializedPayloadSchema(
  contactVaultPayloadSchema,
  "Enter at least one contact value."
);

export const paymentCardSecretSchema = z.object({
  billingPostalCode: z.string().trim().min(1).max(20),
  cardholderName: z.string().trim().min(1).max(200),
  expirationMonth: z.number().int().min(1).max(12),
  expirationYear: z.number().int().min(2000).max(9999),
  kind: z.literal("payment-card"),
  number: z.string().regex(/^\d{12,19}$/u),
  securityCode: z.string().regex(/^\d{3,4}$/u),
  version: z.literal(1),
});

export const paymentCardSecretStringSchema = serializedPayloadSchema(
  paymentCardSecretSchema,
  "Enter complete, valid card details."
);

export const vaultCreateItemSchema = z
  .object({
    account: z.string().trim().max(200).default(""),
    kind: vaultCreateItemKindSchema,
    label: z.string().trim().min(1).max(120),
    secret: z.string().min(1).max(20_000),
  })
  .superRefine((input, context) => {
    const secretSchema = {
      address: addressVaultPayloadStringSchema,
      contact: contactVaultPayloadStringSchema,
      login: loginVaultPayloadStringSchema,
      payment: paymentCardSecretStringSchema,
      token: apiKeyValueSchema,
    }[input.kind];
    if (
      input.kind === "token" &&
      (!apiKeyServiceSchema.safeParse(input.label).success ||
        input.label.includes(input.secret))
    ) {
      context.addIssue({
        code: "custom",
        message: "Use a service name without the key.",
        path: ["label"],
      });
    }
    if (!secretSchema.safeParse(input.secret).success) {
      context.addIssue({
        code: "custom",
        message: `Complete the ${input.kind} details before saving.`,
        path: ["secret"],
      });
    }
  });

export const vaultImportItemsSchema = z
  .array(
    vaultCreateItemSchema.refine((item) => item.kind === "login", {
      message: "Bulk imports support login credentials only.",
    })
  )
  .min(1)
  .max(3_000);

export const vaultSetupRequestSchema = z.union([
  z.strictObject({
    kind: z.literal("token"),
    label: apiKeyServiceSchema.optional(),
    target: z.literal("vault"),
  }),
  z
    .object({
      identifierType: loginIdentifierTypeSchema,
      kind: z.literal("login"),
      label: z.string().trim().min(1).max(120),
      origin: loginOriginSchema,
      target: z.literal("vault"),
    })
    .strict(),
  z
    .object({
      kind: vaultCreateItemKindSchema.exclude(["login", "token"]),
      label: z.string().trim().min(1).max(120).optional(),
      target: z.literal("vault"),
    })
    .strict(),
]);

export type VaultCreateItem = z.infer<typeof vaultCreateItemSchema>;
export type VaultImportItems = z.infer<typeof vaultImportItemsSchema>;
export type VaultItem = z.infer<typeof vaultItemSchema>;
export type VaultItemKind = z.infer<typeof vaultItemKindSchema>;
export const existingCredentialSetupSchema = z.strictObject({
  kind: z.literal("credential"),
  lookup: connectionLookupSchema.optional(),
  chatCredentialId: z.uuid().optional(),
  target: z.literal("vault"),
  label: issuedCredentialSchema.shape.service,
  credentialKind: credentialKindSchema,
});

const existingCredentialFormSchema = existingCredentialSetupSchema.extend({
  unordered: z.literal(true).optional(),
  issuanceId: z.uuid(),
  savedId: z.string().min(1).max(128).optional(),
});

export const vaultEnrollmentFormSchema = z.union([
  existingCredentialFormSchema,
  vaultSetupRequestSchema,
]);
export type VaultSetupRequest = z.infer<typeof vaultEnrollmentFormSchema>;

export const credentialSubmissionSchema = z.strictObject({
  form: existingCredentialFormSchema,
  swap: z.boolean().optional(),
  credential: issuedCredentialSchema.shape.credential.optional(),
});

export const credentialVerificationSchema = z.object({
  status: z.enum([
    "authenticated",
    "rejected",
    "ip_blocked",
    "stored_only",
    "unavailable",
    "unsupported",
  ]),
  checkedAt: z.iso.datetime(),
  read: connectionReadSchema.optional(),
});
export type CredentialVerification = z.infer<
  typeof credentialVerificationSchema
>;

export function usesTossCredentialAuth(service: string) {
  return credentialService(service)?.name === "토스증권";
}

export function verificationMessage({ status, read }: CredentialVerification) {
  if (read) return [read.summary, read.next].filter(Boolean).join("\n\n");
  return {
    authenticated: "저장된 키로 서비스 인증에 성공했어요.",
    stored_only: "요청하신 대로 키를 보관했어요.",
    rejected:
      "서비스가 저장된 키로 인증을 거절했어요. 키와 시크릿을 확인해 주세요.",
    ip_blocked:
      "서비스가 호출 IP를 허용하지 않았어요. 허용 IP 설정을 확인해 주세요.",
    unavailable: "지금은 서비스 인증 결과를 확인할 수 없어요.",
    unsupported: "이 서비스의 자동 인증 확인은 아직 지원하지 않아요.",
  }[status];
}

export function serializeLoginVaultPayload(
  input: z.input<typeof loginVaultPayloadSchema>
) {
  return JSON.stringify(loginVaultPayloadSchema.parse(input));
}

export function serializeAddressVaultPayload(
  input: z.input<typeof addressVaultPayloadSchema>
) {
  return JSON.stringify(addressVaultPayloadSchema.parse(input));
}

export function serializeContactVaultPayload(
  input: z.input<typeof contactVaultPayloadSchema>
) {
  return JSON.stringify(contactVaultPayloadSchema.parse(input));
}

export function serializePaymentCard(
  input: z.input<typeof paymentCardSecretSchema>
) {
  return JSON.stringify(paymentCardSecretSchema.parse(input));
}

export function parsePaymentCardSecret(value: string) {
  const card = parseSerializedPayload(paymentCardSecretSchema, value);
  if (!card)
    throw new Error("The saved payment card is incomplete or invalid.");
  return card;
}

export function paymentCardBrand(number: string) {
  return paymentCardType(number)?.niceType ?? "Card";
}

export function paymentCardType(number: string) {
  const digits = number.replaceAll(/\D/gu, "");
  if (!digits) return undefined;

  const matches = creditCardType(digits);
  return matches.length === 1 ? matches[0] : undefined;
}

export function parseLoginVaultPayload(value: string) {
  return parseSerializedPayload(readableLoginVaultPayloadSchema, value);
}

export function parseAddressVaultPayload(value: string) {
  return parseSerializedPayload(addressVaultPayloadSchema, value);
}

export function parseContactVaultPayload(value: string) {
  return parseSerializedPayload(contactVaultPayloadSchema, value);
}

export function loginAccountHint(
  identifier: z.infer<typeof loginIdentifierSchema>,
  origin?: string
) {
  const identifierHint = (() => {
    switch (identifier.type) {
      case "email": {
        const [localPart, domain] = identifier.value.split("@", 2);
        if (!localPart || !domain) return "Saved email";
        return `${localPart.slice(0, 1)}•••@${domain}`;
      }
      case "phone":
        return `Phone · •••• ${lastCharacters(identifier.value, 4)}`;
      case "username":
        return `Username · ${identifier.value.slice(0, 2)}•••`;
    }
    throw new Error("Unsupported login identifier type.");
  })();
  return origin
    ? `${new URL(origin).hostname} · ${identifierHint}`
    : identifierHint;
}

export function parseVaultSetupSearchParams(
  query: Record<string, string | readonly string[] | undefined>
) {
  const identifierType = firstQueryValue(query.identifier_type);
  const origin = firstQueryValue(query.origin);
  const input = {
    kind: firstQueryValue(query.kind),
    label: firstQueryValue(query.label),
    target: firstQueryValue(query.setup),
  };

  if (input.kind === "credential") {
    const rawLookup = firstQueryValue(query.lookup);
    const lookup =
      rawLookup === undefined
        ? undefined
        : (parseSerializedPayload(connectionLookupSchema, rawLookup) ?? null);
    return existingCredentialFormSchema.safeParse({
      ...input,
      issuanceId: firstQueryValue(query.request),
      savedId: firstQueryValue(query.saved),
      credentialKind: firstQueryValue(query.credential_kind),
      lookup,
      chatCredentialId: firstQueryValue(query.chat_credential),
      unordered: firstQueryValue(query.unordered) === "1" ? true : undefined,
    });
  }
  return vaultEnrollmentFormSchema.safeParse(
    identifierType === undefined && origin === undefined
      ? input
      : { ...input, identifierType, origin }
  );
}

export function createVaultSetupUrl(
  baseUrl: string,
  request: VaultSetupRequest
) {
  const url = new URL("/vault", baseUrl);
  url.searchParams.set("setup", request.target);
  url.searchParams.set("kind", request.kind);
  if (request.kind === "credential") {
    url.searchParams.set("request", request.issuanceId);
    url.searchParams.set("credential_kind", request.credentialKind);
    if (request.lookup)
      url.searchParams.set("lookup", JSON.stringify(request.lookup));
    if (request.unordered) url.searchParams.set("unordered", "1");
    if (request.chatCredentialId)
      url.searchParams.set("chat_credential", request.chatCredentialId);
    if (request.savedId) url.searchParams.set("saved", request.savedId);
  }
  if (request.kind === "login") {
    url.searchParams.set("identifier_type", request.identifierType);
    url.searchParams.set("origin", request.origin);
  }
  // The label goes last: a messaging client that runs following text into the
  // link only corrupts the editable nickname instead of a validated field.
  if (request.label) url.searchParams.set("label", request.label);
  return url.toString();
}

function lastCharacters(value: string, count: number) {
  return value.replaceAll(/\D/gu, "").slice(-count);
}

function firstQueryValue(value: string | readonly string[] | undefined) {
  const parsed = z.union([z.string(), z.array(z.string())]).safeParse(value);
  if (!parsed.success) return undefined;
  return Array.isArray(parsed.data) ? parsed.data[0] : parsed.data;
}

function serializedPayloadSchema(schema: z.ZodType, message: string) {
  return z.string().superRefine((value, context) => {
    if (!parseSerializedPayload(schema, value)) {
      context.addIssue({ code: "custom", message });
    }
  });
}

function parseSerializedPayload<T>(schema: z.ZodType<T>, value: string) {
  try {
    return schema.safeParse(JSON.parse(value)).data;
  } catch {
    return undefined;
  }
}
