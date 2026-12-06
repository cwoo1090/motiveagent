import { z } from "zod";

export const interviewRelease = z.object({
  fiscalYear: z.int(),
  quarter: z.int().min(1).max(4),
  status: z.enum(["preliminary", "final", "revised"]),
  publishedAt: z.iso.date().optional(),
});

const quarterWords = ["first", "second", "third", "fourth"];
const quarterNames = "first|second|third|fourth";
const year = "(?:20\\d{2}|(?:FY|fiscal\\s+)(?:20)?\\d{2})";
const quarter = `(?:[1-4]\\s*분기|[1-4]Q\\b|Q[1-4]\\b|(?:${quarterNames})\\s+quarter)`;
const period = new RegExp(
  `(${year})(?:\\s*년)?[\\s,–-]+(${quarter})|(${quarter})[\\s,–-]+(${year})(?:\\s*년)?`,
  "iu"
);
const version = {
  revised:
    /정정|amend(?:ed|ment)|restat(?:ed|ement)|revised (?:earnings|results)/iu,
  preliminary:
    /잠정|preliminary|pre[- ]earnings|earnings guidance for|earnings estimates|earnings preview/iu,
  final:
    /실적|(?:earnings|financial|quarter(?:ly)?)\s+(?:results|release)|results for |quarter.*results|quarter.*earnings/iu,
};
const months = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

function publicationDate(value: string) {
  const numeric = /\b(20\d{2})[/.\-년]\s*(\d{1,2})[/.\-월]\s*(\d{1,2})\b/u.exec(
    value
  );
  const english = /\b([a-z]{3,9})\s+(\d{1,2}),?\s+(20\d{2})\b/iu.exec(value);
  const month = english
    ? months.findIndex((candidate) =>
        candidate.startsWith(english[1]?.toLowerCase() ?? "")
      ) + 1
    : 0;
  const parts =
    numeric?.slice(1) ??
    (month && english ? [english[3], String(month), english[2]] : []);
  if (parts.length !== 3) return undefined;
  return z.iso
    .date()
    .safeParse(parts.map((part) => part?.padStart(2, "0")).join("-")).data;
}

export function classifyInterviewRelease(page: {
  url: string;
  title: string;
  content: string;
}) {
  const lines = page.content
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 32);
  const headings = lines.filter((line) => /^#{1,3}\s/u.test(line));
  const candidates = [...headings, page.title];
  for (const title of candidates) {
    const match = period.exec(title);
    const [yearText, quarterText] = [
      match?.[1] ?? match?.[4],
      match?.[2] ?? match?.[3],
    ];
    if (
      !yearText ||
      !quarterText ||
      !Object.values(version).some((pattern) => pattern.test(title))
    )
      continue;
    const digits = /\d{2,4}/u.exec(yearText)?.[0];
    const fiscalYear = Number(digits?.length === 2 ? `20${digits}` : digits);
    const number =
      Number(/[1-4]/u.exec(quarterText)?.[0]) ||
      quarterWords.indexOf(quarterText.split(/\s/u)[0]?.toLowerCase() ?? "") +
        1;
    const status = version.preliminary.test(title)
      ? "preliminary"
      : version.revised.test(title)
        ? "revised"
        : "final";
    const index = lines.indexOf(title);
    const nearby =
      index < 0
        ? lines.slice(0, 8)
        : lines.slice(Math.max(0, index - 2), index + 6);
    const publishedAt =
      publicationDate(new URL(page.url).pathname) ??
      nearby
        .filter((line) => line.length <= 115)
        .map(publicationDate)
        .find(Boolean);
    return interviewRelease.safeParse({
      fiscalYear,
      quarter: number,
      status,
      publishedAt,
    }).data;
  }
  return undefined;
}

type Release = z.infer<typeof interviewRelease>;
const versionOrder = { preliminary: 0, final: 1, revised: 2 };

export function preferInterviewReleases<T extends { release?: Release }>(
  pages: readonly T[],
  asOf: string
) {
  const available = pages.filter(
    ({ release }) => !release?.publishedAt || release.publishedAt <= asOf
  );
  const reports = available.filter((page): page is T & { release: Release } =>
    Boolean(page.release)
  );
  if (!reports.length) return available;
  const latest = reports.toSorted(
    (a, b) =>
      b.release.fiscalYear - a.release.fiscalYear ||
      b.release.quarter - a.release.quarter ||
      versionOrder[b.release.status] - versionOrder[a.release.status] ||
      (b.release.publishedAt ?? "").localeCompare(a.release.publishedAt ?? "")
  )[0]?.release;
  return reports.filter(
    ({ release }) =>
      release.fiscalYear === latest?.fiscalYear &&
      release.quarter === latest.quarter &&
      release.status === latest.status &&
      (!latest.publishedAt ||
        !release.publishedAt ||
        release.publishedAt === latest.publishedAt)
  );
}
