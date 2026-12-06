import { z } from "zod";
import { tossCandleClose } from "./toss";

const volumeDecimal = z
  .string()
  .max(48)
  .regex(/^\d+(?:\.\d+)?$/u);
export const tossCandle = tossCandleClose.extend({
  openPrice: tossCandleClose.shape.closePrice,
  highPrice: tossCandleClose.shape.closePrice,
  lowPrice: tossCandleClose.shape.closePrice,
  volume: volumeDecimal,
});
export const tossCandlePage = z.object({
  result: z.object({
    candles: z.array(tossCandle),
    nextBefore: tossCandleClose.shape.timestamp.nullish(),
  }),
});
