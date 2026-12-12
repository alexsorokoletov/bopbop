# Privacy policy: bopbop for Firefox

Last updated: 2026-12-05

The bopbop extension connects Firefox to the bopbop server that runs on your own computer. It lets an AI agent that you run (for example Claude Code, Codex or OpenCode) use the tabs that the agent opens.

## What the extension sends, and where

- The extension connects only to `ws://127.0.0.1` (ports 9433–9462). It does not connect to any other server.
- From the tabs the agent opened, the extension sends page content (text, element names, form values the agent reads), page addresses and titles, and screenshots to that local server. The local server gives them to the agent that you run. What your agent does with that data (for example, sending it to an AI provider) is controlled by the agent and its provider, not by this extension.
- The extension does not read your other tabs. Its page code runs only in the tabs that the agent opened (its "bopbop" tab group).
- To pair without a pasted token, the extension asks a small native messaging host on your computer (installed by the local server) for the pairing token.
- The extension has no analytics, no telemetry, no ads and no remote code.

## Why Firefox asks for consent at install

Firefox asks extensions to declare data that leaves the extension. bopbop declares "website content" and "browsing activity" because it sends the content, address and title of the agent's tabs to a program outside the browser: the bopbop server on your computer. That data goes to the local server only. The developer receives nothing.

## What the extension stores

- The pairing token, in the extension's local storage in your Firefox profile. The token never leaves the browser; only HMAC proofs made from it are sent to the local server.

## What the extension does not do

- It does not sell or share data with third parties.
- It does not collect personal data for the developer. The developer receives nothing from the extension.

## Contact

Open an issue: https://github.com/alexsorokoletov/bopbop/issues
