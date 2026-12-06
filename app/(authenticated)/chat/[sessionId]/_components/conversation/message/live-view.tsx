"use client";

/* oxlint-disable react/iframe-missing-sandbox -- Only a verified third-party Kernel origin is embedded. Its scripts need their own origin to connect the viewer. */
/* oxlint-disable jsx-a11y/no-noninteractive-tabindex -- The viewer receives keyboard input after the user activates it. */

import { useRef, useState } from "react";
import { Button } from "@web/components/ui/button";
import { cn } from "@web/components/class-names";

export function BrowserLiveView({
  url,
  title = "로그인 Live View",
  controlLabel = "이 화면에서 로그인",
}: {
  readonly url: string;
  readonly title?: string;
  readonly controlLabel?: string;
}) {
  const [interactive, setInteractive] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const source = new URL(url);
  if (!interactive) source.searchParams.set("readOnly", "true");

  return (
    <div className="relative w-full overflow-hidden rounded-xl border bg-muted">
      <iframe
        allow="autoplay"
        className={cn(
          "h-[clamp(16rem,53svh,35rem)] w-full bg-background",
          !interactive && "pointer-events-none"
        )}
        loading="lazy"
        ref={frame}
        referrerPolicy="origin"
        sandbox="allow-same-origin allow-scripts"
        src={source.href}
        tabIndex={interactive ? 0 : -1}
        title={title}
      />
      {interactive ? null : (
        <Button
          className="absolute inset-0 size-full rounded-none bg-black/5 whitespace-normal hover:bg-black/15"
          onClick={() => {
            setInteractive(true);
            frame.current?.focus();
          }}
          size="none"
          type="button"
          variant="plain"
        >
          <span className="rounded-lg bg-background px-4 py-2 text-foreground shadow-sm">
            {controlLabel}
          </span>
        </Button>
      )}
    </div>
  );
}
