# Security Policy

AI Trading BOT connects to brokers, AI providers and market data, and it can place real orders. We take security
reports seriously and are grateful to everyone who discloses a vulnerability responsibly.

> [!WARNING]
> **Review security before you trade with real money.** Before you connect the bot to a live broker account or let it
> place trades with real funds, review your deployment for security weaknesses. Check your credentials, access
> controls, network exposure and dependencies, and complete the checklist in
> [Keeping Your Own Deployment Safe](#keeping-your-own-deployment-safe). Test with paper trading or very small
> positions first.
>
> **Limitation of liability.** This software is provided "as is", without warranty of any kind. The authors and
> contributors are not responsible for any security breach of your systems, accounts or credentials, or for any
> financial loss from live trading, however it arises. You use the software at your own risk and are solely
> responsible for securing your deployment and for every trade it places.

## Supported Versions

The project has no numbered releases yet. Security fixes go only to the latest code on the `main` branch.

| Version                          | Supported          |
| -------------------------------- | ------------------ |
| `main` (latest commit)           | :white_check_mark: |
| Older commits, forks and copies  | :x:                |

If you run your own copy, pull the latest `main` and redeploy to get security fixes.

## Reporting a Vulnerability

**Do not open a public issue, discussion or pull request for a security problem.**

Report it privately through GitHub's private vulnerability reporting form:

**[Report a vulnerability](../../security/advisories/new)**

You need to be signed in to GitHub. You can also open the repository's **Security** tab and click
**Report a vulnerability**. Only you and the maintainers can see your report.

Please include:

- What the problem is and which part it affects (Worker, dashboard, VPS service, laptop prediction engine, scripts).
- Steps to reproduce it, or a small proof of concept.
- What an attacker could do with it, for example read credentials, bypass login or OTP, place or change orders.
- Any fix you suggest.

Never include real API keys, broker tokens, passwords, OTPs or personal data in a report. Use placeholders.

## Out of Scope

- Problems in your own deployment caused by changed code, weak passwords or leaked `.env` files.
- Bugs in third-party services (Cloudflare, brokers, AI providers, Telegram). Report those to the vendor.
- Trading losses, model predictions or strategy results. These are not security issues.
- Denial-of-service, spam or social-engineering tests.
- Reports from automated scanners with no working impact.

## Rules for Testing

- Test only against your own deployment, with your own accounts and paper or very small positions.
- Never test against other people's deployments, brokers or accounts.
- Do not access, change or delete data that is not yours.
- Stop and report as soon as you confirm a problem.

We will not take action against anyone who follows this policy in good faith.

## Keeping Your Own Deployment Safe

- Never commit `.env`, `config/.env`, `worker/.dev.vars`, `*.key` or `*.pem`. `.gitignore` already excludes them.
- Turn on the pre-commit check once after cloning: `git config core.hooksPath .githooks`.
- Run `node scripts/check-public.mjs` before you push.
- Enter AI, broker and MCP credentials only in the Settings page, never in code or `.env`.
- Use a long, unique password and keep your recovery codes offline.
- Keep VPS and laptop inbound ports closed. All calls are signed, so none need to be open.
- If a token or key is ever exposed, revoke it at its provider right away and set a new one.

## Disclaimer

This project is provided "as is" under the [MIT License](LICENSE). You are responsible for securing your own
deployment and for any trades it places.
