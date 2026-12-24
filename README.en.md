# BSLab · DSH Quota & Free Gemini Hub (`dsh-quota-gemini-bslab` v0.13.3)

> [简体中文](./README.md) | **English** | Website: [bslab.cn](https://bslab.cn)
>
> **v0.13.3 Highlights**: Hides `lan-direct` and `phone-bridge` machine command callback cards on desktop, and refreshes bilingual documentation and marketplace metadata.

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
