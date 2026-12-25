# BSLab · DSH Quota & Free Gemini Hub (`dsh-quota-gemini-bslab` v0.13.5)

> [简体中文](./README.md) | **English** | Website: [bslab.cn](https://bslab.cn)
>
> **v0.13.5 Highlights**: Fixes delayed `MutationObserver` attachment after async quota badge mount and eliminates stale `props` closures via `propsRef`; caches `Info.plist` version reads by `mtime`, converts clipboard helpers to async execution, and throttles global stream refresh hooks with clean unload disposal.

> [!NOTE]
> **Optional Companion Tool**:
> - **Quota meters, reasoning-effort controls, `/md` reader, and `/dsh-host` remote ops** work out of the box with zero extra software.
> - **Free Gemini Web Pool (`/web`)**: uses official **Gemini.app** first; for automated Web Gemini fallback, install and launch **[BrowserOS neo](https://browseros.com)** and sign in to `gemini.google.com`.
>
> **Unified AI Quota Meter, Reasoning-Effort Selector & Free 600K Gemini Hub for DeepSeek Harness (DSH) & DSH Go** — built for **Google Antigravity, Claude Code, OpenAI Codex, and Free Gemini**.

---

## Why Use It

| Module | What It Solves | Key Capabilities |
| :--- | :--- | :--- |
| **Dual-Ring 5h / Weekly Quota Meter** | 5-hour quota looks 100% full while the weekly pool is already empty | Native 18×18 concentric ring in composer (**outer = 5h, inner = weekly**), battery color thresholds, exact reset countdown popover across **Antigravity / Gemini / Claude Code / Codex / OpenAI**, plus **DSH Go** mobile sync |
| **Manual Reasoning Effort Picker** | Upstream model catalogs hide thinking effort tiers | Direct `reasoning-effort` model picker group plus `/effort auto\|low\|medium\|high\|xhigh\|max` manual overrides |
| **Free 600K Gemini Desktop / Web Engine** | Long-doc reviews and deep research drain paid weekly quotas | Priority routing to official **Gemini.app Desktop** (up to 600K chars per session with 4-layer UI drift defense) with automatic fallback to **BrowserOS neo** Web Gemini; zero-dependency PDF/DOCX/XLSX/PPTX extraction, incremental streaming, and anti-refusal retry |
| **Remote Host Maintenance (`/dsh-host`)** | Upgrading or restarting desktop DSH from mobile kills active runs | Remote status check, zero-downtime UI reload, graceful wait-for-idle restart (`restart wait`), cancel queue, and checkpoint-preserving force restart (`restart force`) |
| **Cross-Device Slash Commands** | Fast inspection on both Desktop and DSH Go mobile | `/quota`, `/go-status`, `/effort`, `/web` (`/web-gemini`), `/dsh-host`, `/md` paginated Markdown reader, and automatic `/compact` bridge |

---

## Installation

```bash
# Install via npm (Recommended)
dsh plugin add dsh-quota-gemini-bslab

# Or install directly from GitHub
dsh plugin add github:bslab-cn/dsh-quota-gemini-bslab
```

---

## Security & Testing

- **Host Connection Admission Gate**: All backend HTTP routes enforce DSH host `connection.requestRejection(req)` / `connection.admit(req)` checks (`401` / `403` on unauthorized or cross-site access).
- **Redacted Packaging & Restart Guard**: Sensitive keys are redacted before outsourcing project context; remote maintenance blocks hard restarts while tasks are active unless explicitly forced.
- **Run tests locally**:

```bash
npm test
```

## Changelog

### v0.13.5
- Fixed delayed `MutationObserver` attachment after async quota hydration and eliminated stale `props` closures via `propsRef`.
- Cached `Info.plist` version reads by `mtime`, converted clipboard fallbacks to async execution, and throttled global stream refresh hooks with clean unload disposal.

### v0.13.4
- Connected the desktop dual-ring quota badge to DSH native `modelDirectories` with `[data-provider-id][data-model-id]` DOM fallback, eliminating false matches from the adjacent Web Gemini pill so quota updates immediately when switching models.
- Fixed server-side session model resolution (`agent.model.current()`, `model/selection` / `request/header` events, and default selection fallback), added `codex` provider group quota support, and synced updates to DSH Go mobile.
- Preserved separate Antigravity Claude (`agy-anthropic`) and standalone Claude subscription pools when both are active.
- Added a neutral pay-as-you-go badge state for models without fixed weekly pools (such as DeepSeek) instead of falling back to Antigravity quota.

### v0.13.3
- Hidden `lan-direct` and `phone-bridge` machine command callback cards on desktop for a cleaner chat view.
- Refreshed bilingual documentation, marketplace description, search keywords, and dual icon metadata.

### v0.13.2
- Fixed startup crash when Cordis isolated proxy accessed `ctx.root`, with added regression tests.
- Fixed mixed-install quota plugin handoff, preserved resume checkpoints, and guarded unknown resume delivery states against replay.
- Supported remounting after DSH Go service replacement and pinned `/md` index mapping per session and authorized directory.

### v0.13.1
- Bundled `lan-transfer.js` in the npm package and added silent quota queries.

## License

MIT
