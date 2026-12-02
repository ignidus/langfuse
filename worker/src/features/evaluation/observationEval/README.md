# Allied Health Field Publication

`observationEvalProcessor.ts` saves a started attempt before the model call and
the completed automatic result before category scores and publication. The normal
`scoreExplanation` to `reasoning` adapter is unchanged. The original explanation
is retained verbatim in the category score comment and checkpoint.

## Configuration

Rebuild and redeploy the worker, not just the web application. Verify the actual
worker environment; repository examples do not establish deployed settings.

- `AH_FIELD_SCORE_LAMBDA_FUNCTION_NAME`: required Lambda name or ARN. The DEV
  example uses `allied-health-field-score-exploder-dev`; production must use its
  own target.
- `AWS_REGION`: the region containing that Lambda. The SDK uses the normal AWS
  credential chain, preferably the worker IAM role. Pass the region into the
  worker container explicitly; the Compose definitions did not previously do so.
- Optional immutable evaluator IDs: `AH_FIELD_EVALUATOR_ID`,
  `AH_COVERAGE_FIELD_EVALUATOR_ID`, `AH_OPERATIONS_FIELD_EVALUATOR_ID`.
- Optional exact-name overrides: `AH_FIELD_EVALUATOR_NAME`,
  `AH_COVERAGE_FIELD_EVALUATOR_NAME`, `AH_OPERATIONS_FIELD_EVALUATOR_NAME`.
  Configured IDs take precedence over names. Without overrides, canonical names
  are `AH Field Accuracy - Submission Identity & Contact`,
  `AH Field Accuracy - Coverage, Claims & Required Documents`, and
  `AH Field Accuracy - Operations, Class & Staffing`. En dash variants match.
- Checkpoint storage uses `LANGFUSE_S3_EVENT_UPLOAD_BUCKET` and
  `LANGFUSE_S3_EVENT_UPLOAD_REGION`, with deployment-specific
  `LANGFUSE_S3_EVENT_UPLOAD_ENDPOINT` and
  `LANGFUSE_S3_EVENT_UPLOAD_FORCE_PATH_STYLE`. Explicit storage credentials,
  when not using the worker role, are
  `LANGFUSE_S3_EVENT_UPLOAD_ACCESS_KEY_ID` and
  `LANGFUSE_S3_EVENT_UPLOAD_SECRET_ACCESS_KEY`. Encryption uses
  `LANGFUSE_S3_EVENT_UPLOAD_SSE` and `LANGFUSE_S3_EVENT_UPLOAD_SSE_KMS_KEY_ID`.
  Project/job checkpoints live under `eval-publications/`. Preserve these
  objects for retries and align retention with evaluator evidence.

For Lambda authentication, prefer the worker IAM role. If static/temporary
credentials are used, the SDK reads `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, and optionally `AWS_SESSION_TOKEN`. `AWS_PROFILE`
requires that profile's configuration and credentials to exist in the worker.

The worker role needs `lambda:InvokeFunction` on the chosen function/alias,
`s3:ListBucket` restricted to `eval-publications/`, and `s3:GetObject` and
`s3:PutObject` on that prefix in the event-upload bucket. SSE-KMS storage also
needs the corresponding KMS encrypt/decrypt/data-key permissions. Cross-account
Lambda invocation additionally needs an appropriate function resource policy.
Lambda's own role and Langfuse credentials must permit the score writes.

## Publication And Retry

All three categories require a nonempty field JSON object with `category`,
`overall_verdict`, `fields`, and `overall_reason`. Every row includes `field`,
`workato_value`, `original_pdf_value`, `verdict`, `review_fail_reason`,
`pdf_page_question`, and `was_blank`. Invalid/missing/placeholder explanations
are retained and reported, never replaced with invented field results.

Lambda receives the actual target trace, observation, original JSON explanation,
category, and target environment (including `default` unchanged), together with
`write_scores: true`, `write_dashboard_scores_only: false`, and
`render_html: false`. It also receives `publication_id` (an immutable encoded
project/job identity) and `score_timestamp` (one ISO timestamp saved in the
attempt and result checkpoints). Both remain unchanged across retries and
known provider-failure rescheduling. No immediate Scores API lookup is required.

Invocation uses `RequestResponse`. Invocation errors, application errors,
non-2xx per-write results, and unrecognized responses fail publication. A bare
invocation 200 or `success: true` is not proof of field-score writes. The current
response validator uses the actual Lambda contract: an outer `statusCode: 200`
and JSON-string `body`, containing `mode: "write"`, `evaluated_field_count`,
`created_scores[].field` and `.field_review_http_status`,
`created_dashboard_counts[].verdict`, `.count`, and `.dashboard_http_status`,
and `created_dashboard_quality_score.dashboard_http_status`, plus echoed
`publication_id` and `score_timestamp`. Every write must report an integer 2xx
status, including 201; returned context and fields must match exactly, and all
three dashboard counts must agree with the evaluated field verdicts. The contract
tests use the supplied 26-field successful response shape; no live invocation
or stored-score verification was performed.

The checkpoint records the original completed result, score-save state, and
publication state. Queue retries (or operator retry of the same queue job after
exhaustion) reuse it without running the evaluator again. Publication errors do
not overwrite a completed evaluation's database status with ERROR. After a
confirmed publication, replay is a no-op. Delivery is at least once: a crash
after Lambda writes but before the success checkpoint can invoke Lambda again.

## Ingestion Contract And Attempt Recovery

Deploy the prepared Lambda implementation before enabling this worker version.
It must use `POST /api/public/ingestion` for every field and dashboard score,
with a fresh delivery event ID, `type: "score-create"`, the fixed
`score_timestamp` on the event envelope, and a stable score body ID scoped to
`publication_id`. It must inspect per-event ingestion errors and successes,
not just the HTTP status, before acknowledging a score write. This repository
supports that event and preserves its envelope timestamp in stored score
`timestamp`; storage `event_ts` is a separate merge/version time. Stable score
IDs alone are insufficient because the storage key includes the score date.

Before a paid call, the worker durably saves `attempt.json` in the same scoped
checkpoint directory. If this fails, it does not call the model. A retry of a
started attempt first looks for its saved result, then reads only its exact
deterministic execution trace, untruncated, checking project, target trace,
target observation, job execution, and non-test provenance. A valid original
result is reused. Missing, mismatched, unreadable, or invalid results surface
`AH reconciliation required` without another paid call. Ingestion visibility
delay may require retrying that same job later. Do not clear the attempt to
force a model rerun without an explicit operator decision.

Known provider/validation failures retain their existing queue behavior. A
durably recorded `provider_failed` attempt permits the normal provider retry;
if saving that failure state is uncertain, the started marker is retained and
the next attempt requires recovery/reconciliation instead.

Partial or ambiguous Lambda writes can be retried with the same publication
context under the updated ingestion contract. Tests cover stored timestamp
preservation, unchanged retry context across dates, matching 2xx responses,
and no-model-call recovery. They do not prove the undeployed Lambda or live
storage's behavior; perform deployment verification separately. Old Lambda
responses without matching context fail closed rather than mark publication
complete. Existing old-format checkpoints without context also fail closed;
they require explicit reconciliation, not a freshly generated retry timestamp.

Existing completed evaluations without a checkpoint are not automatically
rerun or backfilled. A checkpoint containing a model-produced placeholder has
no recoverable field JSON; retries report that defect without calling a model.
The origin of historical placeholders and deployed permissions/configuration
require authenticated DEV evidence and are not established by source inspection.