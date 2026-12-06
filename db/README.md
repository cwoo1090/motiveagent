# Database

This directory owns the workspace application tables, the four Better
Auth tables, and the application domain query services. Better Auth uses the
canonical Drizzle client from `db/index.ts`; request paths never create or
migrate tables.

- `schema/` is the Drizzle source of truth.
- `index.ts` exports the Drizzle client and schema using pooled `DATABASE_URL`
  for request-time access.
- `services/` owns workspace-scoped application queries by domain.
- `drizzle.config.ts` uses `DATABASE_URL_UNPOOLED` for migration commands.
- `migrations/` is generated history. Run `pnpm db:generate` after changing the
  schema and commit the SQL, snapshot, and journal together.

Run `pnpm db:migrate` explicitly for local or operator-managed environments.
Vercel runs the uncached Turbo `db:migrate` task before `build:vercel`. The
package command delegates directly to `drizzle-kit migrate`. Migration commands
use `@next/env` to load the same root `.env*` precedence as Next.js; an injected
`DATABASE_URL_UNPOOLED` remains authoritative. Each Vercel environment must
therefore provide the direct URL for its intended database. Migrations must
remain backward compatible with the previously deployed application while a
rollout is in progress.

## Personal notes

Local Eve development partitions personal notes by the checkout root. Saving
an authored file or restarting the server keeps the same user's notes visible;
another checkout gets a separate partition. Vercel uses Eve's project and
environment namespace, including its Preview branch or deployment identity.

Earlier local builds used the generated snapshot directory as their namespace.
To reopen a **known** old partition, start `pnpm dev` in the same checkout and
local database with `MOTIVE_DEV_NOTES_SNAPSHOT_ID=<verified-snapshot-id>`.
Use the ID from `.eve/dev-runtime/snapshots/<id>/source` that produced the
old session. The pin keeps using that one snapshot's partition across rebuilds.
Unset it to return to the checkout partition. Both choices leave stored rows
and other users' scope keys intact.

`personal_notes` scopes each Markdown note to a workspace member and the Eve
memory scope key. Telegram authenticates an invited private-chat sender as
`telegram:<user-id>`. Its database key hashes the deployment's notes namespace,
workspace and user so that the Bot API delivery hook and future Eve sessions
select the same notes. A note's JSON content contains its title, body and the selected
source snapshots, including the original session, event or call identifier and
the observation timestamp. User messages retain the selected text. Public web
results also retain the fetched URL and tool name. These snapshots remain readable
when the runtime no longer retains the session trace.

An optional JSON `kind` marks profile entries or research notes. Existing
entries default to research. A profile entry has one verified user-message
excerpt (at most 320 characters). The compact profile reads those verbatim
statements directly from current note revisions, with titles and note IDs.
Edits, demotion to research and withdrawal take effect on the next recall.

The server checks new source sessions against the authenticated workspace and user.
A revision starts at one, advances on edits, and protects against stale writes.
Forgetting a note clears its content and source snapshots, retaining the scoped
ID, revision and last operation marker to prevent delayed writes from restoring it.
Eve session traces have their own retention policy. The Postgres conversation archive below keeps eligible original turns independently.

`telegram_conversation_resets` retains boundaries created by the former Telegram
`/new` command. For each inbound message, the bot still uses the most recent
preceding boundary in that workspace, sender and topic to address the existing
Eve conversation. Chats without a historical boundary use the original address.

## Post-delivery memory capture

`personal_memory_captures` queues one immutable evidence batch per owner, note
scope, WebChat or Telegram session and turn. A pending batch contains only selected source
snapshots. Completed, superseded and failed rows erase the payload and retain
their identifiers for deduplication. A lease can be reclaimed after five
minutes. The third unsuccessful attempt discards the source batch.

For newly skipped turns, `skip_reason` records a short diagnostic in the
same transaction as the final disposition. A `model.*` code is the reason
the model selected during its existing memory call. A `code.*` code
identifies a condition the application checked, such as a duplicate note or
a retention request. A null reason on an older skipped row means the reason
was never recorded. Other dispositions have a null reason.

The development server prints one `[personal-memory]` line for a newly
committed skip, with the capture, session and turn IDs, reason code and
Korean label. The following query takes the test chat's session ID.

```sql
SELECT turn_id, disposition, skip_reason
FROM personal_memory_captures
WHERE session_id = $1
ORDER BY ordinal;
```

After a successful reply has been delivered, the WebChat completion hook
records the capture and immediately attempts to process that exact turn.
In Telegram the channel records the turn after the Bot API accepts the final
message or chart. Both channels admit user evidence from the authenticated
sender's original delivery.
It applies a note revision and finishes the capture in one transaction.
An earlier pending turn for the same owner and scope keeps its place. A
failed attempt, interrupted process or competing claim leaves recoverable
work for the existing five-minute maintenance schedule (once a minute in
development). Recovery runs even when cross-session dreaming is turned off.
When selecting a note for a direct answer, the writer uses the original user's
question to look beyond recent entries. New public findings lead with the
observation date and remaining uncertainty, with the prior basis below.
`personal_memory_watermarks` records the latest explicit change or privacy
instruction and the most recent processed input time. Foreground changes
conservatively discard older pending captures for the same owner and scope.
Late workers and replayed deliveries therefore cannot recreate withdrawn notes.

For an ordinary WebChat or Telegram turn, the writer can reopen up to four earlier
eligible turns in the same conversation. The delivered assistant replies
resolve references such as a ticker or a question about the user's time
horizon. A research note cites the user's actual messages and can carry an
investigation forward across several short replies. Profile changes still
require a current, explicitly enduring user statement.

`first_user_observed_at` is the timestamp of the earliest user message in a
capture, including a batched turn. `transcript_restricted` prevents a
finding-specific reply from later being reused as ordinary research evidence.
Terminal legacy captures can lack the earliest timestamp after their sources
were erased. Once the user has changed or withdrawn memory, those rows cannot
establish that all their messages came after that instruction.

## Chat task registration

A task's nullable `memory_handoff` carries its original WebChat evidence and
the research note IDs and revisions selected for that assignment. A successful
worker can stage bounded public source excerpts alongside the delivered result
in the same update. The background memory drain converts the staged handoff
into one capture for that task revision and clears the temporary copy in a
transaction. This also recovers a result published before a process restart.
The capture's `research` metadata restricts its update to a selected research
note at its expected revision. User corrections or withdrawal supersede stale
results. Subsequent unrelated conversations may proceed while research runs.

Each independently dispatched assignment has its own `chat_tasks.id`, revision,
worker session and terminal timestamp. `task_key` identifies a retry of the same
assignment within its source chat message. Earlier rows and callers that omit
the key use `primary`. For these rows, `origin_message_id` contains the user's
message ID and `group_origin_message_id` is null.

For keyed assignments, `group_origin_message_id` contains that user's message ID.
`origin_message_id` stores the serialized pair of message ID and assignment
key so the existing two-column unique constraint remains a valid conflict
target for releases that predate multi-task handoffs. The chat task service
returns the original user message ID for both layouts.

A completed assignment can include one interactive chart. Its nullable UUID
`chart_id` identifies the private price snapshot created by that worker. Text-only
answers and earlier tasks have a null chart ID. Completion writes the ID and
answer together for the same owner, task, and running revision.

## WebChat calculations

A successful `run_python` or `summarize_table` call saves one
`analysis_snapshots` row. Its immutable task title, source passages and URLs,
procedure and JSON result record what the worker used. The `code` column
holds the original script for Python calculations, including any inline
figures, or the labeled aggregation specification for server-side summaries.
The ordered file manifest keeps the dataset IDs, filenames, optional source
metadata and SHA-256 digests. `created_at` is the UTC storage instant with
millisecond precision. A file's `retrievedAt`, when available, is the source
retrieval time. Dates, currencies and numeric units in the original input
remain in the file or the cited passage.

`analysis_files` stores the exact UTF-8 input text once per digest in each
parent WebChat session. Both tables cascade on deletion of that session.
Public CSV and HTML inputs retain the selected one-based table index, resolved
public source URL, and retrieval time. When the download redirects, the
source also retains the original requested URL.

For one-call historical price calculations the file source also records the
symbol, quote unit, exchange time zone, requested dates, first and last
available exchange dates, and number of bars. Input coverage describes the
stored series, including any extra days needed for a baseline or forward
return.

Writing the snapshot and its files is atomic. Replaying the same worker call
ID under the same task revision returns the original stored calculation.
Reading, listing and writing verify the current worker registration, task
revision, parent chat owner and workspace. A later research task in that chat
can load the original inputs and reproduce a calculation even after a restart.

## Price charts

`price_charts` stores immutable WebChat and private Telegram charts. `id` identifies one versioned
JSONB snapshot, and `workspace_id` with `created_by_user_id` binds it to the
membership that created it. Deleting that membership removes its charts. The main conversation and its research worker use
the same store. Opening a chart checks both identifiers. Telegram Mini App resource requests authenticate the invited user via signed Telegram launch data.

The snapshot contains provider timestamps, time zone, bar interval, coverage,
and price and volume for each candle. Prices and any horizontal reference are
in the instrument's currency or index points. Volume retains the provider's
reported bar units. Moving averages count bars and can use earlier candles
than the displayed range. `showVolume` controls the initial visibility of
the volume pane; new charts default to false. Previously issued snapshots
without that field open with volume visible. Older snapshots may have no reference price.
`studies` stores the requested indicator types and resolved parameters together
with their calculated series, markers or price bins. Bar indices refer to the
visible candles starting at `visibleFrom`. The series are calculated on the
server so the chart and the agent's reply refer to the same observations.
Earlier snapshots without `studies` open with their original settings.
`annotations` is optional. Each group records its label, the visible candle
where the finding became knowable, its status (observation, candidate or
confirmed), and marks anchored to OHLC fields or the chart's reference price.
When the group has a numeric `study`, this is the zero-based slot of the
stored study. Each anchor references a component key and visible bar in that
study. Its value and units come from the stored series. Drawing on a chart
creates a new snapshot with the same underlying candles and settings.
Indices start at the first candle in the issued analysis window and exclude
indicator warm-up data.
Browsing older prices extends only the open view. The issued analysis dates,
study indices, annotations and candle values remain the evidence for the
original answer.
The optional `observedAt` records when the source candles were observed so a
later indicator calculation can check whether the last candle had closed.
The picker computes additional indicators from this snapshot's stored candles.
Domestic daily charts can also store `investorFlow` for selected investors.
Each row refers to a visible Seoul trading date. Net purchases are signed
share counts, a reported zero is preserved, and missing values are null.
Publication status distinguishes provisional observations.
An optional `sectorPerformance` records the stock's verified sector, the
selected return period, the percentage change and the time of lookup.
It represents the provider's latest reading for that period.
`created_at` is the storage timestamp, distinct from market data time.

## Adopting an existing database

Migration `0028_private_price_charts` adopts price charts and task
attachments. It recognizes the original chart pilot's `0018` and the later
WebChat chart branch's `0026` by timestamp and checksum, preserving the
existing chart rows and task links.

Two subsequent branches independently added a migration numbered `0032`.
The production history applies analysis snapshots at `0032` and chart
close follow-ups at `0033`. Databases that ran the chart-only branch have a
later recorded timestamp and skip the earlier analysis migration during an
upgrade. Migration `0035` recognizes that chart migration by its timestamp
and checksum and creates the missing analysis tables and constraints.
Databases upgraded from the Python branch retain their analysis rows.

Migration `0000` supports both an empty database and one containing the tables
formerly created at request time. It preserves the existing text timestamp and
identifier representation, adds missing chat usage columns with safe defaults,
and installs new foreign keys and checks as `NOT VALID` when a table already
exists. PostgreSQL enforces those constraints for new writes immediately without
rejecting the deployment because of an unknown historical orphan.

Migration `0001` adopts the singular `user`, `session`, `account`, and
`verification` tables managed from `db/services/auth/index.ts`. It preserves the
existing `timestamptz` representation and rows, safely adds the nullable
phone-number plugin fields when absent, and installs the indexes used by Better
Auth. The runtime now assumes versioned migrations have run before requests are
served.

Before validating historical rows, back up the database and audit the pending
constraints:

```sql
SELECT conrelid::regclass AS table_name, conname
FROM pg_constraint
WHERE NOT convalidated
  AND connamespace = 'public'::regnamespace
ORDER BY 1, 2;
```

Repair any reported ownership or value violations, then validate each listed
constraint in a controlled maintenance step:

```sql
ALTER TABLE <table_name> VALIDATE CONSTRAINT <constraint_name>;
```

Validation is intentionally not automatic in the first deployment because it
scans existing rows and could turn unknown legacy drift into a production build
failure. Once all constraints are validated, their definitions already match
the canonical Drizzle schema; no data rewrite or separate Better Auth migration
is required outside the versioned Drizzle path.

## Public filing reviews

Each deployment has its own `dart_feed_checkpoint` for the first successful
supply-contract feed observation. The first batch and earlier history form the baseline.
Subsequent polls deduplicate by the DART receipt in `dart_filings`. A new
receipt stores its public RSS header and publication time. After a successful
fetch it also stores the official document URL, ordered source passages,
counterparties, fetch time and SHA-256 digest. Once accepted, this snapshot is
immutable. A correction with its own receipt is a distinct filing.

A genuine WebChat session enrolls its authenticated user and exact Eve scope in
`filing_memory_scopes` once the filing pilot is active. That scope key belongs
to one deployment, and enrollment must precede the filing. Source cursors,
snapshots, job claims and writes use the same deployment namespace.

Matching scans active research notes by the composite note key and persists an
exclusive cursor per filing. PostgreSQL matches the named parties and returns
only note identities and revisions to the dispatcher. `filing_reviews` stores
references to the filing and the owner's note, plus its revision and the basis
revision and time inherited from the last user or ordinary memory change. Notes
whose investment question postdates publication are ineligible. For each note,
reviews run in publication/receipt order. A successful filing update lets the
next review reuse the new note revision if the original investor basis still
holds. A manual edit or withdrawal starts a new basis.

Source and review leases last three minutes. Expired workers cannot apply a
late result. Three failed attempts retire the job. A successful review writes
the note and finalizes its receipt in one transaction. A legitimate skip
records the receipt without modifying the note. Timestamps are UTC instants;
lease tokens and cursors are present only while their step is active.

## Delivering a filing finding to WebChat

`personal_notes.question_origin` stores the session and source-message reference
for the earliest verified user statement when a note is created. Later edits
keep that destination. Older notes adopt the earliest retained user reference
on the next write. Forgetting clears the note's anchor and associated answer
receipts. A genuine completed WebChat answer can leave a scoped
`webchat_delivered_turns` receipt; completed research tasks and findings already
published in WebChat are other sources of communicated evidence. The original
chat and session must belong to the same user and workspace. Missing source
evidence or an unavailable last answer holds the message.

A publication decision compares an identified, verbatim passage from a
relevant delivered answer with the newly verified filing. The filing review
rechecks that communication baseline, enrollment and note revision under the
member lock. A changed baseline can cause a bounded re-evaluation. A valid
note update can still complete silently. `filing_reviews.contact_outcome`
records publication, hold or duplicate on applied reviews; earlier reviews
and reviews without a note change have no contact outcome.

`webchat_findings` is the durable in-app message. Publication inserts the
finding, commits the note revision and finishes the review in one transaction.
Uniqueness by owner, deployment, memory scope and receipt or identical issuer
and substantive rows prevents replay. The finding retains its verified DART
source rows, original message anchor, prior answer identifier, and a digest of
the compared excerpt. A successful insert advances the original chat in the
history list. Published messages stay in conversation history, and a withdrawn
research note immediately stops being a valid correction target.

## Dreaming across research cases

A quiet WebChat or Telegram session can produce its first research note even when every
ordinary capture was skipped. After 15 minutes without activity in the memory
scope, the worker claims up to eight newly eligible settled turns for an
owned session, with up to four earlier turns for context.
It reopens eligible user messages, visible assistant replies and the associated tool evidence
from the Postgres conversation archive, falling back to a readable Eve stream for missing turns.
It compares the conversation with existing notes, and can create or update up to
eight scoped research notes, one per distinct investigation. Each note cites a
fresh user passage. The same pass independently checks for preferences the
user stated as standing instructions or decision criteria. A recovered
profile entry quotes one complete user sentence with its original scope,
negation, message ID and timestamp. A later direct correction can revise
that preference. Repeating a request in several trades can support a scoped
inference; it does not supply a direct statement for the profile.

`personal_transcript_reviews` tracks progress per workspace, user, memory
scope and session. `through_ordinal` is the last capture ordinal reviewed for
research. `profile_through_ordinal` is the corresponding preference cursor.
Sessions already reviewed for research get one preference-only pass over
eligible history before both cursors advance together on new turns.
`lease_token` identifies the worker, `available_at` gives its lease expiry or
next retry time, and `attempts` counts consecutive claims before a successful
review. The cursor advances in the same transaction as the note write and
also advances when the review finds nothing to add. No transcript copy is
stored in this table. A change to the evidence or an explicit user edit
during the review invalidates its result.

`personal_profile_receipts` records which direct statements have already
contributed to a profile note. It stores the scoped note ID, fingerprints
of the source and statement, and the original observation time. This lets
a retry or a late review recognize superseded wording without retaining a
second copy of the text. A fresh verbatim reaffirmation advances the evidence
time for that note even when no edit is needed. Forgetting or reclassifying
the profile removes its receipts.

An eligible WebChat or Telegram turn enrolls its authenticated owner's notes
namespace and scope in `personal_dream_scopes`. After fifteen quiet minutes, a leased job selects
active notes with an unprocessed revision. Each invocation considers at most
four changed notes among twelve candidate notes. Existing records start with
`dreamed_revision = 0`, so they can be reviewed after enrollment without copying
private transcripts into the queue. A no-op checkpoints the assessed batch.
A write checkpoints the changed premises it used and leaves other changes
pending. After repeated failures, that batch is postponed for six hours while
other notes can still be processed.

`personal_dream_insights` holds tentative interpretations with scope, an
optional open question and exact evidence references to versioned source notes.
A connection requires supporting investor statements from two distinct notes.
WebChat uses separate original sessions. In Telegram, separate investigations
started by distinct user messages can support a connection within one chat.
The worker revisits existing Telegram research notes once when initializing
`research_cases_initialized`. Corrections and withdrawals invalidate dependent text in
the same transaction, and model work started from an older version cannot
restore it. Forgetting a connection keeps only its identity, revision and
fingerprint of the original supporting message IDs to prevent relearning it
from copied notes. The source notes retain their own independent lifetimes.

## One-shot chart close follow-ups

An opted-in pilot member's retained WebChat delivery can start one investigation
of the first confirmed daily close against a simple moving average already shown
on their chart. Candle prices and moving-average values use the chart's quote
unit. The session date is the exchange-local trading date. All database
timestamps below are UTC instants.

- `webchat_delivered_turns.chart_id` identifies the chart actually delivered,
  or the chart referenced by the immediately preceding exchange. In the latter
  case `chart_source_turn_id` identifies the genuine chart-bearing receipt. A
  further text-only exchange cannot inherit this reference again. Old receipts
  have no chart metadata. `chart_check_at` schedules one intent classification
  or its retry, and doubles as the lease deadline alongside `chart_check_token`.
  A null schedule means no classification is pending. The final token prevents
  replayed delivery callbacks from classifying the same receipt twice.
- `chart_close_watches` stores the owned original receipt, chart ID, SMA period
  in trading sessions and verbatim question and answer excerpts. A unique origin
  key prevents repeated admissions. `available_at` is the next check time or,
  for a running check, the lease deadline. A nullable token fences expired
  workers. Waiting for market data does not create a second watch.
- `decision` and `observation` record the private outcome once resolved. A
  missing observation denotes unavailable evidence. An observation includes
  the confirmed close, SMA, exchange-local session date and price-source
  lookup time. Checks re-read consent, retained receipts and current conversation
  context before publishing. Withdrawing consent deletes private watches.
- `webchat_chart_publications` stores the contact-approved text, immutable
  source and follow-up chart IDs, and the verified observation in the original
  chat. The publication, new price chart and chat activity update commit
  together. A material key for the same market, symbol, session date and SMA
  period prevents duplicate notifications across repeated discussions. Reading
  a previously published chart remains possible after turning off follow-ups.

## Periodic review decisions

`personal_review_scopes` keeps one clock per deployment, workspace member,
and WebChat memory scope. The timestamps are UTC instants. `last_activity_at`
tracks recent WebChat activity. `due_at` identifies the scheduled decision,
and `available_at` controls when a worker can claim it, including retry delays
and leases. `last_reviewed_at` is empty until the first completed check.
The initial quiet period is 30 minutes. Subsequent checks are a day apart with
unchanged input, and pause after 30 days of inactivity until the next exchange.
The migration seeds active owners with retained, owned WebChat answers. Other
owners enroll on their next eligible chat in a deployment with the pilot enabled.

`personal_reviewed_turns` records the outcome for each processed delivery in its
user and deployment scope. The acknowledgement and candidate decisions commit
together. A retry or history backfill can reuse a delivery ID even after its
text has been pruned. A newly delivered ID with an older timestamp still enters
the queue. Discovery reviews all unread exchanges together when the assembled input fits
the 64,000-character budget. Larger inputs use chronological prefixes of whole
exchanges. A truncated structured model response retries a smaller prefix.
The next scheduler tick picks up any remaining deliveries. A live unfinished exchange
defers the page. Privacy-excluded receipts and indivisible over-budget inputs
have separate outcomes. The daily check revisits retained subjects with an
earlier proposal or targeted wait.

Maintenance protects unreviewed receipts and the original and intervening
exchanges for active investigations. The migration acknowledges retained
receipts referenced by earlier decisions. Other retained receipts in an
eligible enrollment are available for discovery.

`personal_review_runs` records the private decision, the scheduled and actual
review times, the wake reason, and references to the turns, notes, dream
revisions and published findings considered. An investigation records a
question, method, stopping condition and source conversation. Waiting records
what would justify another look. Independent questions from one review share the due time and each get a candidate index in priority order.
The worker compares the evidence again under the member lock before saving
and reschedules if it has changed. Forgetting a source note or dream clears
dependent review history for the scope, including later decisions informed by
that history.

### Executing a private comparison

New investigation decisions can carry a staged plan with the first observation,
its stopping condition, the observation that justifies a follow-up and the
condition under which the available evidence is insufficient. The plan also
captures excerpts of the original question and the delivered answer. Earlier
decisions remain readable as historical proposals.

Eligible runs enter the private research queue in the same transaction as the
review. New rows bind `research_basis` to the original delivered exchange.
Existing jobs recover the original by its owned session, turn, message IDs and excerpts. `research_key` deduplicates a comparison within its owner and
deployment. `research_available_at` is a UTC instant for acquisition or retry.
`research_lease_token` identifies an active worker and `research_attempts`
counts acquisitions. The worker rechecks the current evidence and origin
under the member lock before committing. A correction, withdrawal or lost
lease can invalidate an in-flight result.

`research_result` holds the last completed or evidence-limited investigation,
including its baseline answer excerpt and the observations used to interpret
it. Subsequent private reviews can read it alongside the still-current
conversation. A result is absent before completion, including on a superseded
job. Older rows and decisions to wait or close have no research job.
Public filing lookups use the reporting period and issuer. The review time
fixes the evidence cutoff. An evidence-limited result applies to that
snapshot and can be reconsidered when the retained basis changes. Transport
errors retry the original job. The full research record stays private. The
WebChat pilot can publish a separately reviewed finding with its supporting
public evidence.

### Private contact drafts

The research completion transaction records `research_finished_at` as a UTC
instant and admits new results with a sourced observation for contact review.
Earlier records keep their original meaning and do not create retroactive
drafts. The filing date, retrieval time and completion time are distinct from
the time at which a user said they would make a decision.

`contact_state`, `contact_available_at`, `contact_lease_token` and
`contact_attempts` coordinate claims and retries. `contact_decided_at`
dates the recorded judgment. `contact_decision` records whether the finding
warrants a draft now, might be useful on a later return to the topic, or can
be closed. A draft refers to the original thread, user timing evidence and
the public source supporting it. The worker checks the retained context
again before saving. All outcomes are private snapshots. WebChat history and
delivery receipts remain the record of what the investor actually received.

### Publishing a review to the original WebChat

`webchat_pilot_enrollments` contains the UTC time when a workspace member
enabled follow-ups in a deployment. The designated account opts in through
the workspace. Turning the setting off removes that enrollment. Enabling it
again starts a new interval.

For an eligible `send_now` decision, the contact worker validates current
conversation evidence and enrollment under the same member lock. If the
member enrolled before the review was due, the worker can insert a
`webchat_review_publications` receipt and advance the original chat's
activity time in the transaction that finishes the decision. The review ID
protects against replay. An owner-scoped material key deduplicates equivalent
observations. An earlier privately saved draft stays private.

The receipt includes the published text, originating user message, public
source, comparison basis and observed figures. `created_at` records the
UTC publication time. The authorized conversation feed merges these rows
with published filing findings. An explicit reply identifies the particular
message. An implicit follow-up can use the latest visible finding while it
is still current. The recipient can continue asking about the figures and
their interpretation in the original conversation.

Opting out stops future publications. Existing messages stay with their chat
and are removed when the chat or its owner is deleted. Withdrawing private
memory clears its use as research context; the published message and public
source remain available in chat history.

## Telegram scheduled reviews

In `scheduled_agent_jobs`, a Telegram job stores the positive private chat ID as decimal text in `conversation_id`, the channel `telegram`, and its owner as `telegram:<chat ID>`. The database enforces the owner/chat binding. All schedule operations also scope by the personal workspace. Telegram delivery uses the existing per-occurrence report lease and checks the current invitation before sending to the stored chat.

## Telegram invitations

`telegram_invitations` stores one operator-issued invitation per lowercase Telegram username. `token_hash` is a hexadecimal SHA-256 digest of the random deep-link payload. `created_at` and `expires_at` are timezone-aware instants and define the two-hour redemption window. `redeemed_at` and `redeemed_user_id` are null together until a verified private message from the matching username claims the link. The transaction then records the stable positive Telegram user ID as decimal text. A redeemed grant remains valid after the link expires or the account changes its username. An expired unused invitation can be reissued.

Telegram message anchors associate a numeric Bot API message ID with its private Telegram account, workspace, topic, and Eve session. Topic zero is the default DM and conversation start zero is the initial thread before any /new. IDs are integer identifiers, not timestamps. Optional chart, task and published-finding IDs identify the payload delivered at that message. Message bodies are not copied. Lookups require the matching Telegram owner and session ownership. Deleting a session deletes its anchors.

Telegram scheduled jobs retain the verified owner and private chat ID alongside the
originating Eve session, optional numeric topic ID and native request message ID.
Older jobs have no session/topic and continue in the owner's main private chat.
For each report sequence, a zero-based count of confirmed Telegram messages
lets a later dispatch resume with the first unsent part. The in-flight flag
is set before the API call and cleared when its acknowledgement is persisted.
An interrupted send without a conclusive acknowledgement is recorded as
suppressed with an error for inspection, preventing duplicate reports on recovery.

### Telegram proactive delivery

With `MOTIVE_PROACTIVE_REVIEW=1`, an allowed private Telegram account starts
with automatic research follow-ups enabled. A successful invite redemption,
`/start`, an ordinary question or `/alerts` can initialize enrollment for
that account. Enrolling an existing eligible account records a new UTC
activation time. The migration does not replay past conversations or publish
old findings. The two-hour limit on an invitation link applies to redemption;
the resulting grant is tied to the numeric Telegram account.

`/alerts` reads the setting, `/alerts_off` disables future automatic contact,
and `/alerts_on` explicitly re-enables it. The
`telegram_followup_opt_outs` table records a disabled preference per
deployment namespace, workspace and Telegram user. Its UTC `disabled_at`
timestamp records the decision. The workspace membership owns the row.
Ordinary messages preserve the preference. Re-enabling clears the
opt-out and starts a fresh enrollment interval; replaying an existing active
enrollment preserves its original start time. Earlier versions deleted
enrollment on opt-out and stored no historical disabled preference.

Automatic Telegram delivery requires a current account grant, a qualifying
finding and active enrollment. `MOTIVE_DART_RESEARCH=1` also enables the
filing feed. The WebChat pilot has its own Better Auth principal, workspace
and explicit enrollment. User-created schedules have separate controls.

`telegram_finding_deliveries` is the delivery record for a published filing,
research review or confirmed-close chart. Its key consists of deployment
namespace, workspace, user and the public finding identifier. The original
owned Eve session resolves to the Telegram chat and optional topic. Opt-out
deletes its queued work through the enrollment foreign key. `next_part` counts
physical Telegram messages acknowledged so far. `available_at` is a UTC
timestamp for due work or lease expiry, and a nullable lease token identifies
the current sender. A send with ambiguous acknowledgement is held, so a retry
cannot repeat a potentially delivered message. A successful message stores a
scoped finding anchor for native replies; chart findings attach the owner's
private Mini App button.

### Telegram research delivery

`telegram_task_deliveries` binds one research task and its revision to the
private chat that submitted it. `chat_id` is the numeric Telegram account ID
stored as text. `topic_id` is the Telegram topic number, with zero for the
default topic. `message_id` is the inbound Telegram message number used for
replying. `conversation_start` is the most recent preceding `/new` message
number in that topic, or null for its original conversation. The task owns the
Eve parent session, workspace, creator, answer, chart and optional follow-up.
An explicit correction atomically advances the task revision and stores its replacement dispatch payload with a steer flag. The original destination stays fixed.
The initial transaction retains the first acknowledgement text and worker
dispatch prompt, including comparison and calculation options, for retries.
A subsequent delivery validates the invitation, owner, revision and current
conversation generation.

After registration, worker admission and Telegram acknowledgement can proceed
concurrently. A result becomes eligible for sending only after both the last
acknowledgement receipt and the matching worker revision's terminal outcome.
If Telegram permanently rejects the acknowledgement or its receipt becomes
indeterminate, the route is held and any still-running revision is closed,
including a worker that already bound to its session. The first sender
freezes the phase's physical message texts in `parts`. The two receipt arrays
store Telegram's confirmed outbound message numbers in send order.
`available_at` is an absolute PostgreSQL timestamp with time zone for the next
safe retry, or the start of the current send. Only one sender can acquire a
part. A confirmed part advances the index. An explicit rejection may be
retried, but an indeterminate network outcome is quarantined as `uncertain`.
Recovery also quarantines an interrupted send after ten minutes. The system
cannot tell whether Telegram accepted such a request and will not resend it
automatically. A closed conversation or revoked grant suppresses pending work.
Only a confirmed final result may enter the parent conversation's research
context.

## Conversation transcripts for dreaming

`conversation_turns` keeps each settled, user-owned WebChat or Telegram turn under
its Eve session and turn IDs. It stores user text, attachment metadata, progress
and answer text, and the interactive agent's tool call IDs, timestamps, inputs,
outputs and failures. References to large tool payloads are resolved from the
committed stream during capture. Withheld values stay marked as withheld.
The capture code redacts recognized credentials and private access links. A
user request to skip recording excludes that turn. Deleting the owning session
removes its archived turns.

Postgres retains archived turns for the lifetime of their session row. Dreaming
reads Postgres first. Its model receives tool excerpts and can page into full archived answers
and call payloads within its authorized review batch. Citations
still use verified user evidence. The existing review eligibility and withdrawal
rules apply. Missing turns can be recovered from a readable Eve stream. The
five-minute memory schedule also checks recent eligible capture receipts from
the last seven days, including turns skipped by the note writer. A failed
batch becomes eligible for retry after an hour.
