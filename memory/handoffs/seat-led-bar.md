# seat-led-bar

- **Agent / updated:** claude · 2026-12-11, third pass (session branch `claude/confident-darwin-4zo0kd`; not on `main`, not in the Store)
- **Goal:** Heated-seat button in the climate bar shows exactly its LEDs. Taps 1–4 light one more LED each; tap 5 turns every LED off. No full-length red bar in any state. Owner's rules: the seat button is our own overlay and we decide every pixel in it; never answer "someone else draws there"; do not rely on other projects' comments, read and run the code (the IterioDev overlay may have the same bug).
- **Verify (from `apps/pp_engine_preview/source`):** `node --test tests/*.cjs` · `python3 -B tests/test_store_package.py` · `python3 -B tools/dev/replay-regressions.py` · `git diff --check`.
- **Last result (2026-12-11, working tree of the second fix commit):** 251/251 Node tests on Node 22.23.5 and Node 24.24.0 · Store package test OK · replay 32 suite runs passed on source and on built `pp_engine_preview@0.2.48` / `pp-data-overlays@0.1.26` · diff check clean · Node 8.17.0: 60 deployed files parse, five-tap painter run and the hide request run · `tools/dev/seat-composition.cjs` against the real IterioDev Overlays 0.5.0 service in demo mode: its two heat buttons removed, the other seven images kept.

## Done
- First commit `0e3f2c3`: the seat paints its whole LED strip (opaque `#010408` + lit `#ff303b` / unlit `#363636` LEDs while on; plain strip for a hold at Off; clear at settled Off).
- Full end-to-end read ordered by the owner (10 readers, file-disjoint, every line, code executed; sections `## read:*` in the log) plus adversarial review of `0e3f2c3` (5 lenses, 2 skeptics; `## review:*`).
- Finding that changed the fix: PP alone never draws more than a 24 px LED at a seat. The only other code in the repo that draws in those rows is the IterioDev Overlays tool: seat buttons on by default at the same two spots, level line on rows 99–104, claims the touches, never yields. Under PP 0.1.25's see-through strip its three segments + PP's LEDs = one 120 px band at 3 and 4 LEDs (the reported picture). PP only hid it on a manual Settings button, never re-checked.
- Second commit: (1) the service keeps that tool's button off for every seat PP shows (on strip `ready`, when a seat appears, every 5 s; serialised with the Settings button; logged once per change or distinct failure); (2) status parsing needs only `settings.show`, so other versions of that tool work; (3) the strip stays painted while the seat's request is open in the manager (`climate.pending(key)`), not just 3.2 s from the tap; (4) a surface replaced after a renderer stall keeps its hold; (5) tests: honest display double (show/close), late answer, refused tap, hold length, limit of the hold, shortcut branch of the service callback, wheel press look, checker CLI `2/3`, `0c/3`.
- Docs rewritten: `docs/HANDOFF.md` (status, what the code established, corrected history, open owner decisions), `docs/HEATED-SEAT-DRAWING.md` (who can draw at a seat, when PP has no seat button), `docs/WORKFLOW.md`, `docs/NEXT-SESSION.md`, both READMEs.

## Next
- Owner decides: (a) merge to `main` and publish 0.2.48 / 0.1.26 to `Boostedda13/PP-ID8-APPS`; (b) painted strip vs clear strip (lit LEDs only) vs a Settings switch between them; (c) whether the one-level wheel's single 117 px bar should become one LED.
- Owner checks on the car: is IterioDev Overlays installed; what Settings → Overlays → Hide IterioDev seat buttons answers on the current version; after 0.1.26, journal line `switched off IterioDev seat buttons`, five taps per seat, the seconds after tap 5, first 15 s after wake with heat on.
- Native gate `tools/dev/seat-native-replay.cjs` still needs a real mgu-render binary; review finding tests/f8 (advance a step between tap and answer, assert exact state sequence) is not done.
- Not done, by decision: display doubles in `seat-alpha`, `seat-composition`, `seat-fourth-tap` still ignore show/close; the hold uses the wall clock (a forward step under 10 s ends it early); no cover for heat switched on away from the button until its report is drawn.

## Decisions
- One tool per seat button is enforced automatically. It changes a stored setting in the other tool (`show[seat.heat] = 'off'`), only for seats PP shows, only while PP's strip is `ready`.
- Painted strip kept as the default because it also covers anything else under the button, which cannot be checked from the repo. It is NOT an owner-accepted look: earlier handoffs record a black backing, dim blocks at Off and a black line across unused positions as failing the owner's visual check (correction of the earlier note here).
- Did not hide the other tool's wheel button or shortcuts (same overlap exists there; outside the seat request).

## Gotchas
- A seat test over a clean background passes a see-through strip. Hold a red line under the seat.
- The renderer and its client library are not in the repo: stacking order of two tools and who gets a doubly claimed touch are unknown. Do not write either as fact.
- The mock clock runs timer callbacks at the end time of a tick; offset tests must tick the offset after the event, not before.
- `theme.js` ships in both packages, so the strip colour change bumps the app too.
- `memory/handoffs/seat-led-bar.log` holds all evidence: `audit:*`, `verify:*`, `read:*` (10), `review:*` (5 lenses, 2 verifiers, critic), `fix:*`.
