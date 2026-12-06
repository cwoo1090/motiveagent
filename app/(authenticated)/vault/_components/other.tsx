"use client";

import type { VaultItem } from "@shared/vault/schema";
import { VaultItemList } from "./section";
import { useRouter } from "next/navigation";
import { useVaultSetup } from "./setup";
import { ExistingCredentialForm } from "@web/components/vault/existing-credential";
import { ApiKeyForm } from "@web/components/vault/api-key";

export function VaultOtherItems({
  items,
}: {
  readonly items: readonly VaultItem[];
}) {
  const setup = useVaultSetup();
  const router = useRouter();
  if (setup?.kind === "credential")
    return (
      <section className="space-y-3">
        <h2 className="type-section-title">{setup.label} 기존 키 연결</h2>
        <ExistingCredentialForm key={setup.issuanceId} form={setup} />
      </section>
    );
  if (setup?.kind === "token")
    return (
      <section className="space-y-3">
        <h2 className="type-section-title">API 키 등록</h2>
        <ApiKeyForm
          service={setup.label}
          onSaved={() => {
            router.replace("/vault");
            router.refresh();
          }}
        />
      </section>
    );
  if (items.length === 0) return null;

  return (
    <section aria-labelledby="other-vault-heading" className="space-y-3">
      <h2 className="type-section-title" id="other-vault-heading">
        Other
      </h2>
      <div className="border-y border-border/50">
        <VaultItemList items={items} />
      </div>
    </section>
  );
}
