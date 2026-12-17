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
  isShutdownInterruptEvent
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
  assert.match(script, /open -a '\/Applications\/DeepSeek Harness\.app'/);
  assert.match(script, /if \[ -z "\$\(find_main_pids\)" \]; then/);
  assert.doesNotMatch(script, /pgrep -x/);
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
    assert.equal(fs.existsSync(queuePath), false);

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
  assert.equal(fs.existsSync(queuePath), false, "boot2 claimed checkpoint into memory");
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
