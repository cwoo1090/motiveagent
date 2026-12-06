"use client";

import { useEffect, useRef, useState } from "react";
import { calls } from "eve/events";
import { api } from "@web/trpc/client";
import type { ChatUsage } from "@shared/chat/schema";
import type { TraceView } from "../_lib/trace-view";
import { SubagentPanel } from "./activity";
import { ChatConversation, type ReplyAnchor } from "./conversation";
import { ChatInput } from "./input";
import { useSessionAgent } from "./use-session-agent";

export function ChatSession({
  initialUsage,
  pollForFindings = false,
  sessionId,
}: {
  readonly initialUsage?: ChatUsage;
  readonly pollForFindings?: boolean;
  readonly sessionId: string;
}) {
  const [traceView, setTraceView] = useState<TraceView>("imessage");
  const agent = useSessionAgent(sessionId);
  const [replyTo, setReplyTo] = useState<ReplyAnchor>();
  const composer = useRef<HTMLTextAreaElement>(null);
  const [latestVisibleFindingId, setLatestVisibleFindingId] =
    useState<string>();
  const findings = api.chats.findings.useQuery(
    { sessionId },
    {
      refetchInterval: pollForFindings ? 15_000 : false,
      refetchIntervalInBackground: false,
      refetchOnMount: "always",
      refetchOnWindowFocus: "always",
      refetchOnReconnect: "always",
    }
  );
  const {
    data: tasks,
    isError: tasksFailed,
    refetch: refetchTasks,
  } = api.chats.tasks.useQuery(
    { sessionId },
    {
      refetchInterval: (query) =>
        agent.status === "submitted" ||
        agent.status === "streaming" ||
        query.state.data?.some(
          ({ status, workerUsagePending, finishedAt }) =>
            status === "running" ||
            (workerUsagePending &&
              finishedAt !== null &&
              Date.now() - Date.parse(finishedAt) < 30_000)
        )
          ? 1_250
          : false,
    }
  );
  useEffect(() => {
    if (agent.status === "ready") void refetchTasks();
  }, [agent.status, refetchTasks]);
  const retryableTaskError =
    tasksFailed &&
    ((tasks ?? []).some((task) => task.status === "running") ||
      calls(agent.view, { kind: "tool" }).some(
        (call) =>
          call.state === "completed" &&
          (call.name === "start-chat-task" || call.name === "start-chat-tasks")
      ));
  const stopTask = api.chats.cancelTask.useMutation();
  const relatedTasks = tasks?.filter(
    (task) => task.originMessageId === replyTo?.messageId
  );
  const replyTask = replyTo?.taskId
    ? relatedTasks?.find((task) => task.id === replyTo.taskId)
    : relatedTasks?.length === 1
      ? relatedTasks[0]
      : undefined;

  return (
    <div className="relative flex h-full min-h-0 overflow-hidden bg-background text-foreground">
      <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
        <ChatConversation
          agent={agent}
          initial={false}
          history={{
            hasOlder: agent.hasOlder,
            isLoadingOlder: agent.isLoadingOlder,
            loadOlder: agent.loadOlder,
          }}
          sessionId={sessionId}
          findings={findings.data}
          onRetryFindings={
            findings.isError ? () => void findings.refetch() : undefined
          }
          tasks={tasks}
          onRetryTasks={
            retryableTaskError ? () => void refetchTasks() : undefined
          }
          onCancelTask={async (taskId) => {
            await stopTask.mutateAsync({ taskId });
            await refetchTasks();
          }}
          onReply={(anchor) => {
            setReplyTo(anchor);
            if (anchor.findingId)
              composer.current?.focus({ preventScroll: true });
          }}
          onVisibleFinding={setLatestVisibleFindingId}
          traceView={traceView}
        />
        <ChatInput
          agent={agent}
          latestVisibleFindingId={latestVisibleFindingId}
          onClearReply={() => {
            setReplyTo((current) =>
              current === replyTo ? undefined : current
            );
          }}
          replyTo={
            replyTo && {
              ...replyTo,
              taskId: replyTask?.id,
              taskStatus: replyTask?.status,
            }
          }
          sessionId={sessionId}
          textareaRef={composer}
        />
      </div>
      <SubagentPanel
        childOpenings={agent.childOpenings}
        events={agent.events}
        historyComplete={!agent.hasOlder}
        initialUsage={initialUsage}
        taskUsages={tasks?.map((task) => task.workerUsage)}
        onTraceViewChange={setTraceView}
        sessionId={sessionId}
        traceView={traceView}
        view={agent.view}
      />
    </div>
  );
}
