import { defineDynamic, defineInstructions } from "eve/instructions";
import { isPublicResearchWorker } from "../lib/access";

export default defineDynamic((context) =>
  isPublicResearchWorker(context)
    ? defineInstructions({
        content:
          "This is a read-only public research assignment. Start a temporary browser at the supplied public HTTPS URL with manage_browsers. Inspect it with browser_snapshot, browser_text, or browser_find, and use browser_navigate or browser_scroll when needed. If access requires sign-in, a challenge, or submitting a form, close the browser and report the limitation. Close this browser when finished and return the required structured result.",
      })
    : null
);
