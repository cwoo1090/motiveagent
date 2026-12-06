"use client";

/* oxlint-disable react/iframe-missing-sandbox -- The owner-verified cross-origin Kernel viewer requires scripts and its own origin. */
import { useId, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { browserLoginHandoffSchema } from "@shared/browser/live-view";

const subscribe = () => () => undefined;
const serverData = () => "";
const launchData = () =>
  new URLSearchParams(location.hash.slice(1)).get("tgWebAppData") ?? "";
const sessionResponse = z.object({
  url: browserLoginHandoffSchema.shape.liveViewUrl,
});

export function BrowserSession() {
  const init = useSyncExternalStore(subscribe, launchData, serverData);
  const viewerId = useId();
  const session = useQuery({
    queryKey: ["telegram-browser-session", viewerId],
    enabled: Boolean(init),
    retry: false,
    refetchOnWindowFocus: false,
    gcTime: 0,
    async queryFn({ signal }) {
      const response = await fetch("/telegram/browser/session", {
        method: "POST",
        body: new URLSearchParams(location.search).get("ticket"),
        headers: { "x-telegram-init-data": init },
        signal,
        cache: "no-store",
        credentials: "omit",
      });
      if (!response.ok) throw new Error("Browser handoff unavailable.");
      return sessionResponse.parse(await response.json()).url;
    },
  });
  if (!session.data)
    return (
      <output className="type-supporting-body block p-4">
        {!init
          ? "텔레그램 입력 요청에서 브라우저 열기를 눌러 주세요."
          : session.isError
            ? "브라우저 입력 요청이 만료되었거나 열 수 없어요."
            : "브라우저를 여는 중이에요."}
      </output>
    );
  return (
    <iframe
      title="브라우저 직접 입력"
      className="fixed inset-0 h-dvh w-full border-0"
      referrerPolicy="no-referrer"
      allow="autoplay"
      sandbox="allow-scripts allow-same-origin"
      src={session.data}
    />
  );
}
