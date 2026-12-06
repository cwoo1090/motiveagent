import type { Metadata } from "next";
import { BrowserSession } from "./browser-session";

export const metadata: Metadata = {
  title: "브라우저 열기 | Motive",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

export default function BrowserPage() {
  return <BrowserSession />;
}
