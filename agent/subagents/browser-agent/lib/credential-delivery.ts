import { createHash } from "node:crypto";

export function credentialDeliveryBrowserTags(requestId: string) {
  return {
    private_credential_delivery: "true",
    credential_delivery_binding: createHash("sha256")
      .update(requestId)
      .digest("hex"),
  };
}
