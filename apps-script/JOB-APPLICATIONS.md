# Job Application Storage

The existing `/api/jobs` Cloudflare route saves a private text file in the Wash
Company's Job Applications Drive folder before sending the Discord notification.
The file contains every field, its application ID, and an Eastern-time timestamp.
Discord includes a private Drive link. Experience beyond Discord's field limit is
abbreviated in the notification only; Drive retains the complete text.

Folder: `1iQdts_aZv6aFvWdvPGYac5AyL-OXSMGO`

Google project: `1bk-KjnBiUyavl459aeqWea41vwWVW9HlcbElxybmk_o75ywwPFZqkcfU`

## Configuration

- Deploy `job-applications.gs` as a Google Apps Script web app owned by
  `andrew@wash.ooo`, executing as the owner. The Google access setting is Anyone
  so Cloudflare can call it; every write requires the independent shared secret.
- Google Script Properties: `JOBS_WRITER_SECRET`.
- Cloudflare encrypted secrets: `JOBS_APPS_SCRIPT_URL`, `JOBS_WRITER_SECRET`.
- Preserve all other bindings, particularly `DISCORD_WEBHOOK_URL`, bin service,
  and weight-tracker settings. Do not put secrets in source or browser code.
- Drive files inherit the private destination folder's access. There is no public
  application-read endpoint. The Google script's OAuth grant is Drive-wide even
  though the code targets a single hardcoded folder.

## Failure and Retry Behavior

The browser reuses an application UUID while retrying unchanged fields. The
Google writer locks file creation and reuses an existing name/UUID file. After
Discord accepts a message, the writer marks the file description as notified.
Acknowledged retries skip Discord. If Drive fails, no success or Discord message
is sent. If Discord fails after saving, the form retains the details and explains
that retrying will finish notification without creating a second file.

This is not exactly-once delivery: concurrent requests or a timeout after Discord
accepts a message but before the receipt is recorded can repeat a notification.
There is no automatic background notification retry. Refreshing the page resets
the browser's pending UUID. Applicant data is never persisted in browser storage
or included in backend logs.

Run `node --test workers/jobs-discord.test.mjs workers/instagram/worker.test.mjs`.
Use clearly labeled synthetic applicant details for end-to-end tests, then move
test files to Drive Trash. Do not replay real applicants without authorization.
