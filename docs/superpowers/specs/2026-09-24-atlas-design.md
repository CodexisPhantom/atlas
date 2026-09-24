# Atlas — Design Spec

**Date:** 2026-09-24
**Status:** Approved by user (section-by-section)
**Repo:** CodexisPhantom/Atlas · GitHub Project #13

## 1. Vision & product scope

Atlas is a personal AI life-ops console: a chat-first assistant with a background agent that triages email, calendar, tasks, and more — proposing actions the user approves.

**Interaction model:** main page is chat; dedicated management pages per domain; proactive agent runs behind both.

**Providers:** Gmail + Infomaniak Mail over a single generic IMAP/SMTP connector; calendars (Google Calendar via its CalDAV endpoint + Infomaniak Calendar) over a single generic CalDAV connector — no provider-specific mail/calendar APIs or OAuth (YAGNI). Connector interface abstracted so more providers plug in later. (Google requires app passwords for IMAP/CalDAV on accounts with 2FA — one Google app password covers both.)

**Agent autonomy:** draft + approve by default. Nothing leaves without user OK. Autonomy can loosen later per action type.

**AI runtime:** custom provider abstraction (not a vendor SDK). Primary: **opencode-go API**. Adapters also for Anthropic, Google, and OpenAI models. Provider/model selectable per feature (chat vs triage) from web config.

### 1.1 Feature domains

**Chat (home page)**
- Streaming conversation as primary control surface.
- Agent tools across all domains: search mail, draft/send replies, schedule events, capture tasks/notes, set reminders.
- Conversation history and pinning; selections from management pages can be injected into chat as context.

**Email** (IMAP — Gmail + Infomaniak)
- Two-way sync into local mirror (labels, threads, attachment metadata).
- AI triage: priority/urgency scoring; actionable vs newsletter vs noise.
- Per-thread summaries; batch inbox passes with suggested actions.
- Reply drafting (tone/length controls) → approval queue → send.
- Semantic + keyword search over full history.
- Suggested filters/labels; unsubscribe candidates.

**Calendar** (CalDAV — Google Calendar + Infomaniak)
- Day/week/month views over mirrored events.
- Natural-language scheduling ("find me 45m with Marie next week") → proposals → approve.
- Conflict detection; meeting-prep briefs pulled from related email.
- Draft decline/reschedule messages.

**Tasks**
- Manual capture via natural language ("remind me to call Paul Friday") plus auto-extraction from email deadlines.
- Priorities, due dates, AI-suggested next actions; surfaces in briefings.

**Notes / knowledge**
- Quick notes linked to emails, events, contacts.
- Recall queries ("what did I decide about X?") over notes + mirrored history.
- Semantic search across everything.

**Briefings**
- Morning briefing: calendar + top emails + due tasks + travel + weather snippet.
- Evening wrap / weekly review; delivered in chat + native notifications.
- Configurable contents and schedule.

**Contacts**
- Auto-built from mail history; per-contact timeline (threads, events, last interaction).
- Questions like "when did I last speak to X?"

**Reminders & utilities**
- Time-based reminders with native notifications.
- Small utilities: weather snippet in briefing, shopping list.

**Travel & tracking**
- Auto-extract flights, deliveries, reservations from email into structured records.
- Status monitoring with alerts; trip view grouping related events and documents.

**Proactive agent**
- Background loop: watch sync → triage → extract entities → draft actions → enqueue approvals.
- Approval queue: pending sends/events/tasks — approve / edit / reject, one-tap, on every surface.
- Autonomy settings per action type (default: draft + approve).
- Full audit log of every agent action via evlog.

**Connectors**
- Generic IMAP/SMTP (covers Gmail + Infomaniak mail), generic CalDAV (covers Google Calendar + Infomaniak Calendar).
- Status page, token re-auth, per-connector enable/disable.

### 1.2 App responsibilities

**Web (SvelteKit) — control center, config/admin**
- Configuration: connector setup (IMAP/SMTP accounts, CalDAV accounts), AI provider keys and model choices, agent autonomy policies, briefing schedules, approval rules.
- Statistics and insights: inbox volume trends, time-to-reply, task completion, agent activity, sync health.
- Security: session management, API/app passwords, audit-log browser, connector revoke/re-auth.

**Mobile + Desktop (both Tauri) — primary daily interaction points**
- Chat with the assistant (streaming; voice input later).
- Inbox / calendar / tasks / notes browsing and management.
- Approval flow front-and-center: push notification → tap approve/edit/reject.
- Briefings, travel cards, reminders with native notifications.
- Desktop extras: system tray, global hotkey for quick capture, OS-level notifications.
- Mobile extras: native iOS/Android builds (Tauri 2), platform push notifications, background-capable wake-word integration.
- **Voice invocation:** "Hey Atlas" wake-word → hands-free interaction (push-to-talk streams speech → server STT → same chat/agent pipeline; approvals by voice: "approve it"). Desktop uses local wake-word detection for privacy; mobile uses native platform APIs (Tauri plugins) where available, with push-to-talk as the reliable fallback.

**Server (Hono + oRPC) — owns everything**
- Connector sync engines, mirror DB, AI provider abstraction + agent loop, approval queue, audit log, job scheduler, notification dispatch (Tauri push for mobile, OS notifications for desktop).
- Single typed API consumed by every surface (SSE/WebSocket for chat streaming and live approval updates).
- Auth (Better-Auth), provider token vault.

**TUI — fast lane**
- One-shot commands from the terminal: approve/reject pending actions, quick capture (`task call Paul Friday`), peek at briefings and inbox counts.
- Future: agent job watch and device management — TUI as the ops console for Atlas-managed devices.

**Future (roadmap, not v1):** agent-driven device management — server agent gains device connectors, driven from both TUI and chat.

## 2. Architecture

**Style:** modular monolith, single server process (existing Better-T-Stack: Hono + oRPC + Drizzle/Postgres). All surfaces are API clients of one typed API.

**Frontend:** one SvelteKit codebase, two delivery targets — the **web deployment** ships the admin console (config, stats, security); the **Tauri app** (single codebase, desktop + mobile build targets) ships the primary daily-interaction surface (chat, management, approvals, voice) with native capabilities (tray, hotkey, push, wake-word). Route groups keep the surfaces cleanly split inside the shared package.

```
Surfaces: Web (admin) │ Tauri (desktop + mobile builds) │ TUI
        └──── oRPC + SSE ────┘
              │
Server        ▼
├ API routers (auth-guarded, single user)
│  ├ Chat: sessions, streaming, tool dispatch
│  ├ Approvals: queue, approve/edit/reject
│  ├ Domains: email/cal/tasks/notes CRUD
│  └ Admin: connectors, stats, audit, security
├ AI layer (custom abstraction)
│  ├ Interface: streamChat(messages, tools, providerConfig)
│  │    → text deltas + tool calls
│  ├ Adapters: opencode-go (primary), Anthropic, Google, OpenAI
│  └ Agent loop: tools → approval gate → act
├ Connectors            │ Jobs (scheduler)
│  ├ IMAP/SMTP (Gmail,  │  ├ sync mail/calendar
│  │   Infomaniak)       │  ├ agent background loop
│  └ CalDAV (Google,     │  │   (triage, extract, draft)
│      Infomaniak)       │  └ briefings, travel extraction
└───────────┬───────────┘
            ▼
   Postgres (mirror + app data, pgvector) · evlog (audit)
```

**Key mechanisms:**
- **Sync → mirror:** connectors upsert into Postgres. All reads, queries, and AI context come from the mirror; writes (send, create event) go out via provider protocols (SMTP, CalDAV), then reconcile. Schedule-based sync (1–5 min + on-demand refresh) in v1; push webhooks later.
- **AI abstraction:** minimal interface normalizing Anthropic / OpenAI / Google / opencode-go (OpenAI-compatible) wire formats. Model/provider selectable per feature.
- **Agent loop:** background job pulls new mail → triage → tools produce proposals → proposals land in approval queue (never auto-send). Approval on any surface → server executes provider action → evlog audit entry.
- **Approvals:** first-class table + SSE channel; every surface renders the same queue (TUI: one-liner approve/reject).
- **Notifications:** approval/briefing/reminder events fan out server-side — SSE to connected clients, push via APNs/FCM (Tauri mobile plugin), OS notification (desktop), terminal alert (TUI).
- **Auth:** Better-Auth with real sessions/passwords — surfaces connect remotely, no localhost trust.
- **Error handling:** connector failures → status page + exponential-backoff retry; LLM failures surfaced in chat as clear errors; agent actions idempotent via proposal IDs so retries never double-send.
- **Testing:** connector adapters against recorded fixtures; AI adapter contract tests with mocked wire formats; agent-loop integration tests with fake clock; approval-flow e2e.

## 3. Data model (Drizzle sketch)

**Mirror (provider-owned, synced):**
- `contacts` — cross-provider person identity (email, name, interaction stats).
- `mail_accounts`, `mail_threads`, `mail_messages` — headers, body, labels, flags, provider IDs (write-back), triage score, AI summary; Postgres FTS (`tsvector`) + pgvector embeddings.
- `cal_accounts`, `cal_events`, `cal_event_attendees` — mirrored events with provider IDs, recurrence.
- `travel_records` — extracted flights/deliveries/reservations (status, payload, source message).
- `sync_state` — per-connector cursor/watermark, last run, error.

**App-owned:**
- `users`, `sessions` (Better-Auth tables).
- `tasks` — title, due, priority, status, source (`manual | extracted | chat`), links to message/event.
- `notes` — content, links to message/event/contact.
- `reminders` — fire time, payload, delivery status.
- `chat_sessions`, `chat_messages`, `chat_tool_calls` — history + tool audit.
- `proposals` — approval queue: action type (`send_email | create_event | modify_event | complete_task | ...`), payload JSON, status (`pending | approved | rejected | edited | executed | failed`), actor, timestamps, unique idempotency key.
- `briefing_defs`, `briefing_runs` — schedules + rendered output history.
- `agent_settings` — autonomy policy per action type (default `draft_approve`).
- `ai_providers` — provider type, base URL (opencode-go), key reference, model mapping per feature.
- `audit_log` — evlog structured trail (actions, denials, approvals).

**Notes:** provider rows key on `(provider, account, external_id)` so sync is idempotent upsert; embeddings colocated in Postgres (no extra infra); cross-domain links by FK keep recall queries SQL-simple.

## 4. Phasing, Wiki, GitHub Project

**Phases (each becomes its own implementation plan):**

| Phase | Scope | Outcome |
|---|---|---|
| P0 — Foundations | Auth hardening, AI provider abstraction (opencode-go + 3 adapters), chat skeleton with streaming + tool dispatch, approval queue + SSE, audit log | Chat works, tools land in queue |
| P1 — Email | Generic IMAP/SMTP connector (Gmail + Infomaniak accounts), mirror sync, inbox pages, triage, search, draft→approve→send | Core email loop closed |
| P2 — Calendar | Generic CalDAV connector (Google Calendar + Infomaniak), views, NL scheduling, prep briefs | Scheduling closed |
| P3 — Agent | Background loop (triage/extract/draft), autonomy settings, TUI approve/capture | Proactive layer live |
| P4 — Tasks, Notes, Reminders, Contacts | Capture, extraction from mail, recall search | Personal-ops core |
| P5 — Briefings, Travel, Stats | Morning/evening briefs, extraction records, web dashboards | Insight layer |
| P6 — Surfaces polish | Tauri desktop tray/hotkey, Tauri mobile builds + push, voice push-to-talk + wake-word | Primary-interaction polish |
| R (roadmap) | Device-management agent, wake-word everywhere, webhook/push sync | Future |

**GitHub Wiki** (clone `atlas.wiki.git`):
```
Home — vision + page map
1. Vision & Principles
2. Architecture Overview
3. Data Model
4. Surfaces
5. Features/ (Email, Calendar, Tasks, Notes, Briefings,
              Contacts, Travel & Tracking, Reminders)
6. Agent & Approvals
7. AI Providers
8. Connectors
9. Security & Audit
10. Roadmap
```

**GitHub Project #13:** one epic issue per phase with sub-issues per feature; existing fields Status / Priority / Size used. Wiki Home links to the project.

## 5. Success criteria

- Chat can search mail, draft a reply, and queue it; approval from any surface executes the send and audit-logs it.
- Gmail + Infomaniak mirrored over IMAP; inbox pages and search answer in seconds without hitting provider servers per query.
- Background agent proposes at least triage + reply drafts with zero unsolicited sends.
- Morning briefing renders calendar + top mail + due tasks.
- Spec/plan traceability: every wiki feature page maps to phase issues in Project #13.
