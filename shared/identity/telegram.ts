import { readTelegramPilotEnv } from "@shared/environment";

export function isConfiguredTelegramUser(id: string) {
  const settings = readTelegramPilotEnv();
  return (
    id === settings.TELEGRAM_PILOT_CHAT_ID ||
    settings.TELEGRAM_ALLOWED_USER_IDS?.includes(id) === true
  );
}
