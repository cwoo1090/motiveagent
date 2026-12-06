import { createHash } from "node:crypto";
import { confirmedChatTaskResult } from "./confirmed-research";
import { and, desc, eq, exists, inArray, or, sql } from "drizzle-orm";
import {
  agentSessions,
  analysisFiles,
  analysisSnapshots,
  chatTasks,
  db,
} from "@db";
import type { AccessScope } from "@shared/identity/access-scope";

type Worker = AccessScope & {
  taskId: string;
  revision: number;
  workerSessionId: string;
};
type Snapshot = typeof analysisSnapshots.$inferSelect;
type InputFile = Omit<Snapshot["files"][number], "sha256"> & {
  content: string;
};
type Calculation = Pick<Snapshot, "code" | "sources"> &
  Snapshot["output"] & { files: InputFile[] };

async function workerChat(tx: Pick<typeof db, "select">, worker: Worker) {
  // Both identities are supplied by the authenticated worker channel. Verify the
  // current registration and the parent session owner before looking up any data.
  const [row] = await tx
    .select({
      chatSessionId: chatTasks.chatSessionId,
      taskTitle: chatTasks.title,
    })
    .from(chatTasks)
    .innerJoin(
      agentSessions,
      eq(chatTasks.chatSessionId, agentSessions.sessionId)
    )
    .where(
      and(
        eq(chatTasks.id, worker.taskId),
        eq(chatTasks.revision, worker.revision),
        eq(chatTasks.status, "running"),
        eq(chatTasks.workerSessionId, worker.workerSessionId),
        eq(chatTasks.workspaceId, worker.workspaceId),
        eq(chatTasks.createdByUserId, worker.userId),
        eq(agentSessions.workspaceId, worker.workspaceId),
        eq(agentSessions.createdByUserId, worker.userId)
      )
    )
    .for("share");
  return row;
}

const receipt = {
  id: analysisSnapshots.id,
  taskId: analysisSnapshots.taskId,
  taskTitle: analysisSnapshots.taskTitle,
  revision: analysisSnapshots.revision,
  createdAt: analysisSnapshots.createdAt,
  files: analysisSnapshots.files,
  sources: analysisSnapshots.sources,
};

function summary(row: Pick<Snapshot, keyof typeof receipt>) {
  return {
    ...row,
    createdAt: row.createdAt.toISOString(),
    files: row.files.map(({ id, filename, source }) =>
      source ? { id, filename, source } : { id, filename }
    ),
  };
}

// A finished task may have been revised or may have tried several calculations.
// Only a single snapshot from the worker that delivered this revision is an
// unambiguous input for a follow-up. File bytes stay in analysis_files.
export async function readTaskAnalysisForHandoff(
  scope: AccessScope,
  chatSessionId: string,
  taskId: string
) {
  const [row, other] = await db
    .select({
      ...receipt,
      code: analysisSnapshots.code,
      output: analysisSnapshots.output,
    })
    .from(analysisSnapshots)
    .innerJoin(
      chatTasks,
      and(
        eq(chatTasks.id, analysisSnapshots.taskId),
        eq(chatTasks.chatSessionId, analysisSnapshots.chatSessionId),
        eq(chatTasks.revision, analysisSnapshots.revision),
        eq(chatTasks.workerSessionId, analysisSnapshots.workerSessionId)
      )
    )
    .innerJoin(
      agentSessions,
      eq(agentSessions.sessionId, chatTasks.chatSessionId)
    )
    .where(
      and(
        eq(chatTasks.id, taskId),
        eq(chatTasks.chatSessionId, chatSessionId),
        eq(chatTasks.status, "completed"),
        confirmedChatTaskResult(),
        eq(chatTasks.workspaceId, scope.workspaceId),
        eq(chatTasks.createdByUserId, scope.userId),
        eq(agentSessions.workspaceId, scope.workspaceId),
        eq(agentSessions.createdByUserId, scope.userId)
      )
    )
    .limit(2);
  if (!row || other) return null;
  const { code, output, ...metadata } = row;
  return { ...summary(metadata), code, result: output.result };
}

function savedSourceUrls(
  files: Pick<InputFile, "source">[],
  sources: Snapshot["sources"]
) {
  if (files.some((file) => !file.source)) return [];
  return [
    ...new Set([
      ...sources.map((source) => source.url),
      ...files.flatMap((file) => (file.source ? [file.source.url] : [])),
    ]),
  ];
}

// A replay must report the coverage captured by the successful insertion,
// even if the provider subsequently revised that range.
function savedDailyPriceSources(files: Pick<InputFile, "id" | "source">[]) {
  const entries = files.flatMap(({ id, source }) =>
    source?.dailyPrices
      ? [{ id, source: { ...source, dailyPrices: source.dailyPrices } }]
      : []
  );
  return entries.length ? { dailyPriceSources: entries } : {};
}

function savedPublicTableSources(files: Pick<InputFile, "id" | "source">[]) {
  const tables = files
    .filter((file) => file.source?.tableIndex !== undefined)
    .map(({ id, source }) => ({ id, source }));
  return tables.length ? { publicTableSources: tables } : {};
}
export async function persistWorkerAnalysis(
  worker: Worker,
  callId: string,
  calculation: Calculation
) {
  const inputs = calculation.files.map(({ content, ...file }) => ({
    content,
    file: {
      ...file,
      sha256: createHash("sha256").update(content).digest("hex"),
    },
  }));
  return db.transaction(async (tx) => {
    const parent = await workerChat(tx, worker);
    if (!parent)
      throw new Error("This research worker is not active in its chat.");
    const [row] = await tx
      .insert(analysisSnapshots)
      .values({
        ...parent,
        taskId: worker.taskId,
        revision: worker.revision,
        workerSessionId: worker.workerSessionId,
        callId,
        code: calculation.code,
        sources: calculation.sources,
        output: { result: calculation.result },
        files: inputs.map(({ file }) => file),
      })
      .onConflictDoNothing()
      .returning({ id: analysisSnapshots.id });
    if (!row) {
      const [saved] = await tx
        .select({
          id: analysisSnapshots.id,
          output: analysisSnapshots.output,
          files: analysisSnapshots.files,
          sources: analysisSnapshots.sources,
        })
        .from(analysisSnapshots)
        .where(
          and(
            eq(analysisSnapshots.chatSessionId, parent.chatSessionId),
            eq(analysisSnapshots.taskId, worker.taskId),
            eq(analysisSnapshots.revision, worker.revision),
            eq(analysisSnapshots.workerSessionId, worker.workerSessionId),
            eq(analysisSnapshots.callId, callId)
          )
        );
      if (!saved) throw new Error("The calculation could not be saved.");
      return {
        id: saved.id,
        result: saved.output.result,
        sourceUrls: savedSourceUrls(saved.files, saved.sources),
        ...savedDailyPriceSources(saved.files),
        ...savedPublicTableSources(saved.files),
      };
    }
    if (inputs.length)
      await tx
        .insert(analysisFiles)
        .values(
          inputs
            .map(({ file, content }) => ({
              chatSessionId: parent.chatSessionId,
              sha256: file.sha256,
              content,
            }))
            .toSorted((left, right) => left.sha256.localeCompare(right.sha256))
        )
        .onConflictDoNothing();
    return {
      id: row.id,
      result: calculation.result,
      sourceUrls: savedSourceUrls(calculation.files, calculation.sources),
      ...savedDailyPriceSources(calculation.files),
      ...savedPublicTableSources(calculation.files),
    };
  });
}

function visibleSnapshot(worker: Worker) {
  if (!worker.userId.startsWith("telegram:")) return undefined;
  return or(
    and(
      eq(analysisSnapshots.taskId, worker.taskId),
      eq(analysisSnapshots.revision, worker.revision),
      eq(analysisSnapshots.workerSessionId, worker.workerSessionId)
    ),
    exists(
      db
        .select({ id: chatTasks.id })
        .from(chatTasks)
        .where(
          and(
            eq(chatTasks.id, analysisSnapshots.taskId),
            eq(chatTasks.chatSessionId, analysisSnapshots.chatSessionId),
            eq(chatTasks.workspaceId, worker.workspaceId),
            eq(chatTasks.createdByUserId, worker.userId),
            eq(chatTasks.revision, analysisSnapshots.revision),
            eq(chatTasks.workerSessionId, analysisSnapshots.workerSessionId),
            eq(chatTasks.status, "completed"),
            confirmedChatTaskResult()
          )
        )
    )
  );
}

export async function readWorkerAnalysis(worker: Worker, id: string) {
  return db.transaction(async (tx) => {
    const parent = await workerChat(tx, worker);
    if (!parent) return null;
    const [row] = await tx
      .select({
        ...receipt,
        code: analysisSnapshots.code,
        output: analysisSnapshots.output,
      })
      .from(analysisSnapshots)
      .where(
        and(
          eq(analysisSnapshots.chatSessionId, parent.chatSessionId),
          eq(analysisSnapshots.id, id),
          visibleSnapshot(worker)
        )
      );
    if (!row) return null;
    const contents = row.files.length
      ? await tx
          .select({
            sha256: analysisFiles.sha256,
            content: analysisFiles.content,
          })
          .from(analysisFiles)
          .where(
            and(
              eq(analysisFiles.chatSessionId, parent.chatSessionId),
              inArray(
                analysisFiles.sha256,
                row.files.map((file) => file.sha256)
              )
            )
          )
      : [];
    const byDigest = new Map(contents.map((f) => [f.sha256, f.content]));
    const files = row.files.map(
      ({ id: datasetId, filename, source, sha256 }) => {
        const content = byDigest.get(sha256);
        if (content === undefined)
          throw new Error("The saved analysis input is unavailable.");
        return { id: datasetId, filename, content, ...(source && { source }) };
      }
    );
    const { code, output, ...metadata } = row;
    return { ...summary(metadata), files, code, result: output.result };
  });
}

export async function listWorkerAnalyses(
  worker: Worker,
  options: { taskId?: string; before?: string; limit?: number }
) {
  const empty = { items: [], nextCursor: null };
  const limit = Math.max(1, Math.min(options.limit ?? 5, 20));
  return db.transaction(async (tx) => {
    const parent = await workerChat(tx, worker);
    if (!parent) return empty;
    const scope = and(
      visibleSnapshot(worker),
      eq(analysisSnapshots.chatSessionId, parent.chatSessionId),
      options.taskId ? eq(analysisSnapshots.taskId, options.taskId) : undefined
    );
    const [cursor] = options.before
      ? await tx
          .select({
            id: analysisSnapshots.id,
            createdAt: analysisSnapshots.createdAt,
          })
          .from(analysisSnapshots)
          .where(and(scope, eq(analysisSnapshots.id, options.before)))
      : [];
    if (options.before && !cursor) return empty;
    const rows = await tx
      .select(receipt)
      .from(analysisSnapshots)
      .where(
        and(
          scope,
          cursor &&
            sql`(${analysisSnapshots.createdAt}, ${analysisSnapshots.id}) < (${cursor.createdAt.toISOString()}::timestamptz, ${cursor.id}::uuid)`
        )
      )
      .orderBy(desc(analysisSnapshots.createdAt), desc(analysisSnapshots.id))
      .limit(limit + 1);
    const items = rows.slice(0, limit).map(summary);
    return {
      items,
      nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null,
    };
  });
}
