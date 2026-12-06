import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { WebChatPilotSetting } from "../_components/webchat-pilot-setting";

const query = vi.hoisted(() =>
  vi.fn<
    () => { data?: { available: boolean; enabled: boolean }; isError?: boolean }
  >()
);
vi.mock("@web/trpc/client", () => ({
  api: {
    useUtils: () => ({}),
    settings: {
      webChatPilot: { useQuery: query },
      setWebChatPilot: { useMutation: () => ({ isPending: false }) },
    },
  },
}));

it("shows a labeled switch matching the saved enrollment and hides it when eligibility is removed", () => {
  query.mockReturnValue({ data: { available: true, enabled: false } });
  const off = renderToStaticMarkup(<WebChatPilotSetting />);
  expect(off).toContain('role="switch"');
  expect(off).toContain('aria-checked="false"');
  expect(off).toContain('for="webchat-followup-pilot"');
  query.mockReturnValue({ data: { available: true, enabled: true } });
  expect(renderToStaticMarkup(<WebChatPilotSetting />)).toContain(
    'aria-checked="true"'
  );
  query.mockReturnValue({ data: { available: false, enabled: false } });
  expect(renderToStaticMarkup(<WebChatPilotSetting />)).toBe("");
});

it("offers a retry and disables changes when the enrollment could not be loaded", () => {
  query.mockReturnValue({ isError: true });
  const html = renderToStaticMarkup(<WebChatPilotSetting />);
  expect(html).toContain("Could not load your setting.");
  expect(html).toContain("Retry");
  expect(html).toContain("disabled");
});
