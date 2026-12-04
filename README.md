<div align="center">
  <img src="assets/icon.png" alt="HyperCalendarBot" width="160" />
  <h1>HyperCalendarBot</h1>
  <p>AI-powered Telegram calendar assistant with voice replies, image rendering, and smart intent learning</p>
</div>

---

## What it does

A Telegram bot that manages your personal and group calendars through natural language. Type "Remind me about standup tomorrow at 10am" — the bot parses it, stores it, and reminds you when the time comes. Everything runs through a 3-layer pipeline: pre-approved intent matching (no AI cost, instant response) → Anthropic (Claude) SDK agent → intent learning from successful interactions.

**Languages**: English and Russian.

## Features

### Calendar & Events
- Full event CRUD — create, edit, delete, list
- Recurring events (rrule: daily, weekly, monthly, custom)
- Multi-day events, all-day events
- Smart natural language parsing (EN/RU)
- Free slot search across your calendar
- Import/export (iCal format)
- Public holidays for ~150 countries

### AI Agent
- Anthropic SDK streaming agent with 40+ tools (model configurable via `AI_MODEL`)
- Up to 15 tool-use rounds per message
- Intent learning: after each AI interaction a fast model extracts a reusable pattern; admin approves it → future identical requests skip AI entirely (instant response, zero API cost)
- System prompt adapts to user context (timezone, language, secretary access, group mode)

### Notifications & Reminders
- Telegram message reminders
- Optional **voice call reminders** via MTProto P2P calls (Pyrogram + patched ntgcalls) — needs the MTProto service tier (see below)
- Voice replies — TTS: Kokoro-82M (HuggingFace) or Silero (local) → Google TTS fallback
- STT: Whisper via HuggingFace (voice messages) + Deepgram Nova/Flux streaming (live calls)
- BullMQ job queues (Redis) — reminders survive bot restarts

### Calendar Views
- Calendar images rendered by Playwright: daily agenda, weekly overview, monthly calendar, event cards, conflict schedules
- Background rendering via BullMQ worker (Redis)

### Sharing & Collaboration
- Event sharing with invite links
- Secretary access — delegate calendar management
- Group calendar mode for teams and families
- Event proposals with voting

### Integrations
- Google Calendar bidirectional sync (OAuth 2.0)
- Birthday tracking with automatic reminders (auto-sync from Telegram profiles with the MTProto service tier)
- Timezone detection via geolocation (city name or GPS)

## Architecture

### Current message pipeline

```
Telegram message
      │
      ▼
┌─────────────────────┐
│  FeedbackRouterLayer│  ─── admin feedback thread replies
└─────────┬───────────┘
          │
          ▼
┌─────────────────────┐
│  IntentMatcherLayer │  ─── regex/keyword match → direct execution (no AI)
└─────────┬───────────┘
          │
          ▼
┌─────────────────────┐
│   AiAgentLayer      │  ─── CalendarBotAgent (configured provider chain, streaming)
└─────────┬───────────┘
          │
          ▼
     IntentLearner    ─── extracts intent candidate (AI_MODEL) → admin approval
```

### Current stack

- Runtime: [Bun](https://bun.sh) (no Node.js)
- Bot framework: [GramIO](https://gramio.dev) + `@gramio/scenes`
- AI: configurable SMART and FAST provider chains (`AI_SMART_CHAIN`, `AI_FAST_CHAIN`) with Anthropic Claude, z.ai, Hugging Face and optional OpenRouter; models are configured per provider
- Database: `bun:sqlite` WAL mode
- Queue: BullMQ on Redis
- Calendar rendering: Playwright
- Sync: Google Calendar API
- Voice: Kokoro/Silero/Google TTS, Whisper STT; optional calls via Pyrogram + ntgcalls (patched) and Deepgram STT
- Telegram MTProto (Pyrogram): per-user `/connect_telegram` sessions and the optional service tier
- Linting: Biome

### Target operation architecture

The [architecture implementation programme](https://github.com/alex-mextner/HyperCalendarBot/issues/1062) keeps the modular monolith and the existing stack. This diagram describes the migration target. Shared durable operation records, transactional outbox delivery and mandatory sender policy are tracked migration work; the [4 December revision](docs/plans/2026-12-04-architecture-reliability.md) distinguishes existing safeguards, repairs and remaining gaps.

```mermaid
flowchart TD
    Telegram["Telegram commands and buttons"] --> Operations
    Intents["Approved intents"] --> Operations
    AI["AI tools"] --> Operations
    GoogleInput["Google changes"] --> Operations
    Operations["Application operations and authorization"]

    subgraph Transaction["One SQLite transaction"]
        direction LR
        Calendar["Calendar and reminder state"]
        Result["Operation identity and result"]
        Outbox["Required integration effects"]
    end

    Operations --> Calendar
    Operations --> Result
    Operations --> Outbox
    Outbox --> Dispatcher["Outbox dispatcher"]
    Dispatcher --> Queue["BullMQ and Redis"]
    Queue --> GoogleWorker["Google worker"]
    Queue --> TelegramWorker["Telegram worker"]
    Queue --> ReminderWorker["Reminder delivery"]
```

The transaction commits local state and the obligation to perform each external effect together. Workers make external calls afterward and persist their results in subsequent transactions; the database transaction never waits on a network request.

- Commands, buttons, intents and AI tools use the same application operation and permission checks. The authenticated initiator, calendar owner, requested sender and reply destination remain distinct.
- Each operation and effect keeps its identity through retries and restarts. Dispatch leases, retry counts and operation age are bounded; queue acceptance and external completion are separate states.
- A worker acknowledges only the version it sent. A delayed success cannot mark a newer edit synchronized, and external event IDs remain available until deletion is confirmed.
- Delivery records the actual sender and distinguishes service acceptance, definite failure, a required reconnection and an unknown result. An unknown result does not authorize another send or a different sender.
- User confirmations reflect committed, pending, synchronized and uncertain work. Administrator quota reports identify the affected account and the [observed fallback outcome](https://github.com/alex-mextner/HyperCalendarBot/issues/1061), without exposing credential values or sending account diagnostics to ordinary users.

See the [implementation order and linked follow-ups](https://github.com/alex-mextner/HyperCalendarBot/issues/1062) and the [Google push recovery contract](docs/reference/google-push-recovery.md).

## Quick Start

### Prerequisites

- [Bun](https://bun.sh) >= 1.3
- Redis
- Python 3.12 + uv (for `/connect_telegram`, Silero TTS and the optional MTProto service tier)

### Install

```bash
bun install
```

### Configure

Copy `.env.example` to `.env` and fill in the values. The example file contains descriptions for all options.

#### Administrator quota reports

Optional account labels make [quota and fallback reports](https://github.com/alex-mextner/HyperCalendarBot/issues/1061) identify the credential that actually failed:

| Optional metadata | Credential identified |
| --- | --- |
| `CLAUDE_ACCOUNT_EMAIL` | `CLAUDE_API_TOKEN`, original slot #1 |
| `CLAUDE_ACCOUNT_EMAIL2` | `CLAUDE_API_TOKEN2`, original slot #2 |
| `ZAI_ACCOUNT_EMAIL` | `ZAI_API_KEY`, slot #1 |
| `HF_ACCOUNT_EMAIL` | `HF_TOKEN`, slot #1 |
| `OPENROUTER_ACCOUNT_EMAIL` | `OPENROUTER_API_KEY`, slot #1 |

Set these values only to already known account emails. The bot does not look them up or infer them from credentials. When a label is absent or invalid, the report uses the original configuration slot; removing the first Claude credential does not renumber the second. Reports never include an API key or its fragments. The displayed route contains the transport protocol and a sanitized hostname, without URL credentials, path or query.

Account diagnostics go only to a valid `BOT_ADMIN_ID` private chat. If that destination is absent or invalid, the bot does not redirect the report to a user or group. One notice groups the newly failed accounts in the first bounded request round and reports the actual fallback provider, model and account that returned a usable response, or an unconfirmed or unavailable fallback. A provider response does not by itself confirm a calendar change or invitation delivery.

The durable incident suppresses repeated notices across retries and restarts. An uncertain Telegram acknowledgement is retained as uncertain instead of blindly resending. A provider-supplied reset time is shown with its timezone when known; an unknown reset remains unknown. A retry cooldown is not a guaranteed quota renewal, and a timer alone does not prove recovery.

### Run

```bash
bun run src/index.ts
```

### Python Setup (optional)

`/connect_telegram` (a user sends invitations from their own Telegram account) and Silero TTS run Python
scripts from `venv/`.

```bash
uv venv --python 3.12 venv
uv pip install -r pyproject.toml --python venv/bin/python
```

### MTProto Service Tier (optional)

A dedicated service Telegram account enables @username resolution for people who never started the bot,
profile lookup, group member listing, birthday auto-sync and voice call reminders. It never sends
messages — invitations go Bot API → the inviter's own `/connect_telegram` session → a deep link to the
inviter. The tier is off unless `MTPROTO_SERVICE_USER_ID` is set and `scripts/check-session.py` confirms
the session belongs to exactly that account; startup logs `MTProto service tier enabled` or
`MTProto service tier disabled` with the reason. Telegram may block such accounts.

```bash
# Voice calls only: build patched ntgcalls (~5 min, needs ~5 GB RAM); the patch fixes silent audio in v2.1.0
./scripts/build-patched-ntgcalls.sh python3.12 venv

# Authorize the service account (one-time interactive; creates data/voice_caller.session;
# needs MTPROTO_API_ID / MTPROTO_API_HASH exported — the script has no built-in credentials)
venv/bin/python scripts/pyrogram-auth.py
# then set MTPROTO_SERVICE_USER_ID (+ DEEPGRAM_API_KEY for live calls) in .env
```

## Development

```bash
bun run src/index.ts     # start the bot
bun test test/<one>.test.ts   # run one test file
bun run lint             # Biome lint check
bun run lint:fix         # auto-fix lint issues
bun run format           # format with Biome
```

### Database

Migrations run automatically on startup (`src/database/migrations.ts`). All database access goes through repositories in `src/database/repositories/`. Never write raw SQL outside of repositories.

### Adding an AI Tool

1. Add tool schema to `src/services/ai/tools.ts`
2. Add handler to the appropriate file in `src/services/ai/tool-handlers/`
3. Register dispatch in `src/services/ai/tool-executor.ts`
4. Write tests in `test/services/ai/tool-handlers/`

### Workers

For periodic tasks, always use BullMQ repeating jobs — never `setInterval` or `setTimeout`. Repeating jobs survive restarts and are observable in the queue.

Main queues: `image-render`, `bot-tasks`, and `call-reminders` (only when the MTProto service tier is enabled).

### Patching Library Types

When a dependency ships incorrect TypeScript types, the response is **not** `as unknown as ConcreteType` or `as any`. The correct workflow:

1. **Identify the exact type deficiency** — wrong property names, missing union members, incorrect parameter types.
2. **Fix at the source** — create a minimal reproduction, then open an issue + PR upstream.
3. **Patch locally until the fix merges**:
   - Use `patch-package` to commit the diff alongside your source:
     ```bash
     bunx patch-package <package-name>   # generates patches/<package-name>+<version>.patch
     bun add --dev patch-package
     # add "postinstall": "patch-package" to scripts in package.json
     ```
   - Or pin a fork/branch in `package.json` + `overrides`:
     ```json
     "overrides": {
       "<package-name>": "github:your-org/fork#fix-branch"
     }
     ```
4. **Do not leave `as unknown as` in the codebase** — it bypasses all type checks and hides the real problem.

Once the upstream PR is merged, remove the patch/override and bump the version.

## Testing

For owner/agent workflows, follow [Test placement and heavy work](AGENTS.md#test-placement-and-heavy-work): full suites, coverage, adversarial and mutation tests run only in established CI or an authorized RunPod workflow. Owner/agent local checks are limited to one bounded test file; manual SSH/server full-suite runs are not a fallback. This placement policy is scoped to the managed owner/agent workflow, not a restriction on contributors' own development environments.

```bash
bun test test/services/intent/intent-learner.test.ts       # single-file example
```

TDD is required: write a failing test first, confirm it fails for the right reason, then implement.

## Project Structure

```
src/
├── bot/
│   ├── commands/       # command handlers (/add, /week, /settings, ...)
│   ├── pipeline/       # message routing layers
│   └── scenes/         # multi-step wizards (add-event, timezone, ...)
├── config/             # constants, i18n strings, environment
├── database/
│   ├── migrations.ts   # sequential schema migrations
│   └── repositories/   # data access layer
├── services/
│   ├── ai/             # agent, tools, tool-executor, tool-handlers
│   ├── event/          # CRUD, recurrence, formatters
│   ├── google/         # Calendar sync, OAuth
│   ├── holiday/        # date-holidays, SQLite cache
│   ├── intent/         # IntentMatcher, IntentLearner
│   ├── sharing/        # invitations, proposals, secretary
│   └── voice/          # TTS, STT, call scheduling (calls need the MTProto service tier)
├── utils/              # telegram helpers, date utils, crypto
└── worker/             # BullMQ job definitions and processors
scripts/
├── *.ts                # development utilities
├── *.py                # Python scripts (MTProto service tier, /connect_telegram, Silero TTS, release tooling)
└── *.sh                # build and deploy scripts
docs/
├── specs/              # feature specifications (00-08 + recent)
└── plans/              # implementation plans
```

## Specs

Feature specifications live in `docs/specs/`:

| File | Covers |
|------|--------|
| `00-common-architecture.md` | Stack, conventions, sub-project registry |
| `01-core-bot-event-model.md` | Event CRUD, commands, timezone |
| `02-ai-agent.md` | Claude agent, tool execution |
| `03-google-calendar-sync.md` | Google Calendar OAuth + sync |
| `04-notifications.md` | Reminders, push, scheduling |
| `05-image-generation.md` | Calendar image rendering |
| `06-sharing-social.md` | Invitations, group calendars |
| `07-voice-calls.md` | Voice call reminders (MTProto service tier) |
| `08-holidays.md` | Holiday subscriptions |

## License

Private repository.

## Intent seed catalogue

[Предустановленные сценарии и методика сравнения с БД](docs/intent-catalogue.md). Read-only catalogue generation never applies the seed; examples and diagnostics are derived from the same pure source data.

## Intent catalogue (generated source documentation)

[Browse the full intent catalogue and current-seed status in GitHub](docs/intents/README.md).
Run `bun run docs:intents` to regenerate Markdown/HTML/JSON; `bun run docs:intents:check` and the normal test suite detect stale output. Private DB/history snapshots are never required for a public build.

## Intent seed KPI gate

Seed revision 6 answers a rule-eligible request with a rule. The AI turn after a rule answer is by design and stays; the rule's answer is held to the response-quality rubric (≥ 95% on real answers). Its coverage is measured on real, scrubbed message history (point estimate, 95% interval printed beside it; the held-out split is small and no longer pristine) with a synthetic split as a second audit: `bun --no-env-file scripts/benchmark-intents.ts --gate`. A deploy activates the seed only when the committed `docs/intents/kpi-gate.json` passes for exactly that seed; roll back with `scripts/intent-revision.ts rollback`, watch it with `scripts/intent-rule-monitor.ts`. See [docs/intents/engine.md](docs/intents/engine.md) and [docs/intents/model-history/README.md](docs/intents/model-history/README.md).
