**English** · [简体中文](README.zh-CN.md)

# Qingye Writing Room (青野写作室)

[![Live Demo](https://img.shields.io/badge/Live_Demo-Try_Online-0f766e?style=flat)](https://demo-write.6da6da.site)
[![Windows CI](https://github.com/a2959927683/qingye-writing-room-oss/actions/workflows/windows-ci.yml/badge.svg)](https://github.com/a2959927683/qingye-writing-room-oss/actions/workflows/windows-ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Latest Release](https://img.shields.io/github/v/release/a2959927683/qingye-writing-room-oss)](https://github.com/a2959927683/qingye-writing-room-oss/releases)
[![Node.js](https://img.shields.io/badge/node-%3E%3D24.9.0-339933)](package.json)

**Qingye Writing Room is a local-first, Git-backed AI writing workbench for long-form fiction (tailored for Chinese novels).** Manage parts, chapters, prose, worldbuilding cards, continuity memory, and foreshadowing in one browser-based workspace running on your own machine. Write purely by hand offline, or bring your own API keys for drafting, critique, and revision—every AI output stays a reviewable proposal until you accept it.

For example, if you want to move a pivotal reveal ten chapters earlier, you can scrub the character relationship graph and chapter timeline to verify what each character knew at that moment, fork a new storyline from an earlier snapshot, write and compare both versions side by side, and selectively merge chapters or worldbuilding cards back.

> [!TIP]
> **Try Qingye Writing Room online with zero setup:**
>
> [![Try Live Demo](https://img.shields.io/badge/Live_Demo-Try_Online_%E2%86%92_demo--write.6da6da.site-0f766e?style=for-the-badge)](https://demo-write.6da6da.site)
>
> **Live Demo:** [**https://demo-write.6da6da.site**](https://demo-write.6da6da.site) — Register in seconds to try a preloaded sample novel, free daily AI trial quota (or bring your own API key), Git-backed storyline branching, and exports. *(Inactive trial accounts are periodically cleaned up after 14 days; the hosted demo collects anonymized feature-usage statistics only—no manuscript text or keys—while local self-hosted installs remain 100% local with zero telemetry.)*

[**Live Demo**](https://demo-write.6da6da.site) · [Interface Preview](#interface-preview) · [Core Capabilities](#core-capabilities) · [Quick Start](#quick-start) · [AI Providers & Privacy](#ai-providers--privacy) · [Architecture](#architecture) · [Testing & Contributing](#testing--contributing)

---

## Interface Preview

![Qingye Writing Room workspace](docs/assets/writing-room.png)
*Main Writing Room: distraction-free manuscript sheet, collapsible outline, chapter rail, and reviewable AI panel.*

| Bookshelf & Progress Tracking | Character Relationship Graph | Git-Backed Storylines & Archives |
| --- | --- | --- |
| ![Bookshelf view](docs/assets/bookshelf.png) | ![Character relationship graph](docs/assets/insights-graph.png) | ![Storyline branching modal](docs/assets/versions-storylines.png) |

---

## Core Capabilities

- **Local-First & Offline-Capable**  
  Manuscripts are stored on local disk as plain text and structured JSON/JSONL files, backed by SQLite for app state and an isolated Git repository per book. Manual writing, versioning, and publishing exports (**EPUB**, **DOCX**, **chapter-split TXT ZIP**) work completely offline with zero AI configuration.

- **Git-Backed Storyline Branching & Safe Merging**  
  Create named checkpoints, fork alternate plotlines from any historical commit or major retrospective chapter edit, preview diffs side by side, and selectively merge chapters or lore cards across storylines with stale-preview checks, line locks, and crash recovery.

- **Long-Form Continuity, Memory & Insights**  
  Organize multi-part book frameworks, worldbuilding cards, and cross-book series lore with visibility rules. Track chapter-scoped character states, relationships, item ownership, and character knowledge (`asOf`), inspect interactive relationship graphs (`@xyflow/react`), trace foreshadowing arcs, and view deterministic quality trends.

- **Human-in-the-Loop AI & BYOK Model Routing**  
  Draft full chapters, branch scene-by-scene, expand or rewrite selections, run inline editorial critiques, and simulate beta readers—with pending checklists and rollbackable auto-accept receipts. Bring your own key (BYOK) using **OpenAI Responses API (`/v1/responses`)**, **OpenAI Chat Completions API (`/v1/chat/completions`)**, or **Anthropic Messages API (`/v1/messages`)** via any custom OpenAI-compatible base URL, with per-task model routing (writing, review, chat, memory extraction, reference analysis).

- **Reference Library & Custom Genres**  
  Import authorized TXT/EPUB reference works into an isolated library to analyze chapter pacing, sentence length, dialogue ratios, emotional curves, and abstract techniques without mixing reference text into your active manuscript. Includes customizable genre templates for novels, essays, and non-fiction with source citations.

- **Verified Windows x64 Installer & Offline Regression Suite**  
  Reproducible Windows x64 installer with `.sha256` checksums, atomic upgrade recovery, and 6 isolated offline regression suites (`npm test`) covering archival integrity, storyline merges, exports, streaming draft lifecycles, crash recovery, and clean shutdown.

---

## Quick Start

### Online Live Demo (No Installation)

Open [**https://demo-write.6da6da.site**](https://demo-write.6da6da.site) in your browser and register a trial account to test Qingye immediately with a preloaded sample novel, free daily AI trial quota, or your own BYOK endpoint.

### Windows x64 Installer

1. Download [**Qingye-Setup-0.1.2.2-x64.exe**](https://github.com/a2959927683/qingye-writing-room-oss/releases/download/v0.1.2%2Bbuild.2/Qingye-Setup-0.1.2.2-x64.exe) from [GitHub Releases](https://github.com/a2959927683/qingye-writing-room-oss/releases).
2. Double-click to install. The installer downloads and verifies Git for Windows from GitHub during install/upgrade—no separate Node.js, npm, or Git setup is required.
3. On first launch, Qingye opens in your local browser and guides you to register the local admin account.

> [!NOTE]
> The Windows installer is currently unsigned, so Windows SmartScreen may show an unknown publisher prompt. Always download from [GitHub Releases](https://github.com/a2959927683/qingye-writing-room-oss/releases) and verify the published `.sha256` file. Before upgrading, quit Qingye and back up your entire data directory. See [Windows Packaging & Acceptance](packaging/windows/README.md).

### Run from Source

Requires **Node.js >= 24.9.0** (for built-in `node:sqlite`), **npm**, and command-line **Git**.

```sh
git clone https://github.com/a2959927683/qingye-writing-room-oss.git
cd qingye-writing-room-oss
npm ci
npm run build
npm start
```

Open <http://127.0.0.1:5173> in your browser and create the initial local administrator account. You can test the complete writing, versioning, and export workflow immediately without configuring an AI provider by choosing **「先不生成，直接建书」** (Create book directly without AI).

*(If exposing the server beyond localhost, set a random `WRITE_INVITE_CODE` before first launch and set `WRITE_ALLOW_REGISTRATION=0` after creating your admin account.)*

### Environment Variables

Qingye reads process environment variables directly (it does not auto-load `.env` files):

| Variable | Description |
| --- | --- |
| `HOST`, `PORT` | Bind address and port. Defaults to `127.0.0.1:5173` (localhost-only). |
| `WRITE_INVITE_CODE` | Require an invite code during account registration (including the first admin). |
| `WRITE_ALLOW_REGISTRATION` | Set to `0` to disable self-registration after the initial admin exists. |
| `WRITE_BLOCK_PRIVATE_NET` | Set to `1` on multi-user/public servers to block custom AI endpoints targeting loopback or private networks (SSRF guard). |
| `WRITE_DATA_DIR` | Data directory path (defaults to `./data`). Must remain outside `.git`, `dist`, and `public`. |

---

## AI Providers & Privacy

- **Zero API Keys Required to Write**: All core authoring, chapter outlining, worldbuilding cards, Git snapshots, storyline branching, and EPUB/DOCX/TXT exports run locally.
- **BYOK Protocol Support**: Configure your API base URL, API key, and model names in **Settings** (`设置 → 中转站`), choosing **OpenAI Chat Completions**, **OpenAI Responses**, or **Anthropic Messages**, with optional per-task model overrides (drafting, critique, chat, memory extraction, reference analysis).
- **Data Boundaries**: When AI features are invoked (including optional background next-chapter prewriting, which can be toggled off per book), only the relevant manuscript context or selected reference excerpts are transmitted to your configured endpoint.
- **Backups**: Single-book ZIP backups export chapters and lore for one storyline. To preserve all accounts, settings, SQLite state, and full Git storyline histories, stop the server and back up the entire `WRITE_DATA_DIR`.

---

## Architecture

- [`src/`](src/) — React 19, Vite 7, Tiptap v3 rich-text editor, and `@xyflow/react` relationship graphs.
- [`server/src/`](server/src/) — Node.js + Hono API server & static host; stores manuscripts as plain text, lore/memory as structured files, application state in `node:sqlite`, and per-book history/branches via isolated Git repositories.
- [`shared/`](shared/) — Shared TypeScript types, graph models, error parsers, and text utilities.
- [`packaging/`](packaging/) — Reproducible NSIS + .NET launcher Windows x64 installer scripts and isolated acceptance tests.
- [`scripts/`](scripts/) — Offline E2E regression test suites and optional live API smoke test.
- [`docs/`](docs/) — Modular Chinese author handbook ([docs/README.md](docs/README.md)).
- [`public/`](public/) — Static theme backgrounds and bundled SIL OFL fonts.

---

## Testing & Contributing

Run typechecks, offline regression tests, and the production build from the repository root:

```sh
npm run typecheck
npm test
npm run build
```

`npm test` executes six isolated offline suites (`test-archives`, `test-merge`, `test-export`, `test-writing-live`, `test-writing-recovery`, `test-shutdown`) using temporary directories, real SQLite, local Git, and synthetic SSE streams. See [TESTING.md](TESTING.md) for details.

- **Author Handbook (中文使用手册)**: [docs/README.md](docs/README.md)
- **Changelog**: [CHANGELOG.md](CHANGELOG.md)
- **Contributing**: [CONTRIBUTING.md](CONTRIBUTING.md)
- **Security Policy**: [SECURITY.md](SECURITY.md)
- **Code of Conduct**: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)

---

## License

Source code is licensed under the [MIT License](LICENSE). Bundled fonts and third-party dependencies retain their respective licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
