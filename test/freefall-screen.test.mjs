import test from "node:test";
import assert from "node:assert/strict";
import {
  FREEFALL_SCREEN_API_PATH,
  VALID_FREEFALL_MODES,
  normalizeFreefallMode,
  createFreefallScreenController,
} from "../freefall-screen.js";

test("normalizeFreefallMode 统一映射并兼容旧枚举", () => {
  assert.equal(normalizeFreefallMode("dry-run"), "dry-run");
  assert.equal(normalizeFreefallMode("dry_run"), "dry-run");
  assert.equal(normalizeFreefallMode("background"), "background");
  assert.equal(normalizeFreefallMode("drive"), "drive");
  assert.equal(normalizeFreefallMode("live"), "drive");
  assert.equal(normalizeFreefallMode("unknown"), null);
  assert.equal(VALID_FREEFALL_MODES.has("dry-run"), true);
  assert.equal(VALID_FREEFALL_MODES.has("drive"), true);
  assert.equal(FREEFALL_SCREEN_API_PATH, "/api/dsh-go-effort/freefall-screen");
});

test("未安装 Freefall 时返回清晰的环境错误", async () => {
  const ctrl = createFreefallScreenController({ freefallDir: import.meta.filename });
  try {
    await assert.rejects(ctrl.callWorker({ action: "status" }), /Freefall Python venv not found/);
  } finally {
    ctrl.dispose();
  }
});

test("freefall-screen worker 实测 status / frame / 非法动作容错", {
  skip: process.platform !== "darwin" && "需要 macOS ScreenCaptureKit 和本地 Freefall",
}, async () => {
  const ctrl = createFreefallScreenController();
  try {
    const st = await ctrl.callWorker({ action: "status" });
    assert.equal(st.ok, true);
    assert.equal(typeof st.sleeping, "boolean");
    assert.equal(Array.isArray(st.displays), true);
    assert.equal(Array.isArray(st.activeTasks), true);

    const frame = await ctrl.callWorker({ action: "frame", maxEdge: 720, quality: 70 });
    assert.equal(frame.ok, true);
    if (!frame.sleeping) {
      assert.equal(typeof frame.frameHash, "string");
      assert.ok(frame.jpegBase64 && frame.jpegBase64.length > 100);
      const sharp = await ctrl.callWorker({
        action: "frame",
        maxEdge: 720,
        quality: 70,
        lastHash: frame.frameHash,
        wasSharp: false,
        sharpenOnIdle: true,
      });
      assert.equal(sharp.ok, true);
      if (sharp.frameHash === frame.frameHash) {
        assert.equal(sharp.sharp, true);
        const idle = await ctrl.callWorker({
          action: "frame",
          maxEdge: 720,
          quality: 70,
          lastHash: sharp.frameHash,
          wasSharp: true,
          sharpenOnIdle: true,
        });
        assert.equal(idle.ok, true);
        assert.equal(idle.unchanged, true);
        assert.equal(idle.jpegBase64, undefined);
      }
    }

    const bad = await ctrl.callWorker({ action: "no_such_action" });
    assert.equal(bad.ok, false);
  } finally {
    ctrl.dispose();
  }
});
