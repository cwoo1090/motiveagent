import type { Metadata } from "next";
import { ScheduleList } from "./schedule-list";

export const metadata: Metadata = {
  title: "내 예약 | Motive",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default async function SchedulePage({
  searchParams,
}: PageProps<"/telegram/schedule">) {
  const { topic } = await searchParams;
  return <ScheduleList topic={Array.isArray(topic) ? "" : (topic ?? "")} />;
}
