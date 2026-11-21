# Bridge ↔ server API

The bridge phone only makes **outgoing** HTTPS requests, so it works behind any router.
Every request carries:

```
Authorization: Bearer <bridge key>
X-Printer-Id: <printer id>
```

The server must reject (401) any request where the key does not belong to that printer ID.

## `GET /api/bridge/next?wait=25`

Long poll. Hold the request open up to `wait` seconds until a **paid** job exists for this printer.

- `204` — nothing to print yet; the bridge asks again immediately.
- `200` — a job:

```json
{ "id": "J123", "fileUrl": "/api/bridge/jobs/J123/file", "copies": 2, "color": false, "name": "Notes.pdf" }
```

Rules for the server:
- Only hand out jobs whose payment the gateway has confirmed server-to-server.
- The file must already be the final print-ready **PDF** (selected pages only, images converted to PDF).
- When a job is handed out, mark it `sent` and never hand it out again automatically. Re-sending could print twice; a human or a refund decides instead.
- Don't hand out jobs while the latest heartbeat says `ready: false`.

## `GET <fileUrl>`

Returns the PDF. Same auth headers. `fileUrl` may be a path on the server or a full URL (e.g. a signed storage link).

## `POST /api/bridge/jobs/<id>/status`

```json
{ "state": "printing" }
{ "state": "done" }
{ "state": "failed", "message": "Printer not ready: media-empty-error" }
```

`done` means the printer itself reported the job as completed. On `failed`, refund the customer.
Delete the stored file on `done` or `failed`. The bridge retries the final report for about 4 minutes if the server is unreachable.

## `POST /api/bridge/heartbeat` (every 30 s)

```json
{
  "appVersion": "0.1.0",
  "printerReachable": true,
  "ready": true,
  "printer": "EPSON L3150 Series",
  "state": 3,
  "reasons": ["marker-supply-low-warning"],
  "formats": ["image/pwg-raster", "image/jpeg"]
}
```

## `POST /api/bridge/upi-notification` (direct UPI only)

Sent by a phone with **Payment listener** on, for each notification from the UPI apps in its settings:

```json
{ "package": "com.phonepe.app", "title": "₹60.01 received", "text": "from Priya S",
  "bigText": "", "subText": "", "key": "0|com.phonepe.app|…", "postTime": 1795269276492 }
```

The server reply is `{ "result": "matched by exact amount", "jobId": "…" }`, or a reason it didn't match.
An order is marked paid only when the notification is an incoming payment **and** its amount equals the
order's unique amount. If the order reference (e.g. `QP7K2M9X`) appears in the text, it must belong to that
order. The same `key` + `postTime` is only processed once.

`state`: 3 idle, 4 printing, 5 stopped. If no heartbeat arrives for 2 minutes, treat the printer as offline:
stop taking payments for it and alert the owner.
