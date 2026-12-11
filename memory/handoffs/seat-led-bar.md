# seat-led-bar

- **Agent / updated:** claude · 2026-12-11, second pass (session branch `claude/confident-darwin-4zo0kd`; not on `main`, not in the Store)
- **Goal:** Heated-seat button in the climate bar shows exactly its LEDs. Taps 1–4 light one more LED each; tap 5 turns every LED off. No full-length red bar in any state. Owner's rule: the seat button is our own drawing and we decide every pixel in it; never answer "someone else draws there".
- **Verify (from `apps/pp_engine_preview/source`):** `node --test tests/*.cjs` · `python3 -B tests/test_store_package.py` · `python3 -B tools/dev/replay-regressions.py` · `git diff --check`.
- **Last result (2026-12-11):** 233/233 Node tests · Store package test OK · replay 32 suite runs passed on source and on built `pp_engine_preview@0.2.48` / `pp-data-overlays@0.1.26` · diff check clean · same three commands also pass on Node 24.24.0 · Node 8.17.0: 60 deployed files syntax-checked + five-tap run of the painter. Baseline before the change was 225/225.

## Done
- Root cause: `strip.js` painted only LED faces and left the rest of the strip alpha 0 (0.1.20–0.1.25). A red line on the screen under the button showed through as one bar. 0.1.16–0.1.18 hid it wherever they painted, so it lies under our surface. Every seat test composed over a clean background, so the suite passed.
- Fix (Overlays 0.1.26, app 0.2.48): the seat owns rows 99–106 × all 120 columns. Heat on → opaque `#010408` strip + one 24×8 face per level the seat has (red `#ff303b` confirmed, `#363636` remaining). Off → plain strip for 3.2 s after an accepted seat tap or any level change, then fully transparent. `service.js` now returns `climate.tap()`'s answer so the strip can cover at the tap. Wake resets a pending hold.
- Tests: new `tests/seat-led-strip.cjs` (real strip + climate manager, red line held under the seat, five taps); six older seat test files and `tests/support/check-seat-frame.cjs` moved to the new contract (`0c` = covered Off on the CLI); service wiring test; wake test. 15 of 16 painter mutations are caught (survivor = redundant identical wheel frame).
- Dev tools: `tools/dev/seat-native-replay.cjs` expects the painted strip and hides a 120 px line; `replay-regressions.py` runs the new suite.
- Docs rewritten to the owner's rule: `docs/HANDOFF.md`, `docs/HEATED-SEAT-DRAWING.md`, `docs/WORKFLOW.md`, `docs/NEXT-SESSION.md`, tool README.

## Next
- **Owner's direction (2026-12-11, after the first commit):** do not rely on other projects. The IterioDev overlay may have the same kind of bug, so read it as a suspect, not as a reference; its comments about a line "under the button" are claims, not evidence. Read end to end everything about touches, heated-seat settings, and anything drawn in the seat areas, with a full team.
- In flight (results append to `seat-led-bar.log` under `## review:*` and `## read:*`): adversarial review of commit `0e3f2c3` (5 lenses, skeptics, critic); end-to-end read team A (PP strip painter, service/manager, climate worker, render path, app foreground) and team B (IterioDev overlays main, IterioDev seats/icons, other IterioDev tools, PP app data layer, rest of the PP companion).
- After the teams report: cross-examine every path that can draw a continuous red run at a seat (both tools, both stacking orders), decide whether the fix must also stop a second tool's seat buttons at the source, fix confirmed findings test-first, re-run Verify, commit, push.
- Owner decides: merge to `main` and publish 0.2.48 / 0.1.26 to `Boostedda13/PP-ID8-APPS` (this session may only push its own branch).
- On the car: five taps per seat on bright and dark dash; watch the seconds after tap 5 and the first 15 s after start/wake. Ask the owner whether IterioDev Overlays is installed and what Settings → Overlays → Hide IterioDev seat buttons reports.
- Native gate `tools/dev/seat-native-replay.cjs` still needs a real mgu-render binary (only dry-run here with a software stand-in).

## Decisions
- Unlit positions are dark gray LEDs (0.1.18 look the owner accepted while on); red-only is a one-line change if preferred.
- No permanent strip at Off: 0.1.16/0.1.17's always-on dark fill read as a black line on the car.
- Cover is timed (3.2 s, ends on the 800 ms timer) rather than tied to anything under the button, which we cannot observe.
- Did not automate "Hide IterioDev seat buttons"; the painted strip makes it unnecessary.

## Gotchas
- A seat test over a clean background passes a see-through strip. Always hold a red line under the seat.
- `theme.js` ships in both packages, so the strip colour change bumps the app too.
- `memory/handoffs/seat-led-bar.log` holds the audit and verification evidence (8 agent sections + checks).
