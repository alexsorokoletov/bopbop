# Idea: agent presence — cursor, page vignette, handoff

Status: parked (2026-11-28). Do after the P0 fixes (upload, artifact hang, call deadline).

The user must see what the agent does in their own Chrome, and the agent must give control back for steps
that only a person can do. Three parts, one global on/off setting.

## Setting

- One setting on the extension options page: "Show agent cursor and page edge" (default: on).
- An environment override for the server: `BBM_PRESENCE=off|on`. The extension setting wins for the user's
  own Chrome; the override is for headless and test runs.
- When off: no cursor, no vignette. Handoff still shows its card (the user must see a request for action).

## 1. Agent cursor

What: an arrow drawn in the agent tab that moves to each target before a click, hover, type or drag.
It is a drawing only. The real input stays CDP `Input.dispatchMouseEvent` at the exact target point, so
the cursor never changes where a click lands.

How to draw:
- One host element in the top layer (`popover="manual"`), closed shadow root, `pointer-events: none`,
  no id or class that page CSS can match. Put it back if the page removes it (MutationObserver), and
  after each navigation (the agent already has a world in each frame; draw in the top frame only,
  map iframe points to top-frame coordinates).
- Hide it from bopbop's own snapshot, screenshot marks and `read` (filter the host element).

Path algorithm: reuse the model from d2-coach (`~/work/ai/d2-coach/scripts/vhid/motion.py`, tests in
`test_motion.py`). It is measured against human aimed moves:
- duration from Fitts' law: `T = a + b * log2(D / W + 1)`, a in 0.07–0.12 s, b in 0.09–0.14 s, W = 20 px,
  clamped to 0.08–1.5 s;
- position along the path from a minimum-jerk profile `s = τ³(10 − 15τ + 6τ²)`, with `τ^skew`
  (skew 0.82–0.97) so the speed peaks a little before the middle;
- a quadratic Bezier path, bent sideways by `gauss(0, 0.08) × D`, control point at 40–60 % of the way;
- tremor: smoothed noise (`w = 0.8w + gauss(0, σ)`), multiplied by `sin(πt/T)` so it is zero at both ends,
  σ = min(1.2, 0.15 + 0.0006 × D);
- moves longer than 400 px overshoot by 2–6 % (chance grows with distance, at most 70 %), hold 30–90 ms,
  then a short correction (0.12–0.22 s) to the exact target;
- one seed = one path (deterministic tests); samples every 8 ms.

Changes for a browser agent:
- Speed: a demo cursor must not slow the agent. Scale the duration (default ×0.5, cap 400 ms). The
  click waits for the animation only when presence is on. Measure the cost per act step in the bench.
- Use `requestAnimationFrame` in the page, not 8 ms CDP steps. Send one message per move
  (from, to, seed), not one per sample.
- No closed loop: d2-coach corrects macOS pointer acceleration on a real cursor; a drawn cursor has none.
- Port the d2-coach unit tests: ends exactly at the target, time increases, longer moves take longer,
  durations are human scale, speed rises then falls, the path is curved, only long moves overshoot,
  same seed = same path.

Also for demos (the user's request: "show scroll and highlight with arrows and outlines"):
- `highlight` action: an outline around a ref (rounded box, 2 px, accent color) and an optional arrow
  with a short label; it stays until the next step or `clear`.
- Scroll with the cursor: the cursor moves to the scroll container first, then the page scrolls.

## 2. Page vignette

What: a thin inset glow around the agent tab while the agent works on it (2–3 px, the tab group color),
`pointer-events: none`. Gone when the session ends or the tab leaves the group. A stronger color while a
handoff waits. Same host element as the cursor.

## 3. Handoff to the user (login, 2FA, passkeys, payment)

What: a blocking tool `handoff {tab, message, timeout?}` (default 600 s). Reference design: OpenCode Browse
(`anomalyco/browse`: `presentation.rs`, `src/content/page-status.ts`).
- The tab comes forward. A card shows the page origin, the message and a Continue button (top layer,
  closed shadow root, put back if the page removes it). The vignette changes color. The toolbar badge
  shows WAIT. A system notification if the window is not in front.
- Only trusted clicks count (`event.isTrusted`). The toolbar button also continues.
- Result: `continued`, `timeout`, `closed` (tab closed) or `cancelled` (the agent's session ended).
- While a handoff waits, bopbop refuses other input steps on that tab with a clear error (OpenCode does
  not do this for Chrome tabs; we should).
- The guard (`BBM_GUARD`) can call handoff for blocked steps (Place order, Pay) instead of failing.
- The agent never sees what the user types: no snapshot diff of password fields during the handoff.
- Later: `demonstrate` (record the user's clicks and fills, not passwords, as steps for the agent).
