"use client";

import { api } from "@web/trpc/client";
import { Button } from "@web/components/ui/button";
import { Switch } from "@web/components/ui/switch";

export function WebChatPilotSetting() {
  const utils = api.useUtils();
  const state = api.settings.webChatPilot.useQuery();
  const update = api.settings.setWebChatPilot.useMutation({
    onSuccess: (saved) => {
      utils.settings.webChatPilot.setData(undefined, saved);
    },
    onError: () => utils.settings.webChatPilot.invalidate(),
  });
  if (state.data?.available === false) return null;
  return (
    <div className="border-t border-border/50 pt-3">
      <div className="flex items-center justify-between gap-3">
        <div>
          <label className="type-label" htmlFor="webchat-followup-pilot">
            WebChat research follow-ups
          </label>
          <p
            className="type-caption text-muted-foreground"
            id="webchat-followup-description"
          >
            Let Motive share new findings in the conversation where you asked
            your question.
          </p>
        </div>
        <Switch
          aria-describedby="webchat-followup-description"
          checked={state.data?.enabled ?? false}
          disabled={!state.data || update.isPending}
          id="webchat-followup-pilot"
          onCheckedChange={(enabled) => {
            update.mutate({ enabled });
          }}
        />
      </div>
      {state.isPending ? (
        <output className="type-caption text-muted-foreground">
          Loading your setting…
        </output>
      ) : null}
      {state.isError ? (
        <div className="flex items-center gap-2">
          <span className="type-caption text-destructive" role="alert">
            Could not load your setting.
          </span>
          <Button
            onClick={() => void state.refetch()}
            size="sm"
            type="button"
            variant="outline"
          >
            Retry
          </Button>
        </div>
      ) : null}
      {update.isError ? (
        <p className="type-caption text-destructive" role="alert">
          Could not save your setting. Please try again.
        </p>
      ) : null}
    </div>
  );
}
