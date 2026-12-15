# Security Policy

## Supported Versions

Security fixes are provided for the latest release on `main`:

| Version | Supported |
| --- | --- |
| `0.1.x` | Yes |
| `< 0.1.0` | No |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub Issues.**

Instead, please use GitHub Private Vulnerability Reporting in the **Security** tab of this repository:

- Open a private report via [GitHub Security Advisories](https://github.com/a2959927683/qingye-writing-room-oss/security/advisories/new).

Please include:
- A clear description of the vulnerability and its potential impact.
- Step-by-step reproduction instructions or a minimal proof of concept.
- Affected version (`v0.1.x` release or commit SHA) and runtime mode (Windows installer vs. source).

We aim to acknowledge reports within 72 hours and coordinate a fix and release notes before public disclosure.

## Local-First Security Practices for Users

- **Bind address & registration**: By default, Qingye listens on `127.0.0.1:5173`. If you expose it beyond localhost, always set a strong `WRITE_INVITE_CODE` before registering the first administrator account and consider setting `WRITE_ALLOW_REGISTRATION=0` afterward. For shared/public instances, set `WRITE_BLOCK_PRIVATE_NET=1` to prevent custom model endpoints from reaching loopback or internal network addresses.
- **API keys & model data**: Remote model providers (OpenAI Responses, OpenAI Chat Completions, Anthropic Messages) receive only the manuscript context required by the triggered task. Never commit your data directory, `.db` files, or API credentials to Git.
- **Windows installer verification**: The Windows x64 installer (`Qingye-Setup-*-x64.exe`) is currently unsigned. Always download installers from the official [GitHub Releases](https://github.com/a2959927683/qingye-writing-room-oss/releases) page and verify the `.sha256` checksum before running.
