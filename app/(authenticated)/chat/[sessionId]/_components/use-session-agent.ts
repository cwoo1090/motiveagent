"use client";

import {
  Client,
  conversationOf,
  endsTurn,
  type MessageContent,
  type RespondTurnOptions,
  type SendTurnOptions,
  type SessionStreamEvent,
} from "eve/client";
import {
  type Answer,
  activeTurn,
  delivery,
  foldEvents,
  idle,
  queue,
} from "eve/events";
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  appendHistoryEvent,
  readLatestSessionHistory,
  readOlderSessionHistory,
  retainChildOpenings,
  type SessionHistoryPage,
} from "../_lib/session-history";
import type { ChatAgent, ChatAgentStatus } from "./chat-agent";

const client = new Client({ baseUrl: "" });

export function useSessionAgent(sessionId: string): ChatAgent {
  const [history, setHistory] = useState<SessionHistoryPage>();
  const [status, setStatus] = useState<ChatAgentStatus>("resuming");
  const [error, setError] = useState<Error>();
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  const historyRef = useRef(history);
  const readQueue = useRef<Promise<void>>(Promise.resolve());
  const admissionQueue = useRef<Promise<void>>(Promise.resolve());
  const streamController = useRef<AbortController>(undefined);
  const [pendingMessages, setPendingMessages] = useState<
    {
      message: ChatAgent["messages"][number];
      deliveryId?: string;
      submittedAt: string;
    }[]
  >([]);
  const [submittedAt, setSubmittedAt] = useState(
    () => new Map<string, string>()
  );

  const followActiveTurn = useCallback(
    async (signal?: AbortSignal, deliveryId?: string) => {
      const current = historyRef.current;
      if (!current || signal?.aborted) return;
      let view = conversationOf(current.events).view;
      if (deliveryId && delivery(view, deliveryId)?.status === "settled")
        return;

      const startIndex = current.endIndex;
      const session = client.sessions.attach(sessionId, {
        streamIndex: startIndex,
      });
      let boundary: SessionStreamEvent | undefined;
      for await (const event of session.stream({ signal, startIndex })) {
        view = foldEvents(view, [event]);
        await appendSessionEvent(historyRef, setHistory, event, session);
        setStatus("streaming");
        if (endsTurn(event)) boundary = event;
        if (event.meta.endOfLine === false) continue;
        if (boundary && boundary.type !== "turn.settled") break;
        if (
          (!deliveryId || delivery(view, deliveryId)?.status === "settled") &&
          !activeTurn(view) &&
          queue(view).length === 0
        )
          break;
        boundary = undefined;
      }
    },
    [sessionId]
  );

  const catchUp = useCallback(
    async (signal?: AbortSignal) => {
      const current = historyRef.current;
      if (!current) return;

      const session = client.sessions.attach(sessionId, {
        streamIndex: current.endIndex,
      });
      for await (const event of session.stream({
        follow: false,
        signal,
        startIndex: current.endIndex,
      })) {
        await appendSessionEvent(historyRef, setHistory, event, session);
      }

      const latest = historyRef.current;
      if (latest && isWorking(latest.events)) {
        await followActiveTurn(signal);
      }
    },
    [followActiveTurn, sessionId]
  );

  const readInOrder = useCallback((read: () => Promise<void>) => {
    const reading = readQueue.current.then(read);
    readQueue.current = reading.catch(() => undefined);
    return reading;
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    streamController.current = controller;

    void readInOrder(async () => {
      try {
        const latest = await readLatestSessionHistory(
          client.sessions.attach(sessionId),
          controller.signal
        );
        if (controller.signal.aborted) return;
        historyRef.current = latest;
        setHistory(latest);
        if (isWorking(latest.events)) {
          setStatus("streaming");
          await followActiveTurn(controller.signal);
        }
        setStatus("ready");
      } catch (cause) {
        if (controller.signal.aborted) return;
        setError(toError(cause));
        setStatus("error");
      }
    });

    return () => {
      controller.abort();
    };
  }, [followActiveTurn, readInOrder, sessionId]);

  const watchDelivery = useCallback(
    (deliveryId: string) => {
      const signal = streamController.current?.signal;
      return readInOrder(async () => {
        if (signal?.aborted) return;
        try {
          await followActiveTurn(signal, deliveryId);
          setStatus("ready");
        } catch (cause) {
          if (signal?.aborted) return;
          setError(toError(cause));
          setStatus("error");
        }
      });
    },
    [followActiveTurn, readInOrder]
  );

  const resume = useCallback(
    () =>
      readInOrder(async () => {
        setStatus("resuming");
        setError(undefined);
        try {
          await catchUp();
          setStatus("ready");
        } catch (cause) {
          setError(toError(cause));
          setStatus("error");
        }
      }),
    [catchUp, readInOrder]
  );

  const send = useCallback(
    <TOutput>(message: MessageContent, options?: SendTurnOptions<TOutput>) => {
      const pendingId = crypto.randomUUID();
      const sentAt = new Date().toISOString();
      const text =
        // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Eve's typed message union supports strings and structured file/text parts.
        typeof message === "string"
          ? message
          : message
              .flatMap((part) => (part.type === "text" ? [part.text] : []))
              .join("\n");
      setPendingMessages((messages) => [
        ...messages,
        {
          submittedAt: sentAt,
          message: {
            id: pendingId,
            role: "user",
            parts: [{ type: "text", state: "done", text: text || "첨부 파일" }],
            metadata: { status: "submitted", optimistic: true },
          },
        },
      ]);
      const removePending = () => {
        setPendingMessages((messages) =>
          messages.filter((pending) => pending.message.id !== pendingId)
        );
      };
      // Order only admission. Eve can read follow-ups while streaming continues.
      const request = admissionQueue.current.then(async () => {
        try {
          const current = historyRef.current;
          if (!current) throw new Error("The conversation is still loading.");
          setError(undefined);
          setStatus((previous) =>
            previous === "streaming" ? previous : "submitted"
          );
          const session = client.sessions.attach(sessionId, {
            streamIndex: current.endIndex,
          });
          const receipt = await session.send(message, options);
          setSubmittedAt((times) =>
            new Map(times).set(`${receipt.deliveryId}:user`, sentAt)
          );
          setPendingMessages((messages) =>
            messages.map((pending) =>
              pending.message.id === pendingId
                ? { ...pending, deliveryId: receipt.deliveryId }
                : pending
            )
          );
          void watchDelivery(receipt.deliveryId).finally(removePending);
          return undefined;
        } catch (cause) {
          removePending();
          setError(toError(cause));
          setStatus((previous) =>
            previous === "streaming" ? previous : "error"
          );
          throw cause;
        }
      });
      admissionQueue.current = request.catch(() => undefined);
      return request;
    },
    [sessionId, watchDelivery]
  );

  const respond = useCallback(
    async <TOutput>(
      answers: readonly Answer[],
      options?: RespondTurnOptions<TOutput>
    ) => {
      try {
        const current = historyRef.current;
        if (!current) throw new Error("The conversation is still loading.");
        setError(undefined);
        setStatus((previous) =>
          previous === "streaming" ? previous : "submitted"
        );
        const session = client.sessions.attach(sessionId, {
          streamIndex: current.endIndex,
        });
        const receipt = await session.respond(answers, options);
        await watchDelivery(receipt.deliveryId);
      } catch (cause) {
        setError(toError(cause));
        setStatus((previous) =>
          previous === "streaming" ? previous : "error"
        );
        throw cause;
      }
    },
    [sessionId, watchDelivery]
  );

  const loadOlder = async () => {
    const current = historyRef.current;
    if (!current || current.startIndex === 0 || isLoadingOlder) return;
    setIsLoadingOlder(true);
    try {
      const older = await readOlderSessionHistory(
        client.sessions.attach(sessionId),
        current.startIndex
      );
      const latest = historyRef.current;
      if (!latest) return;
      const page = {
        ...latest,
        childOpenings: [...older.childOpenings, ...latest.childOpenings],
        events: [...older.events, ...latest.events],
        startIndex: older.startIndex,
      };
      historyRef.current = page;
      setHistory(page);
    } catch (cause) {
      setError(toError(cause));
    } finally {
      setIsLoadingOlder(false);
    }
  };

  const events = history?.events ?? emptyEvents;
  const conversation = useMemo(() => conversationOf(events), [events]);
  const visiblePending = pendingMessages.filter(({ deliveryId }) => {
    const observed = deliveryId
      ? delivery(conversation.view, deliveryId)
      : undefined;
    return !observed || observed.status === "admitted";
  });

  return {
    childOpenings: history?.childOpenings ?? [],
    cancel: async () => await client.sessions.attach(sessionId).cancel(),
    error,
    events,
    hasOlder: (history?.startIndex ?? 0) > 0,
    isLoadingOlder,
    loadOlder,
    messages: visiblePending.length
      ? [
          ...conversation.messages,
          ...visiblePending.map(({ message }) => message),
        ]
      : conversation.messages,
    respond,
    resume,
    send,
    status,
    receivedAt: history?.receivedAt,
    submittedAt: visiblePending.length
      ? new Map([
          ...submittedAt,
          ...visiblePending.map(
            (pending) => [pending.message.id, pending.submittedAt] as const
          ),
        ])
      : submittedAt,
    view: conversation.view,
  };
}

const emptyEvents: readonly SessionStreamEvent[] = [];

/** True while the session has a running turn or task that will record more events. */
function isWorking(events: readonly SessionStreamEvent[]) {
  return events.length > 0 && !idle(conversationOf(events).view);
}

async function appendSessionEvent(
  historyRef: RefObject<SessionHistoryPage | undefined>,
  setHistory: Dispatch<SetStateAction<SessionHistoryPage | undefined>>,
  event: SessionStreamEvent,
  reader: Parameters<typeof readLatestSessionHistory>[0]
) {
  const receivedAt = new Date().toISOString();
  const previous = historyRef.current;
  const recovered =
    previous &&
    event.type === "child.sent" &&
    !previous.childOpenings.some(
      (opened) => opened.data.sessionId === event.data.sessionId
    )
      ? await retainChildOpenings(
          { ...previous, events: [event] },
          reader,
          previous.events
        )
      : undefined;
  const current = historyRef.current;
  if (!current) return;
  const appended = appendHistoryEvent(current, event);
  const observed =
    (event.type === "call.requested" ||
      event.type === "call.settled" ||
      event.type === "content.completed" ||
      event.type === "turn.settled") &&
    !appended.receivedAt?.has(event.meta.at)
      ? {
          ...appended,
          receivedAt: new Map(appended.receivedAt).set(
            event.meta.at,
            receivedAt
          ),
        }
      : appended;
  const next = recovered
    ? {
        ...observed,
        childOpenings: [
          ...new Map(
            [...appended.childOpenings, ...recovered.childOpenings].map(
              (opened) => [opened.data.sessionId, opened]
            )
          ).values(),
        ],
      }
    : observed;
  historyRef.current = next;
  setHistory(next);
}

function toError(cause: unknown) {
  return cause instanceof Error
    ? cause
    : new Error("The session request failed.");
}
