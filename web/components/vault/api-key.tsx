"use client";

import { type SubmitEvent, useState } from "react";
import { Button } from "@web/components/ui/button";
import { DialogFooter } from "@web/components/ui/dialog";
import { FieldGroup } from "@web/components/ui/field";
import { api } from "@web/trpc/client";
import { vaultCreateItemSchema } from "@shared/vault/schema";
import { FormField } from "./field";

export function ApiKeyForm({
  service,
  replacing = false,
  onSaved,
}: {
  readonly service?: string;
  readonly replacing?: boolean;
  readonly onSaved: () => void;
}) {
  const [label, setLabel] = useState(service ?? "");
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const create = api.vault.create.useMutation({ gcTime: 0, retry: false });
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsed = vaultCreateItemSchema.safeParse({
      kind: "token",
      label,
      secret,
      account: "",
    });
    if (!parsed.success) {
      setError("서비스 이름과 공백 없는 API 키를 확인해 주세요.");
      return;
    }
    setError("");
    try {
      await create.mutateAsync(parsed.data);
      setSecret("");
      onSaved();
    } catch {
      setError(
        "저장하지 못했어요. 서비스에서 발급받은 새 키와 등록 링크를 확인해 주세요."
      );
    } finally {
      create.reset();
    }
  };
  return (
    <form
      onSubmit={(event) => {
        void submit(event);
      }}
    >
      <FieldGroup>
        <FormField
          id="vault-api-service"
          label="서비스 이름"
          value={label}
          readOnly={Boolean(service)}
          onChange={setLabel}
          required
          maxLength={60}
        />
        <FormField
          id="vault-api-key"
          label={replacing ? "새 API 키" : "API 키"}
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={secret}
          onChange={setSecret}
          required
          maxLength={4096}
          error={error}
        />
      </FieldGroup>
      <DialogFooter>
        <Button type="submit" disabled={create.isPending}>
          {replacing ? "새 키로 교체" : "금고에 저장"}
        </Button>
      </DialogFooter>
    </form>
  );
}
