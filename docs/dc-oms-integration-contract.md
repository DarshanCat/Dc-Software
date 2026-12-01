# >>> VERSION 2 (supersedes v1 wherever they differ). Architecture: "Vendor Dispatch Architecture v2" page. <<<

## What v2 changes
1. **OMS Production Entry "At Vendor" = pieces + receive gate only.** OMS sends the request WITHOUT vendor and process: `vendor_name` and `process_name` are null/absent in `wo-intent` PLAN. Stores choose vendor and process in the DC.
2. **dc-created now carries the vendor and process**: `POST /wo-intent-fulfilled` body adds `vendor_name`, `process_name`, `dc_date` (ISO) (all optional but DC should send them). OMS shows them in Vendor Tracking.
3. **Pieces leave the OMS gate at Send** (OMS opens a placeholder trip at once). `vendor-trips` (Security OUT) therefore only records the gate-out time and checks the piece count: `dispatched_qty` must equal the requested pieces, otherwise OMS answers 409 with a message (DC keeps the event FAILED/PENDING and shows the message).
4. `security-return` (INSIDE): unchanged. DC must show an "Inside" indicator with the time on the DC page (and on its dashboards if cheap).
5. `returns` (Store entry = RECEIVED): unchanged path and body. `good_qty` = pieces the Store counted. OMS lands them at the receive gate chosen in the request and closes the trip. Less than sent: trip stays open for the rest until SCM closes it short in OMS.
6. **NEW OMS -> DC messages** (header `x-oms-token` = DC's OMS_INTEGRATION_TOKEN; same auth helper as `/wo-intent`; replay of an `event_id` returns `200 {"ok":true,"duplicate":true}`; impossible state -> `409 {"ok":false,"error":"..."}`):
   - `POST {DC}/api/integrations/oms/mrb-result`
     `{ "event_id", "intent_id", "dc_number", "applicable": true|false, "good_qty": int, "rejected_qty": int, "scrap_qty": int, "reviewed_at": "ISO" }`
     applicable=true: OMS reviewed ALL received pieces (good+rejected+scrap == Store received qty). DC fills the Quality stage with these numbers AUTOMATICALLY, as if Quality inspection had been submitted (by "OMS MRB (auto)"), and the DC then shows "Waiting for SCM approval (OMS)".
     applicable=false: no MRB will happen for these pieces (they came back as already-completed stock). DC leaves Quality MANUAL as today. Numbers are ignored.
   - `POST {DC}/api/integrations/oms/scm-approval`
     `{ "event_id", "intent_id", "dc_number", "approved_by": "name", "approved_at": "ISO" }`
     DC records "Approved by SCM in OMS" (who, when) and lets the DC continue to its next normal step.
7. For a DC created from an OMS request the **manual Quality entry is hidden / read only once mrb-result(applicable=true) arrived**; before it arrives DC shows "Waiting for OMS MRB". DCs without omsIntentId keep every step exactly as today.
8. Gating of the DC's next steps until scm-approval: do the LEAST invasive thing that works. Preferred: for OMS-linked DCs the step that follows Quality requires the SCM approval flag; if that is too invasive for the existing workflow code, show the state only (informational) and report it.

## OMS intent statuses in v2
`PLANNED` (Requested) -> `DC_CREATED` -> `AT_VENDOR` (Security out) -> `SECURITY_IN` (Inside) -> `RECEIVED` (Store entry, pieces landed) -> `MRB_DONE` -> `APPROVED` (SCM); `CANCELLED` only from PLANNED. (v1's RETURNED is now RECEIVED.)

---- v1 text below (still true except where v2 says otherwise) ----

# DC Software <-> OMS: vendor-dispatch sync (build contract)

Source design: `~/Downloads/DC Software ↔️ OMS Architecture.html` (+ one change: the Security RETURN is now sent to OMS).
Two separate deployments, two databases. The ONLY link is the HTTP calls below. Everything is additive and OFF by default.

## Workflow (what the user asked for)
1. SCM plans a vendor dispatch of a WO in OMS (WO, gate it leaves from, pieces, vendor, process, **return gate**). OMS notifies DC Software.
2. DC Stores sees it as a notification / pending request, clicks it, and creates the DC. The WO data is prefilled in the DC form.
3. DC created  -> OMS records the intent as **DC_CREATED** ("planned to vendor").
4. Security dispatch (gate OUT) in DC -> OMS opens the vendor trip: **AT_VENDOR** ("outside").
5. Security return (gate IN) in DC -> OMS records **SECURITY_IN** ("inside, not yet verified"). Informational: no stock moves.
6. Store verification in DC -> OMS records the return on the trip and the pieces land at the **return gate SCM chose** in step 1. **RETURNED** when the whole trip is received.
(DC's own "Manager approves" step stays DC-only and sends nothing.)

## Auth (shared-secret headers, constant-time compare, no sessions)
- OMS -> DC: header `x-oms-token: <DC's OMS_INTEGRATION_TOKEN>` (already used by the read-only link). OMS env: `DC_API_URL`, `DC_API_TOKEN`.
- DC -> OMS: header `x-dc-token: <OMS's DC_INBOUND_TOKEN>`. DC env: `OMS_API_URL`, `OMS_API_TOKEN`.
- Missing / wrong token -> 401. Token not configured on the receiving side -> 503 (integration disabled).
- Local demo values: OMS `http://127.0.0.1:8000`, DC `http://127.0.0.1:3002`; tokens are throw-away strings you choose.

## Switches (both default OFF = today's behaviour)
- OMS: `DC_INTEGRATION_ENABLED=true` (needs `VENDOR_TRIPS_ENABLED=true`, `DC_API_URL`, `DC_API_TOKEN`, `DC_INBOUND_TOKEN`).
- DC: `OMS_SYNC_ENABLED=true` (needs `OMS_API_URL`, `OMS_API_TOKEN`). With it off DC never calls OMS; the inbound endpoint still answers only if `OMS_INTEGRATION_TOKEN` is set.

## OMS -> DC  `POST {DC}/api/integrations/oms/wo-intent`
```json
{
  "action": "PLAN",                       // or "CANCEL" (only while still PLANNED)
  "intent_id": "uuid",                    // OMS id, the idempotency key
  "wo_number": "WO-1234",
  "part_number": "BRZ-BUSH-100", "part_description": "...", "material_grade": "...",
  "heat_numbers": ["H-1"], "customer_name": "...",
  "stage": "F2",                          // gate the pieces leave from
  "source_state": "UNPROCESSED",          // or "COMPLETED"
  "qty": 120,                             // PIECES
  "vendor_name": "Acme HT", "process_name": "Stress relieving",
  "target_return_stage": "FI",            // the gate SCM says they come back to
  "expected_return_date": "2026-12-10",   // optional
  "remarks": "...", "planned_by": "name", "planned_at": "ISO-8601"
}
```
DC: upsert by `intent_id` (re-sending is a no-op / refresh while still pending), notify Stores, reply `200 {"ok":true,"id":"<dc side id>"}`.
CANCEL: mark the request cancelled if no DC has been created from it yet, else `409 {"ok":false,"error":"..."}`.

## DC -> OMS  `{OMS}/api/v1/integrations/dc/...`  (header `x-dc-token`)
Every body has `event_id` (unique per event, DC outbox id) and `intent_id`. Replaying an `event_id` returns `200 {"ok":true,"duplicate":true}` and changes nothing.
Out-of-order or impossible transitions return `409 {"detail": "..."}`; DC keeps the event PENDING and retries later (events of one intent are sent in order).

1. `POST /wo-intent-fulfilled`  `{event_id, intent_id, dc_number, dc_id, created_at}`  -> intent PLANNED -> DC_CREATED, stores dc_number.
2. `POST /vendor-trips`  `{event_id, intent_id, dc_number, dc_id, dispatched_qty, vendor_name?, vehicle_number?, dispatched_at}`
   -> OMS opens the trip through the existing `VendorTripService.send(origin="DC", target return gate = intent.target_return_stage)`; intent -> AT_VENDOR. `dispatched_qty` = PIECES (default: the intent's qty unless Security entered a different piece count).
3. `POST /vendor-trips/{dc_number}/security-return`  `{event_id, intent_id, returned_qty?, returned_at}` -> intent AT_VENDOR -> SECURITY_IN. Records the time only; no stock movement.
4. `POST /vendor-trips/{dc_number}/returns`  `{event_id, intent_id, good_qty, rejected_qty?, scrap_qty?, received_at, inward_dc_number?}`
   -> OMS `record_return(good, scrap+rejected, destination = intent.target_return_stage)`; partial returns allowed (one event per verification); intent -> RETURNED once the trip is fully received.
Response shape: `200 {"ok":true,"intent_id":"...","status":"DC_CREATED|AT_VENDOR|SECURITY_IN|RETURNED"}`.

## Status model (OMS `vendor_dispatch_intents.status`)
`PLANNED -> DC_CREATED -> AT_VENDOR -> SECURITY_IN -> RETURNED`, plus `CANCELLED` (only from PLANNED).

## DC-side behaviour rules
- Only DCs created FROM an OMS request carry an `omsIntentId`; DCs without one never call OMS (existing DCs are unaffected).
- DC writes each outbound event to an outbox table in the same step as the status change, then tries to send; a failed send never blocks or rolls back the DC action. A retry runs from a protected route / admin button.
- DC must show on the DC page whether its OMS sync is up to date (SENT / PENDING / FAILED with the last error).

## Out of scope (note, do not build)
DC cancel -> OMS, editing an intent after the DC exists, per-item weights to OMS, OAuth.
