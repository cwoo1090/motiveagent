import type { Metadata } from "next";
import { z } from "zod";
import { notFound } from "next/navigation";
import { readTelegramVaultRequest } from "@shared/vault/telegram";
import { VaultEnrollment } from "./enrollment";

export const metadata: Metadata = {
  title: "Vault setup | Motive",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default async function VaultPage({
  searchParams,
}: PageProps<"/telegram/vault">) {
  const parsed = z
    .string()
    .max(8192)
    .safeParse((await searchParams).request);
  if (!parsed.success) notFound();
  const request = parsed.data;
  const grant = readTelegramVaultRequest(request);
  if (!grant) notFound();
  return (
    <VaultEnrollment
      grant={request}
      form={grant.form}
      replacing={Boolean(grant.replaceTokenId)}
    />
  );
}
