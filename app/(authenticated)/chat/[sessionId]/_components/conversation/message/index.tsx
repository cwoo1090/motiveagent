"use client";

import type { EveMessage } from "eve/react";
import { ExternalLinkIcon, ReplyIcon } from "lucide-react";
import { useState } from "react";
import { optionalChartIdSchema } from "@shared/chat/message-delivery";
import { Message, MessageContent } from "@web/components/ai-elements/message";
import type { ChatDelivery } from "../../../_lib/message-events";
import { cn } from "@web/components/class-names";
import { Button } from "@web/components/ui/button";
import { AgentMessagePart, partKey } from "./parts";
import { ComparisonImage } from "./comparison-image";
import { BrowserLiveView } from "./live-view";
import type { RespondToAgentInput } from "./types";

export function AgentMessage({
  canRespond,
  chart,
  comparisonImageUrl,
  liveViewUrl,
  isStreaming,
  message,
  onAnswers,
  onReply,
  purpose,
  replyTo,
  sentMessageParts,
  findingSource,
  timestamp,
  userVisibleOnly = false,
}: {
  readonly canRespond: boolean;
  readonly chart?: ChatDelivery["chart"];
  readonly comparisonImageUrl?: string;
  readonly liveViewUrl?: ChatDelivery["liveViewUrl"];
  readonly isStreaming: boolean;
  readonly message: EveMessage;
  readonly onAnswers: RespondToAgentInput;
  readonly onReply?: () => void;
  readonly purpose?: ChatDelivery["purpose"];
  readonly replyTo?: { readonly messageId?: string; readonly text: string };
  readonly sentMessageParts?: readonly EveMessage["parts"][number][];
  readonly findingSource?: { readonly url: string; readonly label: string };
  readonly timestamp?: string;
  readonly userVisibleOnly?: boolean;
}) {
  const [optimisticTimestamp] = useState(() => new Date().toISOString());
  const displayedTimestamp =
    timestamp ?? (message.role === "user" ? optimisticTimestamp : undefined);
  const visibleParts = userVisibleOnly
    ? userVisibleParts(message, sentMessageParts)
    : message.parts;
  const lastTextIndex = visibleParts.reduce(
    (last, part, index) => (part.type === "text" ? index : last),
    -1
  );
  const hasAssistantText =
    message.role === "assistant" &&
    visibleParts.some((part) => part.type === "text" && part.text.length > 0);
  const showBubble =
    sentMessageParts !== undefined &&
    hasAssistantText &&
    visibleParts.every((part) => part.type === "text");

  if (visibleParts.length === 0 && !chart && !liveViewUrl) return null;
  const priceChart = chart ? <InlinePriceChart chartId={chart.id} /> : null;

  return (
    <Message
      data-message-purpose={purpose}
      data-optimistic={message.metadata?.optimistic ? "true" : undefined}
      from={message.role}
      id={`message-${message.id}`}
    >
      {replyTo?.messageId ? (
        <a
          className="max-w-full self-start truncate rounded-sm border-s-2 border-muted-foreground/40 ps-2 type-caption text-muted-foreground hover:text-foreground"
          href={`#message-${encodeURIComponent(replyTo.messageId)}`}
        >
          {replyTo.text}
        </a>
      ) : replyTo ? (
        <blockquote className="max-w-full self-start truncate border-s-2 border-muted-foreground/40 ps-2 type-caption text-muted-foreground">
          {replyTo.text}
        </blockquote>
      ) : null}
      {chart?.beforeText ? priceChart : null}
      {visibleParts.length > 0 || findingSource ? (
        <MessageContent
          className={showBubble ? "rounded-2xl bg-muted px-4 py-3" : undefined}
        >
          {visibleParts.map((part, index) => {
            if (hasAssistantText && part.type === "reasoning") return null;
            if (findingSource && part.type === "text") {
              return (
                <p className="whitespace-pre-wrap" key={partKey(part, index)}>
                  {part.text}
                </p>
              );
            }
            return (
              <AgentMessagePart
                canRespond={canRespond}
                key={partKey(part, index)}
                onAnswers={onAnswers}
                part={part}
                showCaret={
                  isStreaming &&
                  message.role === "assistant" &&
                  index === lastTextIndex
                }
                userVisibleOnly={userVisibleOnly}
              />
            );
          })}
          {findingSource?.url ? (
            <a
              className="w-fit type-caption wrap-break-word underline underline-offset-2"
              href={findingSource.url}
              rel="noreferrer"
              target="_blank"
            >
              {findingSource.label}
            </a>
          ) : null}
        </MessageContent>
      ) : null}
      {liveViewUrl ? (
        <BrowserLiveView key={liveViewUrl} url={liveViewUrl} />
      ) : null}
      {chart?.beforeText ? null : priceChart}
      {comparisonImageUrl ? (
        <ComparisonImage key={comparisonImageUrl} url={comparisonImageUrl} />
      ) : null}
      {displayedTimestamp ? (
        <time
          className={cn(
            "text-muted-foreground",
            message.role === "user" ? "ml-auto pr-1" : "mr-auto"
          )}
          dateTime={displayedTimestamp}
          title={fullTimestampFormatter.format(new Date(displayedTimestamp))}
        >
          <span className="type-caption" suppressHydrationWarning>
            {timestampFormatter.format(new Date(displayedTimestamp))}
          </span>
        </time>
      ) : null}
      {onReply ? (
        <Button
          aria-label="이 메시지에 답장"
          className={cn("self-end", findingSource && "max-sm:size-11")}
          onClick={onReply}
          size="icon-sm"
          type="button"
          variant="ghost"
        >
          <ReplyIcon />
        </Button>
      ) : null}
    </Message>
  );
}

function InlinePriceChart({ chartId }: { readonly chartId: string }) {
  const parsed = optionalChartIdSchema.safeParse(chartId);
  if (!parsed.success || !parsed.data) return null;
  const href = `/charts/${parsed.data}`;
  return (
    <div className="flex w-full flex-col items-end">
      {/* oxlint-disable-next-line react/iframe-missing-sandbox -- This first-party viewer runs the chart library and uses the chat's same-origin session to fetch its snapshot. */}
      <iframe
        className="h-[clamp(22rem,70svh,36rem)] w-full rounded-xl border bg-background"
        loading="lazy"
        src={href}
        title="가격 차트"
      />
      <Button
        className="min-h-10"
        nativeButton={false}
        render={
          <a
            aria-label="차트 크게 보기 (새 탭)"
            href={href}
            rel="noreferrer"
            target="_blank"
          />
        }
        size="sm"
        variant="ghost"
      >
        차트 크게 보기
        <ExternalLinkIcon aria-hidden="true" />
      </Button>
    </div>
  );
}

function userVisibleParts(
  message: EveMessage,
  sentMessageParts?: readonly EveMessage["parts"][number][]
) {
  if (message.role === "user") {
    return message.parts.filter(
      (part) => part.type === "text" || part.type === "file"
    );
  }

  return (
    sentMessageParts ??
    message.parts.filter(
      (part) =>
        part.type === "interaction" ||
        (part.type === "tool" && part.interaction !== undefined)
    )
  );
}

const timestampFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});

const fullTimestampFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});
