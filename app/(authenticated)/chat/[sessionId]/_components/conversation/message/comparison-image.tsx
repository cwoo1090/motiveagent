"use client";

import { useEffect, useState } from "react";

export function ComparisonImage({ url: source }: { readonly url: string }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let objectUrl: string | undefined;
    let attempt = 0;
    const load = async () => {
      try {
        const response = await fetch(source, { signal: controller.signal });
        if (
          response.status === 200 &&
          response.headers.get("content-type") === "image/png"
        ) {
          const blob = await response.blob();
          if (!controller.signal.aborted) {
            objectUrl = URL.createObjectURL(blob);
            setUrl(objectUrl);
          }
          return;
        }
        if (response.status !== 202 && response.status !== 503) return;
      } catch {
        if (controller.signal.aborted) return;
      }
      if (!controller.signal.aborted && ++attempt <= 16)
        timer = setTimeout(() => void load(), Math.min(attempt * 500, 3000));
    };
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [source]);
  return url ? (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      aria-label="비교 이미지 크게 보기"
    >
      {/* oxlint-disable-next-line next/no-img-element -- A private PNG object URL is decoded locally. */}
      <img
        alt="답변의 데이터 비교"
        className="h-auto max-w-full"
        width={400}
        src={url}
      />
    </a>
  ) : null;
}
