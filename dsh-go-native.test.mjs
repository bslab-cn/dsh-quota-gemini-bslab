import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "./index.js";

function createFakeBridgeCtx({ withDshGo = true } = {}) {
  const panels = new Map();
  const strips = new Map();
  const handlers = new Map();
  const effects = [];

  const dshGo = {
    v: 1,
    bridge: "test",
    panel(id, def) {
      panels.set(id, def);
      return () => panels.delete(id);
    },
    strip(id, def) {
      strips.set(id, typeof def === "function" ? def : def.data);
      return () => strips.delete(id);
    },
    on(id, handler) {
      handlers.set(id, handler);
      return () => handlers.delete(id);
    },
  };

  const ctx = {
    get(name) {
      if (name === "dshGo" && withDshGo) return dshGo;
      return null;
    },
    inject(deps, cb) {
      if (deps.includes("dshGo") && withDshGo) {
        cb({ get: (k) => (k === "dshGo" ? dshGo : null), dshGo });
      }
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === "function") effects.push(cleanup);
    },
  };

  return {
    ctx,
    panels,
    strips,
    handlers,
    dispose() {
      for (const fn of effects) fn();
    },
  };
}

test("dsh-go-effort package.json declares valid dshGo v1 manifest", () => {
  const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
  assert.equal(pkg.dshGo?.v, 1);
  assert.equal(pkg.dshGo?.icon, "chart");
  assert.equal(pkg.dshGo?.contributes?.["composer.strip"]?.length, 1);
  assert.equal(pkg.dshGo?.contributes?.["composer.actions"]?.length, 2);
  assert.equal(pkg.dshGo?.contributes?.panels?.length, 2);
});

test("dsh-go-effort stays silent on desktop host without dshGo bridge", () => {
  const host = createFakeBridgeCtx({ withDshGo: false });
  assert.doesNotThrow(() => apply(host.ctx, {}));
  assert.equal(host.panels.size, 0);
  assert.equal(host.strips.size, 0);
  assert.equal(host.handlers.size, 0);
  host.dispose();
});

test("dsh-go-effort registers native strip, effort cycle, quota panel, and host-ops panel", async () => {
  const dir = mkdtempSync(join(tmpdir(), "effort-native-"));
  const poolPath = join(dir, "pool.json");
  writeFileSync(
    poolPath,
    JSON.stringify({
      primaryAccountId: "acc1",
      accounts: [
        {
          id: "acc1",
          enabled: true,
          quotas: {
            google: {
              remainingFraction: 1,
              weeklyFraction: 0.25,
              resetTime: new Date(Date.now() + 3 * 3600_000).toISOString(),
              weeklyResetTime: new Date(Date.now() + 26 * 3600_000).toISOString(),
            },
            anthropic: {
              remainingFraction: 1,
              weeklyFraction: 0.88,
              resetTime: new Date(Date.now() + 4 * 3600_000).toISOString(),
              weeklyResetTime: new Date(Date.now() + 72 * 3600_000).toISOString(),
            },
          },
        },
      ],
    }),
  );

  try {
    const host = createFakeBridgeCtx({ withDshGo: true });
    apply(host.ctx, { agyPoolPath: poolPath });

    assert.equal(host.strips.has("quota-strip"), true);
    assert.equal(host.handlers.has("cycle-effort"), true);
    assert.equal(host.panels.has("quota-panel"), true);
    assert.equal(host.panels.has("host-ops-panel"), true);

    const stripUpdates = [];
    const offStrip = host.strips.get("quota-strip")({}, (d) => stripUpdates.push(d), { locale: "zh-CN" });
    assert.equal(stripUpdates.length, 1);
    assert.match(stripUpdates[0].text, /5h 100%.*周 25%/);
    assert.ok([...stripUpdates[0].text].length <= 24);

    // Clicking cycle-effort updates override and pushes strip refresh.
    const cycleRes = host.handlers.get("cycle-effort")({}, { locale: "zh-CN" });
    assert.match(cycleRes.toast, /低档|low/);
    assert.ok(stripUpdates.length >= 2);
    offStrip();

    const quotaPanel = host.panels.get("quota-panel");
    const zhView = quotaPanel.view({}, { locale: "zh-CN" });
    const enView = quotaPanel.view({}, { locale: "en-US" });
    assert.equal(zhView.title, "额度与档位");
    assert.equal(enView.title, "Quota & Effort");

    const selectRes = quotaPanel.actions["select-effort"]({}, { locale: "zh-CN", value: { value: "smart" } });
    assert.equal(selectRes.patch.effortValue, "smart");
    assert.equal(selectRes.patch.fiveHourDisplay, "100%");
    assert.equal(selectRes.patch.weeklyDisplay, "25%");
    assert.equal(selectRes.patch.families.length, 2);

    const hostPanel = host.panels.get("host-ops-panel");
    const reloadRes = hostPanel.actions["host-reload"]({}, { locale: "zh-CN" });
    assert.ok(typeof reloadRes.toast === "string" && reloadRes.toast.length > 0);
    const cancelRes = hostPanel.actions["host-cancel"]({}, { locale: "zh-CN" });
    assert.ok(typeof cancelRes.toast === "string" && cancelRes.toast.length > 0);

    host.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
