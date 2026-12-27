# Heated-seat and wheel drawing

## What is drawn

Each heated seat and the heated steering wheel is one BMW firmware symbol. It is red `#ff303b` at every heat level and white at 60 % opacity at Off. There is no bar, LED or backing under it. The owner asked for this on 2026-12-26, starting with Overlays 0.1.44. [Painter](../tools/pp-data-overlays/strip.js) · [Firmware symbols](../tools/pp-data-overlays/oe-icons.js)

Each seat has a 120 × 120 px surface on the 2880 × 960 center screen, at (864, 840) for the driver and (2486, 840) for the passenger. Everything outside the symbol has zero alpha. The color changes only when the car confirms a level, never on the tap itself. [Climate manager](../tools/pp-data-overlays/climate.js) · [Vehicle worker](../tools/pp-data-overlays/climate-worker.js)

One tap on a seat that is Off asks for its top level. A tap at any level asks for Off. Levels between come from BMW’s climate menu and look the same as full heat.

## If a bar still shows under a seat or the wheel

PP DATA no longer draws one, so it comes from something else. Start from a photo and the service journal. IterioDev Overlays draws its own seat button and level line at the same two seat positions. On 2026-12-11 the companion reported `IterioDev Overlays is not running` on the owner’s car.

While PP has a seat button on the screen, the companion keeps that tool’s button on the same spot switched off. It asks when its own button appears and every five seconds after that, by screen position, so a right-hand drive setting there is handled. The choice is stored by that tool and sends nothing to the car. The journal says once what a check found: `is not running`, `seat buttons are already off`, `switched off IterioDev seat buttons:` with their names, or a failure. A failure that ends with `asked to switch off` may still be applied; the next check tells. The order in which the renderer stacks two tools’ surfaces is unknown. [PP’s request to the other tool](../tools/pp-data-overlays/iterio-seats.js)

## When PP has no seat button on the screen

- The first 15 seconds after the companion starts, and after every wake of the head unit. A clock that steps back, or forward by more than ten seconds, counts as a wake.
- Until the firmware symbol has been found. A miss is retried after 5 seconds, doubling up to 300 seconds.
- While there is no valid heat report. The manager gives up on the worker after a tap unanswered for seven seconds or 6.5 seconds without a message. That removes both seats and the wheel until a new worker reports, five seconds or more later.
- While the renderer is not ready. A surface whose frame is not acknowledged for four seconds is replaced.
- While the service is stopped.

## Verification

The tests compare every byte of the submitted surface, so a bar, a dark patch or a stray pixel fails. [One tap on and off](../tests/seat-one-tap.cjs) · [Exact surface bytes](../tests/seat-alpha.cjs) · [Drawing commands, wheel included](../tests/seat-draw-commands.cjs) · [One tool per seat button](../tests/overlays-service-start.cjs) · [Request to the other tool](../tests/seat-iterio-ownership.cjs) · [Native package replay](../tools/dev/seat-native-replay.cjs)

`node tools/dev/seat-composition.cjs ITERIO_TOOL_DIR` runs the real IterioDev Overlays service in its demo mode and checks that PP’s request removes its two seat buttons and nothing else.

On the parked vehicle, tap each seat and the wheel on and off. The symbol must turn red and back to white with nothing under it. Set a lower level from BMW’s climate menu and check that it is red and that one tap turns it off.
