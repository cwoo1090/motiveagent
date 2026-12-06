import type { z } from "zod";
import {
  credentialService,
  supportedLookupLabels,
  type ConnectionLookup,
  type ConnectionRead,
} from "@shared/vault/lookup";
import type {
  CredentialVerification,
  issuedCredentialSchema,
} from "@shared/vault/schema";
import {
  authenticateToss,
  readTossAccount,
  type tossSessionSchema,
} from "./toss";
import { readAlpaca } from "./alpaca";
import { readGitHub } from "./github";
import { ProviderResponseError } from "./http";

type Credential = z.infer<typeof issuedCredentialSchema>["credential"];

export async function queryConnection(
  label: string,
  credential: Credential,
  requested: ConnectionLookup | undefined,
  session: z.infer<typeof tossSessionSchema> | undefined,
  allowTokenIssue: boolean
) {
  const service = credentialService(label);
  const lookup = requested ?? (service && { operation: service.reads[0] });
  const checkedAt = new Date().toISOString();
  if (requested?.operation === "store_only")
    return {
      session,
      verification: {
        status: "stored_only",
        checkedAt,
      } satisfies CredentialVerification,
    };
  if (!service || service.credentialKind !== credential.kind || !lookup)
    return {
      verification: {
        status: "unsupported",
        checkedAt,
      } satisfies CredentialVerification,
    };
  const signal = AbortSignal.timeout(12_000);
  if (!service.reads.some((op) => op === lookup.operation))
    return {
      session,
      verification: {
        status: "unsupported",
        checkedAt,
        read: {
          status: "unsupported",
          lookup,
          summary: "이 연결에서 요청한 조회는 아직 지원하지 않아요.",
          next: "지원하는 조회는 " + supportedLookupLabels(service) + "입니다.",
        },
      } satisfies CredentialVerification,
    };
  let authenticated = false;
  let nextSession = session;
  try {
    let read: ConnectionRead;
    if (service.tokenExchange && credential.kind === "client_credentials") {
      if (!nextSession || nextSession.expiresAt <= Date.now() + 10_000) {
        if (!allowTokenIssue) throw new Error("Token confirmation required.");
        nextSession = await authenticateToss(credential, signal);
      }
      authenticated = true;
      read = await readTossAccount(nextSession.accessToken, lookup, signal);
    } else if (service.family === "github" && credential.kind === "api_key") {
      read = await readGitHub(credential.value, lookup, signal);
    } else if (
      service.family === "alpaca" &&
      credential.kind === "client_credentials"
    ) {
      read = await readAlpaca(service.environment, credential, lookup, signal);
    } else throw new Error("Unsupported credential.");
    return {
      session: nextSession,
      verification: {
        status: "authenticated",
        checkedAt,
        read,
      } satisfies CredentialVerification,
    };
  } catch (error) {
    const http =
      error instanceof ProviderResponseError ? error.status : undefined;
    // A resource refusal cannot establish that an OAuth client's secret is invalid.
    if (authenticated || (!service.tokenExchange && http === 403)) {
      const denied = http === 401 || http === 403;
      const summary =
        authenticated && http === 401
          ? "저장된 액세스 토큰으로 요청을 인증할 수 없어요. 보안 입력 화면에서 연결을 다시 확인해 주세요."
          : authenticated
            ? "키 인증은 됐지만 요청한 데이터를 조회하지 못했어요."
            : "이 키로 요청한 데이터를 조회하지 못했어요.";
      return {
        session: http === 401 ? undefined : nextSession,
        verification: {
          status: authenticated ? "authenticated" : "unavailable",
          checkedAt,
          read: {
            status: denied ? "forbidden" : "unavailable",
            lookup,
            summary,
            next: denied
              ? "서비스의 접근 권한과 허용 IP를 확인해 주세요."
              : "잠시 후 같은 조회를 다시 시도할 수 있어요.",
          },
        } satisfies CredentialVerification,
      };
    }
    return {
      verification: {
        status:
          http === 401
            ? "rejected"
            : http === 403 && service.tokenExchange
              ? "ip_blocked"
              : "unavailable",
        checkedAt,
      } satisfies CredentialVerification,
    };
  }
}
