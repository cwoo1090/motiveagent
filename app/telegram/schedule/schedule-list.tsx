"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { ChevronDownIcon } from "lucide-react";
import { useId, useSyncExternalStore } from "react";
import { Button } from "@web/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
} from "@web/components/ui/card";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@web/components/ui/collapsible";
import { Spinner } from "@web/components/ui/spinner";
import { Switch } from "@web/components/ui/switch";
import type { TelegramSchedule } from "./items/route";

const sections = [
  { status: "active", title: "활성 예약" },
  { status: "paused", title: "일시중지된 예약" },
  { status: "completed", title: "지난 예약" },
] as const;
const weekdays = ["일", "월", "화", "수", "목", "금", "토"];
const runStatus = {
  queued: "대기 중",
  running: "실행 중",
  waiting_for_input: "추가 답변 필요",
  completed: "실행 완료",
  dead_letter: "실행 실패",
};

function launchData() {
  return (
    new URLSearchParams(window.location.hash.slice(1)).get("tgWebAppData") ?? ""
  );
}
const subscribe = () => () => undefined;
const serverData = () => "";

function formatDate(at: string, timing: TelegramSchedule["timing"]) {
  return new Intl.DateTimeFormat("ko-KR", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: timing.kind === "calendar" ? timing.timezone : undefined,
  }).format(new Date(at));
}

function cadence({ timing, nextAt }: TelegramSchedule) {
  if (timing.kind === "once") {
    return nextAt
      ? "한 번 실행"
      : `한 번 실행 · ${formatDate(timing.at, timing)}`;
  }
  if (timing.kind === "interval") return `${String(timing.everyMinutes)}분마다`;

  const days =
    timing.frequency === "daily"
      ? "매일"
      : timing.frequency === "weekdays"
        ? "평일"
        : `매주 ${weekdays[timing.weekday ?? 0] ?? "일"}요일`;
  const zone = timing.timezone === "Asia/Seoul" ? "한국시간" : timing.timezone;
  return `${days} ${timing.localTime} · ${zone}`;
}

function latestRunLabel(run: NonNullable<TelegramSchedule["latestRun"]>) {
  if (run.status === "completed" && run.outcome === "nothing_to_report")
    return "알릴 내용 없음";
  if (run.status === "completed" && run.outcome === "blocked")
    return "실행을 마치지 못함";
  return runStatus[run.status];
}

export function ScheduleList({ topic }: { readonly topic: string }) {
  const initData = useSyncExternalStore(subscribe, launchData, serverData);
  const viewId = useId();
  const endpoint = topic
    ? `/telegram/schedule/items?${new URLSearchParams({ topic })}`
    : "/telegram/schedule/items";
  function request(options: RequestInit) {
    const headers = new Headers({ "x-telegram-init-data": initData });
    if (options.body) headers.set("content-type", "application/json");
    return fetch(endpoint, {
      ...options,
      cache: "no-store",
      credentials: "omit",
      headers,
    });
  }

  const schedules = useQuery({
    queryKey: ["telegram-schedules", viewId, topic],
    enabled: Boolean(initData),
    retry: false,
    async queryFn({ signal }) {
      const response = await request({ signal });
      if (response.status === 403)
        throw new Error("텔레그램 채팅에서 /schedule을 다시 열어 주세요.");
      if (!response.ok) throw new Error("예약 목록을 불러오지 못했어요.");
      // SAFETY: The same-origin handler derives this type from its successful response.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The handler owns this payload.
      return (await response.json()) as TelegramSchedule[];
    },
  });
  const toggle = useMutation({
    async mutationFn({ id, revision, status }: TelegramSchedule) {
      const response = await request({
        method: "PATCH",
        body: JSON.stringify({ id, revision, status }),
      });
      if (response.status === 403)
        throw new Error("텔레그램 채팅에서 /schedule을 다시 열어 주세요.");
      if (response.status === 409)
        throw new Error("예약 상태가 바뀌었거나 실행 시간이 지났어요.");
      if (!response.ok) throw new Error("예약 상태를 바꾸지 못했어요.");
    },
    async onSettled() {
      await schedules.refetch();
    },
  });

  return (
    <main
      lang="ko"
      className="mx-auto flex min-h-svh max-w-lg flex-col gap-6 px-5 py-6"
    >
      <h1 className="type-page-title">내 예약</h1>
      {!initData ? (
        <p className="type-supporting-body text-muted-foreground">
          텔레그램 채팅에서 /schedule을 보내 열어 주세요.
        </p>
      ) : schedules.isPending ? (
        <output className="type-supporting-body flex items-center gap-2">
          <Spinner /> 예약을 불러오는 중이에요.
        </output>
      ) : schedules.isError ? (
        <div role="alert" className="type-supporting-body space-y-3">
          <p>{schedules.error.message}</p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void schedules.refetch()}
          >
            다시 시도
          </Button>
        </div>
      ) : (
        <>
          {toggle.isError && (
            <p role="alert" className="type-supporting-body text-destructive">
              {toggle.error.message}
            </p>
          )}
          {schedules.data.length === 0 && (
            <p className="type-supporting-body text-muted-foreground">
              이 대화에 예약이 없어요. 채팅에서 “매주 월요일 오전 9시에 시장
              일정을 정리해줘”처럼 요청해 보세요.
            </p>
          )}
          {sections.map(({ status, title }) => {
            const items = schedules.data.filter((job) => job.status === status);
            if (items.length === 0) return null;
            return (
              <section
                key={status}
                aria-labelledby={status}
                className="space-y-3"
              >
                <h2 id={status} className="type-section-title">
                  {title}
                </h2>
                {items.map((job) => (
                  <ScheduleCard
                    key={job.id}
                    job={job}
                    updating={toggle.isPending}
                    onToggle={() => {
                      toggle.mutate(job);
                    }}
                  />
                ))}
              </section>
            );
          })}
        </>
      )}
    </main>
  );
}

function ScheduleCard({
  job,
  updating,
  onToggle,
}: {
  readonly job: TelegramSchedule;
  readonly updating: boolean;
  readonly onToggle: () => void;
}) {
  const title = job.prompt.trim().split("\n", 1)[0] ?? "예약";
  const active = job.status === "active";
  return (
    <Collapsible>
      <Card size="sm">
        <CardHeader>
          <CollapsibleTrigger
            aria-label={`${title} 상세 보기`}
            className="group flex min-w-0 items-start gap-2 text-left type-card-title"
          >
            <span className="line-clamp-2 min-w-0 wrap-anywhere">{title}</span>
            <ChevronDownIcon
              className="mt-1 size-4 shrink-0 group-data-panel-open:rotate-180"
              aria-hidden
            />
          </CollapsibleTrigger>
          <CardDescription>
            {cadence(job)}
            {job.nextAt && (
              <span className="mt-1 block">
                다음 실행{" "}
                <time dateTime={job.nextAt}>
                  {formatDate(job.nextAt, job.timing)}
                </time>
              </span>
            )}
            {job.status === "paused" && !job.canResume && (
              <span className="mt-1 block">예약 시간이 지났어요.</span>
            )}
          </CardDescription>
          {(active || job.status === "paused") && (
            <CardAction className="pt-1 pl-2">
              <Switch
                aria-label={`${title} 예약 활성화`}
                checked={active}
                disabled={updating || (!active && !job.canResume)}
                onCheckedChange={onToggle}
              />
            </CardAction>
          )}
        </CardHeader>
        <CollapsibleContent>
          <CardContent className="type-supporting-body space-y-3">
            <p className="wrap-anywhere whitespace-pre-wrap">{job.prompt}</p>
            {job.latestRun && (
              <p className="text-muted-foreground">
                최근 실행 ·{" "}
                <time dateTime={job.latestRun.at}>
                  {formatDate(job.latestRun.at, job.timing)}
                </time>
                {" · "}
                {latestRunLabel(job.latestRun)}
              </p>
            )}
          </CardContent>
        </CollapsibleContent>
      </Card>
    </Collapsible>
  );
}
