import { readTelegramPilotEnv } from "@shared/environment";
import { applicationOrigin } from "@shared/environment/origin";

export function backtestResultUrl(runId: string, telegram: boolean) {
  const miniAppOrigin = telegram
    ? readTelegramPilotEnv().TELEGRAM_MINI_APP_ORIGIN
    : undefined;
  return new URL(
    `/telegram/backtest/${runId}`,
    miniAppOrigin ?? applicationOrigin()
  );
}
