# Live Digital Comedy Show — Vision

**Priority:** P3 — large addition. **Do not start audience/room work until foundation is solid.**

Foundation gates (work here first): [agent_plan.md](../agent_plan.md) · [MODE_QUALITY_BAR.md](./MODE_QUALITY_BAR.md) · [FOUNDATION_NEXT.md](./FOUNDATION_NEXT.md)

**Tracking issue:** [#307](https://github.com/ford442/the_jokesters/issues/307) (blocked on Vicuna load P0 [#302](https://github.com/ford442/the_jokesters/issues/302)–[#304](https://github.com/ford442/the_jokesters/issues/304) + [#305](https://github.com/ford442/the_jokesters/issues/305)/[#306](https://github.com/ford442/the_jokesters/issues/306)).

---

## North star

Position **The Jokesters** as a **live digital comedy show**, not only a single-player toy.

| Pillar | Description |
|--------|-------------|
| **Audience mode** | Viewers vote mid-scene (topic, who speaks next, roast target) via share link or local second screen |
| **Multi-human** | One or more humans join as characters; AIs fill the rest; Director still orchestrates turns |
| **Crowd work** | Voice input + quality-gated AI responses to audience lines |
| **Laugh track / applause** | Driven by `QualityFilter` scores + audience votes |

**Architecture principle:** Keep core LLM inference on-device when possible; network only the social layer (votes, presence, room state).

---

## Technical building blocks (prerequisites)

| Block | Role | Status (repo) | Gap before live show |
|-------|------|---------------|----------------------|
| **Mode registry** | Stable mode IDs, metadata, `ModeContext` | ✅ `MODE_REGISTRY`, `validateRegistry` | Keep metadata complete; no orphan loops |
| **SceneState export** | Shareable / resumable session payload | 🟡 `EpisodeSceneState` + `.jokesters.json` export/replay | Live **session** export (in-progress scene, not just post-episode transcript); versioned schema for import across devices |
| **Reliable low-latency prerender** | No dead air between turns | ✅ `PrerenderCoordinator`, `adaptiveDepth` | Harden cancel/epoch edge cases; metrics-driven depth tuning under vote interrupts |
| **SFX** | Rimshot, applause, stings | ✅ `SfxManager`, `sfxTokens`, whitelisted catalog | Wire vote signals → SFX triggers too (quality already wired, see laugh track) |
| **Audience mesh reactions** | Visual crowd feedback | ✅ `Stage.triggerAudienceReaction` driven by `src/comedy/audienceFeedback.ts` (score→reaction, rate-limited) via `DirectorCallbacks.onAudienceReaction` | Tie to audience votes too, once party mode lands |
| **Party mode (local)** | Votes → Director, human slot, live snapshot | ✅ `src/party/`, `src/app/partyPanel.ts` | Second-screen / multi-device needs signaling |
| **Signaling** | Multi-device rooms | ❌ Not started | Optional new dependency; **not required for MVP** |

Native compile / WASM policy unchanged: [ADR 0001](./adr/0001-native-cpp-boundary.md).

---

## MVP — no server (single machine / “party mode”)

One keyboard, one screen, or a second browser tab on the same LAN — **no hosted room codes yet**.

### Already partial

- **Pass the mic / human turn injection** — chat input → `GroupChatManager.chat()`; modes use `ctx.waitForInput()` (e.g. audience heckler loop in `PerformanceMode.ts`).
- **Director instructions** — `hiddenInstruction` on turns; Silent Coach critique path in improv.
- **Crowd work + quality→SFX/mesh** — `src/comedy/audienceFeedback.ts` maps `QualityFilter` scores to cheer/neutral/groan + applause/rimshot/boo SFX, rate-limited, fired at actual speak time (works with prerender playback). Wired into `chatForAgentWithComedy`/`processTurnWithComedy` (any comedy-helper mode) and the classic improv quick-start's live + prerendered turn paths. The old keyword-sentiment `audienceReaction` dispatch in the heckler/crowd-work mode is gone — the crowd's mood now tracks whether the *joke* landed, not keyword-matching the user's own line.
- **Episode capture** — export JSON/MD, TTS-only replay (`src/episode/`).

### MVP deliverables — shipped (party mode, #307)

All local, no server, no new dependency. Code: `src/party/` (pure core) + `src/app/partyPanel.ts` (UI).

1. **On-screen vote panel** — `🎉 Party mode` under the scene buttons. Voters `A`/`B` share the screen (one ballot per voter per kind; re-tap changes, same tap withdraws). Kinds: **next speaker**, **roast target** (any cast member or *the audience*), **topic** (chips or free text, sanitized), **genre**. Ballots are tallied at the next **turn boundary** (plurality; a tie goes to the value voted first) into a `PartyDirective` (`partyVotes.ts`):
   - topic / roast → hidden instruction for that one turn (`compilePartyInstruction`), merged into `Director.getProductionInstruction` so both `ctx.processTurn` and `chatForAgentWithComedy` modes get it;
   - next speaker → honored on **rotation** turns (`Director.processTurn`, classic improv loop); fixed-speaker modes keep their speaker (their `onSpeak` is bound to that voice);
   - genre → `ProductionControls.setGenreShift` on the card (act-break sting), or a standing instruction in the classic improv loop (no card).
   `PartySession.beginTurn()` is idempotent within a turn, so votes cast *during* a turn wait for the next one.
2. **Human slot in turn order** — `🎤 My turn` queues a human; at the next boundary the show waits (45 s, then the mic goes back — no dead air) for their line from the panel or the chat box. The line enters history as `Name: "line"` and the next agent gets a “yes, and the human” hidden instruction. Works in `ctx.processTurn` modes, `chatForAgentWithComedy` modes (line prefixes the mode prompt) and the classic improv loop. Stop releases a waiting human.
3. **Laugh/applause loop** — a landed vote cheers (`applause`) through the **same** rate-limited `AudienceFeedbackDriver` as quality-scored jokes (one shared instance in `sceneController`), so votes can't stack reactions.
4. **Live-session snapshot** — `💾 Save live session` writes a normal `.jokesters.json` episode with an additive `sceneState.live` (`LIVE_SESSION_SCHEMA_VERSION = 1`: exact history, rotation index, mode/title/chaos/seed, pending ballots, standing genre, queued human). `⏯️ Resume session` restores conversation, rotation, scene arc, production card and party state, then restarts the mode loop from its top with that state (mode loops can't be re-entered mid-iteration). The plain 📥 Import → TTS replay still reads the same file.

**Prerender under interrupts:** a pending vote / queued human makes queued turns stale. The classic loop calls `PrerenderCoordinator.invalidateAndDrain()` before the live turn: epoch bump + queue/TTS-cache drop (scene stays live, unlike `cancel`), the running batch's `AbortSignal` stops `prerenderTurns` at its next generation, the current generation is interrupted, and the wait is bounded (`PRERENDER_DRAIN_TIMEOUT_MS`). Refills are skipped while a change is pending and never start beside a still-running stale batch; a refill only releases its own slot.

**Out of scope for MVP:** room codes, WebRTC, Twitch, OBS layouts, cloud sync of live votes.

---

## Later (hosted / broadcast)

- Hosted room codes + lightweight signaling (WebSocket or WebRTC data channel)
- OBS browser source layout (vote overlay, lower thirds, speaker spotlight)
- Twitch extension or similar for remote audience votes
- Multi-human with distinct identities across devices

### Libraries to evaluate (social layer only)

| Option | Notes |
|--------|--------|
| [PartyKit](https://www.partykit.io/) | Durable rooms, good fit for vote fan-out |
| Cloudflare Durable Objects | Same class of problem; ops on CF stack |
| [LiveKit](https://livekit.io/) | Heavier; consider if voice/video humans matter |

Evaluate when MVP party mode proves the instruction/vote UX. Do not pull a signaling dependency until local vote injection is shippable.

---

## Relationship to existing roadmap

Older roadmap bullets (“audience simulation”, “audience voting”) are **superseded by this doc** for sequencing and scope. Implementation order:

1. Foundation (registry, comedy wiring, prerender, export, SFX) — **now**
2. MVP party mode (votes → Director, laugh track wiring) — **P3 entry**
3. Hosted rooms + broadcast overlays — **after MVP**

See also: [ROADMAP.md](./ROADMAP.md) (general backlog), [plan.md](./plan.md) (UI/mode ideas).

---

## Success criteria (MVP done)

- [x] Two people at one machine: one runs scene, one taps votes; Director visibly steers within 1 turn (`tests/unit/directorParty.test.ts`).
- [x] Human line via chat (or the panel) appears in history and gets an agent response; comedy-helper modes keep their quality gate. *Mic input is not wired to the slot yet.*
- [x] Strong joke (high `QualityFilter` score) triggers applause SFX + audience mesh cheer without manual keyword rules (`src/comedy/audienceFeedback.ts`).
- [x] Scene can be exported mid-show and resumed (`sceneState.live`, schema above); the same file still imports for TTS replay.
