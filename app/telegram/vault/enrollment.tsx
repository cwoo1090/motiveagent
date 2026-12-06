"use client";

import { useQueryClient } from "@tanstack/react-query";
import { httpLink } from "@trpc/client";
import { useState, useSyncExternalStore } from "react";
import { AddressForm } from "@web/components/vault/address";
import { CardForm } from "@web/components/vault/card";
import { ContactForm } from "@web/components/vault/contact";
import { ExistingCredentialForm } from "@web/components/vault/existing-credential";
import { ApiKeyForm } from "@web/components/vault/api-key";
import { LoginForm } from "@web/components/vault/login";
import { ChromeImportPanel } from "@web/components/vault/import";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@web/components/ui/dialog";
import { api } from "@web/trpc/client";
import type { VaultSetupRequest } from "@shared/vault/schema";

// Telegram delivers its signed initData in the tgWebAppData launch fragment.
// Keep it in the WebView and send it only to this origin's write endpoint.
function launchData() {
  return (
    new URLSearchParams(window.location.hash.slice(1)).get("tgWebAppData") ?? ""
  );
}
const serverData = () => "";
const subscribe = () => () => undefined;

export function VaultEnrollment({
  grant,
  form,
  replacing,
}: {
  readonly grant: string;
  readonly form: VaultSetupRequest | "import";
  readonly replacing?: boolean;
}) {
  const queryClient = useQueryClient();
  const initData = useSyncExternalStore(subscribe, launchData, serverData);
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");
  const [client] = useState(() =>
    api.createClient({
      links: [
        httpLink({
          url: "/telegram/vault/submit",
          headers: () => ({
            "x-motive-vault-request": grant,
            "x-telegram-init-data": launchData(),
          }),
          async fetch(url, options) {
            setError("");
            try {
              const response = await fetch(url, {
                ...options,
                cache: "no-store",
                credentials: "omit",
              });
              if (!response.ok)
                setError(
                  response.status === 403
                    ? "Open a new vault setup button in your Telegram chat."
                    : "Could not save. Check the form and try again."
                );
              return response;
            } catch (cause) {
              setError("Could not reach Motive. Try again.");
              throw cause;
            }
          },
        }),
      ],
    })
  );
  const onSaved = () => {
    setDone(true);
  };
  if (!initData || done)
    return (
      <main className="mx-auto max-w-lg p-6">
        <output className="type-supporting-body">
          {done
            ? form !== "import" && form.kind === "token"
              ? "API 키를 금고에 저장했어요. 텔레그램 대화로 돌아가세요."
              : "Saved. Return to your Telegram conversation."
            : "Open this form from the button in your Telegram chat."}
        </output>
      </main>
    );
  return (
    <api.Provider client={client} queryClient={queryClient}>
      <Dialog open>
        <DialogContent
          showCloseButton={false}
          variant="responsive"
          className="max-h-svh overflow-y-auto"
        >
          {error && (
            <p role="alert" className="type-supporting-body">
              {error}
            </p>
          )}
          {form === "import" ? (
            <ChromeImportPanel onDone={onSaved} />
          ) : (
            <>
              <DialogHeader>
                <DialogTitle>
                  {form.kind === "credential"
                    ? form.label + " 기존 키 연결"
                    : form.kind === "token"
                      ? replacing
                        ? "API 키 교체"
                        : "API 키 등록"
                      : `Add ${form.kind === "payment" ? "card" : form.kind}`}
                </DialogTitle>
              </DialogHeader>
              {form.kind === "credential" && (
                <ExistingCredentialForm key={form.issuanceId} form={form} />
              )}
              {form.kind === "token" && (
                <ApiKeyForm
                  service={form.label}
                  replacing={replacing}
                  onSaved={onSaved}
                />
              )}
              {form.kind === "login" && (
                <LoginForm
                  initialIdentifierType={form.identifierType}
                  initialLabel={form.label}
                  initialOrigin={form.origin}
                  onSaved={onSaved}
                />
              )}
              {form.kind === "address" && (
                <AddressForm initialLabel={form.label} onSaved={onSaved} />
              )}
              {form.kind === "contact" && (
                <ContactForm initialLabel={form.label} onSaved={onSaved} />
              )}
              {form.kind === "payment" && (
                <CardForm initialLabel={form.label} onSaved={onSaved} />
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </api.Provider>
  );
}
