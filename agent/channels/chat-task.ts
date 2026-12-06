import { defineChannel, POST } from "eve/channels";
import { localDev, routeAuth, vercelOidc } from "eve/channels/auth";
import { SessionNotActiveError } from "eve/client";
import { z } from "zod";

const targetSchema = z.strictObject({ taskId: z.uuid() });
export default defineChannel({
  routes: [
    POST("/internal/chat-task/cancel", async (request, { from }) => {
      const caller = await routeAuth(request, [vercelOidc(), localDev()]);
      if (caller instanceof Response) return caller;
      const target = targetSchema.safeParse(await request.json());
      if (!target.success) return new Response(null, { status: 400 });

      try {
        await from(`chat-task:${target.data.taskId}`).cancel();
      } catch (error) {
        if (!SessionNotActiveError.is(error)) throw error;
      }
      return new Response(null, { status: 204 });
    }),
  ],
  audience: () => "private",
  async receive(input, { from }) {
    const { taskId } = targetSchema.parse(input.target);
    if (input.auth?.authenticator === "personal-review-worker") {
      const lease = z.uuid().parse(input.auth.attributes.chatTaskRevision);
      if (
        input.auth.issuer !== "open-instinct" ||
        input.auth.principalType !== "user" ||
        input.auth.attributes.chatTaskId !== taskId
      )
        throw new Error(
          "Private reviews require a matching internal identity."
        );
      return from(`personal-review:${taskId}:${lease}`).send(input.message, {
        auth: input.auth,
        idempotencyKey: input.idempotencyKey,
        title: "Private follow-up research",
      });
    }
    if (
      input.auth?.authenticator !== "chat-task-worker" ||
      input.auth.attributes.chatTaskId !== taskId
    ) {
      throw new Error("Chat tasks require a matching internal identity.");
    }
    return from(`chat-task:${taskId}`).send(input.message, {
      auth: input.auth,
      idempotencyKey: input.idempotencyKey,
      turnPolicy: input.turnPolicy,
      title: "Chat task",
    });
  },
});
