import { join, parse } from "node:path";
import { defaultNamespace, type MemoryNamespaceContext } from "eve/memory";
import { env } from "@shared/environment";

export function personalNoteNamespace(context: MemoryNamespaceContext) {
  if (env.NODE_ENV !== "development" || env.VERCEL_ENV)
    return defaultNamespace(context);
  // Eve dev reports the generated snapshot as its app root. The owning
  // checkout is stable across rebuilds and remains distinct for each worktree.
  const snapshotSuffix =
    /[/\\]\.eve[/\\]dev-runtime[/\\]snapshots[/\\][^/\\]+[/\\]source[/\\]?$/u;
  const checkout =
    context.appRoot.replace(snapshotSuffix, "") || parse(context.appRoot).root;
  const pinned = env.MOTIVE_DEV_NOTES_SNAPSHOT_ID;
  const appRoot = pinned
    ? join(checkout, ".eve", "dev-runtime", "snapshots", pinned, "source")
    : checkout;
  return defaultNamespace({ ...context, appRoot });
}

// Local Sandbox authentication can populate Vercel connection variables in
// process.env later. That does not change the app runtime's deployment scope.
const runtimeNamespace = personalNoteNamespace({
  appRoot: process.cwd(),
  node: "__root__",
  slot: "notes",
});

export function runtimePersonalNoteNamespace() {
  return runtimeNamespace;
}
