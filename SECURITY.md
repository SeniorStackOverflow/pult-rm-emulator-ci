# Security Policy

## Supported versions

| Version | Supported |
| ------- | --------- |
| 1.3.x   | ✅ |
| < 1.3   | ❌ |

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

1. Use GitHub's private reporting: **Security → Report a vulnerability** on this repository.
2. Include affected version, steps to reproduce, impact, and (if possible) a suggested fix.
3. You will get an acknowledgement within **7 days** and a status update within **14 days**.
4. Please allow a fix to be released before public disclosure (coordinated disclosure, 90 days max).

## Legitimate-use scope

Pult is a developer tool for remote control and diagnostics of **developer-owned devices** and for **authorized QA/testing** only.

- Do not use it on devices you do not own or are not explicitly authorized to test.
- The SDK requires explicit user consent before starting a session; do not bypass it.
- Android platform restrictions (screenshots, clipboard, SMS, files) must be respected, not circumvented.

## Secrets

- **Never commit secrets, tokens, passwords, PINs, or keystores to git.** Use environment variables and GitHub Actions secrets.
- Device tokens are per-device bearer tokens; rotate them if exposed.
- If you find a leaked credential in this repository or its releases, report it privately as described above.
