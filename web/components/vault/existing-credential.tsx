"use client";

import { useState, type SubmitEvent } from "react";
import { Button } from "@web/components/ui/button";
import { connectionLookupLabel } from "@shared/vault/lookup";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@web/components/ui/select";
import { Field, FieldLabel, FieldGroup } from "@web/components/ui/field";
import { api } from "@web/trpc/client";
import {
  apiKeyValueSchema,
  usesTossCredentialAuth,
  verificationMessage,
  type VaultSetupRequest,
  type CredentialVerification,
} from "@shared/vault/schema";
import { FormField } from "./field";

export function ExistingCredentialForm({
  form,
}: {
  readonly form: Extract<VaultSetupRequest, { kind: "credential" }>;
}) {
  const [identifier, setIdentifier] = useState("");
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<CredentialVerification>();
  const connect = api.vault.connectExisting.useMutation({
    gcTime: 0,
    retry: false,
  });
  const [swap, setSwap] = useState<boolean>();
  const provided = Boolean(form.savedId ?? form.chatCredentialId);
  const lookupLabel = connectionLookupLabel(form.label, form.lookup);
  const paired = form.credentialKind === "client_credentials";
  const toss = paired && usesTossCredentialAuth(form.label);
  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      !provided &&
      (!apiKeyValueSchema.safeParse(secret).success ||
        (paired && !apiKeyValueSchema.safeParse(identifier).success))
    ) {
      setError("공백 없이 발급받은 값을 입력해 주세요.");
      return;
    }
    setError("");
    try {
      const credential = paired
        ? {
            kind: "client_credentials" as const,
            client_id: identifier,
            client_secret: secret,
          }
        : { kind: "api_key" as const, value: secret };
      setReceipt(
        await connect.mutateAsync({
          form,
          credential: provided ? undefined : credential,
          ...(form.unordered && { swap }),
        })
      );
      setSecret("");
      setIdentifier("");
    } catch {
      setError("처리 결과를 확인할 수 없어요. 연결 버튼을 다시 열어 주세요.");
    } finally {
      connect.reset();
    }
  }
  if (receipt)
    return (
      <output className="type-supporting-body whitespace-pre-line">
        {form.label} 키가 금고에 저장되어 있어요. {verificationMessage(receipt)}
      </output>
    );
  return (
    <form
      onSubmit={(event) => {
        void submit(event);
      }}
    >
      <FieldGroup>
        {provided ? (
          <p className="type-supporting-body">
            {form.chatCredentialId ? "채팅에서 받은 값" : "금고에 저장된 키"}을{" "}
            {form.label} 연결에 사용합니다.
          </p>
        ) : (
          <>
            {paired && (
              <FormField
                id="vault-client-id"
                label="클라이언트 ID"
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={identifier}
                onChange={setIdentifier}
                maxLength={4096}
                required
              />
            )}
            <FormField
              id="vault-credential-secret"
              label={paired ? "클라이언트 시크릿" : "API 키"}
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={secret}
              onChange={setSecret}
              maxLength={4096}
              required
            />
          </>
        )}
        {form.unordered && (
          <Field>
            <FieldLabel htmlFor="credential-order">
              클라이언트 ID로 보낸 값
            </FieldLabel>
            <Select
              onValueChange={(value) => {
                setSwap(value === "second");
              }}
            >
              <SelectTrigger id="credential-order">
                <SelectValue placeholder="순서 선택" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="first">첫 번째 값</SelectItem>
                <SelectItem value="second">두 번째 값</SelectItem>
              </SelectContent>
            </Select>
          </Field>
        )}
        {lookupLabel ? (
          <p className="type-supporting-body">
            {lookupLabel} 결과를 확인합니다.
          </p>
        ) : form.lookup?.operation === "store_only" ? null : (
          <p className="type-supporting-body">
            이 연결에서 요청한 조회는 아직 지원하지 않습니다. 키를 금고에 보관할
            수 있어요.
          </p>
        )}
        {toss && lookupLabel && (
          <p className="type-supporting-body">
            새 인증이 필요하면 토스증권이 액세스 토큰을 발급합니다. 이때 같은
            키로 다른 앱에서 사용하던 액세스 토큰은 만료됩니다.
          </p>
        )}
        {error && (
          <p role="alert" className="type-supporting-body">
            {error}
          </p>
        )}
        <Button
          type="submit"
          disabled={connect.isPending || (form.unordered && swap === undefined)}
        >
          {lookupLabel ? "연결하고 조회" : "금고에 저장"}
        </Button>
      </FieldGroup>
    </form>
  );
}
