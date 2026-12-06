import { AlertCircleIcon, BrainIcon, LoaderCircleIcon } from "lucide-react";
import { activeTurn, openInteractions } from "eve/events";
import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  imessageTimestamps,
  chatTaskResultBubbles,
  messageTimestamps,
  sentMessages,
  type ChatDelivery,
} from "../../_lib/message-events";
import { messagesForTraceView, type TraceView } from "../../_lib/trace-view";
import { getLatestTurnFailure } from "../../_lib/turn-failure";
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from "@web/components/ai-elements/conversation";
import { Message, MessageContent } from "@web/components/ai-elements/message";
import { Shimmer } from "@web/components/ai-elements/shimmer";
import { Alert, AlertDescription, AlertTitle } from "@web/components/ui/alert";
import { Button } from "@web/components/ui/button";
import { TypingIndicator } from "../../../_components/typing-indicator";
import { AgentMessage } from "./message";
import { PendingMarketQuotes } from "./pending-market-quotes";
import type { ChatAgent } from "../chat-agent";
import type { RouterOutputs } from "@web/trpc/types";

type ChatTask = Omit<
  RouterOutputs["chats"]["tasks"][number],
  "workerUsage" | "workerUsagePending" | "taskKey" | "comparisonImageId"
> & { comparisonImageId?: string };
export interface ReplyAnchor {
  readonly taskId?: string;
  readonly findingId?: string;
  readonly messageId: string;
  readonly text: string;
}

type Finding = RouterOutputs["chats"]["findings"][number];

export function ChatConversation({
  agent,
  history,
  findings,
  initial,
  onCancelTask,
  onReply,
  onRetryTasks,
  onRetryFindings,
  onVisibleFinding,
  sessionId,
  tasks,
  traceView,
}: {
  readonly agent: Pick<
    ChatAgent,
    | "error"
    | "events"
    | "messages"
    | "receivedAt"
    | "respond"
    | "status"
    | "submittedAt"
    | "view"
  >;
  readonly history?: {
    readonly hasOlder: boolean;
    readonly isLoadingOlder: boolean;
    readonly loadOlder: () => Promise<void>;
  };
  readonly initial?: false;
  readonly findings?: readonly Finding[];
  readonly onCancelTask?: (taskId: string) => Promise<void>;
  readonly onReply?: (anchor: ReplyAnchor) => void;
  readonly onRetryTasks?: () => void;
  readonly onRetryFindings?: () => void;
  readonly onVisibleFinding?: (id: string | undefined) => void;
  readonly sessionId?: string;
  readonly tasks?: readonly ChatTask[];
  readonly traceView: TraceView;
}) {
  const [openedAt] = useState(Date.now);
  const isBusy = agent.status === "submitted" || agent.status === "streaming";
  const isRestoring =
    agent.status === "resuming" && agent.messages.length === 0;
  const lastMessage = agent.messages.at(-1);
  const pendingAssistantMessageId =
    lastMessage?.role === "assistant" && lastMessage.parts.length === 0
      ? lastMessage.id
      : undefined;
  const showPendingThinking =
    traceView === "trace" &&
    isBusy &&
    (agent.status === "submitted" ||
      lastMessage?.role !== "assistant" ||
      pendingAssistantMessageId !== undefined);
  const turnFailure =
    isBusy || isRestoring ? undefined : getLatestTurnFailure(agent.events);
  const errorMessage =
    (agent.error ? toErrorMessage(agent.error) : undefined) ?? turnFailure;
  const messages = useMemo(
    () =>
      messagesForTraceView(agent.messages, agent.events, agent.view, traceView),
    [agent.messages, agent.events, agent.view, traceView]
  );
  const timestamps = useMemo(
    () =>
      traceView === "imessage"
        ? imessageTimestamps(agent.events)
        : messageTimestamps(agent.events),
    [agent.events, traceView]
  );
  const deliveredMessages = useMemo(
    () => sentMessages(agent.view),
    [agent.view]
  );
  const replyAnchors = new Map<string, ReplyAnchor>();
  const messageAnchors = new Map<string, ReplyAnchor>();
  const requestTimes = new Map<string, string>();
  const messageTime = (id: string) =>
    agent.submittedAt?.get(id) ?? timestamps.get(id);
  const deliveryTime = ({ timestamp }: ChatDelivery) =>
    timestamp ? (agent.receivedAt?.get(timestamp) ?? timestamp) : undefined;
  const boundaries = (traceView === "imessage" ? (findings ?? []) : []).map(
    (item) => item.createdAt
  );
  for (const message of messages) {
    const turnId = message.metadata?.turnId;
    const anchor = messageAnchor(message);
    if (anchor) {
      if (turnId) replyAnchors.set(turnId, anchor);
      messageAnchors.set(anchor.messageId, anchor);
    }
    const timestamp = messageTime(message.id);
    if (anchor && timestamp) requestTimes.set(anchor.messageId, timestamp);
    if (message.role === "user" && timestamp) boundaries.push(timestamp);
  }
  boundaries.sort();
  const originCounts = new Map<string, number>();
  for (const task of tasks ?? []) {
    originCounts.set(
      task.originMessageId,
      (originCounts.get(task.originMessageId) ?? 0) + 1
    );
  }
  const published = traceView === "imessage" ? (findings ?? []) : [];
  const timeline = [
    ...messages.flatMap((message, index) => {
      const deliveries =
        traceView === "imessage"
          ? deliveredMessages.get(message.id)
          : undefined;
      return deliveryGroups(deliveries, boundaries, deliveryTime).map(
        (group, groupIndex, groups) => ({
          message,
          index,
          group,
          lastGroup: groupIndex === groups.length - 1,
          timestamp:
            (group?.[0] ? deliveryTime(group[0]) : undefined) ??
            messageTime(message.id),
        })
      );
    }),
    ...(traceView === "imessage"
      ? (tasks ?? []).flatMap((task) => {
          const grouped = (originCounts.get(task.originMessageId) ?? 0) > 1;
          return task.finishedAt || grouped
            ? [{ task, grouped, timestamp: task.finishedAt ?? task.createdAt }]
            : [];
        })
      : []),
    ...published.map((finding) => ({ finding, timestamp: finding.createdAt })),
  ].toSorted((a, b) =>
    (a.timestamp ?? "\uffff").localeCompare(b.timestamp ?? "\uffff")
  );
  const lastVisible = published.length
    ? timeline.findLast(
        (entry) =>
          "finding" in entry ||
          "task" in entry ||
          Boolean(entry.group?.length) ||
          entry.message.role === "user" ||
          entry.message.parts.some(
            (part) =>
              part.type === "interaction" ||
              (part.type === "tool" && part.interaction !== undefined)
          )
      )
    : undefined;
  const latestFindingId =
    lastVisible && "finding" in lastVisible
      ? lastVisible.finding.id
      : undefined;
  useEffect(() => {
    if (!onVisibleFinding) return undefined;
    onVisibleFinding(undefined);
    if (!latestFindingId || !("IntersectionObserver" in window))
      return undefined;
    // The timestamp follows the message and its source. Unlike a tall bubble
    // on mobile, this small marker can be fully visible in the viewport.
    const end = document
      .getElementById(`message-finding:${latestFindingId}`)
      ?.querySelector("time");
    if (!end) return undefined;
    let intersects = false;
    const update = () => {
      onVisibleFinding(
        intersects && document.visibilityState === "visible"
          ? latestFindingId
          : undefined
      );
    };
    const observer = new IntersectionObserver(
      ([entry]) => {
        intersects = Boolean(
          entry?.isIntersecting && entry.intersectionRatio === 1
        );
        update();
      },
      { threshold: 1 }
    );
    observer.observe(end);
    document.addEventListener("visibilitychange", update);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", update);
      onVisibleFinding(undefined);
    };
  }, [latestFindingId, onVisibleFinding]);
  const activeTurnId = activeTurn(agent.view)?.turnId;
  const showPendingQuotes =
    traceView === "imessage" &&
    isBusy &&
    !errorMessage &&
    activeTurnId !== undefined &&
    !deliveredMessages
      .get(`${activeTurnId}:assistant`)
      ?.some(({ purpose }) => purpose === "immediate" || purpose === "final");
  const showTyping =
    traceView === "imessage" &&
    (agent.status === "submitted" ||
      (isBusy &&
        activeTurnId !== undefined &&
        !deliveredMessages.has(`${activeTurnId}:assistant`) &&
        openInteractions(agent.view).length === 0));

  return (
    <Conversation
      className="min-h-0 flex-1"
      initial={initial}
      resize={sessionId === undefined ? "smooth" : "instant"}
      scrollRestorationKey={
        agent.messages.length === 0 || sessionId === undefined
          ? undefined
          : `eve:web-chat-scroll:${sessionId}`
      }
    >
      <ConversationContent className="mx-auto w-full max-w-3xl gap-6 px-4 pt-6 pb-36 sm:px-6">
        {history?.hasOlder ? (
          <Button
            className="self-center"
            disabled={history.isLoadingOlder}
            onClick={() => void history.loadOlder()}
            size="sm"
            type="button"
            variant="ghost"
          >
            {history.isLoadingOlder ? (
              <LoaderCircleIcon className="animate-spin" />
            ) : null}
            {history.isLoadingOlder ? "Loading…" : "Load older messages"}
          </Button>
        ) : null}
        {isRestoring && messages.length === 0 ? (
          <Shimmer className="type-supporting-body self-center" duration={1}>
            Loading recent messages
          </Shimmer>
        ) : null}
        {timeline.map((entry) => {
          if ("finding" in entry) {
            const { finding } = entry;
            const id = `finding:${finding.id}`;
            return (
              <AgentMessage
                canRespond={false}
                chart={
                  "chartId" in finding ? { id: finding.chartId } : undefined
                }
                findingSource={{
                  url: finding.sourceUrl,
                  label: finding.sourceLabel,
                }}
                isStreaming={false}
                key={id}
                message={{ id, parts: [], role: "assistant" }}
                onAnswers={async () => undefined}
                onReply={
                  onReply
                    ? () => {
                        onReply({
                          findingId: finding.id,
                          messageId: id,
                          text: finding.text.slice(0, 120),
                        });
                      }
                    : undefined
                }
                purpose="final"
                replyTo={{
                  text: finding.originText,
                  messageId: requestTimes.has(finding.originMessageId)
                    ? finding.originMessageId
                    : undefined,
                }}
                sentMessageParts={[
                  { type: "text", state: "done", text: finding.text },
                ]}
                timestamp={finding.createdAt}
                userVisibleOnly
              />
            );
          }
          if ("task" in entry) {
            const { task, grouped, timestamp } = entry;
            return (
              <TaskReply
                openedAt={openedAt}
                grouped={grouped}
                key={task.id}
                onCancelTask={onCancelTask}
                onReply={onReply}
                showQuote={
                  !requestTimes.has(task.originMessageId) ||
                  needsReplyQuote(
                    task.originMessageId,
                    timestamp,
                    requestTimes,
                    tasks
                  )
                }
                task={task}
              />
            );
          }
          const { message, index } = entry;
          if (showPendingThinking && message.id === pendingAssistantMessageId) {
            return null;
          }

          const deliveries = entry.group;
          if (deliveries) {
            const originMessageId = deliveries[0]?.originMessageId;
            const anchor = originMessageId
              ? messageAnchors.get(originMessageId)
              : replyAnchors.get(message.metadata?.turnId ?? "");
            const answer = deliveredMessages
              .get(message.id)
              ?.find(
                (delivery) =>
                  delivery.originMessageId === originMessageId &&
                  (delivery.purpose === "immediate" ||
                    delivery.purpose === "final")
              );
            const answeredAt = answer && deliveryTime(answer);
            const replyTo =
              anchor &&
              answeredAt &&
              needsReplyQuote(anchor.messageId, answeredAt, requestTimes, tasks)
                ? anchor
                : undefined;
            const firstFinal = deliveries.findIndex(
              (item) => item.purpose === "final"
            );
            return (
              <Fragment key={deliveries[0]?.id ?? message.id}>
                <div className="flex flex-col gap-2">
                  <BubbleSequence
                    openedAt={openedAt}
                    receivedAt={deliveries[firstFinal]?.timestamp}
                    immediate={firstFinal + 1}
                  >
                    {deliveries.map((delivery) => (
                      <AgentMessage
                        canRespond={!isBusy && agent.status !== "resuming"}
                        chart={delivery.chart}
                        comparisonImageUrl={
                          delivery.comparisonImageId
                            ? "/comparison-images/" + delivery.comparisonImageId
                            : delivery.comparisonCallId && sessionId
                              ? "/comparison-images/issued?" +
                                new URLSearchParams({
                                  session: sessionId,
                                  call: delivery.comparisonCallId,
                                }).toString()
                              : undefined
                        }
                        liveViewUrl={delivery.liveViewUrl}
                        isStreaming={false}
                        key={delivery.id}
                        message={{ ...message, id: delivery.id }}
                        onAnswers={(answers) => agent.respond(answers)}
                        purpose={delivery.purpose}
                        replyTo={
                          delivery.id === answer?.id ? replyTo : undefined
                        }
                        sentMessageParts={delivery.parts}
                        timestamp={
                          delivery.hideTimestamp
                            ? undefined
                            : deliveryTime(delivery)
                        }
                        userVisibleOnly
                      />
                    ))}
                  </BubbleSequence>
                </div>
                {entry.lastGroup ? (
                  <AgentMessage
                    canRespond={!isBusy && agent.status !== "resuming"}
                    isStreaming={false}
                    message={message}
                    onAnswers={(answers) => agent.respond(answers)}
                    userVisibleOnly
                  />
                ) : null}
              </Fragment>
            );
          }

          const anchor = messageAnchor(message);
          return (
            <AgentMessage
              canRespond={!isBusy && agent.status !== "resuming"}
              isStreaming={
                agent.status === "streaming" && index === messages.length - 1
              }
              key={message.id}
              message={message}
              onAnswers={(answers) => agent.respond(answers)}
              onReply={
                traceView === "imessage" && onReply && anchor
                  ? () => {
                      onReply(anchor);
                    }
                  : undefined
              }
              timestamp={messageTime(message.id)}
              userVisibleOnly={traceView === "imessage"}
            />
          );
        })}
        {showPendingThinking ? <PendingThinking /> : null}
        {showPendingQuotes ? (
          <PendingMarketQuotes turnId={activeTurnId} view={agent.view} />
        ) : null}
        {showTyping ? <TypingIndicator /> : null}
        {errorMessage ? <ErrorMessage message={errorMessage} /> : null}
        {onRetryFindings && traceView === "imessage" ? (
          <Button
            className="self-start"
            onClick={onRetryFindings}
            size="sm"
            type="button"
            variant="ghost"
          >
            공시 업데이트 다시 불러오기
          </Button>
        ) : null}
        {onRetryTasks ? (
          <div className="flex items-center gap-2" role="alert">
            <span className="type-supporting-body">
              조사 상태를 불러오지 못했어요.
            </span>
            <Button
              onClick={onRetryTasks}
              size="sm"
              type="button"
              variant="ghost"
            >
              다시 확인
            </Button>
          </div>
        ) : null}
      </ConversationContent>
      <ConversationScrollButton />
    </Conversation>
  );
}

// Pace only newly delivered bubbles. Restored messages and older pages render in full.
function BubbleSequence({
  children,
  immediate,
  openedAt,
  receivedAt,
}: {
  readonly children: ReactNode[];
  readonly immediate: number;
  readonly openedAt: number;
  readonly receivedAt?: string | null;
}) {
  const [revealed, setRevealed] = useState(0);
  const live = receivedAt && Date.parse(receivedAt) >= openedAt;
  const visible = live ? Math.max(immediate, revealed) : children.length;
  const pending = visible < children.length;
  useEffect(() => {
    if (!pending) return undefined;
    const timer = window.setTimeout(() => {
      setRevealed(visible + 1);
    }, 1_000);
    return () => {
      window.clearTimeout(timer);
    };
  }, [pending, visible]);
  return children.slice(0, visible);
}

function deliveryGroups(
  deliveries: ChatDelivery[] | undefined,
  boundaries: readonly string[],
  deliveryTime: (delivery: ChatDelivery) => string | undefined
) {
  if (!deliveries || deliveries.length < 2) return [deliveries];
  const groups: ChatDelivery[][] = [];
  let nextBoundary = 0;
  let group: ChatDelivery[] | undefined;
  for (const delivery of deliveries) {
    if (group?.[0]?.originMessageId !== delivery.originMessageId)
      group = undefined;
    const timestamp = deliveryTime(delivery);
    // A user message or finding can appear while a reply is still in progress.
    while (
      nextBoundary < boundaries.length &&
      (boundaries[nextBoundary] ?? "\uffff") < (timestamp ?? "")
    ) {
      nextBoundary++;
      group = undefined;
    }
    if (!group) {
      group = [];
      groups.push(group);
    }
    group.push(delivery);
  }
  return groups;
}

function messageAnchor(message: ChatAgent["messages"][number]) {
  if (
    message.role !== "user" ||
    message.metadata?.optimistic ||
    message.metadata?.imported
  )
    return undefined;
  const text = message.parts
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join(" ")
    .trim();
  return { messageId: message.id, text: text.slice(0, 120) || "첨부 파일" };
}

function needsReplyQuote(
  messageId: string,
  repliedAt: string,
  requestTimes: ReadonlyMap<string, string>,
  tasks: readonly ChatTask[] = []
) {
  const requestedAt = requestTimes.get(messageId);
  if (!requestedAt) return false;
  return (
    [...requestTimes].some(
      ([id, at]) => id !== messageId && at > requestedAt && at <= repliedAt
    ) ||
    tasks.some(
      (task) =>
        task.originMessageId !== messageId &&
        task.createdAt <= repliedAt &&
        (task.finishedAt === null || task.finishedAt > requestedAt)
    )
  );
}

function TaskReply({
  task,
  openedAt,
  grouped,
  showQuote,
  onReply,
  onCancelTask,
}: {
  readonly task: ChatTask;
  readonly openedAt: number;
  readonly grouped: boolean;
  readonly showQuote: boolean;
  readonly onReply?: (anchor: ReplyAnchor) => void;
  readonly onCancelTask?: (taskId: string) => Promise<void>;
}) {
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState(false);
  async function stop() {
    if (!onCancelTask || stopping) return;
    setStopping(true);
    setStopError(false);
    try {
      await onCancelTask(task.id);
    } catch {
      setStopError(true);
    } finally {
      setStopping(false);
    }
  }

  const running = task.status === "running";
  const text =
    task.result ??
    (task.status === "cancelled"
      ? "작업을 중지했어요."
      : "작업을 완료하지 못했어요.");
  const bubbles = running ? [] : chatTaskResultBubbles(text);
  if (task.followUp) bubbles.push(task.followUp);
  return (
    <div
      className="flex flex-col gap-2"
      data-task-id={task.id}
      data-task-status={task.status}
    >
      {grouped ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
          <span className="type-supporting-body font-medium text-foreground">
            {task.title}
          </span>
          {running ? <span className="type-caption">조사 중</span> : null}
          {onReply ? (
            <Button
              aria-label={`${task.title}에 답장`}
              onClick={() => {
                onReply({
                  messageId: task.originMessageId,
                  text: task.title,
                  taskId: task.id,
                });
              }}
              size="sm"
              type="button"
              variant="ghost"
            >
              답장
            </Button>
          ) : null}
          {onCancelTask && (running || stopError) ? (
            <Button
              aria-label={`${task.title} 중지`}
              disabled={stopping}
              onClick={() => void stop()}
              size="sm"
              type="button"
              variant="ghost"
            >
              {stopping ? "중지 중" : "중지"}
            </Button>
          ) : null}
          {stopError ? (
            <span role="alert" className="type-caption text-destructive">
              중지 요청을 확인하지 못했어요. 다시 시도해 주세요.
            </span>
          ) : null}
        </div>
      ) : null}
      <BubbleSequence
        openedAt={openedAt}
        receivedAt={task.finishedAt}
        immediate={1}
      >
        {bubbles.map((bubble, index) => {
          const id = `task-${task.id}-${String(index)}`;
          return (
            <AgentMessage
              canRespond={false}
              comparisonImageUrl={
                index === bubbles.length - 1 &&
                task.status === "completed" &&
                task.comparisonImageId
                  ? "/comparison-images/" + task.comparisonImageId
                  : undefined
              }
              chart={
                index === 0 && task.status === "completed" && task.chartId
                  ? { id: task.chartId }
                  : undefined
              }
              isStreaming={false}
              key={id}
              message={{ role: "assistant", id, parts: [] }}
              onAnswers={async () => undefined}
              purpose="final"
              replyTo={
                showQuote && index === 0
                  ? { messageId: task.originMessageId, text: task.originText }
                  : undefined
              }
              sentMessageParts={[{ type: "text", text: bubble, state: "done" }]}
              timestamp={
                index === bubbles.length - 1
                  ? (task.finishedAt ?? undefined)
                  : undefined
              }
              userVisibleOnly
            />
          );
        })}
      </BubbleSequence>
    </div>
  );
}

function toErrorMessage(cause: unknown): string {
  if (!(cause instanceof Error)) return "Unable to complete the request.";
  if (/<!doctype html|<html[\s>]/i.test(cause.message)) {
    return "The agent runtime is unavailable. Try again in a moment.";
  }
  return cause.message;
}

function ErrorMessage({ message }: { readonly message: string }) {
  const sendFailed = message === "Failed to send the session message.";
  return (
    <Message className="max-w-full" from="assistant">
      <MessageContent>
        <Alert variant="destructive">
          <AlertCircleIcon />
          <AlertTitle>
            {sendFailed ? "메시지 전송 실패" : "Request failed"}
          </AlertTitle>
          <AlertDescription>
            {sendFailed
              ? "대화에 메시지가 표시되지 않았다면 다시 보내주세요."
              : message}
          </AlertDescription>
        </Alert>
      </MessageContent>
    </Message>
  );
}

function PendingThinking() {
  return (
    <Message aria-live="polite" from="assistant">
      <MessageContent>
        <div className="type-supporting-body mb-4 flex w-full items-center gap-2 text-muted-foreground">
          <BrainIcon className="size-4" />
          <Shimmer duration={1}>Thinking</Shimmer>
        </div>
      </MessageContent>
    </Message>
  );
}
