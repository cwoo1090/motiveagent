import type { SessionView } from "eve/events";
import { pendingMarketQuotes } from "@shared/chat/deliveries";

const quoteTime = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  timeZoneName: "short",
});

export function PendingMarketQuotes({
  view,
  turnId,
}: {
  readonly view: SessionView;
  readonly turnId: string;
}) {
  const quotes = pendingMarketQuotes(view, turnId);
  if (quotes.length === 0) return null;
  return (
    <output className="type-supporting-body flex flex-col gap-1">
      {quotes.map((quote) => (
        <span
          key={quote.symbol}
          className="flex flex-wrap items-baseline gap-x-2"
        >
          <strong>
            {quote.symbol} · {quote.price}{" "}
            {quote.unit === "POINTS" ? "pt" : quote.unit}
          </strong>
          <time
            className="type-caption text-muted-foreground"
            dateTime={quote.asOf}
          >
            {quoteTime.format(new Date(quote.asOf))}
          </time>
        </span>
      ))}
    </output>
  );
}
