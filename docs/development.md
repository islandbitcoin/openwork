# Developing OpenWork

The application on `main` runs on Cloudflare Workers. D1 stores jobs, submissions and reward records. R2 holds private video submissions and new task attachments. Workers AI reviews photos for jobs that use automated checks.

| Directory | Contents |
| --- | --- |
| [public](../public/) | Job board, camera, maps, language switch and landing page |
| [src](../src/) | Job posting, submissions, reviews, Nostr sign-in and Lightning accounting |
| [migrations](../migrations/) | Ordered changes to the D1 database |
| [front](../front/) | Public routes that forward requests to the Worker |
| [test](../test/) | Local tests for jobs, payments, permissions and browser flows |

### Files attached by a job poster

A requester can attach one original video up to 900 MB (900,000,000 bytes). Photos, PDFs and plain text have a 64 MiB limit (67,108,864 bytes). An HTTPS link is also supported. On phones the form shows upload progress and keeps the selected file available for a retry while the form stays open.

Videos above 64 MiB travel in separate requests. The server checks the completed video before saving a draft that can proceed to checkout. Only the requester can download the file while the job is a draft. It can be downloaded from the published job after payment. Older task attachments in D1 still work. The testimonial job has its own submission and payment flow.

Apply migrations through `0044.sql` before deploying the new upload handler. Keep the existing `IMPRESSION_VIDEOS` R2 binding.

## Local development

Follow the [quick start](../README.md#run-locally) to install the pinned dependencies, run the tests and apply migrations to a local database. Workers AI calls use Cloudflare even during local development and may incur charges. The test suite uses fixtures instead. A fresh database will not contain production jobs or worker proofs. The [browser checks](../test/browser/) exercise interactions such as browsing jobs, scanning invoices and switching languages.

## Payments and deployment

The sample [Worker configuration](../wrangler.jsonc) contains a placeholder database ID and has live payments turned off. For a separate deployment, configure your own Cloudflare resources, wallet, funding limits and reviewer identity. Keep wallet keys, worker recovery codes, private proof images and database exports out of Git.

Workers withdraw by scanning or pasting a Lightning invoice. A fixed-amount invoice can use part or all of the available balance. Amountless invoices depend on mint support. Use a fixed-amount invoice with Forge.

### Pausing work and stopping payouts

Pausing work at the front (`OPEN_FOR_WORK` set to anything but `yes` in the [front configuration](../front/wrangler.jsonc)) stops new paid work only. Sign-in, balances, withdrawals and recovery stay open, so workers can still take out what they earned. The switch that stops payouts is `LIVE_PAYMENTS` on the Worker: set it to `off` and withdrawals stop while earned balances stay in place.

A front pause does not stop the poster campaign clock. While `CAMPAIGN_ENABLED` is `1`, reviewers cannot reach the review route through a paused front, yet the 14-day review deadline keeps running, and pending entries past it are rejected unpaid with their photo and location removed. Setting `CAMPAIGN_ENABLED` to `0` stops that rejection during the pause, but the deadline counts from upload, so entries older than 14 days are rejected on the first scheduled run after the campaign is switched back on. Before a long pause, clear the pending review queue.

## Review video testimonials

Leo can open [Review testimonials](https://brain.openwork.works/#testimonial-reviews) directly or find it under **You** after signing in with Primal. Each pending submission has a private video player. **Approve and credit** adds the prepaid reward to the worker’s Earnings once. **Decline** asks for confirmation and releases the spot. Open **Approved** to replay an approved video and see which worker received the credit and how many sats went into their Earnings. Workers who keep their name private appear under an anonymous label. Replaying a video leaves the credit unchanged. Both decisions keep the video private. Publication requires separate permission from the worker.

## Testimonial activity

Open [Jobs admin → Video testimonials](https://brain.openwork.works/#admin/first-impressions) with the authorized Nostr reviewer account. The activity panel counts attempts at each step over the past seven days. One attempt can reach several steps. The waiting count comes from private video submissions still pending review, regardless of age.

A tap on **Record a video** opens the native picker. OpenWork can tell when a file comes back and when the server receives it. Some phones never tell the page why a picker closed, and an offline phone may be unable to report a failure. A gap between steps alone does not establish that an upload failed. Activity collection is separate from the paid job and cannot reserve a spot. The service limits diagnostic writes during bursts and removes attempt records after seven days. Confirmed receipts and the review queue come from the submission records.

## Review the Venezuela poster campaign

Sign in with Primal or another Nostr signer, then open **You → Poster campaign dashboard**. The [reviewer link](https://brain.openwork.works/#poster-dashboard) also brings the assigned account back to the dashboard after sign-in. **Pending review** shows submissions that still need a decision or another check. If GPS passed and the AI couldn’t decide, inspect the photo and tap **Approve and credit** to add the prepaid reward to the worker’s Earnings. OpenWork records it as a reviewer decision. A check in progress or a rejected photo cannot be approved this way. **Completed photos** lists approved posters, including private submissions. A photo that has reached its retention limit remains in the history with an unavailable-photo notice.

An additional poster reviewer can be assigned with the production setting `CARACAS_ADDITIONAL_REVIEWER_NPUB`. They sign in with their own Nostr signer and use the same poster dashboard. This role can view retained proofs and review eligible placements. It does not grant testimonial review, Jobs admin, worldwide map access or requester funding controls. Removing the setting revokes the assignment on the next request.

The same account can open [Completed poster map](https://brain.openwork.works/#poster-map). The map opens on Venezuela, groups nearby placements and distinguishes earnings credit from a completed Lightning withdrawal. The campaign reviewer is configured through `CARACAS_REVIEWER_NPUB`. Worldwide map and Jobs admin access are separately restricted.

## Remove a posted task

In [Jobs admin](https://brain.openwork.works/#admin), open a marketplace job, choose **Delete task**, then confirm the job title. Removal takes it off the public board and prevents new claims. Someone who already claimed it can still submit work for review. Funding, payment records, and submitted evidence are preserved. Removal sends no refund and triggers no payout. The control requires the admin’s personal Nostr sign-in. The built-in campaigns have separate funding and review flows.

## Other versions

The [Stadeum worker snapshot](https://github.com/islandbitcoin/openwork/tree/stadeum/open-work-worker) preserves an earlier phone app that relies on the Stadeum host. It has a separate history from the Cloudflare application.

See the [campaign planner](campaign-planner.md) for organizer access, local development, guide sources and job preparation.
