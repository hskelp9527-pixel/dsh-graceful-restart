# Desktop shell watchdog companion

`dsh-graceful-restart` schedules the graceful exit. Someone still has to bring
the server back up. The DeepSeek Harness desktop shell (`desktop/main.js`)
normally **does not** restart a dead server — it only clears ownership when the
child exits, so the user must reopen the app.

This document is the companion patch for the desktop shell. It is intentionally
kept separate from the plugin because it lives in the host application, not in
the plugin tree.

## Why

When the plugin triggers a graceful exit, the desktop shell should:

1. notice the death;
2. re-probe and re-spawn `dsh web`;
3. reload the open window(s) so the UI reconnects;
4. avoid a crash loop when a freshly installed plugin breaks startup.

## Patch

Apply the following supervision logic to `E:\ObsidianWork\DeepSeekHarnees\desktop\main.js`.
It reuses the existing `probe()`, `startServer()`, `waitForServer()`,
`adoptExistingServer()`, and `killServerTree()` functions.

### 1. Add supervision state near the existing globals

```js
const WATCHDOG_INTERVAL_MS = 3_000;
const STABLE_UPTIME_MS = 60_000;
const MAX_FAST_FAILURES = 5;
const MAX_REVIVE_BACKOFF_MS = 15_000;

let quitting = false;
let gaveUp = false;
let reviving = false;
let fastFailures = 0;
let lastStartAt = 0;
```

### 2. Mark intentional kills so the watchdog stands down

```js
function killServerTree(intentional = true) {
  if (intentional) quitting = true;
  if (ownedPid === null) return;
  // ... existing taskkill logic ...
}
```

### 3. Record the start time in `startServer()`

Liveness must mean "still alive a minute later", not "answered once": `dsh web`
binds the port **before** it loads the plugin tree, so a profile that cannot
boot still satisfies `waitForServer()`. Counting failures there never counts
anything. Count the process instead — its lifetime is the only honest signal.

```js
serverProc.on('exit', () => {
  fastFailures = Date.now() - lastStartAt > STABLE_UPTIME_MS ? 0 : fastFailures + 1;
  if (serverStartedByUs) {
    serverStartedByUs = false;
    serverProc = null;
    ownedPid = null;
  }
  if (quitting) return;
  if (fastFailures >= MAX_FAST_FAILURES) {
    failPermanently(new Error('server keeps dying right after start'));
    return;
  }
  scheduleRevive();
});
```

### 4. Add the revive machinery after `ensureServer()`

```js
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function reloadWindows() {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.reload();
  }
}

function failPermanently(reason) {
  if (gaveUp) return;
  gaveUp = true;
  dialog.showErrorBox('DSH 服务无法自动重启',
    `已连续 ${MAX_FAST_FAILURES} 次拉起失败，停止自动重试。\n` +
    `请查看 ${path.join(DESKTOP_DIR, 'logs')} 下的最新日志。\n` +
    `${reason ? String(reason && reason.message || reason) : ''}`.trimEnd());
}

// Only for a spawn that never produced a process — everything that did start
// is counted by the exit handler above.
function registerReviveFailure(reason) {
  fastFailures += 1;
  if (fastFailures >= MAX_FAST_FAILURES) failPermanently(reason);
  else scheduleRevive();
}

async function reviveServer() {
  if (quitting || gaveUp || reviving) return;
  reviving = true;
  try {
    if (await probe()) {
      adoptExistingServer();
      reloadWindows();
      return;
    }
    if (fastFailures > 0) {
      await sleep(Math.min(1000 * 2 ** (fastFailures - 1), MAX_REVIVE_BACKOFF_MS));
      if (quitting || gaveUp) return;
    }
    try {
      startServer();
    } catch (error) {
      registerReviveFailure(error);
      return;
    }
    const ok = await waitForServer(START_TIMEOUT_MS);
    if (!ok) {
      // Hung rather than crashed: the kill makes the exit handler count it,
      // and the 3s heartbeat queues the next attempt.
      killServerTree(false);
      return;
    }
    reloadWindows();
  } finally {
    reviving = false;
  }
}

function scheduleRevive() {
  if (quitting || gaveUp || reviving) return;
  setTimeout(() => { reviveServer(); }, 500);
}

function startWatchdog() {
  setInterval(() => {
    if (quitting || gaveUp || reviving) return;
    probe().then((alive) => {
      if (!alive && !quitting && !gaveUp && !reviving) reviveServer();
    });
  }, WATCHDOG_INTERVAL_MS);
}
```

### 5. Start the watchdog after the first successful boot

```js
app.whenReady().then(async () => {
  if (await ensureServer()) {
    startWatchdog();
    createWindow();
  } else {
    app.quit();
  }
  // ...
});
```

## Notes

- The watchdog also covers **adopted** servers (a pre-existing DSH process on
  the port) via the 3-second heartbeat, because those have no child `exit`
  event in the desktop shell.
- If a freshly updated plugin makes the server unbootable, the loop gives up
  after 5 fast failures and shows the log path instead of spinning forever.
  "Fast failure" is measured by process lifetime, not by the port probe — a
  server that answers and then dies mid-boot is a failure, not a success.
- Sessions are fully persisted by DSH (`~/.dsh/sessions`), so an interrupted
  restart never loses conversation history.
