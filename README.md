<div align="center">

<img src="public/og.png" alt="Clerq: the open-source business OS for dev studios" width="820">

# Clerq

An open-source, self-hostable business operating system for
developer-freelancers and small dev studios: clients, projects, time
tracking, expenses and invoicing in one connected flow.

**[Use it live →](https://app.useclerq.net)** &nbsp;·&nbsp;
[Website](https://useclerq.net) &nbsp;·&nbsp;
[Documentation](https://useclerq.net/docs) &nbsp;·&nbsp;
[Self-host](#self-host-one-command)

</div>

## Try it

- **Hosted:** sign up at **[app.useclerq.net](https://app.useclerq.net)**, no
  install, use it in your browser.
- **Self-hosted:** one `docker compose up` (see [below](#self-host-one-command)).

## Features

- **Clients** with contacts, default rates, VAT numbers and an activity thread
- **Projects and tasks** with a kanban board and list views
- **Time tracking:** start/stop timers, manual entries, and a weekly timesheet
- **Invoicing:** generate lines from unbilled time (grouped your way) or add
  fixed amounts; multi-currency with ECB conversion fixed per line;
  standard / zero-rated / reverse-charge VAT; gapless per-year numbering;
  draft / sent / paid / overdue lifecycle; branded PDF export
- **Recurring invoices (retainers):** set a schedule once: client, tax
  treatment and fixed-amount lines on a cadence (weekly through yearly, every
  _N_ periods) with net terms and an optional end date or occurrence cap. Clerq
  drafts each invoice when it comes due and either leaves it for review or
  auto-issues it; pause and resume any time. A built-in scheduler runs the
  sweep, with an optional token-guarded `/api/cron/run` for external cron
- **Expenses:** capture expenses and attach them to projects
- **AI & MCP:** an embedded [Model Context Protocol](#ai--mcp) server lets AI
  assistants run your business through the same rules as the web app
- **Provably-correct money math:** every billing rule is fixture-tested with
  hand-verified expected output, using minor-unit integer arithmetic so floats
  never touch money
- **Teams and roles:** small-team memberships with roles and permissions,
  everything scoped per business
- **Multiple businesses per account:** one login can own and belong to several
  businesses, with a topbar switcher to move between them - clean separation,
  no second account needed
- **CSV import** with interactive column mapping for migrating clients in
- **Auth:** email/password (Better Auth), optional Google SSO via env config,
  server-side database sessions
- **One-command self-host** via docker-compose, demo seed included

## Screenshots

> Captured from the built-in demo data (`pnpm db:seed`). See
> [`docs/screenshots`](docs/screenshots) to regenerate them.

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/projects.png" alt="Projects and tasks" /></td>
    <td width="50%"><img src="docs/screenshots/time-tracking.png" alt="Time tracking" /></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/invoice.png" alt="Invoicing" /></td>
    <td width="50%"><img src="docs/screenshots/recurring.png" alt="Recurring invoices" /></td>
  </tr>
</table>

## AI & MCP

Clerq ships an embedded **[Model Context Protocol](https://modelcontextprotocol.io)**
server, so AI assistants (Claude, or any MCP client) can run your business
data directly, under the same permissions and per-business boundary as the web
app.

- **50+ tools** spanning clients (with contacts, notes and per-member rates),
  projects, tasks, time tracking, invoicing, expenses, profit reporting, team
  management and the business's own settings (address, VAT, e-invoicing
  details, branding).
- **Every tool wraps the same tRPC layer the UI uses**, so validation and the
  per-business tenancy boundary are identical; an assistant never gets a side
  door into your data.
- **OAuth 2.1 authorization** (via Better Auth) with a consent screen, so you
  can connect a client without minting or pasting long-lived tokens. A client
  that asks for `clerq:read` only can look but not change anything; every other
  client gets the full access the consent screen describes.
- **Signed, short-lived invoice PDF links**, so an assistant can hand you a
  downloadable invoice without a browser login.
- Served at `/api/mcp` inside the app, with nothing extra to deploy.

Point any MCP client at your instance:

```
https://app.useclerq.net/api/mcp     # hosted
https://<your-instance>/api/mcp      # self-hosted
```

**AI receipt scanning (optional):** set an `OPENROUTER_API_KEY` to add a “Scan
with AI” button on the expense form that reads an uploaded receipt (PNG, JPEG
or PDF) and pre-fills the fields. It stays hidden unless configured; see
`.env.example`.

See the [AI docs](https://useclerq.net/docs) for the full tool list and
client-setup walkthrough.

## Self-host (one command)

Requires Docker.

```bash
git clone https://github.com/PunterDigital/clerq.git
cd clerq
docker compose up
```

This starts Postgres, applies database migrations, and serves the app on
[http://localhost:3000](http://localhost:3000). Defaults are fine for
trying it locally; set `POSTGRES_PASSWORD` and `BETTER_AUTH_SECRET` (see
`.env.example`) before exposing it anywhere. Clerq refuses to start with the
example secret once other machines can reach it.

For an instance you rely on, set `CLERQ_TAG` in `.env` to a
[released version](https://github.com/PunterDigital/clerq/releases), for example
`CLERQ_TAG=1.11.4`. Without it you get the newest release each time you pull the
image. With it, you update when you change the number.

### Send mail and verify email addresses (optional)

Set the `SMTP_*` and `MAIL_FROM` values in `.env` (see `.env.example`) to let
Clerq send mail. Any SMTP server works. Once a mail has arrived, you can also set
`CLERQ_REQUIRE_EMAIL_VERIFICATION=1`: then everyone confirms their email address
before they can use their account, people who signed up earlier included.

### Make yourself a platform admin

The System Administration area (cross-tenant stats and moderation) requires an
existing platform admin, which the first sign-up cannot be. Create your account
in the app, then bootstrap yourself from the running container:

```bash
docker compose exec app node grant-admin.mjs you@example.com
```

It shows the account and asks you to confirm (add `--yes` to skip the question).
It's idempotent, so re-running is harmless. Once you're in, grant any other
admins from System Administration → Users. (Contributors running from a source
checkout can use `pnpm admin:grant <email>` instead.)

Platform admins need a second step at sign-in: a code from an authenticator app.
A new admin has two weeks to turn it on, then System Administration closes until
they do. Everyone else can turn it on under Settings → Account. Someone who signs
in with Google only is exempt, because their Google account has its own.

If someone loses both their phone and their recovery codes, check that it is
really them, then turn it off for their account:

```bash
docker compose exec app node turn-off-second-step.mjs you@example.com
```

### Who tried to sign in

Every sign-in, sign-up, password change, app approval, refused API key and refused
cron token is one line of JSON in the server log, with the time, the IP address and
whether it worked:

```bash
docker compose logs --no-log-prefix app | grep '"log":"auth"'
```

A refused sign-in names the account by the SHA-256 hash of its email address in
small letters (`printf %s you@example.com | sha256sum`). The IP address is only
right when Clerq knows your proxy, see `CLERQ_TRUSTED_PROXIES` in `.env.example`.

### View the app as a user (support)

To diagnose a problem someone reports, open their page under System
Administration → Users and choose **View as this user**. You give a reason,
then see the app exactly as they do: their business, their permissions, their
data. It is read-only (every change is refused, and data export is off), ends
after an hour or when you click **Stop viewing** in the banner, and each visit
is listed with its reason under **Support access** on that user's page. Other
platform admins and suspended accounts can't be viewed as.

### Check which version is running

`GET /version` returns the running release, e.g. `{"version":"1.4.0"}`
(`null` for an image built from source). It needs no sign-in, so it works for
deploy checks and uptime monitors.

### Usage reports

Once a day, a self-hosted Clerq tells app.useclerq.net that it exists, so we know
how many installs there are and which versions they run. It sends two things:

```json
{ "installId": "a random number made for this only", "version": "1.12.0" }
```

- **Switch it off:** set `CLERQ_TELEMETRY=0` in `.env`, or untick "Count this
  install" in System Administration → Settings. Without a platform admin the
  switch is in Settings → System. The first report goes out a day after the
  install, or after the update that brought this, so there is time to do so.
- **More details are off** until a platform admin switches them on: operating
  system and architecture, server type (Docker, Kubernetes or other), the major
  version of Postgres, and a rough number of users such as "6-20". The settings
  page shows exactly what is sent.
- **Never sent:** names, email addresses, clients, amounts, or the address of your instance.
- **On our side** no IP address is stored with a report, and an install that
  stops reporting is removed after 90 days.

Without internet access nothing happens and Clerq works as usual. A build from
source has no release version and never reports.

## Local development

Requires Node 24+, pnpm 10+, and a Postgres instance (or use
`docker compose up postgres`).

```bash
pnpm install
cp .env.example .env   # point DATABASE_URL at your Postgres, set BETTER_AUTH_SECRET
pnpm db:migrate
pnpm db:seed           # optional demo data (demo@clerq.local / clerq-demo), local database only
pnpm dev
```

Quality gate (all must pass before any commit):

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm test:billing
pnpm build
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for repo layout and conventions.

## Licence

[AGPL-3.0](LICENSE). You can self-host, modify, and redistribute freely;
if you run a modified version as a network service, you must offer its
source to your users. Chosen so the project stays genuinely open.
