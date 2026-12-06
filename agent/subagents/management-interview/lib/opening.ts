import type { SessionAuthContext } from "eve/context";
import { z } from "zod";

const company = z.string().trim().min(1).max(300);

export function readInterviewOpening(
  caller: SessionAuthContext | null | undefined
) {
  return company.safeParse(caller?.attributes.interviewCompany).data;
}
