# Taxomind classification methods: LLM or trained model

Investigation of 9 December 2026, against Taxomind `main` at `665d6a4` (7 Dec 2026).
Status: Phase 1 done (behind `AI_LLM_METHODS`, off by default); Phase 2 waits
for rowsquared/taxomind#1. Archive this file once the work has landed.

**What Phase 1 did differently from the plan below:**

- The taxonomy card has no "Label with AI" button. The method choice is on the
  Send to AI page. The queue's "send selected records" action uses the
  workspace default.
- The record screen shows "LLM" next to the AI sparkle, with the confidence's
  meaning ("self-reported" or "model confidence") in its tooltip. "AI stopped
  at level N" appears when the deepest suggested label is not a leaf.
- The AI jobs history shows the method and model next to the job type, not
  in a column of its own.
- Retired provider keys, like connection credentials, are erased when their
  last job ends.
- With the flag off, the queue filter, export option and taxonomy field that
  only concern LLM suggestions are hidden.

## What changed in Taxomind

Four commits by the Taxomind developers (26 Nov to 7 Dec 2026) add new ways
to classify records next to the trained engine:

| `method` | What it does | Fit for classiflow |
| --- | --- | --- |
| `engine` (default) | The trained Taxomind engine, as before | Yes, unchanged |
| `llm_path_choice` | Retrieves the 30 most similar taxonomy paths by embedding, then an LLM (Claude Haiku by default) picks a path **and the deepest level the record supports** | Yes, this is the "LLM" option |
| `laya_path_choice` | Same retrieval, decided by the local Laya model | No: 12.4% accuracy on ISCO in their own evaluation |
| `laya_cascade` | Laya top-down / bottom-up cascade | No: experimental |

How the LLM method works:

- The caller sends its **own provider API key** in the `X-LLM-API-Key` header
  of each request. Calls are billed to that key, and record text goes to that
  provider (Anthropic for `haiku` and `sonnet`, OpenAI-compatible for `llm`).
  Taxomind says it does not store the key.
- Optional `llmBackend` chooses the model: `haiku` (default), `sonnet`, `llm`.
- It needs **only the synced taxonomy** (the embeddings that `POST /taxonomies`
  builds). It does not need a trained model and does not learn from human
  labels. Learning only improves the engine.
- It can stop at a broader level ("Teaching Professionals" instead of a guessed
  4-digit leaf). The result is one code plus one confidence.
- Claude's confidence is **self-reported**, not a probability. Taxomind's own
  docs call it a ranking signal only. It cannot be compared with engine scores.
- Accuracy in their evaluation (Haiku, 500 records, reviewed gold, correct at
  the gold level): ISCO about 81–82%, ISIC about 74%. Repeat runs agree on only
  76% of records, so differences of about 3 points are noise. The docs give no
  engine figure on the same set.
- Cost: their prompts with definitions used about 6.8k tokens per record. The
  default now shows labels only, so fewer.

**Nothing breaks for classiflow today.** The engine path and the `/label`
responses are unchanged.

## The main obstacle: classiflow uses `/label`, the new methods are on `/classify`

classiflow calls `POST /label` (`lib/ai-labeling.ts`). The new `method`
parameter was added to `POST /classify` only. `/label` still always runs the
engine (`services/labeling.py`).

The two endpoints return different shapes:

| | `/label` (what we parse) | `/classify` |
| --- | --- | --- |
| Codes | `nodeCode` for every level | Labels for every level; only the deepest `code` (new methods only) |
| Confidence | Per level | One value for the deepest code |
| Batch ID | `batchId` (our job id) | None |
| Per-record errors | `errors[]` | `error` on each result |

Two ways forward:

1. **Preferred: Taxomind adds `method` and `llmBackend` (and reads the key
   header) on `/label`.** Their inference service already has the dispatch
   (`_run_method`), so this is small for them. classiflow then keeps its parser,
   batch ID and stub tests, and sends two more fields and a header.
2. **Fallback: classiflow calls `/classify` for LLM jobs.** We would add a second
   start/status/cancel path and a parser. That parser rebuilds the ancestor
   chain from `code` using our `TaxonomyNode.parentCode`, puts the single
   confidence on every level, and counts results with `error` as failed.

## What we ask the Taxomind developers

Sent on 9 December 2026 as
[rowsquared/taxomind#1](https://github.com/rowsquared/taxomind/issues/1).

1. **`method` / `llmBackend` / `X-LLM-API-Key` on `/label`** (see above).
2. **Taxonomy profile for scoped keys.** The prompt names the taxonomy and what
   is being classified from `taxonomy_profiles.<key>` (only `ISCO` and `ISIC`
   exist). classiflow's keys are scoped (`<slug>-<workspace>_ISCO`), so they
   never match. The LLM is then told the taxonomy is "`<slug>-<workspace>_ISCO`"
   and the subject is "the record". This leaks our namespace into the prompt
   and probably costs accuracy. They should take `name` and `subject` in the
   taxonomy sync payload (or per request), or match on the unscoped key.
3. **The key is stored in Redis in their Docker setup.** With
   `TASK_BACKEND=dramatiq` (their `docker-compose.yml`), `run_inference.send(...,
   llm_api_key=...)` puts the key into the Redis message. Redis has a persistent
   volume, and with `max_retries=0` a failed message goes to the dead-letter
   queue with its arguments. This contradicts "not stored". They should keep the
   key out of the message, for example encrypted with a key only the worker
   has, or with a short TTL.
4. **Capabilities and usage.** An endpoint that lists the methods and LLM
   backends the server offers (so our UI does not hardcode `haiku`/`sonnet`),
   and tokens per job in the status response (the pipeline already records
   `tokens` and `latency_ms`) so we can show cost.
5. **Throughput.** Their worker runs one process with one thread, and labeling
   and inference share a queue. One long LLM job blocks every engine job behind
   it.
6. **Idempotent starts matter more now** (already in `open-items.md`). A retried
   start after a timeout would bill the LLM twice.
7. **Key check.** A cheap way to validate an LLM key (or we run a one-record job
   when the key is saved).

Note: Taxomind's `staging` branch is 19 commits behind `main`, so a staging
deployment built from it does not have these methods yet.

## Decisions

The plan below assumes the proposed answers. Decisions 1 and 2 shape Phase 1.
Decisions 3 and 4 only shape Phase 2.

1. **Where to switch:** a workspace default that can be changed for each run
   (proposed), or a workspace setting only. A setting only drops the method
   choice in step 1.6.
2. **Whose LLM key:** each workspace admin enters their own key (proposed,
   matches Taxomind's design), or one platform key. A platform key moves step
   1.2 to the platform level (`AIEndpoint`) and drops the workspace key section.
3. **Which endpoint:** wait for `method` on `/label` (proposed), or use
   `/classify` now (see "Fallback" in Phase 2).
4. **Models offered:** Haiku and Sonnet (proposed), or Haiku only. The Laya
   methods stay hidden.

## Implementation plan

Three phases:

- **Phase 1** needs nothing from Taxomind and can start now. It ships hidden
  behind `AI_LLM_METHODS` (off by default). With the flag off, nothing changes
  for users.
- **Phase 2** needs item 1 of the issue (`method` on `/label`), or decision 3 set
  to the fallback.
- **Phase 3** turns it on for real data, once items 2 and 3 are fixed.

Each numbered step is one commit, with its tests, on `staging`.

### Phase 1: groundwork (start now)

**1.1 Schema** (one migration, `prisma/schema.prisma`)

- `enum AIMethod { engine llm }`.
- New workspace table `AIProviderKey`: `id`, `workspaceId`, `version`,
  `provider` (`anthropic` | `openai`), `credential` (ciphertext), `last4`,
  `createdById`, `createdAt`, `retiredAt`; `@@unique([workspaceId, version])`.
  - It is a separate table, not a column on `AIConnectionVersion`, so replacing
    the LLM key does not need the Taxomind token again, and the other way round.
  - It is immutable like connection versions: a new key is a new row, the old
    one is retired, and running jobs keep theirs.
- `Workspace`: `aiDefaultMethod AIMethod @default(engine)` and
  `aiLLMBackend String?`.
- `AILabelingJob`: `method AIMethod @default(engine)`, `llmBackend String?` and
  `providerKeyId String?` (composite FK to `AIProviderKey`).
- `SentenceAISuggestion`: `method AIMethod @default(engine)` and
  `model String?`. Existing rows become `engine`, which is correct.
- `AIEndpoint`: `llmAllowed Boolean @default(false)` (platform admin decision).
- `Taxonomy`: `aiSubject String?`, "what is being classified". This is for item 2
  of the issue; `description` serves as the name.
- Workspace isolation for the new table:
  - a row security policy like the other workspace tables (init migration);
  - grants for the runtime role (`scripts/db-runtime-role.ts`);
  - an entry in `WORKSPACE_DELETE_TABLES` (`lib/server/workspaces.ts`). The
    integration test that compares that list with the tables catches a miss.

**1.2 Key lifecycle** (`lib/ai-provider-keys.ts`, new)

- Use `encryptCredential` / `decryptCredential` from `lib/ai-credentials.ts`.
  Give the key its own AAD, `classiflow:ai-provider-key:<workspace>:<id>`, so a
  ciphertext cannot be moved between the two tables.
- Functions:
  - `createProviderKey()`: takes the advisory lock, writes the next version,
    retires the previous key and stores `last4`;
  - `removeProviderKey()`;
  - `activeProviderKey()`;
  - `providerKeyForJob(workspaceId, id)`: decrypts, for the monitor;
  - erasing retired keys that no pending or processing job uses, called where
    `eraseUnusedRetiredCredentials()` is called.
- New `AIUnavailable` codes and messages: `llm_disabled` (flag off),
  `llm_not_allowed` (endpoint), `llm_key_missing`.
- `llmAvailability()` returns the method options for the settings page and job
  creation.

**1.3 Settings API**

- `GET ai-settings` adds an `llm` block: `{ available, reason, allowedByEndpoint,
  key: { provider, last4, createdAt } | null, defaultMethod, backend, backends }`.
  The key itself is never returned. `backends` is a fixed list (`haiku`,
  `sonnet`) until Taxomind offers discovery (item 4).
- `POST /ai-settings/llm-key` sets or replaces the key; `DELETE` removes it.
  - The body is write-only, as in `ai-settings/connection/route.ts`: zod errors
    are not echoed.
  - Audit entries `ai.llm_key_set` / `ai.llm_key_removed`, with the version and
    provider only.
  - `?test=true` is added in Phase 2.
- `PUT ai-settings` also takes `defaultMethod` and `llmBackend`. `llm` is
  refused while unavailable.
- Platform: `PUT /api/ai-endpoints/[endpointId]` takes `llmAllowed`, with an audit
  entry.
- `docs/security.md` access matrix: workspace admin for the key and the method;
  platform admin for `llmAllowed`. Add integration tests for both.

**1.4 Settings UI**

- New "Suggestion method" panel in `admin/ai/AISettingsClient.tsx`, shown only
  when `llm.available` or `reason` is not `llm_disabled`:
  - radio buttons: *Trained model, learns from your labels* or *LLM, Claude with
    your own API key*;
  - model as a native select (Haiku, Sonnet);
  - key field: write-only, shows "Anthropic key ending 1234, set on …", with
    replace and remove;
  - notice: "Record text is sent to Anthropic and the calls are billed to this
    key."
- `app/workspaces/AIEndpointsPanel.tsx`: "Allow LLM methods" checkbox per
  endpoint.
- Add the panel to `tests/e2e/accessibility.spec.ts`.

**1.5 Taxonomy subject**

- An optional "What is classified" field in the taxonomy create and edit dialogs
  (`components/taxonomy-admin/`) and the taxonomy route.
- Not sent to Taxomind yet: its contract has no such field, and the stub test
  would reject it. That happens in Phase 3.

**1.6 Method on jobs**

- `createLabelingJobs()` (`lib/server/ai-labeling-jobs.ts`) takes `method`,
  `llmBackend` and `providerKeyId`.
- `ai-labeling/jobs` route and `lib/contracts/ai-queue.ts` /
  `lib/server/ai-queue.ts` accept an optional `method`:
  - the default is the workspace's;
  - checked inside the creating transaction with `llmAvailability()`;
  - the active key id is pinned on the job;
  - include `method` in the confirmation fingerprint (`requestHash`), so a
    preview for one method cannot confirm the other.
- While Phase 2 is missing, the monitor fails a `method = llm` job right away
  with "This AI service does not support LLM labeling yet". Normally the flag
  keeps such jobs from being created at all.
- UI: a method choice (two radio buttons) in `queue/send-to-ai/SendToAIClient.tsx`
  and on "Label with AI" in `components/taxonomy-admin/TaxonomyCard.tsx`.
  - It is shown only when LLM is available.
  - LLM runs show the record count and a note that each record is one model
    call.
- Learning stays as it is. Its button text says it improves the trained model
  only.

**1.7 Method on suggestions and in the views**

- `storeLabelingResults()` writes `method` and `model` from the job.
- Record screen (`components/TaxonomyBrowser.tsx`, `lib/server/record.ts`):
  - "AI (LLM)" or "AI (model)" next to the suggestion;
  - "self-reported" next to an LLM confidence;
  - "stopped at level N" when the suggestion is shallower than the taxonomy.
- Queue: method in the AI tooltip (`components/queue/SentenceRow.tsx`), and an
  `aiMethod` filter (`lib/queue-url.ts`, `lib/server/sentences.ts`,
  `components/queue/FilterPanel.tsx`).
- AI jobs history (`admin/ai-jobs/AIJobsClient.tsx`, `lib/server/ai-jobs.ts`):
  method and model columns.
- Export (`lib/export-csv.ts`): opt-in `aiMethod=true` option that adds
  `{taxonomyKey}_aimethod`. The default columns stay unchanged.

**1.8 Contract snapshot**

Refresh `lib/contracts/taxomind.openapi.json` from Taxomind `main` (we are on
`f7a9e91`) and run `npm run taxomind:types`. `/label` is unchanged, so this only
checks that nothing else moved.

Done, from `665d6a4`. Only `/classify` changed: `InferenceMethod` is new, and
`InferenceRequest`, `InferenceResult` and `PredictionResult` changed. The
snapshot was taken without a running service: import
`taxomind.services.api.fastapi_app` with FastAPI 0.121.3 and Pydantic 2.12.4
(plus `email-validator`), stub the modules that are not installed (pandas,
kedro_boot) and save `app.openapi()`. The same procedure reproduces the
`f7a9e91` snapshot exactly (equal JSON).

**1.9 Docs**

- `ENV_SETUP.md`: `AI_LLM_METHODS`.
- `AGENTS.md`: the optional AI integration section.
- `docs/security.md`: key handling, and record text leaving for a provider.

### Phase 2: talk to Taxomind (after issue item 1)

**2.1 Contract:** take the new snapshot. `LabelingRequest` gains `method` and
`llmBackend`. Extend `parseLabelingResults()` with `confidenceSource` when they
add it.

**2.2 Client** (`lib/ai-labeling.ts`)

- `startLabelingJob(body, { llmKey })` sets `X-LLM-API-Key` on that one request
  only, not as a client default header.
- Errors already never contain headers. Add a test that the key appears in no
  log line, job error or response.

**2.3 Monitor** (`lib/ai-job-monitor.ts`)

- For `method = llm`, `startLabeling()` adds `method: 'llm_path_choice'` and
  `llmBackend`, and decrypts the key with `providerKeyForJob()` just before the
  request.
- Do not resend an ambiguous LLM start (timeout after sending) automatically
  until Taxomind has idempotent starts (item 6). Fail it with a clear message
  instead.
- Map Taxomind's rejected-key error (item 5) to "The LLM key was rejected.
  Replace it under AI settings".

**2.4 Key check:** `POST /ai-settings/llm-key?test=true`, through Taxomind's check
if they add one, otherwise a one-record job.

**2.5 Batch size:** a separate default for LLM jobs (for example 200), overridable
like the others (`Workspace.ai*`). Keep `AI_MAX_ACTIVE_JOBS_PER_ENDPOINT` low until
Taxomind scales its worker (item 7).

**2.6 Tests:** extend the stub in `tests/integration/ai-job-monitor.test.ts`. The
stub requires the header exactly for LLM jobs and returns partial paths and
per-record errors. Cover the rejected key, the ambiguous start and the method
stored on each suggestion.

**Fallback, if decision 3 is "use `/classify` now".** Add
`startClassifyJob` / `GET /classify/{id}/status` / cancel to the client, a second
parser and a `resource` value `classify` on the job. The parser:

- takes `code`;
- rebuilds the ancestors from our `TaxonomyNode.parentCode`;
- puts `confidence` on every level;
- counts results with `error` as failed.

This works against Taxomind `main` today. When `/label` gains `method`, the swap
touches only the client and the parser.

### Phase 3: real data (after issue items 2 and 3)

- Send `name` (`description`) and `subject` (`aiSubject`) with the taxonomy
  sync, in the form Taxomind chooses. Resync the existing taxonomies.
- Confirm on staging that the key no longer reaches Redis.
- Turn `AI_LLM_METHODS` on in staging, try it with a workspace's own key, then
  enable it in production with `llmAllowed` per endpoint.
- Archive this file and move the remaining items to `open-items.md`.

### Size

- Phase 1 is the bulk: about two thirds of the work, mostly 1.1 to 1.4 and 1.7.
- Phase 2 is small with `/label` and medium with the fallback.
- Phase 3 is configuration and checks.
