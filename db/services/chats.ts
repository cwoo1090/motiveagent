import { and, desc, eq, lte, sql } from "drizzle-orm";
import { z } from "zod";
import type { AccessScope } from "@shared/identity/access-scope";
import {
  chatListSchema,
  type ChatSummary,
  type ChatUsage,
  type SaveChat,
} from "@shared/chat/schema";
import { agentSessions, chats, db } from "@db";
import { combineChatTaskUsage } from "@shared/chat/task-usage";
import { chatTaskChannel, listChatTaskUsages } from "./chat-tasks";
import { ensureScope } from "./scope";
import { isSessionOwned, waitForSessionOwnership } from "./sessions";

const chatRowSchema = z.object({
  channel: z.string().min(1).nullable(),
  costUsd: z.number().nonnegative().nullable(),
  createdAt: z.coerce.date(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  sessionId: z.string().min(1),
  title: z.string().min(1),
  updatedAt: z.coerce.date(),
});

function toChatSummary(row: z.infer<typeof chatRowSchema>): ChatSummary {
  const { costUsd, createdAt, inputTokens, outputTokens, updatedAt, ...chat } =
    row;
  return {
    ...chat,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
    usage: { costUsd, inputTokens, outputTokens },
  };
}

const visibleChat = sql`${chats.channel} is distinct from ${chatTaskChannel}`;

export async function listChats(scope: AccessScope) {
  const [rows, taskUsages] = await Promise.all([
    db
      .select()
      .from(chats)
      .where(and(eq(chats.workspaceId, scope.workspaceId), visibleChat))
      .orderBy(desc(chats.updatedAt)),
    listChatTaskUsages(scope),
  ]);
  const workers = new Map<string, (ChatUsage | null)[]>();
  for (const task of taskUsages) {
    const values = workers.get(task.chatSessionId);
    if (values) values.push(task.usage);
    else workers.set(task.chatSessionId, [task.usage]);
  }
  return chatListSchema.parse(
    chatRowSchema
      .array()
      .parse(rows)
      .map((row) => {
        const chat = toChatSummary(row);
        chat.usage = combineChatTaskUsage(
          chat.usage,
          workers.get(chat.sessionId) ?? []
        );
        return chat;
      })
  );
}

export async function readChat(scope: AccessScope, sessionId: string) {
  const rows = await db
    .select()
    .from(chats)
    .where(
      and(
        eq(chats.workspaceId, scope.workspaceId),
        eq(chats.sessionId, sessionId),
        visibleChat
      )
    )
    .limit(1);
  const row = chatRowSchema.optional().parse(rows[0]);
  return row ? toChatSummary(row) : undefined;
}

// Session ownership is committed before the first delivery on the normal path.
// Insert from that verified row so both the first and later messages take one
// round trip. A late or missing claim is repaired by the delivery hook.
export async function recordOwnedChatActivity(
  scope: AccessScope,
  sessionId: string,
  channel: string
) {
  const result = await db.execute(sql`
    insert into ${chats} (session_id, workspace_id, channel, title)
    select ${agentSessions.sessionId}, ${agentSessions.workspaceId}, ${channel}::text, 'New chat'
    from ${agentSessions}
    where ${agentSessions.sessionId} = ${sessionId}
      and ${agentSessions.workspaceId} = ${scope.workspaceId}
      and ${agentSessions.createdByUserId} = ${scope.userId}
    on conflict (session_id) do update
      set channel = excluded.channel, updated_at = now()
      where ${chats.workspaceId} = excluded.workspace_id
        and (excluded.channel = ${chatTaskChannel} or ${visibleChat})
    returning session_id
  `);
  return result.rows.length > 0;
}

export async function saveChat(
  scope: AccessScope,
  chat: SaveChat & { readonly channel?: string }
) {
  // A session outside this workspace is indistinguishable from an unknown one.
  if (!(await waitForSessionOwnership(scope, chat.sessionId))) return;
  await ensureScope(scope);
  await upsertChat(scope, chat);
}

// The terminal observer already holds an authenticated session. No ownership polling
// or provider request is needed to save its cumulative, retryable usage snapshot.
export async function recordSessionUsage(
  scope: AccessScope,
  sessionId: string,
  channel: string,
  usage: ChatUsage
) {
  if (!(await isSessionOwned(scope, sessionId))) return;
  await upsertChat(scope, { sessionId, channel, usage });
}

async function upsertChat(
  scope: AccessScope,
  chat: SaveChat & { readonly channel?: string }
) {
  const now = new Date();
  const updates: Partial<typeof chats.$inferInsert> = { updatedAt: now };
  if (chat.channel !== undefined) updates.channel = chat.channel;
  if (chat.title !== undefined) updates.title = chat.title;
  if (chat.usage !== undefined) {
    updates.costUsd = chat.usage.costUsd;
    updates.inputTokens = chat.usage.inputTokens;
    updates.outputTokens = chat.usage.outputTokens;
  }
  // Session hooks and the browser can save complementary fields at once.
  await db
    .insert(chats)
    .values({
      channel: chat.channel ?? null,
      costUsd: chat.usage?.costUsd ?? null,
      createdAt: now,
      inputTokens: chat.usage?.inputTokens ?? 0,
      outputTokens: chat.usage?.outputTokens ?? 0,
      sessionId: chat.sessionId,
      title: chat.title ?? "New chat",
      updatedAt: now,
      workspaceId: scope.workspaceId,
    })
    .onConflictDoUpdate({
      target: chats.sessionId,
      set: updates,
      setWhere: and(
        eq(chats.workspaceId, scope.workspaceId),
        chat.channel === chatTaskChannel ? undefined : visibleChat,
        chat.usage &&
          and(
            lte(chats.inputTokens, chat.usage.inputTokens),
            lte(chats.outputTokens, chat.usage.outputTokens)
          )
      ),
    });
}
