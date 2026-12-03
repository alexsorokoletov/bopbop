# Contributing to bopbop

Thank you for your interest. bopbop controls the user's own signed-in browser. Because of this, every change gets a careful review, and every pull request must start with a plan.

## 1. Start with a plan

Before you write code, add a plan file to your pull request: `docs/plans/<short-name>.md`. Copy [docs/plans/TEMPLATE.md](docs/plans/TEMPLATE.md). A pull request without a plan file will not get a review.

The plan tells what you change and why. Write it so that a reviewer can check the code against it. Keep it short: one page is usually enough.

The plan must include:

- **Problem**: what goes wrong today, with steps to reproduce or a link to an issue.
- **Change**: what you change, in which files, and how the behaviour changes for the agent and for the user.
- **Not in scope**: what you do not change.
- **Security and privacy**: the new access that the change needs, or "none". Name each item: new CDP methods, new extension permissions, new network hosts, access to cookies, storage, files or credentials, changes to guards (`BBM_ALLOW`, `BBM_GUARD`, upload roots, pairing).
- **Tool surface**: changes to tool names, parameters or descriptions, and the change in tool-definition tokens (the budget is 3,500).
- **Tests**: the tests that fail before the change and pass after it.
- **Risks**: what can break, and how you checked it.

For a large change, open an issue with the plan first, and wait for agreement before you write code.

## 2. Make the change

- Follow the plan. If the plan must change, update the plan file in the same pull request.
- Write the failing test first, then the fix (red, then green).
- Keep the pull request small and about one thing. Do not include unrelated refactors, formatting or dependency changes.
- Do not add dependencies, network calls or extension permissions that the plan does not name.
- Setup, modes and tests: see [DEVELOPMENT.md](DEVELOPMENT.md).

## 3. Before you open the pull request

```bash
cd prototype
npx tsc --noEmit -p .
npm test
npm run test:extension
```

All must pass. In the pull request description, link the plan file and give the test results.

## Review

Each pull request gets a code review and a security review against its plan. A change that does more than its plan says, or that adds access that the plan does not name, will be sent back.
