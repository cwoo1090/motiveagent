import type { CallObservation, TurnOutcome, UserPart } from "eve/events";
import type { SessionNoteSource } from "./schema";

type ArchivedToolCall = Pick<
  CallObservation,
  | "callId"
  | "name"
  | "startedAt"
  | "endedAt"
  | "input"
  | "output"
  | "outcome"
  | "error"
> & {
  // Eve can explicitly withhold a value. Preserve that distinction from JSON null.
  withheldInput?: true;
  withheldOutput?: true;
};

export interface ArchivedConversationTurn {
  outcome: TurnOutcome;
  users: Extract<SessionNoteSource, { kind: "user_message" }>[];
  attachments: {
    sourceId: string;
    files: Pick<
      Extract<UserPart, { kind: "file" }>,
      "filename" | "mediaType" | "size"
    >[];
  }[];
  progress: { id: string; at?: string; text: string }[];
  answers: string[];
  toolCalls: ArchivedToolCall[];
  reviewable: boolean;
}

export interface MemoryTranscriptTurn {
  turnId: string;
  turnSequence: number;
  users: ArchivedConversationTurn["users"];
  // Assistant words and tool records are context. Only users can supply citations.
  answer: string;
  toolCalls?: ArchivedToolCall[];
}
