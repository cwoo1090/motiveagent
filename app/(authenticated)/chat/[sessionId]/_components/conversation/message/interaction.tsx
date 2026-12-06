import {
  APPROVE_OPTION_ID,
  DENY_OPTION_ID,
  type Interaction,
  type InteractionOption,
} from "eve/events";
import {
  Question,
  QuestionActions,
  QuestionDescription,
  QuestionInput,
  QuestionOption,
  QuestionOptions,
  QuestionPrompt,
  type QuestionResponse,
  QuestionSubmit,
} from "@web/components/ai-elements/question";
import { Alert, AlertDescription, AlertTitle } from "@web/components/ui/alert";
import { Button } from "@web/components/ui/button";
import { readBrowserInputPrompt } from "@shared/browser/live-view";
import { BrowserLiveView } from "./live-view";
import type { RespondToAgentInput } from "./types";

export function QuestionRequest({
  canRespond,
  interaction,
  onAnswers,
}: {
  readonly canRespond: boolean;
  readonly interaction: Interaction;
  readonly onAnswers: RespondToAgentInput;
}) {
  const { answer, interactionId, request } = interaction;
  const options = request.options ?? [];
  const selectedOption = options.find(
    (option) => option.id === answer?.optionId
  );
  const hasOptions = options.length > 0;
  const acceptsFreeform = request.allowFreeform === true || !hasOptions;
  const browserInput = readBrowserInputPrompt(request.title, request.prompt);
  const prompt = browserInput?.prompt ?? request.prompt;
  const open =
    canRespond && interaction.status !== "settled" && answer === undefined;

  const submitResponse = ({ selectedValues, text }: QuestionResponse) =>
    onAnswers([{ interactionId, optionId: selectedValues[0], text }]);

  return (
    <Question
      defaultValue={{
        selectedValues: answer?.optionId ? [answer.optionId] : [],
        text: answer?.text ?? "",
      }}
      disabled={!open}
      onSubmit={submitResponse}
    >
      <QuestionPrompt
        className={browserInput ? "whitespace-pre-line" : undefined}
      >
        {prompt}
      </QuestionPrompt>
      {browserInput && open ? (
        <BrowserLiveView
          key={browserInput.liveViewUrl}
          controlLabel="브라우저에서 직접 입력"
          title="브라우저 직접 입력"
          url={browserInput.liveViewUrl}
        />
      ) : null}
      {hasOptions ? (
        <QuestionOptions className="flex-col items-stretch" aria-label={prompt}>
          {options.map((option) => (
            <QuestionOption
              className="justify-start text-left"
              key={option.id}
              value={option.id}
            >
              <span>
                <span className="block">{option.label}</span>
                {option.description ? (
                  <span className="block type-caption opacity-70">
                    {option.description}
                  </span>
                ) : null}
              </span>
            </QuestionOption>
          ))}
        </QuestionOptions>
      ) : null}
      {acceptsFreeform ? (
        <QuestionInput
          aria-label={browserInput ? "채팅 답장" : "Answer"}
          placeholder={
            browserInput ? "필요한 정보를 입력해 주세요" : "Type your answer…"
          }
        />
      ) : null}
      {answer ? (
        <QuestionDescription>
          Responded: {selectedOption?.label ?? answer.text ?? answer.optionId}
        </QuestionDescription>
      ) : interaction.status === "settled" ? (
        <QuestionDescription>No longer needs an answer.</QuestionDescription>
      ) : (
        <QuestionActions>
          <QuestionSubmit>{browserInput ? "보내기" : "Answer"}</QuestionSubmit>
        </QuestionActions>
      )}
    </Question>
  );
}

/** Approve and deny choices, or the options an approval or budget prompt lists. */
export function InteractionActions({
  canRespond,
  interaction,
  onAnswers,
}: {
  readonly canRespond: boolean;
  readonly interaction: Interaction;
  readonly onAnswers: RespondToAgentInput;
}) {
  const { answer, interactionId, request } = interaction;
  const options = request.options ?? defaultApprovalOptions;
  const selectedOption = options.find(
    (option) => option.id === answer?.optionId
  );

  return (
    <Alert variant="warning">
      <AlertTitle>{request.prompt}</AlertTitle>
      <AlertDescription>
        {answer ? (
          <p>
            Responded: {selectedOption?.label ?? answer.text ?? answer.optionId}
          </p>
        ) : interaction.status === "settled" ? (
          <p>No longer needs a response.</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {options.map((option) => (
              <Button
                disabled={!canRespond}
                key={option.id}
                onClick={() => {
                  void onAnswers([{ interactionId, optionId: option.id }]);
                }}
                size="sm"
                type="button"
                variant={option.style === "danger" ? "destructive" : "default"}
              >
                {option.label}
              </Button>
            ))}
          </div>
        )}
      </AlertDescription>
    </Alert>
  );
}

const defaultApprovalOptions: readonly InteractionOption[] = [
  { id: APPROVE_OPTION_ID, label: "Approve", style: "primary" },
  { id: DENY_OPTION_ID, label: "Deny", style: "danger" },
];
