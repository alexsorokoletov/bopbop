# Android mode (preview)

Start the server with `--browser android` (or set `BBM_BROWSER=android`) to use Chrome on your Android phone. The phone needs no app and no extension. The agent works in your normal Chrome, with your sign-ins, in tabs that it opens itself.

## Set up

1. Install `adb` (Android platform-tools) on your computer. macOS: `brew install --cask android-platform-tools`.
2. On the phone, turn on **Developer options**, then **USB debugging**.
3. Connect the phone with a USB data cable, unlock it, and tap **Allow** when it asks about USB debugging.
4. Add the server to your agent as in the [install steps](../prototype/README.md#install), with the command `npx -y bopbop@latest --browser android`. A different server name (for example `bopbop-android`) lets you keep your desktop Chrome server too.

Check it with `npx bopbop doctor --browser android`. If the phone has not allowed this computer, unlock the phone and tap **Allow**. If no prompt comes, tap **Revoke USB debugging authorizations** in Developer options and connect the cable again.

## Your tabs stay yours

Android has no tab groups for the agent. Chrome's debugging port shows every open tab to the computer, so bopbop filters them: the agent sees only the tabs it opened and the tabs those opened. It cannot list, read, change or close your other tabs. When the session ends, its tabs close.

USB debugging gives this computer full access to the phone. Allow it only on your own computer, and turn it off when you do not need it.

## What works

All tools work: tabs, navigate, snapshot, act, wait, read, extract, fetch, screenshot, eval, console, network, perf and emulate. Clicks are finger taps. For text fields, the phone shows its keyboard; bopbop closes it when it covers the next button.

Not available: tab group labels and sharing one of your open tabs.

Keep Chrome in front and the phone unlocked while the agent works.

## Test a local app on the phone

`adb reverse` makes a port of your computer available on the phone:

```sh
adb reverse tcp:3000 tcp:3000
```

Then ask the agent to open `http://localhost:3000`.

## Settings

| Variable | What it does |
|---|---|
| `BBM_BROWSER=android` (`--browser android`) | Use Chrome on an Android phone. |
| `BBM_ANDROID_SERIAL` | Which phone, when several are connected (the first column of `adb devices`). |
| `BBM_ADB` | Path of `adb`, when it is not on the `PATH`. |

Tested with a Galaxy S20 FE, Android 13 and Chrome 159, over USB, from macOS.
