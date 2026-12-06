import { z } from "zod";
import type { ConnectionLookup, ConnectionRead } from "@shared/vault/lookup";
import { providerJson } from "./http";

export async function readGitHub(
  key: string,
  lookup: ConnectionLookup,
  signal: AbortSignal
): Promise<ConnectionRead> {
  const init = {
    headers: {
      authorization: "Bearer " + key,
      accept: "application/vnd.github+json",
      "user-agent": "Motive",
    },
    signal,
  };
  if (lookup.operation === "profile") {
    const user = await providerJson(
      z.object({
        login: z.string().regex(/^[\w.-]{1,100}$/u),
        public_repos: z.int().nonnegative(),
      }),
      "https://api.github.com/user",
      init
    );
    return {
      status: "ok",
      lookup,
      summary: `GitHub 계정은 ${user.login}이고 공개 저장소는 ${String(user.public_repos)}개예요.`,
      next: "이 키로 볼 수 있는 저장소를 최근 푸시 순으로 정리할 수 있어요.",
    };
  }
  if (lookup.operation !== "repositories")
    throw new Error("Unsupported GitHub read.");
  const limit = lookup.limit ?? 5;
  const repos = await providerJson(
    z.array(
      z.object({
        full_name: z
          .string()
          .regex(/^[\w.-]+\/[\w.-]+$/u)
          .max(160),
        pushed_at: z.iso.datetime().nullable(),
        private: z.boolean(),
      })
    ),
    "https://api.github.com/user/repos?sort=pushed&direction=desc&per_page=" +
      String(limit + 1),
    init
  );
  return {
    status: "ok",
    lookup,
    summary: repos.length
      ? [
          "최근 푸시 순으로 조회한 GitHub 저장소",
          ...repos
            .slice(0, limit)
            .map(
              (r) =>
                `${r.full_name} · ${r.private ? "비공개" : "공개"} · ${r.pushed_at?.slice(0, 10) ?? "푸시 기록 없음"}`
            ),
          ...(repos.length > limit
            ? [`최근 ${String(limit)}개만 표시했어요.`]
            : []),
        ].join("\n")
      : "이 키로 조회 가능한 저장소가 없어요.",
    next: "연결된 GitHub 계정과 공개 저장소 수도 확인할 수 있어요.",
  };
}
