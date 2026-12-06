"use server";

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireRequestScope } from "@web/auth/request-scope";
import { stagePastedCredential } from "@db/services/vault";

export async function receivePrivateInput(text: string, sessionId?: string) {
  return stagePastedCredential(
    await requireRequestScope(),
    z.string().max(32_768).parse(text),
    "web:" + randomUUID(),
    z.string().max(256).optional().parse(sessionId)
  );
}
