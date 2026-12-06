import { XMLParser, XMLValidator } from "fast-xml-parser";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { z } from "zod";
import {
  cachedDartReceipt,
  type DartReceiptSource,
} from "./dart-receipt-cache";
import { decodeDartText } from "./opendart-zip";
import type {
  DartSupplyDisclosure,
  DartSupplyFiling,
} from "@shared/personal-memory/filings";

const origin = "https://dart.fss.or.kr";
const receiptPattern = /^\d{14}$/u;
type HtmlNode = DefaultTreeAdapterTypes.Node;

export function dartLandingUrl(receiptId: string) {
  return new URL("/dsaf001/main.do?rcpNo=" + receiptId, origin).href;
}

function contractAction(title: string) {
  return /단일판매(?:및|또는)?공급계약(체결|해지|해제)/u.exec(
    title.replace(/[\sㆍ·・.,]/gu, "")
  )?.[1];
}

async function fetchOfficial(url: string, limit: number) {
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: { Accept: "application/rss+xml, text/xml, text/html" },
  });
  if (
    !response.ok ||
    !response.body ||
    Number(response.headers.get("content-length")) > limit
  ) {
    await response.body?.cancel();
    throw new Error("DART document unavailable or too large.");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Read and size-check each response chunk before requesting the next.
      const item = await reader.read();
      if (item.done) break;
      length += item.value.byteLength;
      if (length > limit) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Stop this stream before accepting any more bytes.
        await reader.cancel();
        throw new Error("DART document exceeds the size limit.");
      }
      chunks.push(item.value);
    }
  } finally {
    reader.releaseLock();
  }
  return decodeDartText(
    Buffer.concat(chunks, length),
    response.headers.get("content-type") ?? ""
  );
}

const rssItem = z.object({
  title: z.string().trim().min(1).max(320),
  link: z.string().max(384),
  "dc:creator": z.string().trim().min(1).max(160),
  pubDate: z.string().max(80),
});
const xml = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false,
  // Custom declarations are rejected before parsing. Decode standard XML escapes.
  processEntities: {
    enabled: true,
    maxTotalExpansions: 2_000,
    maxExpandedLength: 16_000,
  },
  maxNestedTags: 25,
  isArray: (_name, path) => path === "rss.channel.item",
});

function parseSupplyFeed(text: string) {
  if (
    /<!DOCTYPE|<!ENTITY/iu.test(text) ||
    // oxlint-disable-next-line typescript/no-deprecated -- Use the validator shipped with the pinned v5 parser to reject broken feed snapshots.
    XMLValidator.validate(text) !== true
  ) {
    throw new Error("DART RSS declaration is invalid.");
  }
  const feed = z
    .object({
      rss: z.object({
        channel: z.object({
          title: z.string(),
          item: z.array(z.unknown()).max(50).default([]),
        }),
      }),
    })
    .parse(xml.parse(text));
  const filings = new Map<string, DartSupplyFiling>();
  for (const entry of feed.rss.channel.item) {
    const parsed = rssItem.safeParse(entry);
    if (!parsed.success) continue;
    const { title, link, "dc:creator": issuer, pubDate } = parsed.data;
    if (!contractAction(title)) continue;
    const url = URL.parse(link);
    const id = url?.searchParams.get("rcpNo");
    const time = Date.parse(pubDate);
    if (
      !url ||
      url.origin !== origin ||
      url.username ||
      url.password ||
      !["/api/link.jsp", "/dsaf001/main.do"].includes(url.pathname) ||
      !id ||
      !receiptPattern.test(id) ||
      url.searchParams.getAll("rcpNo").length !== 1 ||
      !/(?:GMT|UTC|[+-]\d{4})$/iu.test(pubDate) ||
      !Number.isFinite(time)
    )
      continue;
    filings.set(id, {
      receiptId: id,
      title,
      issuer,
      publishedAt: new Date(time).toISOString(),
      url: dartLandingUrl(id),
    });
  }
  return [...filings.values()];
}

export async function listDartSupplyFilings(): Promise<DartSupplyFiling[]> {
  return parseSupplyFeed(
    await fetchOfficial(origin + "/api/todayRSS.xml", 384_000)
  );
}

function* elements(
  node: HtmlNode,
  tag: string
): Generator<DefaultTreeAdapterTypes.Element> {
  if ("tagName" in node && node.tagName === tag) yield node;
  if ("childNodes" in node)
    for (const child of node.childNodes) yield* elements(child, tag);
}

function nodeText(node: HtmlNode): string {
  if ("value" in node) return node.value;
  if ("tagName" in node && node.tagName === "br") return " ";
  if ("childNodes" in node) return node.childNodes.map(nodeText).join("");
  return "";
}

function viewerDocument(receiptId: string, landing: string) {
  const html = parse(landing);
  const title = [...elements(html, "title")][0];
  if (!title) return null;
  const [issuer, report] = nodeText(title).split("/");
  if (!issuer?.trim() || !report?.trim()) return null;
  // A landing page can also contain references to previous filings and attachments.
  // Accept only the direct default-document invocation for this exact receipt.
  const init =
    /viewDoc\(\s*["'](\d{14})["']\s*,\s*["'](\d{1,15})["']\s*,\s*["'](\d{1,12})["']\s*,\s*["'](\d{1,12})["']\s*,\s*["'](\d{1,12})["']\s*,\s*["'](HTML)["']/gu;
  for (const script of elements(html, "script")) {
    for (const match of nodeText(script).matchAll(init)) {
      const [, rcpNo, dcmNo, eleId, offset, length, dtd] = match;
      if (rcpNo !== receiptId || !dcmNo || !eleId || !offset || !length || !dtd)
        continue;
      const url = new URL("/report/viewer.do", origin);
      url.search = new URLSearchParams({
        rcpNo,
        dcmNo,
        eleId,
        offset,
        length,
        dtd,
      }).toString();
      return { url: url.href, issuer: issuer.trim(), report: report.trim() };
    }
  }
  return null;
}

const partiesLabel = /^(?:\d+[.)]\s*)?계약\s*상대(?:방|자)?(?:명)?$/u;
const unidentified =
  /공시\s*유보|비공개|미공개|비밀|미정|미상|익명|^[\s-]+$|[A-Z](?:사|회사)(?:\s|$)|공개\s*예정|영업상|밝힐\s*수|^기타$/u;
const substantive =
  /계약\s*상대|판매.{0,6}공급계약|계약\s*금액|해지\s*(?:사유|금액)|해제\s*(?:사유|금액)/u;
const usefulRow =
  /(?:정정|계약|판매.{0,6}공급|공급.{0,3}지역|매출액\s*대비|시작일|종료일|공시유보|유보사유|거래상대|해지|해제|단가|납품)/u;

function readRows(text: string) {
  const document = parse(text);
  const rows = new Map<string, boolean>();
  const parties = new Map<string, string>();
  let recognized = false;
  for (const table of elements(document, "table")) {
    let correctionHeader = "";
    for (const row of elements(table, "tr")) {
      const cells = row.childNodes.flatMap((cell) =>
        "tagName" in cell && (cell.tagName === "th" || cell.tagName === "td")
          ? [nodeText(cell).replace(/\s+/gu, " ").trim()]
          : []
      );
      const [label, value] = cells;
      if (!label || !value) continue;
      if (
        cells.some((cell) => cell === "정정전") &&
        cells.some((cell) => cell === "정정후")
      ) {
        correctionHeader = cells.join(" ");
        continue;
      }
      if (substantive.test(label)) recognized = true;
      if (!usefulRow.test(label) && !correctionHeader) continue;
      const content = cells.join(" ");
      const passage =
        correctionHeader && cells.length >= 3
          ? correctionHeader + "\n" + content
          : content;
      if (passage.length > 384) continue;
      // Preserve the parties and the meaning of a correction even on forms
      // with more rows than we can send to the researcher.
      const namedParty =
        partiesLabel.test(label) &&
        cells.length === 2 &&
        value.length <= 160 &&
        !unidentified.test(value);
      if (namedParty) parties.set(value, passage);
      rows.set(
        passage,
        namedParty ||
          !!correctionHeader ||
          /계약\s*금액|정정사유|계약\s*내용|해지\s*사유/u.test(label)
      );
    }
  }
  const entries = [...rows];
  const passages = [
    ...new Set([
      ...parties.values(),
      ...entries.filter(([, priority]) => priority).map(([row]) => row),
      ...rows.keys(),
    ]),
  ].slice(0, 24);
  return recognized && passages.length
    ? {
        passages,
        counterparties: [...parties]
          .filter(([, row]) => passages.includes(row))
          .map(([name]) => name)
          .slice(0, 8),
      }
    : null;
}

export async function readDartSupplyFiling(
  filing: DartSupplyFiling
): Promise<DartSupplyDisclosure | null> {
  if (
    !receiptPattern.test(filing.receiptId) ||
    !contractAction(filing.title) ||
    filing.url !== dartLandingUrl(filing.receiptId)
  )
    return null;
  const viewer = viewerDocument(
    filing.receiptId,
    await fetchOfficial(filing.url, 768_000)
  );
  if (
    !viewer ||
    viewer.issuer !== filing.issuer ||
    contractAction(viewer.report) !== contractAction(filing.title)
  )
    return null;
  const doc = await cachedDartReceipt(filing.receiptId, () =>
    publicViewerSource(viewer.url)
  );
  if (!doc) return null;
  const exchangeHtml =
    doc.source === "dart_viewer"
      ? doc.documentUrl === viewer.url
      : !/<DOCUMENT[\s>]/iu.test(doc.text.slice(0, 2_048));
  let body = exchangeHtml ? readRows(doc.text) : null;
  if (!exchangeHtml || (!body && doc.source === "opendart")) {
    // DSD originals have different cell semantics, and a changed viewer
    // version must use the exact URL confirmed in this receipt's landing.
    const officialView = await cachedDartReceipt(viewer.url, () =>
      publicViewerSource(viewer.url)
    );
    if (officialView) body = readRows(officialView.text);
  }
  return body && { ...filing, documentUrl: viewer.url, ...body };
}

async function publicViewerSource(
  documentUrl: string
): Promise<DartReceiptSource> {
  return {
    text: await fetchOfficial(documentUrl, 1_200_000),
    documentUrl,
    retrievedAt: new Date().toISOString(),
    source: "dart_viewer",
  };
}

export async function readPublicDartViewer(receiptId: string) {
  if (!receiptPattern.test(receiptId)) return null;
  const viewer = viewerDocument(
    receiptId,
    await fetchOfficial(dartLandingUrl(receiptId), 768_000)
  );
  return viewer ? publicViewerSource(viewer.url) : null;
}
