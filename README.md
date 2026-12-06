<div align="center">

<img src=".github/logo.png" alt="OpenInstinct" width="420">

**A personal iMessage assistant that can use a browser like you.**

It can do your chores, book movie tickets, or handle your groceries.
You stay in control of your passwords, credit cards, and context.

It's open source, self-hostable, and can use any model.
Deploy to your own Vercel account and get rolling.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FMerit-Systems%2FOpenInstinct&project-name=open-instinct&repository-name=open-instinct&connect=%5B%7B%22type%22%3A%22linq%22%2C%22env%22%3A%22LINQ_CONNECTOR%22%2C%22triggers%22%3Atrue%2C%22triggerPath%22%3A%22%2Feve%2Fv1%2Flinq%22%7D%5D&stores=%5B%7B%22type%22%3A%22integration%22%2C%22protocol%22%3A%22other%22%2C%22productSlug%22%3A%22kernel%22%2C%22integrationSlug%22%3A%22kernel%22%7D%2C%7B%22type%22%3A%22integration%22%2C%22protocol%22%3A%22storage%22%2C%22productSlug%22%3A%22neon%22%2C%22integrationSlug%22%3A%22neon%22%7D%2C%7B%22type%22%3A%22blob%22%2C%22access%22%3A%22private%22%7D%5D)

<img src=".github/demo.png" alt="OpenInstinct booking movie tickets over iMessage — it walks Fandango to checkout and reports the theater, showtime, seat, and total" width="640">

</div>

> **Agents:** Give your human the **Deploy with Vercel** link above. The guided
> flow provisions the required services and credentials. Google Workspace and
> Link wallet connections have separate setup steps below.

## Why self-host?

Personal agents are much more useful when they can sign in, book, buy, and act
on your behalf. OpenInstinct runs in your own Vercel account. Saved vault secrets
are encrypted before they reach your database, and browser autofill keeps saved
passwords out of the model's context. You can read the code to see how it works.

## Requirements and costs

You can use free tiers for the supporting services. **Vercel requires the Pro
plan.** OpenInstinct checks for scheduled work every minute; Vercel's Hobby plan
only allows cron jobs that run once per day, so it cannot deploy this schedule.
See [Vercel's cron limits](https://vercel.com/docs/cron-jobs/usage-and-pricing).

Choose the free plans for Kernel and Neon during deployment.
[Kernel](https://kernel.sh/pricing) includes free usage credits, and
[AI Gateway](https://vercel.com/docs/ai-gateway/pricing) includes credits for
eligible models. [Linq's managed connector](https://vercel.com/connect/linq)
and [private Blob storage](https://vercel.com/docs/vercel-blob/usage-and-pricing)
are billed through Vercel; Blob usage draws from your Pro usage credit.
Free plans and credits have limits, and usage can incur additional charges.
Purchases approved through Link are paid from your wallet.

## Deployment

1. Click **Deploy with Vercel** above and select a **Pro** team. The guided flow
   connects [Kernel](https://kernel.sh) for cloud browsers,
   [Neon](https://neon.tech) for Postgres, private Vercel Blob storage, a managed
   [Linq](https://linqapp.com) line for iMessage, and Vercel AI Gateway for models.
2. Complete the [Linq phone verification](#linq-imessage-setup), then
   open your deployed app and sign in with your phone number.
3. Optionally set up a [Link wallet](#link-wallet) for purchases or
   [Google Workspace](#google-workspace-connection) for Gmail, Calendar,
   and Contacts.

On first use, OpenInstinct creates independent Better Auth and vault-encryption
keys in the private Blob store. The deploy flow supplies the application URL
and required service configuration automatically; you do not need to copy
environment-variable values for the base installation.

<details>
<summary>Database, storage, and installation secrets</summary>

For a non-Vercel host or an installation that manages its own keys, set both
secret overrides and the public application URL explicitly:

```bash
BETTER_AUTH_SECRET="$(openssl rand -base64 32)"
BETTER_AUTH_URL=https://your-host
SECRET_ENCRYPTION_KEY="$(openssl rand -base64 32)"
```

Application migrations live in `db/`. Runtime queries use `DATABASE_URL`;
migrations require the direct `DATABASE_URL_UNPOOLED` connection. Run
`pnpm db:migrate` before using a new or upgraded database. `pnpm dev` and Vercel
builds run these migrations automatically. See [`db/README.md`](db/README.md)
for existing-database adoption and Better Auth's separate migration path.

Treat the private Blob store as production key material: deleting it loses the
automatically generated encryption key, and rotating that key requires
re-encrypting existing vault values.

### Blob storage

The deploy button connects a private Blob store. Vercel supplies `BLOB_STORE_ID`
and a short-lived `VERCEL_OIDC_TOKEN`, so there is no Blob credential to copy.

OpenInstinct uses this store for persistent per-user memory in the legacy
Linq profile. Production conversations require it
for the features that use private Blob storage.

WebChat builds its investment profile from personal notes in PostgreSQL. A
profile entry carries a short, verified statement the user made about a lasting
preference. Its revision and scope stay attached to the underlying note.
WebChat and its research workers read this projection at the start of a turn.
Company-specific interests and inferred preferences belong in research notes.
For an ordinary turn, WebChat delivers the answer first. A separate worker
then considers the user's words and selected public source excerpts and can
update a research note or profile entry. Its changes become visible on a
subsequent turn after processing finishes. Direct requests to remember or
correct a saved note can be acknowledged as soon as the write succeeds.
Users can search their notes, reopen supporting passages and ask to forget them.
A follow-up about a company prioritizes matching questions and their evidence
even if newer notes have pushed them out of the recent list. For a delegated
investigation, the worker can reopen the selected notes, check the old basis
against new disclosures, and report what changed. Cited passages it actually
read can update the original research note after the result is available.
See [Personal notes](db/README.md#personal-notes) for source retention and scope.

### Dreaming across research cases

After at least 15 quiet minutes, the background worker can compare changed
personal notes with earlier notes in the same user's memory. It checks
the original saved passages for repeated reasoning and for exceptions. A
connection records an interpretation, where it applies, supporting or limiting
quotes, and optionally a question worth investigating. Its supporting user
statements must come from at least two notes. WebChat draws on separate
conversations. Telegram can draw on separate investigations and original user
messages in the same chat.

The chat can use a relevant connection as a tentative research lead. Each
connection points back to its evidence. A correction or withdrawal invalidates
a connection that relied on the old source. Users can forget an interpretation
while keeping the original notes. Dreaming runs outside the reply path and
does not create alerts, trades or schedules. Set `MOTIVE_MEMORY_DREAMING=0`
to pause automatic reviews for a deployment.

### Periodic review of investment conversations

Set `MOTIVE_PROACTIVE_REVIEW=1` to enable periodic review. Invited Telegram users receive qualifying follow-ups by default. They can check `/alerts`, turn them off with `/alerts_off`, and resume new follow-ups with `/alerts_on`. The private WebChat pilot still uses the workspace opt-in described below. After
30 quiet minutes, the reviewer considers unread exchanges together in delivery order. If they
exceed the input budget, it splits at a conversation-turn boundary so each
question and its delivered answers stay together. Each committed batch leaves the rest
ready for the next scheduler tick. It queues independent investigations in priority order and can wait for a
specific change or close a question. Each queued investigation stays linked to
its original exchange as other conversations continue. A proposal
identifies a first comparison, the result that would settle it, any observation
that calls for a second source, and the evidence needed to reach a conclusion.
The reviewer chooses that comparison before it sees the available filing
methods. For an investigation, a second model call maps the chosen comparison
and its conditions to the available tools. The read-only worker can check
operating cash against operating earnings and compare matched product prices
and sales quantities in Korean
public filings. It uses the company and reporting period grounded in the chat
and the server-side `DART_API_KEY`. Other comparisons use the existing research
worker in a private session, with public search, filing reads and page fetches.
The worker records its conclusion and limitations privately. The runtime attaches
source URLs and passages from the public documents opened during that assignment.

After a comparison produces evidence, a private contact assessment reads the
original exchange and newer conversation activity. It considers what the
investor already knows and whether the finding matters at that point in their
conversation. It can save a draft for the originating thread, keep the
finding for a later related conversation, or close it. These decisions stay
private by default.

To try follow-ups in one team member's WebChat, set
`MOTIVE_WEBCHAT_PILOT_USER_ID=better-auth:<user-id>` on the server for that
deployment, using the member's Better Auth user ID. With periodic review
enabled, the member can turn on **WebChat research follow-ups** under
**Channels** in the workspace. A new finding worth sharing appears once in the
conversation that prompted it, with a link to its public source. The investor
can reply to the message to continue from the finding. Turning the switch off
stops new publications. Previously published messages remain in chat history.

An active investor is reviewed again after 24 hours even when there is no new
message, note revision, or filing. New conversation activity restarts the
quiet period. The pilot runs independently of dreaming and the DART event feed.
See [Periodic review decisions](db/README.md#periodic-review-decisions).

### Following up on a daily close

With **WebChat research follow-ups** enabled, a delivered daily chart can
leave a specific question open. For example, an investor discussing NET
before the US open may want to know whether it will finish above the 50-day
SMA. After the reply, a worker checks the investor's words, the delivered
answer and the exact SMA shown. A question in the very next exchange in the
same chat can also refer back to that chart. The worker registers a one-time
comparison when the closing question is still open. A chart display or a
question about a historical price alone ends with the original reply.

The price feed supplies dated bars without a final-session flag. Motive
re-fetches the target bar and the history for its SMA after the exchange's
local date rolls over. The contact decision checks the result against the
original question, later conversations and previous findings. A timely new
answer can appear once in the original chat with a chart marking the verified
close. The earlier chart and its saved layout remain available. Turning off
follow-ups cancels open checks. This pilot covers one KR or US daily close
against a simple moving average.

### Schedules and condition alerts

Use the same conversation to register, list, change, pause, resume, or cancel
scheduled work and condition alerts. Timed items use the requested local time
or interval and run the saved task. Pausing stops future occurrences.
Cancelling a timed item also cancels runs that are still queued.

An explicit alert request can register a price crossing, a composition of
technical conditions, a Python condition, a new DART or SEC filing, or a material
change in an ongoing news story. Motive confirms the saved condition and cadence
after registration. Ask about existing alerts to see their latest check and
delivery status or to pause, resume, or cancel them.

The scheduler checks price crossings every five minutes during normal weekday
market hours, DART and SEC filings every ten minutes, and news hourly. Price crossings
compare consecutive fresh observations. SEC checks use the configured form
types and include amendments. News searches use public queries, and the model
evaluates new candidates against the saved facts. Explicit alerts appear in
their original WebChat or private Telegram conversation.

Notifications use the same Motive voice as chat. An alert can carry a short
reminder of the original request and the recipient's local time zone. Numeric
and filing watches draft a short opener only after a new alert is queued, and
save it with the verified facts for delivery retries. News and scheduled
reports use their existing model call to write their user-facing copy.

DART watches resolve the company to its official corporation ID and optionally
match filing title fragments or corrections. They capture today's known receipts
at registration and on resume, and notify when new matching receipts appear.
The alert shows the filing date and the time Motive found it.

Technical rules combine OHLCV fields, existing chart study outputs, and numeric
levels with comparisons, crosses, AND, and OR. One-minute rules check on the
minute schedule. Daily rules check every 30 minutes and use the price feed's
conservative daily finality rule after the exchange date rolls over. A technical
rule can compare a closed minute candle with a confirmed daily study.

For calculations outside that rule format, Motive can register Python after a
sample execution against recent closed candles. The script receives only the
requested price history and returns a match with numeric evidence. It runs in a
fresh network-disabled sandbox. Minute-based scripts check every five minutes,
and daily scripts check every 30 minutes. An unchanged evaluated bar needs no
additional sandbox run.

- Set `DART_API_KEY` for Korean disclosure watches. Set `SEC_EDGAR_USER_AGENT`
  to an application name and operator contact email for US filing watches.
- Set `EXA_API_KEY` for news watches. Optionally set `MOTIVE_IR_FEEDS` to a JSON
  object mapping stock symbols to trusted public HTTPS issuer RSS feeds. A news
  watch for a mapped issuer checks that feed alongside search results.
- Set `MOTIVE_PRICE_WATCHES=1` once the market data provider agreement permits
  the intended alert delivery. Price watches use the configured quote gateway.

### Public filings and existing investor questions

WebChat, invited private Telegram conversations and their research workers can search
Korean disclosures by company, filing-date window and report type with `search_filings`. Supply `readFocus`
for one objective or `questions` for up to four distinct evidence needs to
include original passages in the same call when exactly one receipt matches.
For multiple results, use `read_filing` with the selected 14-digit receipt
number to read an official source, including
the original and amended terms where the document supplies both. The tool
returns focused passages and a public DART link. A follow-up may reuse the
previous turn's receipt and evidence, then request only the missing facts.
For a multi-question read, `questionMatches` gives zero-based indices into
the returned passages. Read those candidates in context. An empty list means
that the lookup found no suitable excerpt within its budget. The full
document stays on the server.

`web_fetch` also accepts `questions` for a public page. Its indices refer to
the returned `excerpts`; a shared excerpt is included once. Query terms are
used locally to select evidence. Partial lexical matches can include
`missingTerms`, and the agent may refine an unresolved question. A fresh
price or other changing observation should still be requested from its
authoritative source for the time in question.

Both tools use the server-side `DART_API_KEY`. For local Motive development,
`pnpm dart:run -- pnpm dev` passes only that project secret from the existing
Infisical Development `/web` folder to the app, or uses the key already in the
environment. The launcher expects the local `trading-history` checkout under
your home directory, or at `MOTIVE_DART_SECRET_REPO`. Hosted deployments can
inject the same variable from their server secret manager. The tools work
independently of the background pilot setting.

Set `MOTIVE_DART_RESEARCH=1` to enable the Korean DART supply-contract pilot.
The schedule checks the official recent-filings RSS feed every ten minutes.
Its first successful poll establishes a baseline. Each authenticated WebChat
enrolls its private note scope for this environment after an eligible turn;
existing notebooks become eligible when their owner next uses that WebChat.
Later contract filings,
corrections and terminations can trigger research against an existing private
note when the issuer or a disclosed counterparty matches. The configured
model can then update the note with a verified passage and the remaining
uncertainty, or skip it. A separate decision compares the new evidence with
what WebChat has already delivered. A material change can appear once in the
original conversation, including when the user reopens it later. The message
links the official filing and supports a reply to narrow the research question.
If the earlier answer cannot be verified, the update stays in personal notes.
Delivery here means the message is available in WebChat. The DART pilot does
not send external notifications. The finite RSS window limits coverage during
outages and high filing volume.

The database also stores `workstreams`: goals, decisions, observations, and
unfinished steps the agent can recall across conversations. They are scoped to
the authenticated workspace and Eve's deployment-aware memory key. Each scope
holds up to 100 records, with the eight most recently updated active or waiting
records recalled first; older records remain searchable. Updates require the
current revision. At capacity, the agent asks which obsolete record to forget.
Forgetting removes the content and source references while retaining a tombstone
against interrupted saves; chat history is unchanged. Saving a workstream does
not start a job, create a schedule, or authorize an action. This memory slot is
available only in interactive root turns.

For an existing Vercel project, link it first with
`pnpm exec eve link --project <your-vercel-project> --non-interactive`, then
create and connect the store:

```bash
pnpm exec vercel blob create-store open-instinct-private --access private --yes --environment production --environment preview --environment development
```

Outside Vercel, set `BLOB_READ_WRITE_TOKEN` from a private Blob store. Browser screenshots use temporary files in the originating browser and expire with that session.

</details>

### Linq iMessage setup

The deploy button creates a managed line, sets `LINQ_CONNECTOR`, and attaches
the inbound webhook automatically.

Before your first sign-in, open the connector's **Vercel Connect** settings and
follow its one-time **Phone Numbers** verification instruction. Additional users
verify themselves by messaging the connector's Linq number once.
`LINQ_PHONE_NUMBER` is an optional E.164 override that adds a click-to-message
shortcut in the workspace; delivery uses the line assigned to the connector.

<details>
<summary>Attach Linq to an existing Vercel project</summary>

Link the checkout, create a line, and attach its connector for both outbound
tokens and inbound webhooks:

```bash
pnpm exec eve link --project <your-vercel-project> --non-interactive
pnpm exec vercel connect create linq --connection-method line --name open-instinct --json
pnpm exec vercel connect attach <returned-connector-uid> --project <your-vercel-project> --environment production --triggers --trigger-path /eve/v1/linq --yes
pnpm exec vercel env add LINQ_CONNECTOR production --value <returned-connector-uid> --yes
```

The create command returns the connector UID. Push a commit to the project's
connected Git repository to deploy the configuration. Repeat the attachment and
environment-variable steps for preview or development as needed. Keep
`--triggers --trigger-path /eve/v1/linq`: without them, the app can send messages
but cannot receive them.

</details>

### Web chat and Telegram

The interactive agent uses the workspace model selection or `DEFAULT_GATEWAY_MODEL` in both channels. Web chat renders replies in the browser. Telegram delivers their bubbles to the originating private chat. See [Telegram operations](docs/telegram-operations.md) for the production webhook, invitations, and checks. Telegram vault setup and import use a private Mini App on the application HTTPS origin.

### Price charts in chat

With market data configured, the main agent and research workers can call
`create_price_chart` and continue their work. To include the chart in a final
answer, attach the returned `chartId` to `send_message` or the worker's completion
result. Web chat displays the interactive chart alongside the answer and restores
it from history. A signed-in user can open their workspace's chart at
`/charts/<id>`. New charts open with price candles alone unless the request or
answer calls for a moving average, volume, or a user-specified price level. The
**차트 도구** menu lets the reader adjust the visible indicators. Annotation
boxes start visible. Drag a box to move it. Asking to see a chart again in
the same conversation reopens its original snapshot. The same browser restores
the box positions in both the chat and the full-page view.
**차트 도구 → 주석 위치 초기화** restores automatic placement.

The initial view follows the answer's analysis window. With no separate chart
period, a daily investor-flow chart uses the dates of the flow lookup behind
the answer. Panning toward earlier candles reveals stored history first and
loads older prices on demand. Moving averages and other time-series indicators
extend over the earlier candles once enough observations are available.
Requested investor-flow series follow the same
trading dates and preserve gaps for missing reports. Original annotations
remain anchored to their evidence. Select **차트 도구 → 분석 구간으로 돌아가기**
to return to the original window.

`get_investor_flow` looks up daily Korean stock net buying and selling in shares
over inclusive Seoul dates. A daily price chart can reuse the dated readings via
`investorFlow` (for example `["foreigner", "institution"]`); unavailable
readings are gaps, and the snapshot retains source update times.
`get_sector_performance` looks up a Korean or US sector's latest native period
return, by named sector or verified stock membership. A current stock chart can
attach a previously retrieved stock/sector result with `includeSectorPerformance`.
The provider's latest return has no daily sector price series. Both tools use
the existing server-side market connection. Its gateway must have the investor
trading, sector list, detail and constituent GET routes enabled.

When a quote or a specific session's close fully answers the question, the
main WebChat agent can deliver the verified lookup on the same call. The
historical path checks the exchange date and that the daily bar has closed.
The regular reply path handles comparisons, uncertain dates, and interpretation.

### Calculations in WebChat

The research worker writes Python for the user's question. For a comparison
such as “How many percentage points separated Samsung Electronics' and SK
hynix's operating margins last quarter?”, it can read the original disclosures,
check the reporting period and units, and put the figures directly in its
script. Web and filing reads label the retrieved passages so the worker can
cite a passage by reference. The server resolves the reference against the
original tool result for that research task. The answer links to the sources
used for the calculation.

For a standalone text question the coordinator can forward the original
wording with its acknowledgement. A handoff for a well-defined numerical
result can use the lower reasoning setting on the pilot model. Calculations
that encounter failed lookups or ambiguous inputs can use the normal research
budget on subsequent steps. Requests for interpretation or forecasts use the
ordinary research path.

In Telegram, a private chat or an active scheduled worker can load a public
CSV or HTML table and run Python against its original rows. For reproducible
analysis in a later turn, the research worker saves its inputs, code, sources
and result. A later worker in that same Telegram conversation can reuse them
after Telegram confirms delivery of the original result. A new conversation
has its own analysis history. Web login and Telegram owners have independent
research histories.

For a longer series, the worker can supply data files to `run_python`. It can
retrieve candles with optional RSI(14), Korean investor flows, or a table
from a public CSV or HTML page. When its URL is known, `summarize_table` and
`run_python` accept `public_table: {url, table_index?}` directly. Python
receives all selected rows including the header. If the calculation needs a
different column or script, the worker can inspect its preview and retry with
the same dataset ID. A page with multiple tables offers a catalog for choosing
its one-based table index. The import accepts up
to 4 MiB per download. On a paginated website it reads the selected page.
Results can be shown as text or a table, and dates can be used to annotate a
price chart.

For a count, sum, mean or extreme over a numeric column, the worker can use
`summarize_table` to aggregate the actual rows on the server. The saved
analysis records the selected column, filters and source. Custom calculations
can still use Python.

For requests fully answered by sourced numbers, dates or a small labeled
table, the worker can deliver its calculation in the same call. Python can
load an input file by its position with `load_rows()` or `load_rows(index)`
and return JSON with `emit(result)`. A small numeric table can include short
category columns alongside its values. The table summary can render its requested statistics in Korean
or English, including the count of excluded observations. The server uses the
saved result and source links. An unsuitable result returns to the worker.
Interpretation, charts and comparisons requiring separate evidence rows use
the research reply workflow.

When a follow-up refers to a specific completed task with one saved
calculation, the coordinator can pass its snapshot ID, procedure and input
file details with the assignment. The worker can then change the filter or
formula on its first call. It can look up earlier calculations when needed.
A request for updated figures starts a fresh lookup.

For a fresh calculation across historical daily prices, the worker can pass
up to four known instruments and one inclusive date range in `daily_prices`
with its Python code. Motive fetches those closed daily bars concurrently.
`load_rows(i)` follows the instrument order and exposes exchange-local dates
and decimal-string OHLCV. The saved inputs retain the provider, units and
actual coverage for each series.

Each Python calculation uses a fresh Vercel Sandbox with Python's standard library.
The server sends only the selected files and script, disables outbound
network access, and stops the sandbox after execution. Scripts print one JSON
value. A command has 20 seconds to finish and 32 KiB of combined output.
The market gateway credentials stay on the application server.

The server needs Sandbox access in its Vercel project. On Vercel the SDK uses
the project's OIDC identity. For a local live test, link the intended project
with `pnpm exec eve link --project <project> --non-interactive` and load its
development OIDC token into the server environment. The ordinary test suite
uses fixtures and does not require a Vercel project.

The optional `patterns` list checks double bottoms, pullbacks and breakout
retests on closed visible candles. The response includes the concrete rules,
dated evidence and candidate or confirmation timing. A match is stored in the
chart and the same evidence is available for the answer. An optional `marks`
list adds a point, ordered path, horizontal level or price band at observed
OHLC values or exact component values from a saved study. A missing anchor is
reported instead of snapping to another bar.

Within the same request, the agent can inspect the saved chart with
`inspect_chart_series`. It can read aligned OHLCV and component values at
specified bars or find local highs and lows, including when they became
observable. `annotate_price_chart` appends marks to a new copy of that chart,
using the same prices and study settings throughout. For example, one path can
connect two candle lows and another can connect the RSI readings for those
dates. The agent selects the observations and delivers the new chart ID.

The optional `indicators` list accepts up to eight requests per chart, using
the OHLCV calculators ported from
`trading-history/packages/core/src/market-data/technical-indicators.ts`.
For example, request `["rsi(period=14)", "macd"]` to compare
14-bar RSI and MACD. Periods count candles, so 14 daily bars and 14 one-minute
bars cover different time windows.

In the chart, open **차트 도구 → 지표 추가** to search all 36 indicators
by Korean name, English name or abbreviation. Selecting one calculates it from
that chart's stored candles on demand and draws it at its default settings.
Existing selections keep their periods when toggled off and on. These changes
apply to the open view. Reopening the issued chart restores its original
indicators. Indicator reads on private web charts use the same access check as
the chart itself.

| Indicator family             | Supported calculations                                                                                                                   |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Price and trend              | SMA, EMA, Bollinger Bands, envelope, price channel, Supertrend, Parabolic SAR, Ichimoku, Williams fractals                               |
| Momentum and trend strength  | RSI, stochastic, stochastic RSI, MACD, momentum, Williams %R, CCI, ADX, DMI, ROC, RMI, price oscillator, TRIX, disparity                 |
| Volatility and band position | ATR, Mass Index, Bollinger %B, Bollinger bandwidth                                                                                       |
| Volume and money flow        | OBV, VWAP, anchored VWAP, volume profile, volume oscillator, intraday intensity, accumulation/distribution line, Chaikin oscillator, MFI |

Volume profile allocates each candle's volume across price bins by its high–low
range overlap; it is a bar-based estimate. Anchored VWAP starts at the first
displayed candle. Market-data access and rights to distribute results are
separate from indicator support. See the provider's [data use policy](https://openapi.tossinvest.com/openapi-docs/faq.md).

## Google Workspace connection

OpenInstinct can use a user's Gmail, Calendar, and read-only Contacts through a
user-scoped Google OAuth grant. Vercel Connect stores and refreshes the tokens;
OpenInstinct stores only the stable user identity used to request them. Gmail
access deliberately uses `gmail.modify`, not the permanent-delete
`mail.google.com` scope.

1. In one Google Cloud project, configure the OAuth consent screen and enable
   the Gmail API, Google Calendar API, and People API.
2. Create OAuth web credentials. Add
   `https://connect.vercel.com/callback` as an authorized redirect URI, then
   download the client-secret JSON.
3. Vercel expects top-level `clientId` and `clientSecret` keys, not Google's
   nested `web.client_id` and `web.client_secret` download. Convert the download
   into a temporary file outside the repository, then create and attach the
   connector:

   ```bash
   vercel link
   google_credentials_file="$(mktemp)"
   jq '{clientId: .web.client_id, clientSecret: .web.client_secret}' /absolute/path/to/downloaded-client-secret.json > "$google_credentials_file"
   vercel connect create google --connection-method oauth --name open-instinct --data @"$google_credentials_file"
   rm -f "$google_credentials_file"
   vercel connect attach <returned-connector-uid> --project <your-vercel-project> --environment production --yes
   vercel env pull
   ```

   Never commit either credential file.

4. Set `GOOGLE_CONNECTOR_UID` to the returned UID and redeploy. The default is
   `google/open-instinct`.

Gotchas:

- Attach the connector separately to every Vercel environment that should use
  it. A production attachment does not make preview or local development work.
- The Gmail read/modify scope is restricted. A Google OAuth app in Testing mode
  only works for listed test users, and those grants expire after seven days.
  Broader distribution requires Google's OAuth verification and may require a
  security assessment.
- The scopes requested here must also be declared on the Google consent screen.
  After changing scopes or enabled APIs, disconnect and reconnect the account so
  Google issues a grant with the new access.
- The grant is keyed to the authenticated OpenInstinct user. iMessage reaches
  the same grant only when its verified phone number maps to that Better Auth
  account.
- Google Contacts search uses a provider-side lazy cache, so a contact created
  moments ago may not appear immediately.
- User-requested email and calendar operations run without an extra Eve tool
  approval. Calendar events with attendees send Google invitations.

## Link wallet

> [!NOTE]
> Link purchases are temporarily disabled. No release of
> `@stripe/link-integrations-eve` is built for eve 1.0 yet, and eve 1.0 refuses
> to load extensions built with 0.83 or earlier. Users can still connect a
> wallet. To re-enable purchases once Stripe ships a 1.0-compatible release,
> restore `agent/extensions/link.ts`, the `link__*` coordinator tools, and the
> Link purchase instructions in `agent/instructions/content/worker-coordination.md`.

Link lets users approve purchases from their own wallet. It is optional and
requires separate setup after deployment; the deploy button does not configure
it. Stripe currently supports Link Agent Wallet for US and Canadian consumers.

### Enable Link on your deployment

1. Create or sign in to a [Stripe account](https://dashboard.stripe.com/register).
   Follow [Stripe's Link OAuth registration guide](https://docs.stripe.com/agentic-commerce/agents/link-agent-wallet/oauth)
   and submit the linked **Link Agent Wallet application form**. Stripe issues
   your OAuth `client_id` and `client_secret` after registration.
2. In that application, register your exact callback URL:

   ```text
   https://<your-app-host>/api/auth/callback/link
   ```

   For local development, also register
   `http://localhost:3000/api/auth/callback/link` (or your actual local origin).
   The app's **Link wallet** page displays the callback URL for your installation.

3. Add these values in **Vercel → Project → Settings → Environment Variables**
   for each environment that will use Link, or in `.env.local` when developing:

   | Variable                 | Value                                                                             |
   | ------------------------ | --------------------------------------------------------------------------------- |
   | `LINK_CLIENT_ID`         | OAuth `client_id` issued by Stripe                                                |
   | `LINK_CLIENT_SECRET`     | OAuth `client_secret` issued by Stripe                                            |
   | `STRIPE_PUBLISHABLE_KEY` | Publishable key from your [Stripe API keys](https://dashboard.stripe.com/apikeys) |
   | `BETTER_AUTH_URL`        | Canonical app origin, such as `https://your-app.vercel.app`                       |

   Use the Stripe publishable key (`pk_…`), not a Stripe secret API key (`sk_…`).
   `BETTER_AUTH_URL` is the origin only; the registered callback adds
   `/api/auth/callback/link`. Keep the OAuth client secret in server settings;
   do not commit it or paste it into chat.

4. Push a commit to the connected Git repository to redeploy, or restart your
   local server. Vercel builds and `pnpm dev` apply the database migrations
   automatically; with an externally managed local database, run
   `pnpm db:migrate` before starting the app.

### Connect your wallet

Sign in to OpenInstinct with your phone number, open **Link wallet** in the
sidebar, and choose **Connect Link**. Approve the connection on Link's consent
screen. When you return, the page should say **Your Link wallet is connected**.
If it still says Link is unavailable, check that all three Stripe variables are
set on the deployed environment and that you redeployed after adding them.

Connecting a wallet does not approve a purchase. Each spend request requires
your approval in Link. You can connect one wallet per OpenInstinct account;
disconnect it before switching wallets. Disconnecting revokes wallet access and
leaves phone sign-in available.

<details>
<summary>Wallet authorization and access limits</summary>

The agent uses `@stripe/link-integrations-eve` with per-user Better Auth grants.
Better Auth encrypts stored grants and refreshes tokens. Agent-initiated
connection links belong to the signed-in user and expire after ten minutes;
purchase approvals use Link's original URLs.

Wallet access is available in interactive conversations, not scheduled workers
or scheduled result delivery. Spend requests do not have an additional Eve
approval step. Payment credentials can appear in stored Eve tool results; the
bundled skills instruct the agent not to repeat them in chat. The default grant
requests `payment_methods.agentic` and `userinfo:read`. Balances and transactions
require additional financial-data scopes and connected-source permissions.

</details>

<details>
<summary>Eve version and active-session compatibility</summary>

This repository pins Eve `1.0.0-rc.1`. Eve 1.0 refuses to load extensions
built with Eve 0.83 or earlier, so the Link extension is disabled until Stripe
ships a compatible release (see [Link wallet](#link-wallet)). Browser work uses
the resumable `run_browser` task: the coordinator continues a worker by its
`taskId` and stops one with `eve__task_cancel`.

Sessions started on Eve 0.69 through 0.83 move to a 1.0 deployment on their
own when they next receive a message, and Eve compacts their earlier
conversation. Sessions started on this repository's previous Eve `0.66.3`
deployment predate 0.69 and never move: keep that deployment running until
they finish, and start a new conversation for new work. A scheduled run that
was waiting for the user's answer when you deploy stores the old request
format; re-run it after the upgrade.

</details>

## Local development

Local development requires:

- Node.js 24 and pnpm 11.24.0
- Docker Desktop or another running Docker Compose installation
- Kernel credentials from a [Kernel API key](https://kernel.sh) or a linked
  Vercel Marketplace resource
- AI Gateway access from an API key or a linked Vercel project's OIDC token

First clone and install the application:

```bash
git clone https://github.com/Merit-Systems/OpenInstinct.git
cd OpenInstinct
pnpm install --frozen-lockfile
```

For fully manual setup, copy the environment template and add your Kernel and AI
Gateway keys:

```bash
cp .env.example .env.local

# Set KERNEL_API_KEY and AI_GATEWAY_API_KEY in .env.local.
```

If you already use a Vercel project, link it to pull AI Gateway access. If that
project does not have Kernel yet, the Marketplace CLI provisions the free
Developer plan, connects it to the project, and pulls its environment variables:

```bash
pnpm exec eve link --project <your-vercel-project> --non-interactive
pnpm exec vercel integration add kernel --plan FREE
```

Then start OpenInstinct:

```bash
pnpm dev
```

`pnpm dev` starts PostgreSQL from `compose.yaml`, applies the committed database
migrations, and starts the application. Stopping the development process also
stops and removes the PostgreSQL container; its data remains in the
`postgres-data` volume for the next run. Run `pnpm dev:app` when intentionally
using an externally managed database instead. If `KERNEL_API_KEY` is missing,
`pnpm dev` stops before starting Docker and points back to the recommended
Vercel flow or the manual `.env.local` setup.

To continue conversations across a development server restart, stop the
previous server and run `pnpm dev --resume` from the same checkout. It starts
Eve on a loopback port with local workflow recovery enabled and connects the
WebChat and background worker to that server. With an externally managed
database, run `pnpm dev:app:resume`; Next.js arguments such as `--port 3917`
can follow the command. If you already set `EVE_BASE_URL`, the launcher uses
that server and its recovery policy. Recovery requires retained workflow data
and snapshots; the local Eve CLI reports any runs it cannot recover.

Local development otherwise uses the same vault, Kernel browser, and AI Gateway
path as the Vercel deployment. Better Auth and vault encryption use stable
local-only defaults when their variables are unset. Vercel deployments
provision them automatically in private Blob; other production hosts require
explicit secrets.

> [!WARNING]
> This is not software intended for production use.

---

<div align="center">

Built on [Vercel](https://vercel.com) · [Kernel](https://kernel.sh) · [Linq](https://linqapp.com) · [Neon](https://neon.tech)

</div>
