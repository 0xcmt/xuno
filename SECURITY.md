# Security Policy

## Reporting a Vulnerability
Do not open a public issue for security vulnerabilities. Report them privately to the repository owner with:
- A short description of the issue
- Steps to reproduce
- Affected file or command
- Any logs with secrets removed

## Deployment Security
- Keep `.env` out of version control.
- Rotate Discord tokens and database passwords if exposed.
- Run PostgreSQL on a private network or with TLS enabled.
- Grant the bot only the Discord permissions needed for the features you enable.
- Keep Node.js, PostgreSQL, and npm dependencies up to date.
