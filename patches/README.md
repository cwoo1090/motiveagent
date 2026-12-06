# Dependency compatibility patches

Eve is pinned to the published `1.0.0-rc.1` release.

`@linqapp__chat-sdk-adapter@0.5.1.patch` adds the native reply option to
the separately installed adapter while preserving attachments and idempotency.
The application delivery tests exercise that adapter.

`eve@1.0.0-rc.1.patch` preserves native Linq replies. Eve bundles its own copy
of the Linq Chat SDK adapter, which does not forward a reply target. The patch
adds `replyToMessageId` to the bundled adapter's `LinqSendOptions` and forwards
it to Linq as `reply_to`, matching the installed adapter patch above. Remove it
when an Eve release's bundled adapter supports native replies.

The Telegram hunk waits for durable channel ingress before acknowledging a
message webhook and gives each chat/message pair a stable Eve delivery key.
It also passes the route's `waitUntil` to `onMessage` so the authenticated
webhook can show typing while Eve admits the question.
The incoming hook can also resolve that same private chat/topic’s existing address for a turn-targeted stop. A private message can select a conversation ID within its chat and topic,
allowing an application's authenticated `/new` command to start a fresh Eve
session while earlier messages retain their original address. An unavailable
inbox returns HTTP 503 so Telegram can retry. Eve applies its
normal recent-key window to repeated deliveries. Callback routing retains
the upstream behavior. The application channel tests exercise the real webhook
adapter with a failing and a replayed ingress. Remove this hunk when the
upstream Telegram channel provides these guarantees.

Eve's terminal tool predicate also receives the number of calls in the completed
model step. A chart can finish a single-artifact request only when its tool ran
alone. Existing predicates that only read their result keep their behavior.

The session projection exposes the stream positions where a delivery was
consumed and a model run was requested. The shared chat projection uses those
positions to associate replies with their inputs when several messages join
one turn. Task revisions also use the consumed position as their retry key.

The earlier `task_cancel` hunk is no longer needed: Eve 1.0 provides
`eve__task_cancel` itself for agents with task tools, including the resumable
`run_browser` tool.

Stripe Link purchases are disabled on this branch. No published
`@stripe/link-integrations-eve` release is built for Eve 1.0 (0.3.8 was built
with 0.79.0), and Eve 1.0 refuses to load extensions built with 0.83 or
earlier. See the README's Link wallet section for how to re-enable it.
