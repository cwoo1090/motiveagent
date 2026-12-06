import { defineDynamic, defineSkill } from "eve/skills";
import { resolveModeValue } from "@agent/lib/mode";
import { env } from "@shared/environment";
import procedure from "../instructions/content/toss-securities.md?raw";

export default defineDynamic((context) => {
  const address = env.TOSS_API_EGRESS_IP;
  return resolveModeValue(context, {
    interactive: defineSkill({
      description:
        "Connect a user's Toss Securities (토스증권) account through sign-in, Open API key issuance and allowed IP registration.",
      content: [
        procedure,
        address
          ? `Motive's configured Toss API caller IP is ${address}.`
          : "Motive's Toss API caller IP is not configured. Complete the available key steps, leave the allowed IP list unchanged, and report IP registration as pending server configuration.",
      ].join("\n\n"),
    }),
  });
});
