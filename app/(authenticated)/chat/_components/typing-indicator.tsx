import { Message, MessageContent } from "@web/components/ai-elements/message";

export function TypingIndicator() {
  return (
    <Message from="assistant">
      <MessageContent className="rounded-2xl bg-muted px-4 py-3">
        <output className="sr-only">답변을 준비하고 있어요.</output>
        <span aria-hidden="true" className="flex items-center gap-1">
          <span className="size-1.5 rounded-full bg-muted-foreground motion-safe:animate-pulse" />
          <span className="size-1.5 rounded-full bg-muted-foreground motion-safe:animate-pulse motion-safe:[animation-delay:150ms]" />
          <span className="size-1.5 rounded-full bg-muted-foreground motion-safe:animate-pulse motion-safe:[animation-delay:300ms]" />
        </span>
      </MessageContent>
    </Message>
  );
}
