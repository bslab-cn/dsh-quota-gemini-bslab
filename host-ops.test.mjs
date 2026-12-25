import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import {
  compareVersions,
  parseUpdaterFeedYaml,
  extractVersionFromFilename,
  buildDetachedRestartScript,
  createHostOpsController,
  isShutdownInterruptEvent,
  consumeRestartResumeCheckpoint,
  readInstalledAppInfo,
  clearInfoPlistVersionCache
} from "./host-ops.js";

test("compareVersions handles rc and stable versions accurately", () => {
  assert.equal(compareVersions("0.2.2-rc.5", "0.2.2-rc.5"), 0);
  assert.equal(compareVersions("0.2.2-rc.6", "0.2.2-rc.5"), 1);
  assert.equal(compareVersions("0.2.2", "0.2.2-rc.5"), 1);
  assert.equal(compareVersions("0.2.3", "0.2.2"), 1);
  assert.equal(compareVersions("0.2.2-rc.4", "0.2.2-rc.5"), -1);
});

test("parseUpdaterFeedYaml parses stable-mac.yml and rejects HTML fallback", () => {
  const sample = `
# dsh-feed-origin: stable
version: 0.2.3
files:
  - url: https://download.deepseek.com/dsh-desk/bin/mac-arm64/stable/deepseek-harness-0.2.3-mac-arm64.zip
    size: 362851939
releaseDate: '2026-12-07T08:00:00.000Z'
`;
  const parsed = parseUpdaterFeedYaml(sample);
  assert.equal(parsed?.version, "0.2.3");
  assert.equal(parsed?.size, 362851939);
  assert.equal(parsed?.releaseDate, "2026-12-07T08:00:00.000Z");
  assert.match(parsed?.url || "", /deepseek-harness-0\.2\.3-mac-arm64\.zip$/);

  assert.equal(parseUpdaterFeedYaml("<!doctype html><html><body>404</body></html>"), null);
});

test("extractVersionFromFilename extracts rc and release versions", () => {
  assert.equal(extractVersionFromFilename("deepseek-harness-0.2.2-rc.5-mac-arm64.zip"), "0.2.2-rc.5");
  assert.equal(extractVersionFromFilename("deepseek-harness-0.3.0-mac-arm64.zip"), "0.3.0");
});

test("buildDetachedRestartScript contains graceful quit, exact main PID handling, relaunch and verify pass", () => {
  const script = buildDetachedRestartScript({ appPath: "/Applications/DeepSeek Harness.app", mainPid: 27344 });
  assert.match(script, /tell application "DeepSeek Harness" to quit/);
  assert.match(script, /TARGET_PIDS="27344"/);
  assert.match(script, /open -g -a '\/Applications\/DeepSeek Harness\.app'/);
  assert.match(script, /open -g -n -a '\/Applications\/DeepSeek Harness\.app'/);
  const preflight = script.indexOf('[ -x "$EXACT_BIN" ]');
  assert.ok(preflight >= 0 && preflight < script.indexOf("osascript"));
  assert.match(script, /Desktop main process missing after two launch attempts/);
  assert.match(script, /if \[ -z "\$\(find_main_pids\)" \]; then/);
  assert.doesNotMatch(script, /pgrep -x/);
});

test("desktop restart drops Electron worker mode and IPC without changing the host environment", () => {
  const fakeApp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-restart-env-"));
  const flags = {
    ELECTRON_RUN_AS_NODE: "1", ELECTRON_NO_ASAR: "1", NODE_CHANNEL_FD: "3",
    NODE_CHANNEL_SERIALIZATION_MODE: "json", NODE_UNIQUE_ID: "1", DSH_CLIENT_VERSION: "test"
  };
  const prior = Object.fromEntries(Object.keys(flags).map(k => [k, process.env[k]]));
  const captured = [];
  const c = createHostOpsController({
    appPath: fakeApp, resumeQueuePath: null, autoResumeConfigPath: null, displaySleepConfigPath: null,
    displaySleepPollMs: 0, resumeBootDelayMs: -1, includeWebGeminiQueue: false,
    resolveMainAppPidFn: () => null,
    spawnImpl(cmd, args, opts) {
      captured.push({ cmd, args, opts });
      return { unref() {} };
    }
  });
  try {
    Object.assign(process.env, flags);
    assert.equal(c.triggerRestart({ force: true }).scheduled, true);
    assert.equal(captured.length, 1);
    const { cmd, args, opts } = captured[0];
    assert.equal(cmd, "/bin/sh");
    assert.equal(args[0], "-c");
    assert.equal(opts.detached, true);
    for (const key of Object.keys(flags)) {
      assert.equal(Object.hasOwn(opts.env, key), false, key);
      assert.equal(process.env[key], flags[key], key);
    }
    for (const key of ["HOME", "PATH", "LANG", "HTTPS_PROXY", "NO_PROXY"]) {
      assert.ok(opts.env[key] === process.env[key], key);
    }
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    c.dispose();
    fs.rmdirSync(fakeApp);
  }
});

test("createHostOpsController blocks restart when sessions active unless forced, and throttles repeats", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-host-ops-"));
  const fakeApp = path.join(tmpDir, "DeepSeek Harness.app");
  fs.mkdirSync(path.join(fakeApp, "Contents", "Resources"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeApp, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleShortVersionString</key><string>0.2.2-rc.5</string>
</dict></plist>`
  );
  fs.writeFileSync(
    path.join(fakeApp, "Contents", "Resources", "app-update.yml"),
    "url: https://example.com/feeds/\nchannel: stable\n"
  );

  const spawned = [];
  let now = 1_700_000_000_000;
  const fakeCtx = {
    sessions: new Map([
      ["s-busy", { id: "s-busy", status: "running" }],
      ["s-idle", { id: "s-idle", status: "idle" }]
    ])
  };
  const controller = createHostOpsController({
    ctx: fakeCtx,
    appPath: fakeApp,
    cacheDir: path.join(tmpDir, "cache"),
    nowFn: () => now,
    spawnImpl: (cmd, args, opts) => {
      spawned.push({ cmd, args, opts });
      return { unref() {} };
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => "version: 0.2.3\nreleaseDate: '2026-12-07T08:00:00.000Z'\n"
    })
  });

  const status = await controller.getStatus({ checkUpdate: true });
  assert.equal(status.ok, true);
  assert.equal(status.currentVersion, "0.2.2-rc.5");
  assert.equal(status.latestVersion, "0.2.3");
  assert.equal(status.hasUpdate, true);
  assert.equal(status.activeSessions.count, 1);

  const blocked = controller.triggerRestart({ force: false });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.code, "ACTIVE_SESSIONS");
  assert.equal(spawned.length, 0);

  const forced = controller.triggerRestart({ force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.scheduled, true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].opts.detached, true);

  const throttled = controller.triggerRestart({ force: true });
  assert.equal(throttled.ok, true);
  assert.equal(throttled.alreadyScheduled, true);
  assert.equal(spawned.length, 1);

  // Test UI reload broadcast
  const chunks = [];
  const fakeRes = {
    writeHead() {},
    write(chunk) { chunks.push(chunk); },
    end() {}
  };
  const fakeReq = { on() {} };
  controller.handleReloadStream(fakeReq, fakeRes);
  const reloadRes = controller.triggerUiReload("test");
  assert.equal(reloadRes.ok, true);
  assert.equal(reloadRes.notifiedClients, 1);
  assert.ok(chunks.some((c) => c.includes("event: reload")));

  // Test slash command status
  const cmdRes = await controller.handleSlashCommand({ rawInput: "status" });
  assert.equal(cmdRes.kind, "success");
  assert.match(cmdRes.text, /0\.2\.2-rc\.5/);
  assert.match(cmdRes.text, /0\.2\.3/);

  controller.dispose();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});


test("drain restart waits for active sessions to finish plus quiet window, and supports cancellation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-host-drain-"));
  const fakeApp = path.join(tmpDir, "DeepSeek Harness.app");
  fs.mkdirSync(path.join(fakeApp, "Contents", "Resources"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeApp, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>0.2.3</string></dict></plist>`
  );

  let now = 1_700_000_000_000;
  const spawned = [];
  const sessions = new Map([["s-1", { id: "s-1", status: "running", title: "重构任务" }]]);
  const listeners = [];
  const fakeCtx = {
    sessions,
    on: (ev, fn) => {
      if (ev === "session/event") listeners.push(fn);
      return () => {};
    }
  };

  const controller = createHostOpsController({
    ctx: fakeCtx,
    appPath: fakeApp,
    cacheDir: path.join(tmpDir, "cache"),
    resumeQueuePath: path.join(tmpDir, "resume.json"),
    nowFn: () => now,
    drainPollMs: 60_000,
    drainQuietMs: 3_000,
    resumeBootDelayMs: -1,
    includeWebGeminiQueue: false,
    spawnImpl: (cmd, args) => {
      spawned.push({ cmd, args });
      return { unref() {} };
    }
  });

  // 1) Queue drain restart while session is running
  const queued = controller.triggerRestart({ waitForIdle: true });
  assert.equal(queued.ok, true);
  assert.equal(queued.queued, true);
  assert.equal(spawned.length, 0);

  // 2) Cancel works cleanly
  const cancelled = controller.cancelPendingRestart();
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.cancelled, true);
  const stAfterCancel = await controller.getStatus({ checkUpdate: false });
  assert.equal(stAfterCancel.pendingRestart.active, false);

  // 3) Re-queue via slash command `/dsh-host restart wait`
  const cmdQueued = await controller.handleSlashCommand({ rawInput: "restart wait" });
  assert.equal(cmdQueued.kind, "success");
  assert.match(cmdQueued.text, /不打断排队重启/);
  assert.equal(spawned.length, 0);

  // 4) Session finishes -> starts quiet window (should NOT restart immediately)
  sessions.get("s-1").status = "idle";
  for (const fn of listeners) fn("s-1", { type: "turn/end" });
  assert.equal(spawned.length, 0);

  // 5) Advance past 3s quiet window -> executes restart cleanly
  now += 3_500;
  controller.evaluateDrainTick();
  assert.equal(spawned.length, 1);
  assert.equal(fs.existsSync(path.join(tmpDir, "resume.json")), false, "排空后重启无在途任务，不应写续跑断点");

  controller.dispose();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});


test("force restart writes checkpoint and new boot auto-resumes interrupted sessions exactly once", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-host-resume-"));
  const fakeApp = path.join(tmpDir, "DeepSeek Harness.app");
  fs.mkdirSync(path.join(fakeApp, "Contents", "Resources"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeApp, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>0.2.3</string></dict></plist>`
  );
  const resumeFile = path.join(tmpDir, "host-ops-resume.json");

  let now = 1_700_000_000_000;
  const oldCtx = {
    sessions: new Map([
      ["s-alpha", { id: "s-alpha", status: "running", title: "手机端重构", cwd: "/Users/test/proj" }],
      ["s-caller", { id: "s-caller", status: "running", title: "当前命令窗" }]
    ])
  };
  const oldController = createHostOpsController({
    ctx: oldCtx,
    appPath: fakeApp,
    cacheDir: path.join(tmpDir, "cache"),
    resumeQueuePath: resumeFile,
    nowFn: () => now,
    resumeBootDelayMs: -1,
    includeWebGeminiQueue: false,
    spawnImpl: () => ({ unref() {} })
  });

  const forced = oldController.triggerRestart({ force: true, autoResume: true, excludeSessionId: "s-caller" });
  assert.equal(forced.ok, true);
  assert.equal(forced.savedResumeCount, 1);
  assert.equal(fs.existsSync(resumeFile), true);
  oldController.dispose();

  // Simulate new desktop process boot 15s later
  now += 15_000;
  const followups = [];
  const newCtx = {
    sessionController: {
      resolveAgent: async (sid) => ({
        agent: {
          status: "idle",
          followup: (msg) => followups.push({ sid, msg })
        }
      })
    }
  };
  const newController = createHostOpsController({
    ctx: newCtx,
    appPath: fakeApp,
    cacheDir: path.join(tmpDir, "cache"),
    resumeQueuePath: resumeFile,
    nowFn: () => now,
    resumeBootDelayMs: -1,
    includeWebGeminiQueue: false
  });

  const report = await newController.runPendingAutoResume();
  assert.equal(report?.resumedCount, 1);
  assert.equal(followups.length, 1);
  assert.equal(followups[0].sid, "s-alpha");
  assert.match(followups[0].msg.content[0].text, /重启自动续跑/);
  assert.equal(fs.existsSync(resumeFile), false, "断点文件消费后必须立即删除，绝不重复续跑");

  // Running again should be a no-op
  const second = await newController.runPendingAutoResume();
  assert.equal(second, null);
  assert.equal(followups.length, 1);

  newController.dispose();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("createHostOpsController deduplicates concurrent update checks and expires cache after TTL", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-host-sf-"));
  const fakeApp = path.join(tmpDir, "DeepSeek Harness.app");
  fs.mkdirSync(path.join(fakeApp, "Contents", "Resources"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeApp, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>0.2.2</string></dict></plist>`
  );

  let now = 1_700_000_000_000;
  let fetchCalls = 0;
  let releaseFetch = null;
  const controller = createHostOpsController({
    appPath: fakeApp,
    cacheDir: path.join(tmpDir, "cache"),
    resumeBootDelayMs: -1,
    includeWebGeminiQueue: false,
    nowFn: () => now,
    fetchImpl: () => {
      fetchCalls += 1;
      const callIdx = fetchCalls;
      return new Promise((resolve) => {
        releaseFetch = () =>
          resolve({
            ok: true,
            status: 200,
            text: async () => `version: 0.2.${2 + callIdx}\nreleaseDate: '2026-12-07T08:00:00.000Z'\n`
          });
      });
    }
  });

  // 1) 5 个并发 checkUpdate 必须单飞合流成 1 次外网请求
  const pending = [
    controller.getStatus({ checkUpdate: true }),
    controller.getStatus({ checkUpdate: true }),
    controller.getStatus({ checkUpdate: true }),
    controller.getStatus({ checkUpdate: true }),
    controller.getStatus({ checkUpdate: true })
  ];
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetchCalls, 1, "并发 checkUpdate 必须单飞去重");
  releaseFetch();
  const results = await Promise.all(pending);
  assert.ok(results.every((r) => r.latestVersion === "0.2.3"));

  // 2) TTL 内不传 checkUpdate 命中缓存（0 次新请求）
  now += 60_000;
  const cachedRes = await controller.getStatus({ checkUpdate: false });
  assert.equal(fetchCalls, 1);
  assert.equal(cachedRes.latestVersion, "0.2.3");

  // 3) 超过 5 分钟 TTL 后，不传 checkUpdate 也会自动刷新
  now += 5 * 60_000;
  const pExpired = controller.getStatus({ checkUpdate: false });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetchCalls, 2);
  releaseFetch();
  const refreshedRes = await pExpired;
  assert.equal(refreshedRes.latestVersion, "0.2.4");

  controller.dispose();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("第7轮安全攻防：host-ops AppleScript注入防御、Origin:null 拒止与 413 请求体上限", async () => {
  assert.throws(
    () => buildDetachedRestartScript({ appPath: "-evil.app" }),
    /非法的重启应用路径/,
  );
  assert.throws(
    () => buildDetachedRestartScript({ appName: "Evil\nApp" }),
    /非法的重启应用名称/,
  );
  const escapedScript = buildDetachedRestartScript({
    appPath: "/Applications/DeepSeek Harness.app",
    appName: 'App" & do shell script "id',
  });
  assert.match(escapedScript, /tell application "App\\" & do shell script \\"id" to quit/);

  const ctrl = createHostOpsController({ resumeBootDelayMs: -1 });
  try {
    const makeRes = () => {
      const out = { status: 0, headers: {}, body: "" };
      return {
        out,
        writeHead(s, h) { out.status = s; out.headers = h || {}; },
        end(b) { out.body = String(b || ""); },
      };
    };

    const r403 = makeRes();
    await ctrl.handleHttpRequest(
      { method: "POST", url: "/api/dsh-go-effort/host-ops", headers: { origin: "null" } },
      r403,
    );
    assert.equal(r403.out.status, 403);
    assert.equal(r403.out.headers["x-content-type-options"], "nosniff");

    const rStream403 = makeRes();
    ctrl.handleReloadStream(
      { method: "GET", url: "/api/dsh-go-effort/host-ops/stream", headers: { "sec-fetch-site": "cross-site" } },
      rStream403,
    );
    assert.equal(rStream403.out.status, 403);

    const bigReq = Readable.from([JSON.stringify({ action: "reload", reason: "a".repeat(70 * 1024) })]);
    bigReq.method = "POST";
    bigReq.url = "/api/dsh-go-effort/host-ops";
    bigReq.headers = { origin: "http://127.0.0.1:3000" };
    const r413 = makeRes();
    await ctrl.handleHttpRequest(bigReq, r413);
    assert.equal(r413.out.status, 413);
  } finally {
    ctrl.dispose();
  }
});

test("auto display guard defaults to 45m idle, avoids active remote desktop, and supports manual sleep/wake/lock", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-display-sleep-"));
  const cfgPath = path.join(tmpDir, "display-sleep.json");
  let now = 1_000_000;
  let sleepCalls = 0;
  let wakeCalls = 0;
  const calledModes = [];
  let displayState = { ok: true, count: 2, anyAwake: true, screenLocked: false, displays: [{ id: 1, asleep: false }, { id: 3, asleep: false }] };
  let hidIdleSec = 60;
  let remoteDesktop = { active: false, reason: null };

  const ctrl = createHostOpsController({
    resumeBootDelayMs: -1,
    displaySleepConfigPath: cfgPath,
    displaySleepPollMs: 0,
    nowFn: () => now,
    probeDisplayStateFn: async () => displayState,
    probeHidIdleSecFn: async () => hidIdleSec,
    probeRemoteDesktopActiveFn: async () => remoteDesktop,
    sleepDisplaysFn: async (opts = {}) => {
      sleepCalls += 1;
      calledModes.push(opts.mode || "lock");
      return { ok: true, mode: opts.mode || "lock", message: "ok" };
    },
    wakeDisplaysFn: async () => {
      wakeCalls += 1;
      return { ok: true, action: "wake-display", message: "awake" };
    }
  });

  try {
    // 0. Defaults: mode="lock", idleThresholdSec=2700 (45m), minDisplayCount=1
    const initStatus = ctrl.getDisplaySleepStatus();
    assert.equal(initStatus.mode, "lock");
    assert.equal(initStatus.idleThresholdSec, 2700);
    assert.equal(initStatus.minDisplayCount, 1);

    // 1. User active at desk (< 45m) -> does not trigger even without DSH Go session
    let res = await ctrl.evaluateAutoDisplaySleep();
    assert.equal(res.triggered, false);
    assert.equal(res.reason, "user_active_at_desk");
    assert.equal(sleepCalls, 0);

    // 2. Idle >= 45m, but UURemote remote desktop is active -> skips to avoid interrupting remote session
    hidIdleSec = 2800;
    remoteDesktop = { active: true, reason: "UURemote" };
    res = await ctrl.evaluateAutoDisplaySleep();
    assert.equal(res.triggered, false);
    assert.equal(res.reason, "remote_desktop_active");
    assert.equal(ctrl.getDisplaySleepStatus().remoteDesktopActive, true);
    assert.equal(sleepCalls, 0);

    // 3. Remote desktop disconnected + idle >= 45m -> triggers fallback lock automatically
    remoteDesktop = { active: false, reason: null };
    res = await ctrl.evaluateAutoDisplaySleep();
    assert.equal(res.triggered, true);
    assert.equal(res.reason, "locked");
    assert.equal(sleepCalls, 1);
    assert.equal(calledModes[0], "lock");
    assert.equal(ctrl.getDisplaySleepStatus().screenLocked, true);
    assert.equal(ctrl.getDisplaySleepStatus().anyAwake, true);

    // 4. Cooldown prevents immediate re-trigger
    res = await ctrl.evaluateAutoDisplaySleep();
    assert.equal(res.triggered, false);
    assert.equal(res.reason, "cooldown");

    // 4b. After cooldown, if screen is already locked, do not re-lock repeatedly
    now += 120_000;
    displayState = { ok: true, count: 2, anyAwake: true, screenLocked: true, displays: [{ id: 1, asleep: false }, { id: 3, asleep: false }] };
    res = await ctrl.evaluateAutoDisplaySleep();
    assert.equal(res.triggered, false);
    assert.equal(res.reason, "already_locked");
    assert.equal(sleepCalls, 1);

    // 5. Toggle off persists to config file and blocks auto-guard
    const toggleOff = ctrl.setAutoDisplaySleep(false);
    assert.equal(toggleOff.ok, true);
    assert.equal(toggleOff.displaySleep.enabled, false);
    res = await ctrl.evaluateAutoDisplaySleep();
    assert.equal(res.triggered, false);
    assert.equal(res.reason, "disabled");

    // 6. Manual slash commands: /dsh-host sleep -> mode="sleep", /dsh-host wake -> wakeDisplaysFn, /dsh-host lock -> mode="lock"
    const slashSleep = await ctrl.handleSlashCommand({ rawInput: "sleep" });
    assert.equal(slashSleep.kind, "success");
    assert.equal(sleepCalls, 2);
    assert.equal(calledModes[1], "sleep");

    const slashWake = await ctrl.handleSlashCommand({ rawInput: "wake" });
    assert.equal(slashWake.kind, "success");
    assert.equal(wakeCalls, 1);

    const slashLock = await ctrl.handleSlashCommand({ rawInput: "lock" });
    assert.equal(slashLock.kind, "success");
    assert.equal(sleepCalls, 3);
    assert.equal(calledModes[2], "lock");

    // 7. Reload increments reloadSeq and ?ping=1 exposes it
    const r1 = ctrl.triggerUiReload("dsh-go-native");
    assert.equal(r1.reloadSeq, 1);
    const out = { status: 0, body: "" };
    await ctrl.handleHttpRequest(
      { method: "GET", url: "/api/dsh-go-effort/host-ops?ping=1", headers: { origin: "http://127.0.0.1:49518" } },
      { writeHead(s) { out.status = s; }, end(b) { out.body = String(b || ""); } }
    );
    assert.equal(out.status, 200);
    const ping = JSON.parse(out.body);
    assert.equal(ping.reloadSeq, 1);
  } finally {
    ctrl.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("live session tracker persists checkpoints for any restart (Cmd+Q/crash) and retries until agent ready", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-live-resume-"));
  const queuePath = path.join(tmpDir, "resume.json");
  const cfgPath = path.join(tmpDir, "auto-resume.json");

  let handler1 = null;
  const ctx1 = {
    on(ev, fn) {
      if (ev === "session/event") handler1 = fn;
      return () => { handler1 = null; };
    }
  };

  const boot1 = createHostOpsController({
    ctx: ctx1,
    resumeQueuePath: queuePath,
    autoResumeConfigPath: cfgPath,
    resumeBootDelayMs: -1,
    displaySleepPollMs: 0
  });

  // Session A starts and completes naturally -> removed from live tracker
  handler1({ header: { id: "sess-done", title: "已完工", cwd: "/tmp/a" } }, { type: "turn/start" });
  handler1({ header: { id: "sess-done" } }, { type: "turn/end" });
  assert.equal(fs.existsSync(queuePath), false, "all completed -> no stale checkpoint left");

  // Session B is mid-work, Session C is waiting for approval when app abruptly exits (e.g. Cmd+Q / crash)
  handler1({ header: { id: "sess-work", title: "改代码", cwd: "/tmp/work" } }, { type: "turn/start" });
  handler1({ header: { id: "sess-approve", title: "等批准", cwd: "/tmp/appr" } }, { type: "turn/start" });
  handler1({ header: { id: "sess-approve" } }, { type: "approval/asked" });
  assert.equal(fs.existsSync(queuePath), true);
  assert.equal(boot1.getAutoResumeStatus().trackedActiveCount, 2);
  boot1.dispose();

  // Boot 2 starts: first attempt sees sess-work ready, sess-approve not yet ready; second retry resumes sess-approve
  const received = new Map();
  let approveReady = false;
  const ctx2 = {
    on() { return () => {}; },
    sessionController: {
      async resolveAgent(sid) {
        if (sid === "sess-approve" && !approveReady) return null;
        return {
          status: "idle",
          async followup(msg) {
            received.set(sid, msg);
          }
        };
      }
    }
  };

  const boot2 = createHostOpsController({
    ctx: ctx2,
    resumeQueuePath: queuePath,
    autoResumeConfigPath: cfgPath,
    resumeBootDelayMs: 5000,
    resumeRetryDelaysMs: [500],
    displaySleepPollMs: 0
  });

  try {
    // Checkpoint was claimed immediately at boot so new boot won't clobber it
    assert.equal(fs.existsSync(queuePath), true, "claimed checkpoint remains durable before delivery");

    // First run resumes sess-work and schedules retry for sess-approve
    const r1 = await boot2.runPendingAutoResume();
    assert.equal(r1.resumedCount, 1);
    assert.equal(received.has("sess-work"), true);
    assert.equal(received.has("sess-approve"), false);
    assert.match(received.get("sess-work").content[0].text, /安全无缝接续/);

    // Now sess-approve becomes ready and retry resumes it with approval-safe prompt
    approveReady = true;
    const r2 = await boot2.runPendingAutoResume();
    assert.equal(r2.resumedCount, 2);
    assert.equal(received.has("sess-approve"), true);
    assert.match(received.get("sess-approve").content[0].text, /等待用户确认\/批准/);

    // Toggle off persists and reports disabled
    const offRes = boot2.setAutoResumeEnabled(false);
    assert.equal(offRes.autoResume.enabled, false);
  } finally {
    boot2.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("续跑断点合并新任务、按审批 callId 保留且并发/卸载不重复投递", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-resume-merge-"));
  const queuePath = path.join(dir, "resume.json");
  const cfgPath = path.join(dir, "auto.json");
  let emitOld;
  const old = createHostOpsController({ ctx: { on(_e, fn) { emitOld = fn; return () => {}; } }, resumeQueuePath: queuePath, autoResumeConfigPath: cfgPath, resumeBootDelayMs: -1, displaySleepPollMs: 0 });
  emitOld({ id: "old", cwd: dir }, { type: "turn/start" });
  old.dispose();

  let emit;
  let calls = 0;
  let releaseResolve;
  let resolveStarted;
  const resolving = new Promise((r) => { resolveStarted = r; });
  const next = createHostOpsController({
    ctx: { on(_e, fn) { emit = fn; return () => {}; }, sessionController: { resolveAgent: () => { resolveStarted(); return new Promise((r) => { releaseResolve = r; }); } } },
    resumeQueuePath: queuePath, autoResumeConfigPath: cfgPath, resumeBootDelayMs: 100_000, displaySleepPollMs: 0
  });
  emit({ id: "new", cwd: dir }, { type: "turn/start" });
  emit({ id: "new" }, { type: "approval/asked", data: { callId: "A" } });
  emit({ id: "new" }, { type: "tool/result", data: { callId: "B" } });
  let stored = JSON.parse(fs.readFileSync(queuePath, "utf8"));
  assert.deepEqual(stored.sessions.map((s) => s.sessionId).sort(), ["new", "old"]);
  assert.equal(stored.sessions.find((s) => s.sessionId === "new").waitingApproval, true);
  emit({ id: "new" }, { type: "tool/result", data: { callId: "A" } });
  stored = JSON.parse(fs.readFileSync(queuePath, "utf8"));
  assert.equal(stored.sessions.find((s) => s.sessionId === "new").waitingApproval, false);

  const one = next.runPendingAutoResume();
  await resolving;
  const two = next.runPendingAutoResume();
  next.dispose();
  releaseResolve({ agent: { status: "idle", followup() { calls++; } } });
  await Promise.all([one, two]);
  assert.equal(calls, 0, "dispose during agent lookup prevents followup");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("同一 boot 的实时断点不被恢复检查消费或删除", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-resume-own-boot-"));
  const queuePath = path.join(dir, "resume.json");
  fs.writeFileSync(queuePath, JSON.stringify({ prevBootId: "boot-current", sessions: [{ sessionId: "live" }] }));
  assert.equal(consumeRestartResumeCheckpoint(queuePath, { currentBootId: "boot-current" }), null);
  assert.equal(fs.existsSync(queuePath), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("已成功续跑的旧项从混合断点移除并保留新任务", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-resume-delivered-"));
  const queuePath = path.join(dir, "resume.json");
  const cfgPath = path.join(dir, "auto.json");
  fs.writeFileSync(queuePath, JSON.stringify({ prevBootId: "old-boot", sessions: [{ sessionId: "A" }] }));
  let emit; let delivered = 0;
  const ctl = createHostOpsController({
    ctx: { on(_e, fn) { emit = fn; return () => {}; }, sessionController: { resolveAgent: async () => ({ agent: { status: "idle", followup() { delivered++; } } }) } },
    resumeQueuePath: queuePath, autoResumeConfigPath: cfgPath, resumeBootDelayMs: 100_000, displaySleepPollMs: 0
  });
  emit({ id: "B" }, { type: "turn/start" });
  await ctl.runPendingAutoResume();
  assert.equal(delivered, 1);
  const stored = JSON.parse(fs.readFileSync(queuePath, "utf8"));
  assert.deepEqual(stored.sessions.map((s) => s.sessionId), ["B"]);
  ctl.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("投递在途卸载后留未知标记，下一启动不盲重放", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-resume-unknown-"));
  const queuePath = path.join(dir, "resume.json");
  const cfgPath = path.join(dir, "auto.json");
  fs.writeFileSync(queuePath, JSON.stringify({ prevBootId: "old", sessions: [{ sessionId: "A" }] }));
  let started; let release; let sends = 0;
  const startedP = new Promise((r) => { started = r; });
  const first = createHostOpsController({ ctx: { sessionController: { resolveAgent: async () => ({ agent: { status: "idle", followup() { sends++; started(); return new Promise((r) => { release = r; }); } } }) } }, resumeQueuePath: queuePath, autoResumeConfigPath: cfgPath, resumeBootDelayMs: 100_000, displaySleepPollMs: 0 });
  const run = first.runPendingAutoResume();
  await startedP;
  first.dispose();
  assert.equal(JSON.parse(fs.readFileSync(queuePath, "utf8")).sessions[0].deliveryState, "unknown");
  release();
  await run;
  const second = createHostOpsController({ ctx: { sessionController: { resolveAgent: async () => ({ agent: { status: "idle", followup() { sends++; } } }) } }, resumeQueuePath: queuePath, autoResumeConfigPath: cfgPath, resumeBootDelayMs: 100_000, displaySleepPollMs: 0 });
  await second.runPendingAutoResume();
  assert.equal(sends, 1);
  second.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("一次恢复完整处理 A、B、C 且每项只投递一次", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-resume-three-"));
  const queuePath = path.join(dir, "resume.json");
  fs.writeFileSync(queuePath, JSON.stringify({ prevBootId: "old", sessions: ["A", "B", "C"].map((sessionId) => ({ sessionId })) }));
  const calls = [];
  const ctl = createHostOpsController({ ctx: { sessionController: { resolveAgent: async (sessionId) => ({ agent: { status: "idle", followup() { calls.push(sessionId); } } }) } }, resumeQueuePath: queuePath, autoResumeConfigPath: path.join(dir, "auto.json"), resumeBootDelayMs: 100_000, displaySleepPollMs: 0 });
  const result = await ctl.runPendingAutoResume();
  assert.equal(result.resumedCount, 3);
  assert.deepEqual(calls.sort(), ["A", "B", "C"]);
  assert.equal(fs.existsSync(queuePath), false);
  ctl.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("恢复 A 投递等待期间 C 完成后不会从旧快照复活 C", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-resume-terminal-race-"));
  const queuePath = path.join(dir, "resume.json"); fs.writeFileSync(queuePath, JSON.stringify({ prevBootId: "old", sessions: ["A", "B", "C"].map((sessionId) => ({ sessionId })) }));
  let emit; let releaseA; let startedA; const started = new Promise((r) => { startedA = r; }); const calls = [];
  const ctl = createHostOpsController({ ctx: { on(_e, fn) { emit = fn; return () => {}; }, sessionController: { resolveAgent: async (id) => ({ agent: { status: "idle", followup() { calls.push(id); return id === "A" ? new Promise((r) => { releaseA = r; startedA(); }) : undefined; } } }) } }, resumeQueuePath: queuePath, autoResumeConfigPath: path.join(dir, "auto.json"), resumeBootDelayMs: 100_000, displaySleepPollMs: 0 });
  const running = ctl.runPendingAutoResume(); await started;
  emit({ id: "C" }, { type: "turn/end" });
  releaseA(); await running;
  assert.deepEqual(calls, ["A", "B"]);
  ctl.dispose(); fs.rmSync(dir, { recursive: true, force: true });
});

test("控制器在默认启动等待期退出时仍保留已领取断点", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-resume-startup-window-"));
  const queuePath = path.join(dir, "resume.json"); fs.writeFileSync(queuePath, JSON.stringify({ prevBootId: "old", sessions: [{ sessionId: "A" }] }));
  const ctl = createHostOpsController({ ctx: {}, resumeQueuePath: queuePath, autoResumeConfigPath: path.join(dir, "auto.json"), resumeBootDelayMs: 6000, displaySleepPollMs: 0 });
  ctl.dispose();
  assert.equal(JSON.parse(fs.readFileSync(queuePath, "utf8")).sessions[0].sessionId, "A");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("恢复等待期内任务完成会删除本代断点且不在下一启动复活", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-resume-completed-delay-"));
  const queuePath = path.join(dir, "resume.json"); fs.writeFileSync(queuePath, JSON.stringify({ prevBootId: "old", sessions: [{ sessionId: "A" }] }));
  let emit;
  const ctl = createHostOpsController({ ctx: { on(_e, fn) { emit = fn; return () => {}; } }, resumeQueuePath: queuePath, autoResumeConfigPath: path.join(dir, "auto.json"), resumeBootDelayMs: 6000, displaySleepPollMs: 0 });
  emit({ id: "A" }, { type: "turn/end" });
  assert.equal(fs.existsSync(queuePath), false);
  ctl.dispose(); fs.rmSync(dir, { recursive: true, force: true });
});

test("resolveAgent 等待期间任务结束后不再续跑", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-resume-finished-"));
  const queuePath = path.join(dir, "resume.json");
  const cfgPath = path.join(dir, "auto.json");
  fs.writeFileSync(queuePath, JSON.stringify({ prevBootId: "old", sessions: [{ sessionId: "A" }] }));
  let emit; let resolveAgent; let sent = 0;
  const ctl = createHostOpsController({ ctx: { on(_e, fn) { emit = fn; return () => {}; }, sessionController: { resolveAgent: () => new Promise((r) => { resolveAgent = r; }) } }, resumeQueuePath: queuePath, autoResumeConfigPath: cfgPath, resumeBootDelayMs: 100_000, displaySleepPollMs: 0 });
  const run = ctl.runPendingAutoResume();
  emit({ id: "A" }, { type: "turn/end" });
  resolveAgent({ agent: { status: "idle", followup() { sent++; } } });
  await run;
  assert.equal(sent, 0);
  ctl.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("graceful DSH restart (disposed turn/end & agent/error) preserves checkpoint while user cancel clears it", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-graceful-resume-"));
  const queuePath = path.join(tmpDir, "resume.json");
  const cfgPath = path.join(tmpDir, "auto-resume.json");

  assert.equal(
    isShutdownInterruptEvent({ type: "turn/end", data: { reason: { kind: "aborted", reason: { kind: "disposed" } } } }),
    true
  );
  assert.equal(
    isShutdownInterruptEvent({ type: "turn/end", data: { reason: { kind: "aborted", reason: { kind: "user" } } } }),
    false
  );
  assert.equal(
    isShutdownInterruptEvent({ type: "turn/end", data: { reason: { kind: "completed" } } }),
    false
  );
  assert.equal(
    isShutdownInterruptEvent({ type: "agent/error", data: { error: { message: "agent initiator scope is disposed" } } }),
    true
  );

  let handler1 = null;
  const ctx1 = {
    on(eventName, fn) {
      if (eventName === "session/event") handler1 = fn;
      return () => { handler1 = null; };
    }
  };

  const boot1 = createHostOpsController({
    ctx: ctx1,
    resumeQueuePath: queuePath,
    autoResumeConfigPath: cfgPath,
    resumeBootDelayMs: -1,
    displaySleepPollMs: 0
  });

  // User cancels sess-user-stop -> must be cleared (not auto-resumed)
  handler1({ header: { id: "sess-user-stop", cwd: "/tmp/stop" } }, { type: "turn/start" });
  handler1(
    { header: { id: "sess-user-stop" } },
    { type: "turn/end", data: { turn: 1, reason: { kind: "aborted", reason: { kind: "user" } } } }
  );
  assert.equal(fs.existsSync(queuePath), false, "user cancel should clear checkpoint");

  // Two active sessions interrupted by DSH graceful shutdown (disposed)
  handler1({ header: { id: "sess-graceful-1", title: "任务1", cwd: "/tmp/g1" } }, { type: "turn/start" });
  handler1({ header: { id: "sess-graceful-2", title: "任务2", cwd: "/tmp/g2" } }, { type: "turn/start" });
  handler1(
    { header: { id: "sess-graceful-1" } },
    { type: "turn/end", data: { turn: 2, reason: { kind: "aborted", reason: { kind: "disposed" } } } }
  );
  handler1(
    { header: { id: "sess-graceful-2" } },
    { type: "agent/error", data: { error: { message: "agent initiator scope is disposed" } } }
  );

  assert.equal(fs.existsSync(queuePath), true, "graceful shutdown interrupt must preserve resume checkpoint");
  assert.equal(boot1.getAutoResumeStatus().trackedActiveCount, 2);
  boot1.dispose();

  // Boot 2 starts and immediately disposes before 6s timer fires (fast back-to-back restart)
  const boot2 = createHostOpsController({
    ctx: { on() { return () => {}; } },
    resumeQueuePath: queuePath,
    autoResumeConfigPath: cfgPath,
    resumeBootDelayMs: 6000,
    displaySleepPollMs: 0
  });
  assert.equal(fs.existsSync(queuePath), true, "boot2 keeps claimed checkpoint durable through startup delay");
  boot2.dispose();
  assert.equal(fs.existsSync(queuePath), true, "boot2 dispose before resume must write checkpoint back to disk");

  // Boot 3 starts and resumes both sessions
  const resumedIds = [];
  const boot3 = createHostOpsController({
    ctx: {
      on() { return () => {}; },
      sessionController: {
        async resolveAgent(sid) {
          return {
            agent: {
              status: "idle",
              async followup() {
                resumedIds.push(sid);
              }
            }
          };
        }
      }
    },
    resumeQueuePath: queuePath,
    autoResumeConfigPath: cfgPath,
    resumeBootDelayMs: 5000,
    displaySleepPollMs: 0
  });

  try {
    const report = await boot3.runPendingAutoResume();
    assert.equal(report.resumedCount, 2);
    assert.deepEqual(resumedIds.sort(), ["sess-graceful-1", "sess-graceful-2"]);
  } finally {
    boot3.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("dsh-host probe returns flat non-sensitive JSON with stable processBootId and no side effects", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-host-probe-"));
  const fakeApp = path.join(tmpDir, "DeepSeek Harness.app");
  const cacheDir = path.join(tmpDir, "cache");
  const autoResumeConfigPath = path.join(tmpDir, "auto-resume.json");
  const displaySleepConfigPath = path.join(tmpDir, "display-sleep.json");
  fs.mkdirSync(path.join(fakeApp, "Contents", "Resources"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeApp, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>0.2.9</string></dict></plist>`
  );
  fs.writeFileSync(displaySleepConfigPath, JSON.stringify({ enabled: false }), "utf8");

  let now = 1_700_000_000_000;
  let spawnCalls = 0;
  let fetchCalls = 0;
  let displayProbeCalls = 0;
  let sleepCalls = 0;
  let wakeCalls = 0;

  const expectedKeys = [
    "activeSessionsCount",
    "autoResumeEnabled",
    "connectedUiClients",
    "currentVersion",
    "dshHostOps",
    "pendingRestartActive",
    "pendingRestartRemainingCount",
    "pendingRestartWaitedSec",
    "processBootId",
    "reloadSeq",
    "restarting"
  ];

  const makeOpts = (ctx) => ({
    ctx,
    appPath: fakeApp,
    cacheDir,
    resumeQueuePath: null,
    autoResumeConfigPath,
    displaySleepConfigPath,
    displaySleepPollMs: 0,
    resumeBootDelayMs: -1,
    includeWebGeminiQueue: false,
    drainPollMs: 60_000,
    drainQuietMs: 3_000,
    nowFn: () => now,
    spawnImpl: () => {
      spawnCalls += 1;
      return { unref() {} };
    },
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error("probe must not call fetch");
    },
    probeDisplayStateFn: async () => {
      displayProbeCalls += 1;
      return { ok: true, count: 1, anyAwake: true, screenLocked: false, displays: [] };
    },
    probeHidIdleSecFn: async () => {
      displayProbeCalls += 1;
      return 0;
    },
    probeRemoteDesktopActiveFn: async () => {
      displayProbeCalls += 1;
      return { active: false, reason: null };
    },
    sleepDisplaysFn: async () => {
      sleepCalls += 1;
      throw new Error("probe must not sleep displays");
    },
    wakeDisplaysFn: async () => {
      wakeCalls += 1;
      throw new Error("probe must not wake displays");
    },
    resolveMainAppPidFn: () => 99999
  });

  const sessions = new Map([
    ["s-busy", { id: "s-busy", status: "running", title: "秘密重构", cwd: path.join(tmpDir, "secret-proj") }],
    ["s-caller", { id: "s-caller", status: "running", title: "当前对话" }],
    ["s-idle", { id: "s-idle", status: "idle", title: "空闲对话" }]
  ]);
  const fakeCtx = {
    sessions,
    on: () => () => {}
  };

  const ctrl1 = createHostOpsController(makeOpts(fakeCtx));
  let ctrl2 = null;
  try {
    // 1. Initial probe: flat exact schema, non-sensitive, no side effects
    const res1 = await ctrl1.handleSlashCommand({ rawInput: "probe" });
    assert.equal(res1.kind, "success");
    const p1 = JSON.parse(res1.text);
    assert.deepEqual(Object.keys(p1).sort(), expectedKeys);
    assert.equal(p1.dshHostOps, 1);
    assert.equal(typeof p1.processBootId, "string");
    assert.match(p1.processBootId, /^[0-9a-f]{24}$/);
    assert.notEqual(p1.processBootId, ctrl1.bootId);
    assert.equal(p1.currentVersion, "0.2.9");
    assert.equal(p1.reloadSeq, 0);
    assert.equal(p1.connectedUiClients, 0);
    assert.equal(p1.restarting, false);
    assert.equal(p1.activeSessionsCount, 2);
    assert.equal(p1.pendingRestartActive, false);
    assert.equal(p1.pendingRestartWaitedSec, 0);
    assert.equal(p1.pendingRestartRemainingCount, 0);
    assert.equal(p1.autoResumeEnabled, true);

    assert.equal(Object.hasOwn(p1, "pid"), false);
    assert.equal(Object.hasOwn(p1, "hostName"), false);
    assert.equal(res1.text.includes(tmpDir), false);
    assert.equal(res1.text.includes(ctrl1.bootId), false);
    assert.equal(res1.text.includes("s-busy"), false);
    assert.equal(res1.text.includes("s-caller"), false);
    assert.equal(res1.text.includes("s-idle"), false);
    assert.equal(res1.text.includes("秘密重构"), false);
    assert.equal(res1.text.includes("secret-proj"), false);

    assert.equal(fetchCalls, 0);
    assert.equal(displayProbeCalls, 0);
    assert.equal(spawnCalls, 0);
    assert.equal(sleepCalls, 0);
    assert.equal(wakeCalls, 0);

    // 2. sessionId excludes caller from activeSessionsCount
    const resEx = await ctrl1.handleSlashCommand({ rawInput: "  PROBE  ", sessionId: "s-caller" });
    assert.equal(resEx.kind, "success");
    assert.equal(JSON.parse(resEx.text).activeSessionsCount, 1);

    // Muscle Go executes commands outside the running turn. Its caller must be counted too.
    const mobileProbe = await ctrl1.handleSlashCommand({ rawInput: "probe --all-sessions", sessionId: "s-caller" });
    assert.equal(JSON.parse(mobileProbe.text).activeSessionsCount, 2);
    const mobileWait = await ctrl1.handleSlashCommand({ rawInput: "restart wait --all-sessions", sessionId: "s-caller" });
    assert.match(mobileWait.text, /不打断排队重启/);
    const pending = JSON.parse((await ctrl1.handleSlashCommand({rawInput: "probe --all-sessions"})).text);
    assert.equal(pending.pendingRestartRemainingCount, 2);
    ctrl1.cancelPendingRestart();
    assert.equal(spawnCalls, 0);

    // 3. reloadSeq and connectedUiClients reflect live SSE client and reload
    const fakeRes = { writeHead() {}, write() {}, end() {} };
    ctrl1.handleReloadStream({ method: "GET", headers: {}, on() {} }, fakeRes);
    ctrl1.triggerUiReload("probe-test");
    const pReload = JSON.parse((await ctrl1.handleSlashCommand({ rawInput: "probe" })).text);
    assert.equal(pReload.connectedUiClients, 1);
    assert.equal(pReload.reloadSeq, 1);

    // 4. Queued drain restart, waitedSec, remainingCount, and cancellation
    const queued = ctrl1.triggerRestart({ waitForIdle: true, excludeSessionId: "s-caller" });
    assert.equal(queued.queued, true);
    now += 12_000;
    const pQueued = JSON.parse((await ctrl1.handleSlashCommand({ rawInput: "probe" })).text);
    assert.equal(pQueued.activeSessionsCount, 2);
    assert.equal(pQueued.pendingRestartActive, true);
    assert.equal(pQueued.pendingRestartWaitedSec, 12);
    assert.equal(pQueued.pendingRestartRemainingCount, 1);

    ctrl1.cancelPendingRestart();
    const pCancelled = JSON.parse((await ctrl1.handleSlashCommand({ rawInput: "probe" })).text);
    assert.equal(pCancelled.pendingRestartActive, false);
    assert.equal(pCancelled.pendingRestartWaitedSec, 0);
    assert.equal(pCancelled.pendingRestartRemainingCount, 0);

    // 5. autoResumeEnabled reflects toggle
    ctrl1.setAutoResumeEnabled(false);
    const pAutoOff = JSON.parse((await ctrl1.handleSlashCommand({ rawInput: "probe" })).text);
    assert.equal(pAutoOff.autoResumeEnabled, false);

    // 6. restarting reflects cooldown window after fake forced restart
    assert.equal(spawnCalls, 0);
    const forced = ctrl1.triggerRestart({ force: true });
    assert.equal(forced.scheduled, true);
    assert.equal(spawnCalls, 1);
    const pRestarting = JSON.parse((await ctrl1.handleSlashCommand({ rawInput: "probe" })).text);
    assert.equal(pRestarting.restarting, true);
    now += 16_000;
    const pCooled = JSON.parse((await ctrl1.handleSlashCommand({ rawInput: "probe" })).text);
    assert.equal(pCooled.restarting, false);

    // 7. Second controller in the same Node process keeps identical processBootId while bootId differs
    ctrl2 = createHostOpsController(makeOpts({ sessions: new Map(), on: () => () => {} }));
    const p2 = JSON.parse((await ctrl2.handleSlashCommand({ rawInput: "probe" })).text);
    assert.equal(p2.processBootId, p1.processBootId);
    assert.notEqual(ctrl2.bootId, ctrl1.bootId);
    assert.equal(p2.reloadSeq, 0);
    assert.equal(p2.connectedUiClients, 0);
    assert.equal(p2.restarting, false);
    assert.equal(p2.activeSessionsCount, 0);
    assert.equal(p2.autoResumeEnabled, false);

    assert.equal(fetchCalls, 0);
    assert.equal(displayProbeCalls, 0);
    assert.equal(sleepCalls, 0);
    assert.equal(wakeCalls, 0);
  } finally {
    ctrl2?.dispose();
    ctrl1.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("dsh-host probe handles missing app metadata and keeps status markdown intact", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-host-probe-empty-"));
  const missingApp = path.join(tmpDir, "Missing.app");
  const displaySleepConfigPath = path.join(tmpDir, "display-sleep.json");
  fs.writeFileSync(displaySleepConfigPath, JSON.stringify({ enabled: false }), "utf8");
  let fetchCalls = 0;

  const ctrl = createHostOpsController({
    ctx: { sessions: new Map(), on: () => () => {} },
    appPath: missingApp,
    cacheDir: path.join(tmpDir, "cache"),
    resumeQueuePath: null,
    autoResumeConfigPath: path.join(tmpDir, "auto-resume.json"),
    displaySleepConfigPath,
    displaySleepPollMs: 0,
    resumeBootDelayMs: -1,
    includeWebGeminiQueue: false,
    spawnImpl: () => ({ unref() {} }),
    fetchImpl: async () => {
      fetchCalls += 1;
      return { ok: false, status: 503, text: async () => "" };
    },
    probeDisplayStateFn: async () => ({ ok: false, count: 0, anyAwake: false, screenLocked: false, displays: [] }),
    probeHidIdleSecFn: async () => null,
    probeRemoteDesktopActiveFn: async () => ({ active: false, reason: null }),
    sleepDisplaysFn: async () => ({ ok: false, message: "disabled" }),
    wakeDisplaysFn: async () => ({ ok: false, message: "disabled" }),
    resolveMainAppPidFn: () => null
  });

  try {
    const probeRes = await ctrl.handleSlashCommand({ rawInput: "probe" });
    assert.equal(probeRes.kind, "success");
    const parsed = JSON.parse(probeRes.text);
    assert.equal(parsed.dshHostOps, 1);
    assert.equal(parsed.currentVersion, null);
    assert.equal(fetchCalls, 0);

    const statusRes = await ctrl.handleSlashCommand({ rawInput: "status" });
    assert.equal(statusRes.kind, "success");
    assert.match(statusRes.text, /电脑端 DSH 状态/);
    assert.match(statusRes.text, /当前版本/);
    assert.match(statusRes.text, /官方最新/);
    assert.ok(fetchCalls >= 1);
  } finally {
    ctrl.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("lan-transfer isBlockedSensitivePath 拦截 Windows 反斜杠与 POSIX 敏感凭据路径", async () => {
  const { isBlockedSensitivePath } = await import("./lan-transfer.js");
  // Windows 反斜杠敏感目录与敏感文件名
  assert.equal(isBlockedSensitivePath("C:\\Users\\alice\\.ssh\\config"), true);
  assert.equal(isBlockedSensitivePath("C:\\Users\\alice\\.aws\\credentials"), true);
  assert.equal(isBlockedSensitivePath("C:\\Users\\alice\\.dsh\\.credentials.yaml"), true);
  assert.equal(isBlockedSensitivePath("C:\\Users\\alice\\project\\.env"), true);
  assert.equal(isBlockedSensitivePath("C:\\Users\\alice\\Library\\Keychains\\login.keychain"), true);
  // POSIX 正斜杠敏感路径
  assert.equal(isBlockedSensitivePath("/Users/alice/.ssh/id_rsa"), true);
  assert.equal(isBlockedSensitivePath("/Users/alice/.gnupg/pubring.kbx"), true);
  // 正常普通文件放行
  assert.equal(isBlockedSensitivePath("C:\\Users\\alice\\Documents\\report.pdf"), false);
  assert.equal(isBlockedSensitivePath("/Users/alice/Documents/report.pdf"), false);
});

test("readInstalledAppInfo 正则直读并按 mtimeMs 缓存，避免子进程阻塞，支持自定义 execFileSyncFn 回退", () => {
  clearInfoPlistVersionCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-plist-cache-"));
  const fakeApp = path.join(tmpDir, "DeepSeek Harness.app");
  const plistPath = path.join(fakeApp, "Contents", "Info.plist");
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  const writePlist = (ver, mtimeMs) => {
    fs.writeFileSync(
      plistPath,
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleShortVersionString</key><string>${ver}</string>
</dict></plist>`,
      "utf8"
    );
    const t = new Date(mtimeMs);
    fs.utimesSync(plistPath, t, t);
  };

  try {
    writePlist("0.3.1-rc.1", 1_700_000_000_000);
    const first = readInstalledAppInfo(fakeApp);
    assert.equal(first.currentVersion, "0.3.1-rc.1");

    // 命中 mtimeMs+size 缓存：即使改写文件内容但保持 mtimeMs 与字节长度一致，也应直接返回缓存值（零重读、零子进程）
    writePlist("0.3.1-rc.9", 1_700_000_000_000);
    const cached = readInstalledAppInfo(fakeApp);
    assert.equal(cached.currentVersion, "0.3.1-rc.1");

    // mtimeMs 变化后缓存失效，重新读取新版本
    writePlist("0.3.2-rc.1", 1_700_000_005_000);
    const refreshed = readInstalledAppInfo(fakeApp);
    assert.equal(refreshed.currentVersion, "0.3.2-rc.1");

    // 显式注入自定义 execFileSyncFn 时保留注入兼容
    let execCalls = 0;
    const injected = readInstalledAppInfo(fakeApp, {
      execFileSyncFn: () => {
        execCalls += 1;
        return "0.9.9-mock\n";
      }
    });
    assert.equal(execCalls, 1);
    assert.equal(injected.currentVersion, "0.9.9-mock");

    // 注入函数抛错时仍能回退正则直读
    const fallback = readInstalledAppInfo(fakeApp, {
      execFileSyncFn: () => {
        throw new Error("defaults unavailable");
      }
    });
    assert.equal(fallback.currentVersion, "0.3.2-rc.1");
  } finally {
    clearInfoPlistVersionCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
