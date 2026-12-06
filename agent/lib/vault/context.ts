import { z } from "zod";
import { calls, deliveries } from "eve/events";
import type { DynamicContext } from "eve/instructions";
import { deliveredText } from "@agent/lib/content-text";
import { isMotiveChatChannel } from "@shared/chat/channel";
import {
  credentialService,
  mentionedCredentialServices,
} from "@shared/vault/lookup";

export function connectionRequestContext(ctx: DynamicContext) {
  if (!ctx.turn || !isMotiveChatChannel(ctx.channel.kind)) return undefined;
  const principal = ctx.session.auth.current ?? ctx.session.auth.initiator;
  if (principal?.principalType !== "user") return undefined;
  const history = deliveries(ctx.view).filter(
    (d) =>
      d.parts?.length &&
      d.principal?.type === "user" &&
      d.principal.id === principal.principalId &&
      d.source &&
      "channel" in d.source &&
      d.source.channel === ctx.channel.kind &&
      !d.source.hook &&
      !d.source.scheduleId
  );
  const current = history.findLast((d) => d.turnId === ctx.turn?.id);
  if (!current?.parts) return undefined;
  const message = deliveredText(current.parts);
  const recent = history.slice(-6);
  const turnIds = new Set(recent.map((d) => d.turnId));
  const priorReads = calls(ctx.view).flatMap((call) => {
    if (
      !turnIds.has(call.turnId) ||
      call.outcome !== "completed" ||
      ![
        "request_vault_setup",
        "read_connected_service",
        "vault_credential_delivery",
      ].includes(call.name)
    )
      return [];
    const input = z
      .object({ service: z.string().optional(), label: z.string().optional() })
      .safeParse(call.input).data;
    const known = credentialService(input?.service ?? input?.label ?? "");
    return known ? [known.name] : [];
  });
  const connectionRequest =
    /chatCredentialId=|(?:api|개인|서비스)\s*(?:키|key)|시크릿|연결|연동|credential|connect|api[ _-]?key|access token/iu.test(
      message
    );
  if (
    !connectionRequest &&
    !(
      priorReads.length &&
      /조회|확인|보여|그럼|내 계좌|보유|저장소|프로필|show|list|my account/iu.test(
        message
      )
    )
  )
    return undefined;
  // Only registered public names from owner turns and their scoped connection
  // calls enter the additional instructions. Never promote raw conversation data.
  const names = [
    ...new Set([
      ...recent.flatMap((d) =>
        mentionedCredentialServices(deliveredText(d.parts ?? []))
      ),
      ...priorReads,
    ]),
  ];
  const currentNames = mentionedCredentialServices(message);
  const focus =
    currentNames.length === 1
      ? currentNames[0]
      : names.length === 1
        ? names[0]
        : undefined;
  const service = focus ? credentialService(focus) : undefined;
  return {
    service,
    instructions: [
      "When the owner already has a key or asks to use a saved key to read data, call read_connected_service. Follow the issuer browser instructions for Toss setup or allowed-IP registration when browser work is needed. It handles both the private form and the read. When it returns a form, include the exact returned URL in that same user-facing message so the owner can open it. When it returns data, answer the user's goal from the result.",
      ...(service
        ? [
            `The owner's conversation or its connection request names ${service.name}. Use it when consistent with the latest request; a negated or superseded mention cannot select a destination. Its known credential type is ${service.credentialKind}. A personal key for this connection needs no type clarification. Use service "${service.name}" and select the requested read from ${service.reads.join(", ")}. Omit lookup only if no task was requested.`,
          ]
        : names.length
          ? [
              `Services named in this conversation: ${names.join(", ")}. Resolve the intended one from the conversation; clarify only if ambiguous.`,
            ]
          : []),
    ].join("\n"),
  };
}
