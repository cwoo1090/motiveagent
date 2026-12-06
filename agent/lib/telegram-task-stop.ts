import { z } from "zod";
import {
  runningTelegramTasks,
  cancelTelegramResearchTask,
} from "@db/services/telegram-task-control";
import { stopChatTaskWorker } from "@shared/environment/internal-agent-request";
import type { AccessScope } from "@shared/identity/access-scope";

export async function stopTelegramResearch(
  scope: AccessScope,
  topicId: number,
  conversationStart: number | undefined,
  beforeMessageId: number,
  requestedTaskId?: string
) {
  if (requestedTaskId && !z.uuid().safeParse(requestedTaskId).success)
    return "중지할 작업 ID를 확인해 주세요.";
  const tasks = await runningTelegramTasks(
    scope,
    topicId,
    conversationStart,
    beforeMessageId,
    requestedTaskId
  );
  const [task] = tasks;
  if (!task)
    return requestedTaskId
      ? "이 대화에서 실행 중인 해당 작업을 찾을 수 없어요."
      : null;
  if (tasks.length > 1) {
    return [
      "중지할 조사를 선택해 주세요.",
      ...tasks.map((item) => item.title + "\n/stop " + item.id),
    ].join("\n\n");
  }
  if (!(await cancelTelegramResearchTask(scope, task.id, task.sessionId)))
    return "이 조사는 이미 종료됐어요.";
  await stopChatTaskWorker(task.id);
  return "조사를 중지했어요. " + task.title;
}
