# Contributing to Qingye Writing Room

Thank you for your interest in **Qingye Writing Room (青野写作室)**! Contributions—from bug reports and documentation improvements to test coverage and feature pull requests—are very welcome.

> 欢迎为**青野写作室**提交问题反馈、文档改进或代码 PR。提交前请先阅读下方的开发环境与测试要求，确保所有保稿与离线回归测试通过。

## Code of Conduct

This project adheres to the [Contributor Covenant Code of Conduct](CODE_OF_CONDUCT.md). By participating, you are expected to uphold this standard.

## Development Prerequisites

- **Node.js**: `>= 24.9.0` (uses Node's built-in `node:sqlite`)
- **npm**: bundled with Node.js 24+
- **Git**: command-line `git` available on `PATH` (each book manages its own Git repository for snapshots and storylines)

## Local Setup

```sh
git clone https://github.com/a2959927683/qingye-writing-room-oss.git
cd qingye-writing-room-oss
npm ci
npm run build
npm start
```

By default, the local server listens on `http://127.0.0.1:5173`. See [README.md](README.md) for environment variables (`WRITE_DATA_DIR`, `WRITE_INVITE_CODE`, `HOST`, `PORT`).

## Testing & Verification Checklist

Because Qingye prioritizes **zero manuscript loss** across saves, storyline forks, merges, and crash recovery, all code changes must pass typechecking, offline regression tests, and the production build before opening a pull request:

```sh
npm run typecheck
npm test
npm run build
```

- `npm test` runs six isolated offline regression suites (`test-archives`, `test-merge`, `test-export`, `test-writing-live`, `test-writing-recovery`, `test-shutdown`) using temporary directories and synthetic manuscripts—no external API keys or personal data are touched.
- See [TESTING.md](TESTING.md) for detailed test descriptions, live model verification (`npm run test:live`), and manual UI verification scenarios.
- Windows GitHub Actions CI (`.github/workflows/windows-ci.yml`) automatically runs `typecheck`, `npm test`, and `npm run build` on every pull request targeting `main`.

## Making Changes & Opening a Pull Request

1. **Discuss large changes first**: Open an [Issue](https://github.com/a2959927683/qingye-writing-room-oss/issues) before starting major architectural or UI changes so we can align on design and manuscript-safety invariants.
2. **Branch from `main`**: Keep pull requests focused and scoped to a single bug fix, feature, or documentation improvement.
3. **Protect manuscript integrity**:
   - Never silently overwrite unsaved edits or unconfirmed drafts.
   - Respect per-book Git worktree and line locks (`withLineLock` / `withBookLock`).
   - Do not commit secrets, personal data directories, `dist/`, or `data/` artifacts.
4. **Describe your verification**: Fill out the [Pull Request Template](.github/PULL_REQUEST_TEMPLATE.md) and note which tests and manual checks you ran.

## Reporting Bugs & Requesting Features

- For bugs, use the [Bug Report](.github/ISSUE_TEMPLATE/bug_report.yml) template and include your installation method (Windows x64 installer vs. source), OS, Node.js version, and reproduction steps.
- For feature ideas, use the [Feature Request](.github/ISSUE_TEMPLATE/feature_request.yml) template.
- For security vulnerabilities, **do not** open a public issue; please follow [SECURITY.md](SECURITY.md).
