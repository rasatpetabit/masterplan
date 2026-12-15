import fs from 'node:fs';
import path from 'node:path';
import { appendEvent } from './bundle.mjs';
import { buildTaskReviewEvent } from './reentry-guard.mjs';
import {
  buildIntentIdentity,
  resolveReviewerIdentity,
} from './checkpoint-evidence.mjs';
import { sha256hex, stableStringify } from './canonical.mjs';
import { readWaveRecording } from './wave-recording.mjs';
import { assertReviewEpisodeSubject } from './review-episode.mjs';

const VERDICTS = new Set(['approve', 'rework', 'reject', 'error']);

const emptyHarness = () => ({
  degraded: true,
  timed_out: false,
  stalled: false,
  deadline_exceeded: false,
  regions_unreviewed: 1,
  extraction_degraded: false,
});

function refusedSubmission(record, reason) {
  return {
    ...record,
    final_verdict: 'error',
    findings: Array.isArray(record.findings) ? record.findings : [],
    blocking_findings: [{ summary: `malformed review record: ${reason}` }],
    summary: `malformed review record: ${reason}`,
    harness: { degraded: true, timed_out: false, stalled: false, deadline_exceeded: false, regions_unreviewed: 1, extraction_degraded: false },
  };
}

const FLEET_KEYS = ['disposition', 'blockers', 'advisories', 'regions_unreviewed', 'gaps', 'scope_covered'];
const CANONICAL_VERDICT_KEYS = ['final_verdict', 'findings', 'blocking_findings'];
const FLEET_DISPOSITIONS = new Map([
  ['accept', 'approve'],
  ['revise', 'rework'],
  ['reject', 'reject'],
  ['inconclusive', 'error'],
]);
const FINDING_TEXT_KEYS = ['finding', 'summary', 'failure', 'requirement'];
const PRESERVED_RECEIPT_KEYS = ['reviewer_identity', 'provenance', 'reviewer', 'intent_identity', 'episode_subject', 'diff_sha', 'scope_covered', 'gaps'];

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function uniqueTrimmed(values) {
  const out = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const text = value.trim();
    if (!text || out.includes(text)) continue;
    out.push(text);
  }
  return out;
}

function joinUnique(values) {
  return uniqueTrimmed(values).join(' — ');
}

// file:line, file:line-line, or file:line:column. Never Number() a non-digit
// tail: that is how `NaN` used to land on a finding.
function parsePathLine(value) {
  if (typeof value !== 'string') return { file: null, line: null };
  const text = value.trim();
  if (!text) return { file: null, line: null };
  const match = /^(.*?):(\d+)(?::\d+|-\d+)?$/.exec(text);
  if (!match) return { file: text, line: null };
  const line = Number(match[2]);
  if (!Number.isInteger(line) || line < 0) return { file: match[1] || null, line: null };
  return { file: match[1] || null, line };
}

function fleetFindingText(entry) {
  if (typeof entry === 'string') {
    const text = entry.trim();
    return text ? { kind: 'string', text } : null;
  }
  if (!isPlainObject(entry)) return null;
  const texts = uniqueTrimmed(FINDING_TEXT_KEYS.map((key) => entry[key]));
  if (texts.length === 0) return null;
  return { kind: 'object', entry, texts };
}

function fleetBlockingFinding(entry, parsed) {
  if (parsed.kind === 'string') return { summary: parsed.text };
  const summary = joinUnique([...parsed.texts, entry.path_line]);
  const proof = joinUnique([entry.proof, entry.evidence]);
  const reviewer = typeof entry.reviewer === 'string' && entry.reviewer.trim() ? entry.reviewer.trim() : '';
  return {
    summary,
    ...(reviewer ? { reviewer } : {}),
    ...(proof ? { proof } : {}),
  };
}

function fleetAdvisoryFinding(entry, parsed) {
  if (parsed.kind === 'string') {
    return { file: null, line: null, summary: parsed.text, severity: 'info' };
  }
  const located = parsePathLine(entry.path_line);
  const severity = typeof entry.severity === 'string' && entry.severity.trim() ? entry.severity.trim() : 'info';
  return {
    file: located.file,
    line: located.line,
    summary: parsed.texts.join(' — '),
    severity,
  };
}

// A gaps array is well-formed only when every element is a non-empty string.
function isGapsArray(value) {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== 'string' || value[i].trim().length === 0) return false;
  }
  return true;
}

// Resolve the fleet receipt's unreviewed-region count. An explicit integer
// `regions_unreviewed` (top-level or on the harness) is authoritative and is
// preserved exactly as before. When it is omitted, an explicit `gaps` array is
// the derived count (its length). Returns a number, `undefined` when neither is
// supplied, or a marker object the caller turns into a fail-closed refusal:
// `{ conflict }` when the two explicit spellings disagree, `{ invalid }` when
// gaps is malformed or contradicts an explicit count.
function fleetRegionsUnreviewed(record) {
  const top = hasOwn(record, 'regions_unreviewed');
  const nested = isPlainObject(record.harness) && hasOwn(record.harness, 'regions_unreviewed');
  if (top && nested && record.regions_unreviewed !== record.harness.regions_unreviewed) {
    return { conflict: true };
  }
  const hasGaps = hasOwn(record, 'gaps');
  if (hasGaps && !isGapsArray(record.gaps)) {
    return { invalid: 'fleet receipt gaps must be an array of non-empty strings' };
  }
  if (top || nested) {
    const explicit = top ? record.regions_unreviewed : record.harness.regions_unreviewed;
    // Both spellings supplied: a gaps array longer than the claimed count is a
    // contradictory undercount, never a silent preference for one of them.
    if (hasGaps && Number.isInteger(explicit) && record.gaps.length > explicit) {
      return { invalid: 'fleet receipt gaps array is longer than regions_unreviewed' };
    }
    return explicit;
  }
  if (hasGaps) return record.gaps.length;
  return undefined;
}

function preservedReceiptFields(record) {
  const out = {};
  for (const key of PRESERVED_RECEIPT_KEYS) {
    if (hasOwn(record, key)) out[key] = record[key];
  }
  return out;
}

// Map a pure fleet reviewer receipt onto the canonical submission shape.
// The frozen input is never written. Mixed shapes are refused by the caller.
function canonicalizeFleetReceipt(record) {
  const verdict = FLEET_DISPOSITIONS.get(record.disposition);
  if (!verdict) return refusedSubmission(record, 'fleet receipt disposition must be accept, revise, reject, or inconclusive');
  if (!Array.isArray(record.blockers) || !Array.isArray(record.advisories)) {
    return refusedSubmission(record, 'fleet receipt blockers and advisories must be arrays');
  }
  if (hasOwn(record, 'harness') && !isPlainObject(record.harness)) {
    return refusedSubmission(record, 'fleet receipt harness must be an object');
  }
  const regions = fleetRegionsUnreviewed(record);
  if (regions && typeof regions === 'object') {
    if (regions.conflict) {
      return refusedSubmission(record, 'fleet receipt has conflicting regions_unreviewed between top-level and harness');
    }
    return refusedSubmission(record, regions.invalid);
  }
  if (!Number.isInteger(regions) || regions < 0) {
    return refusedSubmission(record, 'fleet receipt requires non-negative integer regions_unreviewed or gaps array');
  }
  if (record.disposition === 'accept' && record.blockers.length > 0) return refusedSubmission(record, 'approve with blocking findings');
  if (record.disposition === 'revise' && record.blockers.length === 0) return refusedSubmission(record, 'rework without blocking findings');
  const blocking = [];
  for (const entry of record.blockers) {
    const parsed = fleetFindingText(entry);
    if (!parsed) return refusedSubmission(record, 'fleet finding must contain text');
    blocking.push(fleetBlockingFinding(entry, parsed));
  }
  const findings = [];
  for (const entry of record.advisories) {
    const parsed = fleetFindingText(entry);
    if (!parsed) return refusedSubmission(record, 'fleet finding must contain text');
    findings.push(fleetAdvisoryFinding(entry, parsed));
  }
  const harnessSource = isPlainObject(record.harness) ? record.harness : {};
  return {
    final_verdict: verdict,
    findings,
    blocking_findings: blocking,
    summary: typeof record.summary === 'string' ? record.summary : '',
    harness: {
      degraded: harnessSource.degraded === true || record.degraded === true || record.interrupted === true,
      timed_out: harnessSource.timed_out === true || record.timed_out === true || record.timedOut === true,
      stalled: harnessSource.stalled === true || record.stalled === true,
      deadline_exceeded: harnessSource.deadline_exceeded === true || record.deadline_exceeded === true,
      regions_unreviewed: regions,
      extraction_degraded: harnessSource.extraction_degraded === true || record.extraction_degraded === true,
    },
    ...preservedReceiptFields(record),
  };
}

// Refuse contradictory canonical verdicts and non-canonical fleet receipts at
// submission. A pure fleet receipt is mapped onto the canonical shape. A
// receipt that carries both shapes is refused. Stored events do not pass
// through this check; projectReviewRecord is unchanged for them.
export function canonicalizeSubmittedReview(record) {
  if (record == null || typeof record !== 'object' || Array.isArray(record)) return record;
  const fleet = FLEET_KEYS.some((key) => hasOwn(record, key));
  const canonical = CANONICAL_VERDICT_KEYS.some((key) => hasOwn(record, key));
  if (fleet && canonical) return refusedSubmission(record, 'mixed fleet and canonical receipt shapes refused');
  if (fleet) return canonicalizeFleetReceipt(record);
  const blocking = Array.isArray(record.blocking_findings) ? record.blocking_findings : null;
  if (record.final_verdict === 'approve' && blocking?.length > 0) return refusedSubmission(record, 'approve with blocking findings');
  if (record.final_verdict === 'rework' && blocking?.length === 0) return refusedSubmission(record, 'rework without blocking findings');
  return record;
}

const malformed = (reason) => ({
  verdict: 'error',
  findings: [],
  blocking_findings: [{ summary: reason }],
  summary: `malformed review record: ${reason}`,
  harness: emptyHarness(),
});

export function projectReviewRecord(record) {
  if (record == null || typeof record !== 'object' || Array.isArray(record)) {
    return malformed('record must be an object');
  }
  if (!VERDICTS.has(record.final_verdict)) return malformed('invalid final_verdict');
  if (!Array.isArray(record.findings)) return malformed('findings must be an array');
  if (!Array.isArray(record.blocking_findings)) return malformed('blocking_findings must be an array');
  if (record.harness == null || typeof record.harness !== 'object' || Array.isArray(record.harness)) {
    return malformed('harness must be an object');
  }
  // The reviewer identity rides the projection verbatim in shape (never adopted
  // unvalidated — resolveReviewerIdentity owns the strict read). Task 56: a review
  // record can carry the lane provenance that names WHICH reviewer produced it; the
  // projection keeps it so the event is identity-bound end to end.
  const reviewerSource = record.reviewer_identity ?? record.provenance ?? record.reviewer;
  const reviewer = reviewerSource && typeof reviewerSource === 'object' && !Array.isArray(reviewerSource)
    ? {
        dispatch_id: typeof reviewerSource.dispatch_id === 'string' ? reviewerSource.dispatch_id : '',
        model: typeof reviewerSource.model === 'string' ? reviewerSource.model : '',
        output_tokens: Number.isFinite(reviewerSource.output_tokens ?? reviewerSource.completion_tokens ?? reviewerSource.tokens)
          ? (reviewerSource.output_tokens ?? reviewerSource.completion_tokens ?? reviewerSource.tokens)
          : null,
      }
    : undefined;
  // The identity ECHO rides the projection verbatim in shape (task 56, the fresh-path
  // binding): the reviewer's record echoes the intent_identity it was handed in the brief,
  // and the checkpoint — not the projection — owns the strict comparison against the CURRENT
  // tuple. Keeping it here is what lets the recorded event carry the reviewer's own echo
  // rather than the orchestrator's stamp (a relabeled judgment is not the reviewer's voice).
  const echo = record.intent_identity;
  const intent_identity = echo && typeof echo === 'object' && !Array.isArray(echo) ? echo : undefined;
  return {
    verdict: record.final_verdict,
    findings: record.findings.map((f) => ({
      file: typeof f?.file === 'string' ? f.file : null,
      line: Number.isFinite(f?.line) ? f.line : null,
      summary: String(f?.summary ?? ''),
      severity: String(f?.severity ?? 'info'),
    })),
    blocking_findings: record.blocking_findings.map((f) => ({
      ...(typeof f?.reviewer === 'string' ? { reviewer: f.reviewer } : {}),
      summary: String(f?.summary ?? ''),
      ...(typeof f?.proof === 'string' ? { proof: f.proof } : {}),
    })),
    summary: String(record.summary ?? ''),
    ...(reviewer !== undefined ? { reviewer_identity: reviewer } : {}),
    ...(intent_identity !== undefined ? { intent_identity } : {}),
    ...(record.episode_subject !== undefined ? { episode_subject: record.episode_subject } : {}),
    harness: {
      degraded: record.harness.degraded === true,
      timed_out: record.harness.timed_out === true,
      stalled: record.harness.stalled === true,
      deadline_exceeded: record.harness.deadline_exceeded === true,
      regions_unreviewed: Number.isFinite(record.harness.regions_unreviewed)
        ? record.harness.regions_unreviewed : 0,
      extraction_degraded: record.harness.extraction_degraded === true,
    },
  };
}

export function taskReviewBlocksWave(review) {
  if (review?.verdict !== 'approve') return true;
  // An unresolved reviewer identity is UNAVAILABLE, never approval (§5.5): the review
  // may say approve, but evidence whose producer cannot be named never clears a wave.
  // The `reviewer_unavailable` flag is set by reviewCompletedTasks' checkpoint check
  // (required on the schema-backed family; explicitly-carried-but-unresolvable on either);
  // a record with no identity at all on a legacy bundle keeps the pre-task-56 behavior
  // (the legacy absence is explicit).
  if (review?.reviewer_unavailable === true) return true;
  return hasIncompleteReviewCoverage(review);
}

function hasIncompleteReviewCoverage(review) {
  const h = review.harness ?? emptyHarness();
  return h.degraded || h.timed_out || h.stalled || h.deadline_exceeded
    || h.regions_unreviewed > 0 || h.extraction_degraded;
}

export function isUsableBlockingReview(review) {
  return (review?.verdict === 'rework' || review?.verdict === 'reject') && !review.reviewer_unavailable;
}

// For rework output only; completed evidence and re-entry keep their own rules.
export function isCompleteBlockingReview(review) {
  if (!isUsableBlockingReview(review)) return false;
  try {
    return !hasIncompleteReviewCoverage(review);
  } catch {
    // Embedded reviews need not have a projected harness. A value that cannot
    // be compared (e.g. regions_unreviewed) cannot establish complete coverage,
    // but must not turn an already-blocking verdict into a recording refusal.
    return false;
  }
}

const legacyVerdict = (v) => ({
  clean: 'approve', advisory: 'rework', blocking: 'reject', inconclusive: 'error',
}[v] ?? 'error');

// One parse of eventsText, shared by the re-entry projection, the recorded intent
// tuple, and the recorded reviewer provenance. selectReentry's run+task+sha rule is
// applied here (done `task_adversary_review` only — a skipped event never satisfies, so
// its stamp cannot mask a stale done receipt) so those three reads judge the SAME record
// without scanning the log once per read. The string API is unchanged; a caller that
// already parsed (reviewCompletedTasks, once per checkpoint) passes the records.
function taskReviewKeyRejected(key) {
  return key === null || typeof key !== 'object' || Array.isArray(key)
    || typeof key.run !== 'string' || key.run.length === 0
    || typeof key.sha !== 'string' || key.sha.length === 0
    || key.task === null || key.task === undefined
    || String(key.task) === '';
}

function recordMatchesTaskReview(rec, key) {
  if (!rec || rec.type !== 'task_adversary_review' || !rec.data) return false;
  if (rec.data.run !== key.run || rec.data.sha !== key.sha) return false;
  if ((rec.data.episode_subject ?? null) !== (key.episode_subject ?? null)) return false;
  if (rec.data.task == null || String(rec.data.task) !== String(key.task)) return false;
  return true;
}

function parseTaskReviewRecords(eventsText) {
  if (typeof eventsText !== 'string') return [];
  const records = [];
  for (const raw of eventsText.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!rec) continue;
    records.push(rec);
  }
  return records;
}

function latestTaskReviewRecord(records, key) {
  let found = null;
  for (const rec of records) {
    if (recordMatchesTaskReview(rec, key)) found = rec;
  }
  return found;
}

// The intent_identity the review bound at record time, off the newest matching event —
// the same event the re-entry projection selected. Local because the reentry-guard
// selector is field-narrow; the identity is a checkpoint-evidence concern.
function recordedIntentFrom(found) {
  const id = found?.data?.intent_identity;
  return id && typeof id === 'object' && !Array.isArray(id) ? id : null;
}

// {dispatch_id, model, output_tokens} off that same event — never recomputed, never
// adopted from the projection. Missing or unresolvable is REVIEWER_UNAVAILABLE at
// re-entry, exactly like the fresh path.
function recordedReviewerFrom(found) {
  const id = found?.data?.review?.reviewer_identity;
  return id && typeof id === 'object' && !Array.isArray(id) ? id : null;
}

function absentTaskReview() {
  return { present: false, review: null, legacy: false };
}

function readTaskReviewEvent(eventsText, key, records) {
  if (typeof eventsText !== 'string' || taskReviewKeyRejected(key)) return { ...absentTaskReview(), found: null };
  const found = latestTaskReviewRecord(records ?? parseTaskReviewRecords(eventsText), key);
  if (!found) return { ...absentTaskReview(), found: null };
  const review = found.data?.review && typeof found.data.review === 'object' ? found.data.review : null;
  const intent = recordedIntentFrom(found);
  if (review) {
    const identity = found.data?.identity && typeof found.data.identity === 'object' && !Array.isArray(found.data.identity)
      ? structuredClone(found.data.identity)
      : null;
    return {
      present: true,
      review: { ...projectReviewRecord({
        final_verdict: review.verdict,
        findings: review.findings,
        blocking_findings: review.blocking_findings,
        summary: review.summary,
        harness: review.harness,
        ...(review.reviewer_identity !== undefined ? { reviewer_identity: review.reviewer_identity } : {}),
        ...(intent != null ? { intent_identity: intent } : {}),
      }), ...(key.episode_subject ? { episode_subject: key.episode_subject } : {}) },
      legacy: false,
      identity,
      found,
    };
  }
  const digest = typeof found.note === 'string' ? found.note : null;
  const match = /verdict:\s*(clean|advisory|blocking|inconclusive)/gi;
  let m;
  let last = null;
  while ((m = match.exec(String(digest ?? ''))) !== null) last = m[1].toLowerCase();
  const verdict = legacyVerdict(last);
  return {
    present: true,
    legacy: true,
    review: projectReviewRecord({
      final_verdict: verdict,
      findings: [],
      blocking_findings: verdict === 'approve' ? [] : [{ summary: String(digest ?? 'legacy review') }],
      summary: String(digest ?? 'legacy task review'),
      harness: {
        degraded: verdict === 'error',
        timed_out: false,
        stalled: false,
        deadline_exceeded: false,
        regions_unreviewed: verdict === 'error' ? 1 : 0,
        extraction_degraded: false,
      },
    }),
    found,
  };
}

// The task-review checkpoint's staleness check (§5.5): a prior review satisfies re-entry
// only when the identity it was recorded under matches the CURRENT tuple. Evidence
// cannot cross an identity boundary — a review earned under an older tuple (a changed
// run Intent, a different schema snapshot, a different skill, a drifted reconciliation) is
// STALE and the review is unavailable, never approval; the task is re-reviewed.
export function taskReviewIntentEligibility(priorIdentity, current) {
  if (!current || current.ok !== true) {
    // The current tuple cannot be established: a named failure that STOPS the
    // checkpoint (§6.3's resolution-fail row) — the caller throws on this.
    return { ok: false, stop: true, reason: current?.reason ?? 'the current intent identity could not be established' };
  }
  const cur = current.identity;
  if (cur.legacy === true) {
    if (priorIdentity === null) {
      // A pre-binding review on a legacy bundle: the absence is explicit — it keeps
      // satisfying re-entry as LEGACY, never as a schema-backed pass.
      return { ok: true, legacy: true };
    }
    if (priorIdentity.legacy === true) {
      if (cur.goals_hash !== null && priorIdentity.goals_hash !== undefined && priorIdentity.goals_hash !== cur.goals_hash) {
        return { ok: false, status: 'stale', reason: 'the prior review binds an older goals_hash — the run Intent changed under it and evidence cannot cross that boundary' };
      }
      return { ok: true, legacy: true };
    }
    return { ok: false, status: 'mismatched', reason: 'the prior review carries a schema-backed identity on a legacy bundle — a tuple with no capture behind it is fabricated, not earned' };
  }
  if (priorIdentity === null) {
    return { ok: false, status: 'missing', reason: 'the prior review carries no intent_identity — a schema-backed checkpoint requires the tuple, and the absence of legacy evidence is not a new-format pass' };
  }
  if (priorIdentity.legacy === true) {
    return { ok: false, status: 'missing', reason: 'the prior review carries a LEGACY tuple against a schema-backed bundle — the schema-backed members are explicitly absent, which is not a pass' };
  }
  const members = ['goals_hash', 'schema_snapshot_digest', 'skill_identity', 'reconciliation_digest'];
  const partial = members.filter((m) => priorIdentity[m] === undefined || priorIdentity[m] === null || priorIdentity[m] === '');
  if (partial.length > 0) {
    return { ok: false, status: 'partial', reason: `the prior review's intent_identity is partial — ${partial.join(', ')} absent` };
  }
  const stale = members.filter((m) => priorIdentity[m] !== cur[m]);
  if (stale.length > 0) {
    return { ok: false, status: 'stale', reason: `the prior review's intent_identity differs on ${stale.join(', ')} — a task reviewed under an older tuple is stale and its review is unavailable, not passed` };
  }
  return { ok: true };
}

// Complete checkpoint eligibility, shared by re-entry and the recorder. Selection
// alone is not authorization: the bundle's current tuple and recorded producer count.
export function taskReviewEvidenceEligibility({ review, intentIdentity = null, current,
  requireIdentity = false, identity = null, expectedIdentity = null } = {}) {
  const intent = taskReviewIntentEligibility(intentIdentity, current);
  if (!intent.ok) return intent;
  const reviewer = review?.reviewer_identity ?? null;
  const reviewerCheck = resolveReviewerIdentity(reviewer);
  if (review?.reviewer_unavailable || ((current.family === 'schema_backed' || reviewer !== null) && !reviewerCheck.ok)) {
    return { ok: false, status: 'reviewer_unavailable', reason: reviewerCheck.reason ?? 'reviewer unavailable' };
  }
  if (requireIdentity && (identity == null || expectedIdentity == null ||
    stableStringify(identity) !== stableStringify(expectedIdentity))) {
    return { ok: false, status: 'mismatched', reason: 'committed artifact identity mismatch' };
  }
  return { ok: true };
}

const reviewEventFingerprint = (event) => sha256hex(stableStringify(event));

function selectEligibleTaskReview(eventsText, key, options, records) {
  const prior = readTaskReviewEvent(eventsText, key, records);
  if (!prior.present) return absentTaskReview();
  const found = prior.found;
  const publicPrior = { ...prior };
  delete publicPrior.found;
  const eligibility = taskReviewEvidenceEligibility({ ...options, review: {
    ...publicPrior.review, reviewer_identity: recordedReviewerFrom(found) ?? undefined,
  }, intentIdentity: recordedIntentFrom(found), identity: publicPrior.identity });
  if (!eligibility.ok) return { present: false, review: null, eligibility };
  if (options.withFingerprint) publicPrior.fingerprint = reviewEventFingerprint(found);
  return publicPrior;
}

export function readEligibleTaskReviewEvent(eventsText, key, options = {}) {
  return selectEligibleTaskReview(eventsText, key, options, null);
}

// A review checkpoint can append before the wave recorder sees the batch.
// Only receipts named by a completed wave-recording audit can trigger the ask.
export function standingTaskReviewBlocks({ statePath, skillRoot, runId, wave, items }) {
  if (items.length === 0) return [];
  let bytes;
  try { bytes = fs.readFileSync(path.join(path.dirname(statePath), 'events.jsonl')); }
  catch (err) { if (err.code === 'ENOENT') return []; throw err; }
  // The audit is appended before the state commit and journal retirement.
  // Inspect the journal after reading the log so an audit that landed before
  // that read is not counted while its recording is still in progress.
  const pending = readWaveRecording(statePath);
  const eventsText = bytes.subarray(0, pending?.eventStart.size ?? bytes.length).toString('utf8');
  const records = parseTaskReviewRecords(eventsText);
  const fingerprints = new Set();
  const latest = new Map();
  for (const event of records) {
    if (event.type === 'task_adversary_review' && event.data?.run === runId) latest.set(String(event.data.task), event);
    if (event.type !== 'wave_recorded' || event.wave !== wave) continue;
    if (Array.isArray(event.blocking_review_receipts)) {
      for (const fingerprint of event.blocking_review_receipts) fingerprints.add(fingerprint);
      continue;
    }
    // Older audits have only the task, verdict and findings. Use the matching
    // review that preceded that audit, never a newer event from today's batch.
    for (const { id, verdict, findings } of event.blocking_reviews ?? []) {
      if (!(event.review_rework ?? []).some((task) => String(task) === String(id))) continue;
      const receipt = latest.get(String(id));
      const review = receipt?.data?.review;
      if (review && review.verdict === verdict && Array.isArray(findings) && Array.isArray(review.blocking_findings) &&
          Array.isArray(review.findings) && stableStringify(findings) === stableStringify([...review.blocking_findings, ...review.findings]))
        fingerprints.add(reviewEventFingerprint(receipt));
    }
  }
  if (fingerprints.size === 0) return [];
  const recorded = records.filter((event) => event.type === 'task_adversary_review' && fingerprints.has(reviewEventFingerprint(event)));
  const current = buildIntentIdentity({ statePath, skillRoot, readOnly: true });
  if (!current.ok) throw new Error(`record-result: cannot establish current intent evidence — ${current.reason}`);
  const blocked = [];
  for (const { task_id: id, review_input: input } of items) {
    const prior = selectEligibleTaskReview(eventsText, {
      run: runId, task: id, sha: input.sha, episode_subject: input.episode_subject,
    }, { current }, recorded);
    if (prior.present && !prior.identity && taskReviewBlocksWave(prior.review)) blocked.push({ id, review: prior.review });
  }
  return blocked;
}

export async function reviewCompletedTasks({
  statePath, runId, wave, baseSha, items, callReview, now = Date.now(), skillRoot,
  requireIdentity = false,
  expectedIdentity = null,
  onEvent = null,
} = {}) {
  const bundleDir = path.dirname(path.resolve(statePath));
  const eventsPath = path.join(bundleDir, 'events.jsonl');
  let eventsText = '';
  try { eventsText = fs.readFileSync(eventsPath, 'utf8'); } catch { /* no events yet */ }
  const taskReviewRecords = parseTaskReviewRecords(eventsText);
  // The checkpoint's CURRENT identity (task 56): built once per call from the bundle's
  // own records — never accepted from the caller, never re-derived per task. A bundle
  // whose identity cannot be established is a NAMED FAILURE that stops the checkpoint:
  // a review recorded against no tuple at all would be evidence bound to nothing.
  const identity = buildIntentIdentity({ statePath, skillRoot, readOnly: typeof onEvent === 'function' });
  if (!identity.ok) {
    throw new Error(`reviewCompletedTasks: the task-review checkpoint cannot establish the run's intent identity — ${identity.reason}`);
  }
  const output = [];
  const deferred = [];
  // Per-item expected recovery identity: an object (shared across tasks) or a function
  // (item) => object. Distinct from the §5.5 intent-identity tuple above — recovery
  // identity is the committed-diff artifact (base/head/diff_sha), stored on the event
  // via buildTaskReviewEvent's `identity` field.
  const identityFor = (item) => {
    if (typeof expectedIdentity === 'function') return expectedIdentity(item) ?? null;
    return expectedIdentity;
  };
  for (const item of items ?? []) {
    if (item?.digest?.status !== 'done') { output.push(item); continue; }
    const input = item.review_input;
    const key = { run: runId, task: item.task_id, sha: input.sha,
      ...(input.episode_subject ? { episode_subject: input.episode_subject } : {}) };
    const prior = selectEligibleTaskReview(eventsText, key, {
      current: identity, requireIdentity, expectedIdentity: identityFor(item),
    }, taskReviewRecords);
    if (prior.present) {
      output.push({ ...item, review: prior.review, digest: { ...item.digest, review: prior.review } });
      continue;
    }
    let review;
    let status = 'done';
    // The CURRENT identity handed to the reviewer in the brief (§5.5, task 56): the
    // reviewer's report must ECHO this tuple back — a review is evidence about the
    // state it judged under, and the orchestrator's projection can never supply that
    // binding. `expected` is the exact tuple the record must carry.
    const expected = identity.family === 'legacy'
      ? { legacy: true, goals_hash: identity.identity.goals_hash }
      : {
          goals_hash: identity.identity.goals_hash,
          schema_snapshot_digest: identity.identity.schema_snapshot_digest,
          skill_identity: identity.identity.skill_identity,
          reconciliation_digest: identity.identity.reconciliation_digest,
        };
    const recoveryIdentity = requireIdentity ? identityFor(item) : null;
    let response;
    let callError;
    try {
      response = await callReview({
        ...(key.episode_subject ? { subject: key.episode_subject } : {}),
        class: 'adversary',
        mode: 'diff',
        intensity: 'standard',
        diff: input.diff,
        repo: input.repo,
        job_id: `${runId}-w${wave}-t${item.task_id}-${input.sha.slice(0, 12)}`,
        // The identity binding travels INTO the brief: the reviewer echoes it in the
        // record's intent_identity, verbatim (never recomputed, never invented — the
        // agent contract's own words). A record with no echo is a relabeled judgment,
        // and the checkpoint refuses it below.
        intent_identity: expected,
      });
    } catch (err) { callError = err; }
    // An actual response must echo the new producer episode. Validate the raw
    // record outside projection/error conversion: missing or foreign evidence refuses.
    if (!callError) assertReviewEpisodeSubject(key.episode_subject, item.task_id, response);
    try {
      if (callError) throw callError;
      review = projectReviewRecord(canonicalizeSubmittedReview(response));
      // The reviewer identity (§5.5 reviewer_identity): unresolved is UNAVAILABLE,
      // never approval. Required on the schema-backed family; on the legacy family the
      // absence is the explicit legacy report — but a record that EXPLICITLY carries an
      // identity that does not resolve is refused on both families (a named identity
      // that names nothing is worse than none).
      const reviewer = resolveReviewerIdentity(review.reviewer_identity ?? review);
      const schemaBacked = identity.family === 'schema_backed';
      const carriedExplicitly = review.reviewer_identity !== undefined;
      if ((schemaBacked || carriedExplicitly) && !reviewer.ok) {
        review = {
          ...review,
          reviewer_unavailable: true,
          summary: review.verdict === 'approve'
            ? `reviewer identity unresolved — ${reviewer.reason}`
            : review.summary,
          ...(review.verdict === 'approve'
            ? { blocking_findings: [{ summary: `reviewer identity unresolved — ${reviewer.reason}` }, ...review.blocking_findings] }
            : {}),
        };
        status = 'skipped';
      }
      // The identity ECHO check (§5.5, the fresh path's boundary): a fresh record is
      // only evidence about the state its reviewer judged under, and the only proof of
      // that state the checkpoint has is the tuple it handed INTO the brief. A record
      // whose echo is absent (mismatched) or names a different tuple (mismatched)
      // never satisfies — the projection's relabeling is not the reviewer's voice,
      // so the event records the REFUSAL, never the orchestrator's own tuple stamped
      // over a foreign one.
      const echo = review.intent_identity ?? null;
      const echoCheck = taskReviewIntentEligibility(echo, identity);
      if (echoCheck.stop) {
        throw new Error(`reviewCompletedTasks: ${echoCheck.reason}`);
      }
      if (!echoCheck.ok) {
        review = {
          ...review,
          reviewer_unavailable: true,
          summary: review.verdict === 'approve'
            ? `review echo ${echoCheck.status} — ${echoCheck.reason}`
            : review.summary,
          ...(review.verdict === 'approve'
            ? { blocking_findings: [{ summary: `review echo ${echoCheck.status} — ${echoCheck.reason}` }, ...review.blocking_findings] }
            : {}),
        };
        status = 'skipped';
      }
      // rework/reject are completed reviews and may satisfy re-entry;
      // error and incomplete approve coverage use skipped and never satisfy re-entry.
      if (taskReviewBlocksWave(review) && !isUsableBlockingReview(review)) {
        status = 'skipped';
      }
    } catch (err) {
      review = projectReviewRecord(null);
      review.summary = `review call failed: ${err?.message ?? err}`;
      review.blocking_findings = [{ summary: review.summary }];
      status = 'skipped';
    }
    // Successful responses retain their own validated echo. Only the checkpoint's
    // failed-call diagnostic may be labelled locally; it is skipped, never evidence.
    if (key.episode_subject && callError) review = { ...review, episode_subject: key.episode_subject };
    const event = buildTaskReviewEvent({
      episode_subject: key.episode_subject,
      run: runId,
      task: item.task_id,
      sha: input.sha,
      status,
      count: review.findings.length,
      base: input.base ?? baseSha,
      review,
      identity: recoveryIdentity,
      digest: review.summary,
      ts: new Date(now).toISOString(),
    });
    // The identity binding (§5.5): the recorded event names the tuple the review was
    // judged under — the reviewer's ECHO when the fresh record verified against the
    // CURRENT tuple, else the CURRENT tuple stamped as the checkpoint's own record of
    // the refusal (a skipped event never satisfies re-entry, so the stamp carries no
    // weight as evidence; it keeps the event self-describing either way).
    event.data.intent_identity = expected;
    // record-result passes onEvent so native and recovery receipts are deferred
    // until the whole batch and the recording transaction's guards pass.
    if (typeof onEvent === 'function') {
      deferred.push({ item, event, review });
    } else {
      appendEvent(statePath, event);
      eventsText += `${JSON.stringify(event)}\n`;
    }
    // The batch looks up priors in the already-parsed records, not by re-reading
    // eventsText. Update the in-memory list for both immediate and deferred modes so
    // a duplicate key later in the same batch reuses this fresh receipt once.
    if (event.type === 'task_adversary_review') taskReviewRecords.push(event);
    output.push({ ...item, review, digest: { ...item.digest, review } });
  }
  if (typeof onEvent === 'function' && deferred.length) {
    onEvent(deferred);
  }
  return output;
}
