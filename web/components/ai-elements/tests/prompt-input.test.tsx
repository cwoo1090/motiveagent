import {
  Children,
  createElement,
  isValidElement,
  type ComponentProps,
  type ComponentType,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());

vi.mock("motion/react", () => {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- Vitest hoists mock factories above module-scope component values.
  const MotionDiv = ({
    layout,
    transition: _transition,
    ...props
  }: ComponentProps<"div"> & {
    layout?: boolean | string;
    transition?: unknown;
  }) => (
    <div
      data-motion-element="div"
      data-motion-layout={layout === undefined ? undefined : String(layout)}
      {...props}
    />
  );
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- Vitest hoists mock factories above module-scope component values.
  const MotionSpan = ({
    layout,
    transition: _transition,
    ...props
  }: ComponentProps<"span"> & {
    layout?: boolean | string;
    transition?: unknown;
  }) => (
    <span
      data-motion-element="span"
      data-motion-layout={layout === undefined ? undefined : String(layout)}
      {...props}
    />
  );

  return {
    LazyMotion: ({ children }: { children: ReactNode }) => children,
    domMax: {},
    m: {
      create:
        (component: ComponentType<ComponentProps<"div">>) =>
        ({
          layout: _layout,
          transition: _transition,
          ...props
        }: ComponentProps<"div"> & {
          layout?: boolean | string;
          transition?: unknown;
        }) =>
          createElement(component, props),
      div: MotionDiv,
      span: MotionSpan,
    },
    useReducedMotion: () => false,
  };
});
import {
  PromptInput,
  PromptInputFooter,
  PromptInputSubmit,
  PromptInputTextarea,
} from "@web/components/ai-elements/prompt-input";

describe("prompt input", () => {
  it("anchors the compact submit button without dropping footer children", () => {
    const markup = renderToStaticMarkup(
      <PromptInput compact onSubmit={() => undefined}>
        <PromptInputFooter>
          <span>Composer tools</span>
          <PromptInputSubmit />
        </PromptInputFooter>
      </PromptInput>
    );

    expect(markup).toContain("Composer tools");
    expect(markup).toContain('aria-label="Submit"');
    expect(markup).toContain("absolute");
    expect(markup).toContain("right-1.5");
    expect(markup).toContain("bottom-1.5");
  });

  it("leaves non-compact submit buttons in normal flow", () => {
    const markup = renderToStaticMarkup(<PromptInputSubmit />);

    expect(markup).toContain('aria-label="Submit"');
    expect(markup).not.toContain("absolute");
  });

  it("adds scale correction around compact textareas only", () => {
    const compactMarkup = renderToStaticMarkup(
      <PromptInput compact onSubmit={() => undefined}>
        <PromptInputTextarea placeholder="Compact placeholder" />
      </PromptInput>
    );
    const regularMarkup = renderToStaticMarkup(
      <PromptInput onSubmit={() => undefined}>
        <PromptInputTextarea placeholder="Regular placeholder" />
      </PromptInput>
    );

    expect(compactMarkup).toContain(
      'data-motion-element="div" data-motion-layout="position"'
    );
    expect(regularMarkup).not.toContain('data-motion-element="div"');
  });
});

function draftForm(onSubmit: ComponentProps<typeof PromptInput>["onSubmit"]) {
  let submit: React.ComponentProps<"form">["onSubmit"];
  function findForm(node: ReactNode) {
    if (!isValidElement<ComponentProps<"form">>(node)) return;
    if (node.type === "form") submit = node.props.onSubmit;
    else Children.forEach(node.props.children, findForm);
  }
  function Capture() {
    const tree = PromptInput({ onSubmit, retainUntilAccepted: true });
    findForm(tree);
    return tree;
  }
  renderToStaticMarkup(<Capture />);

  const form = Object.assign(new EventTarget(), {
    value: "보낼 질문",
    reset() {
      this.value = "";
    },
  });
  vi.stubGlobal(
    "FormData",
    class {
      get(name: string) {
        return name === "message" ? form.value : null;
      }
    }
  );
  const send = () => {
    if (!submit) throw new Error("Missing submit handler");
    const event = {
      currentTarget: form,
      preventDefault: vi.fn<() => void>(),
    };
    // SAFETY: The handler uses only preventDefault and the instrumented form's event, reset and FormData APIs.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The event fixture contains the exercised form APIs.
    submit(event as never);
  };
  return { form, send };
}

it("retains a rejected draft, ignores a duplicate pending submit, and clears on successful manual retry", async () => {
  const receipt = Promise.withResolvers<undefined>();
  const handler = vi
    .fn<ComponentProps<typeof PromptInput>["onSubmit"]>()
    .mockReturnValueOnce(receipt.promise)
    .mockResolvedValue(undefined);
  const { form, send } = draftForm(handler);
  send();
  send();
  await vi.waitFor(() => {
    expect(handler).toHaveBeenCalledTimes(1);
  });
  expect(form.value).toBe("보낼 질문");
  receipt.reject(new Error("send rejected"));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(form.value).toBe("보낼 질문");
  send();
  await vi.waitFor(() => {
    expect(form.value).toBe("");
  });
  expect(handler).toHaveBeenCalledTimes(2);
});

it("keeps an edited draft when an earlier submission settles, even when the words match again", async () => {
  const receipt = Promise.withResolvers<undefined>();
  const handler = vi
    .fn<ComponentProps<typeof PromptInput>["onSubmit"]>()
    .mockReturnValue(receipt.promise);
  const { form, send } = draftForm(handler);
  send();
  await vi.waitFor(() => {
    expect(handler).toHaveBeenCalledOnce();
  });
  form.value = "다른 질문";
  form.dispatchEvent(new Event("input"));
  form.value = "보낼 질문";
  form.dispatchEvent(new Event("input"));
  receipt.resolve(undefined);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(form.value).toBe("보낼 질문");
});
