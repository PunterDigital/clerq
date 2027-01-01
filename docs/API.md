# Clerq REST API

Base URL: `https://app.useclerq.net/api/v1` (a self-hosted instance serves the
same paths on its own host). This page covers what every endpoint shares, then
lists the endpoints.

The OpenAPI 3.1 document is at `GET /api/v1/openapi.json` (no key needed). It
is generated from the same Zod schemas the endpoints parse request bodies
with, so it always matches what the API accepts. In the app, **Settings -> API
-> API documentation** shows the same reference.

## API keys

An owner or admin creates keys in **Settings -> API**. Each key:

- works only in the business it was made in, even if its creator switches to
  another business in the app;
- acts as the person who made it, with that person's permissions;
- is either **read only** (GET requests only) or **read and write**;
- is shown once. Clerq stores only a SHA-256 hash of it;
- stops working when it is revoked, on the end date you may pick when you make
  it, or when its creator leaves the business.

Send it as a bearer token:

```bash
curl -H "Authorization: Bearer clq_..." https://app.useclerq.net/api/v1/health
```

The same key is also accepted by the MCP endpoint (`/api/mcp`), next to the
OAuth tokens that AI assistants use. Unlike those, a key needs no renewing.
Over MCP, neither can change the bank details (IBAN and BIC) or invite an
owner. People do that in Clerq itself.

## Health

`GET /api/v1/health` checks a key end to end and says which business and key
the request ran as:

```json
{
  "status": "ok",
  "version": "1.5.0",
  "business": { "id": "...", "name": "Acme Studio" },
  "key": { "id": "...", "name": "Panel sync", "scope": "write" }
}
```

## Errors

Errors are JSON with an HTTP status:

```json
{ "error": { "code": "not_found", "message": "Client not found" } }
```

| Status | `code` | When |
| --- | --- | --- |
| 400 | `bad_request` | The request body isn't JSON |
| 401 | `unauthorized` | No key, an unknown, ended or revoked key, or its creator left the business |
| 403 | `forbidden` | The key is read only, or its creator lacks the permission |
| 404 | `not_found` | No such record, or no such endpoint |
| 409 | `conflict` | The record's state doesn't allow it (for example an issued invoice) |
| 422 | `validation_failed` | Invalid input, `limit` or `cursor` |
| 429 | `rate_limited` | Over the key's rate limit; see `Retry-After` |

## Rate limit

120 requests a minute per key. Every response carries `X-RateLimit-Limit` and
`X-RateLimit-Remaining`; a 429 carries `Retry-After` (seconds).

## Pagination

List endpoints return `{ "data": [...], "nextCursor": "..." }`. Pass
`?limit=` (1 to 200, default 50) and, for the next page, `?cursor=` with the
previous `nextCursor`. `nextCursor` is `null` on the last page. A list goes up to
10,000 rows in total.

## Requests

Send request bodies as JSON objects (`Content-Type: application/json`). A body
that isn't JSON is a 400; invalid fields are a 422 whose message starts with
the field, for example `name: Too small: expected string to have >=1 characters`.
Dates are ISO 8601 strings (`2026-12-01` or `2026-12-01T09:00:00Z`). Money is in
minor units (cents) with an ISO 4217 currency code.

`POST` that creates something answers 201. `PATCH` changes only the fields you
send; a field sent as `null` is cleared, and a list (such as a client's
`contacts`) is replaced as a whole. An id that doesn't exist, belongs to
another business or isn't a UUID is a 404.

## Clients

| Method and path | What it does |
| --- | --- |
| `GET /clients` | List clients, newest first. `?search=` (name contains), `?includeArchived=true` |
| `POST /clients` | Create a client: `name` (required), `contacts`, `notes`, `address` (free text, printed on invoices), `postalAddress` (the same address in parts for e-invoices: `{ "street", "city", "postcode", "region", "country" }`, `country` an ISO 3166-1 code like `GB` and required, the rest optional; `null` clears it), `buyerReference` (default PO number / buyer reference copied onto each new invoice; `null` clears it), `peppolId` (the client's Peppol ID as `scheme:value`, e.g. `0184:12345678`, scheme from the Peppol EAS list; e-invoices are addressed to it instead of the address worked out from the VAT number; `null` clears it), `companyNumber`, `vatNumber`, `defaultRateMinor`, `defaultRateCurrency`, `defaultRateUnit` (`hour` or `day`), `budgetMinor`, `budgetCurrency` |
| `GET /clients/{id}` | One client |
| `PATCH /clients/{id}` | Change a client's fields |
| `POST /clients/{id}/archive` | Archive a client |
| `POST /clients/{id}/unarchive` | Bring an archived client back |
| `POST /clients/{id}/notes` | Add a note: `{ "text": "..." }` |
| `GET /clients/{id}/activity` | The client's activity thread (notes, changes, invoices), newest first |

`contacts` is a list of `{ "name", "email"?, "role"? }`.

## Projects

| Method and path | What it does |
| --- | --- |
| `GET /projects` | List projects with their client's name. `?clientId=`, `?search=` (project or client name contains) |
| `POST /projects` | Create a project: `name` and `clientId` (required), `status` (`active`, `on_hold`, `completed`), `dueDate`, `defaultRateMinor`, `defaultRateCurrency`, `defaultRateUnit`, `budgetMinor`, `budgetCurrency` |
| `GET /projects/{id}` | One project |
| `PATCH /projects/{id}` | Change a project's fields; `clientId` moves it to another client |

## Tasks

| Method and path | What it does |
| --- | --- |
| `GET /tasks?projectId=` | A project's tasks, oldest first, with `trackedSeconds` |
| `GET /tasks?search=` | Tasks whose title contains the term, across the business, newest first, with `projectName` and `clientName` |
| `POST /tasks` | Create a task: `projectId` and `title` (required), `status`, `estimateMinutes` |
| `GET /tasks/{id}` | One task |
| `PATCH /tasks/{id}` | Change a task's `title`, `status` or `estimateMinutes` |
| `POST /tasks/{id}/status` | Set only the status: `{ "status": "done" }` |
| `DELETE /tasks/{id}` | Delete a task and its time entries. 409 while any of its time is on an invoice |

Both task lists take `?status=` (`todo`, `in_progress`, `in_review`, `done`).
`GET /tasks` needs `projectId` or `search`.

```bash
curl -X POST https://app.useclerq.net/api/v1/tasks \
  -H "Authorization: Bearer clq_..." -H "Content-Type: application/json" \
  -d '{"projectId": "...", "title": "Write the brief", "estimateMinutes": 90}'
```

## Time entries and timers

A key acts as the person who made it, so "my" time and the timer are always
that person's: a key can't start or stop someone else's timer.

| Method and path | What it does |
| --- | --- |
| `GET /time-entries?taskId=` | Everyone's entries on a task, newest first (needs permission to view all time). Add `from` and `to` to limit it to a date range |
| `GET /time-entries?from=&to=` | The key creator's own finished entries with `startedAt` in `[from, to)`, oldest first, with task, project and client names |
| `POST /time-entries` | Log a manual entry: `taskId`, `startedAt` and `durationSeconds` (required), `billable` (default `true`), `note`, `rateMinor`, `rateCurrency` |
| `PATCH /time-entries/{id}` | Change the note: `{ "note": "..." }`, or `null` to clear it |
| `DELETE /time-entries/{id}` | Delete an entry |
| `GET /timer` | The running timer: `{ "timer": {...} }`, or `{ "timer": null }` |
| `POST /timer/start` | Start a timer on a task: `{ "taskId": "..." }`. A running timer is stopped and saved first |
| `POST /timer/stop` | Stop the running timer: `{ "entry": {...} }`, or `{ "entry": null }` if none was running |

`from` and `to` are ISO 8601 dates or date-times. The entry's frozen internal
cost (`internalCostMinor`, `internalCostCurrency`) is only included when the
key's creator may view profit.

## Invoices

Statuses are `draft`, `sent`, `overdue`, `paid`, `void` and `credited`. Only a
draft can be changed or deleted; once issued, an invoice can only be marked paid,
voided or credited. `credited` means credit notes (issued in the app) cover the
whole total; `creditedMinor` on an invoice is how much they cover so far.
A change the status doesn't allow is a 409.

| Method and path | What it does |
| --- | --- |
| `GET /invoices` | List invoices, newest first, with `clientName`. `?status=`, `?clientId=`, `?search=` (number or client name contains) |
| `POST /invoices` | Create a draft: `clientId`, `currency` and `taxTreatment` (`standard`, `zero_rated`, `reverse_charge`) required; `projectId`, `issueDate`, `dueDate`, `periodStart`, `periodEnd` |
| `GET /invoices/{id}` | One invoice with its `lines` |
| `PATCH /invoices/{id}` | Change a draft's `issueDate`, `dueDate`, `periodStart`, `periodEnd`, `notes`, `buyerReference` (PO number; starts as the client's) or `vatexCode` (`VATEX-EU-AE`, `VATEX-EU-IC`, `VATEX-EU-G`, `VATEX-EU-O`, `VATEX-EU-79-C`); `null` clears the last two |
| `DELETE /invoices/{id}` | Delete a draft; its time goes back to unbilled. 409 for an issued invoice: void it instead |
| `POST /invoices/{id}/lines` | Add a fixed-amount line to a draft: `{ "description", "amountMajor": "1500.00" }`, optionally `unitCode` (UN/ECE Rec 20: `HUR`, `DAY`, `WEE`, `MON`, `ANN`, `C62`; default `C62`) |
| `PATCH /invoices/{id}/lines/{lineId}` | Change a draft line's `description`, `amountMajor` or `unitCode`. A new amount replaces its hours x rate breakdown and, unless `unitCode` is sent too, makes it `C62`. Lines generated from time are `HUR` |
| `DELETE /invoices/{id}/lines/{lineId}` | Remove a draft line; its time goes back to unbilled |
| `POST /invoices/{id}/generate-from-time` | Fill a draft from the client's unbilled billable time: `grouping` (`person_rate`, `task`, `single`) required; `projectId`, `includeTaskList` (task titles in each description), `includeNotes` (timesheet notes under each description), `replace` (regenerate the time lines), `fxRates` |
| `POST /invoices/{id}/issue` | Number the draft and mark it sent |
| `POST /invoices/{id}/mark-paid` | Mark a sent or overdue invoice paid |
| `POST /invoices/{id}/void` | Void a sent or overdue invoice, optionally `{ "reason": "..." }`. It keeps its number; its time goes back to unbilled. 409 once the invoice has gone out as an e-invoice (XML downloaded, or a Factur-X PDF) or has a credit note: correct it with a credit note instead |
| `POST /invoices/{id}/duplicate` | Copy any invoice into a new draft |
| `GET /invoices/{id}/pdf-link` | `{ "url", "invoiceNumber", "expiresInSeconds" }`: a link that downloads the PDF without a key or login, for 15 minutes. The PDF is PDF/A-3b; with e-invoicing on, an issued invoice that the e-invoice export accepts is also a Factur-X / ZUGFeRD invoice (EN 16931 profile, `factur-x.xml` inside) |
| `GET /invoices/{id}/einvoice` | The issued invoice as a Peppol BIS Billing 3.0 UBL e-invoice (`application/xml`). Needs e-invoicing on in Settings; 422 lists what to fill in first. Once downloaded with a read/write key whose creator may void invoices, the invoice counts as sent as an e-invoice and can no longer be voided; a read-only key gets the XML without marking it |

| `POST /invoices/{id}/credit-notes` | Issue a credit note against a sent, overdue or paid invoice. No body credits everything left; `{ "lines": [{ "invoiceLineId", "amountMajor" }], "reason"? }` credits part. VAT follows the invoice. 409 for a draft, a void invoice or nothing left; 422 for more than a line has left |

Line amounts are sent as `amountMajor`, a plain decimal string in the
invoice's currency (`"1500"` or `"1500.00"`), and come back in minor units
(`totalMinor`). An amount with more decimals than the currency allows is a 422.
A `standard` invoice needs a standard VAT rate in settings, and a
`reverse_charge` invoice needs both VAT numbers before it can be issued (409).

`generate-from-time` answers with what it added, or with why nothing was
added: `nothing_to_bill` (with where the client's time is) or
`missing_fx_rates` (time priced in other currencies; send `fxRates`, keyed by
currency, as `{ "rate": "1.17", "source": "manual" }`).

```bash
curl -X POST https://app.useclerq.net/api/v1/invoices/.../lines \
  -H "Authorization: Bearer clq_..." -H "Content-Type: application/json" \
  -d '{"description": "Design work, October", "amountMajor": "1500.00"}'
```

## Credit notes

A credit note corrects an issued invoice: it has its own number (the
business's prefix, `CN-` by default, then `YYYY-NNNN`), credits some or all
of the invoice's lines, and counts as negative revenue on its issue date.
Amounts are positive, like the document prints them. Issue one with
`POST /invoices/{id}/credit-notes`.

| Method and path | What it does |
| --- | --- |
| `GET /credit-notes` | List credit notes, newest first, with `clientName` and `invoiceNumber`. `?invoiceId=`, `?clientId=` |
| `GET /credit-notes/{id}` | One credit note with its `lines`, `invoiceNumber` and `invoiceIssueDate` |
| `GET /credit-notes/{id}/einvoice` | The credit note as a Peppol BIS Billing 3.0 UBL `CreditNote` (`application/xml`, type 381, referencing the invoice). Needs e-invoicing on; 422 lists what to fill in first |

## Recurring invoices

A recurring invoice (retainer) generates an invoice on a schedule, as a draft
or issued (`autoIssue`).

| Method and path | What it does |
| --- | --- |
| `GET /recurring-invoices` | List schedules with `clientName` and `nextRunAt`. `?status=` (`active`, `paused`, `ended`) |
| `POST /recurring-invoices` | Create a schedule (fields below) |
| `GET /recurring-invoices/{id}` | One schedule with its `lines` |
| `PATCH /recurring-invoices/{id}` | Change the fields sent; `lines` is replaced as a whole list. Invoices already generated don't change |
| `DELETE /recurring-invoices/{id}` | Delete the schedule. The invoices it generated stay |
| `GET /recurring-invoices/{id}/invoices` | The invoices it has generated |
| `POST /recurring-invoices/{id}/status` | `{ "status": "active" \| "paused" \| "ended" }` |
| `POST /recurring-invoices/{id}/generate` | Generate the next invoice now: `{ "generated", "issued", "error" }`. 409 unless active |

Fields: `clientId`, `name`, `currency`, `taxTreatment`, `frequency` (`weekly`,
`monthly`, `quarterly`, `yearly`), `interval` (1 to 52), `startDate`,
`netTermsDays` (0 to 365), `autoIssue` and `lines` (1 to 50 of
`{ "description", "amountMajor" }`) are required; `projectId`, `endDate`,
`occurrenceLimit` and `notes` are optional.

## Expenses

| Method and path | What it does |
| --- | --- |
| `GET /expenses` | List expenses, newest first. `?status=` (`unpaid`, `paid`), `?from=` and/or `?to=` (`incurredAt` in `[from, to)`), `?search=` (description, vendor or category contains), `?tag=` (a tag id, repeatable: carrying any) |
| `POST /expenses` | Create an expense: `description`, `amountMinor`, `currency` and `incurredAt` required; `vendor`, `category`, `notes`, `tagIds` (tag ids; tags are managed in the app) |
| `GET /expenses/{id}` | One expense |
| `PATCH /expenses/{id}` | Change the fields sent |
| `POST /expenses/{id}/status` | `{ "status": "paid" }` or `{ "status": "unpaid" }` |
| `DELETE /expenses/{id}` | Delete an expense and its receipt |

Receipts aren't part of the API yet: attach or scan them in the app. An
expense says whether it has one (`receiptFilename`, `receiptMimeType`) but
the file isn't sent, a `PATCH` keeps it, and a body with `receipt` is a 422.
Expenses belong to the business, not to a project, so there is no project
filter.
