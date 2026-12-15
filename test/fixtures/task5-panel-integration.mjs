// Joint-checkout C7 admission helper. Drives a real Pi pre_tool_use event through
// the live hook and Dispatch review ledger, plus the governed breaker tool
// allowlist. No provider, child Pi process or production store participates.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const { W, launches, ceiling } = JSON.parse(fs.readFileSync(0, 'utf8'));
assert.ok(W && path.isAbsolute(W) && fs.statSync(W).isDirectory());
const hooks = path.join(W, 'hooks');
for (const rel of ['hooks/lib/payload.py', 'hooks/lib/rules/review_circuit_breaker.py',
  'packages/dispatch/bin/dispatch.mjs', 'pi-subagents/engine/runs/shared/pi-args.ts'])
  assert.ok(fs.existsSync(path.join(W, rel)), `missing joint module: ${rel}`);
const { enforceGovernedRoleTools, GOVERNED_BREAKER_READ_ONLY_TOOLS } = await import(
  pathToFileURL(path.join(W, 'pi-subagents/engine/runs/shared/pi-args.ts')).href);
assert.equal(typeof enforceGovernedRoleTools, 'function');

// Breaker launches are read-only whatever the alias declares.
assert.deepEqual(enforceGovernedRoleTools('breaker', ['read', 'bash']),
  { tools: ['read'], mcpDirectTools: undefined, droppedTools: ['bash'] });
assert.ok(GOVERNED_BREAKER_READ_ONLY_TOOLS.includes('read') && !GOVERNED_BREAKER_READ_ONLY_TOOLS.includes('bash'));

// Payload on stdin, JSON result on stdout. Ledger inspection is read-only.
const BRIDGE = String.raw`
import json, os, sqlite3, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from lib.payload import from_pi
from lib.rules import review_circuit_breaker as circuit
request = json.load(sys.stdin)
if request["op"] == "agents":
    print(json.dumps({name: bool(circuit.REVIEW_AGENT_RE.search(name)) for name in request["names"]}))
elif request["op"] == "ledger":
    db = Path(os.environ["FLEET_DISPATCH_DB"]).as_uri()
    with sqlite3.connect(db + "?mode=ro", uri=True) as conn:
        print(json.dumps({
            "episodes": conn.execute("SELECT episode_key, repo_root, subject FROM review_episodes").fetchall(),
            "rounds": conn.execute("SELECT episode_key, cohort_id, reason FROM review_rounds ORDER BY cohort_id").fetchall(),
            "reservations": conn.execute("SELECT count(*) FROM review_reservations").fetchone()[0],
        }))
else:
    result = circuit.run(from_pi(request["payload"], "pre_tool_use"), {})
    print(json.dumps(None if result is None else {
        "blocked": result.blocked, "reason": result.reason, "context": result.context,
        "explicitAllow": result.explicit_allow,
    }))
`;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task5-c7-admission-'));
try {
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const env = { ...process.env, HOME: home, USERPROFILE: home, PYTHONDONTWRITEBYTECODE: '1',
    FLEET_DISPATCH_DB: path.join(root, 'dispatch.sqlite'), REVIEW_CIRCUIT_BREAKER_FAIL_OPEN: '0' };
  for (const key of ['PYTHONOPTIMIZE', 'AGENT_HOOKS_POLICY', 'NODE_TEST_CONTEXT']) delete env[key];
  const bridge = (request, cwd = root) => {
    const out = spawnSync('python3', ['-c', BRIDGE, hooks], { cwd, env, input: JSON.stringify(request),
      encoding: 'utf8', timeout: 30000 });
    assert.equal(out.status, 0, out.stderr + out.stdout);
    return JSON.parse(out.stdout);
  };

  // The plan reviewer is counted as a review agent; the planner is not.
  assert.deepEqual(bridge({ op: 'agents', names: ['mp-plan-reviewer', 'masterplan:mp-plan-reviewer', 'mp-planner'] }),
    { 'mp-plan-reviewer': true, 'masterplan:mp-plan-reviewer': true, 'mp-planner': false });

  assert.equal(launches.length, ceiling + 1);
  const summary = { rounds: 0, admissions: 0, idempotentReadmissions: 0, reasonDenials: 0,
    thresholdAdvisories: 0, children: 0, deniedChildren: 0, subject: launches[0].descriptor.subject };
  const main = summary.subject.split('::')[0];
  const repoRoot = fs.realpathSync(path.join(main, '.git'));
  const expectedRounds = new Map();
  let episode;
  const assertLedger = () => {
    const { episodes, rounds, reservations } = bridge({ op: 'ledger' });
    assert.equal(episodes.length, 1, 'the linked worktree and primary checkout share one episode');
    episode ??= episodes[0]; // Ledger-owned key, never derive it in the consumer.
    const [key, repo, subject] = episode;
    assert.ok(key);
    assert.equal(repo, repoRoot);
    if (launches[0].scope?.diff) assert.match(subject, /^diff:/);
    else assert.equal(subject, summary.subject);
    assert.deepEqual(episodes[0], episode, 'the same episode persists across head changes and retries');
    assert.equal(reservations, 0, 'native admission charges directly without leaving reservations');
    assert.deepEqual(rounds, [...expectedRounds.keys()].sort().map(cohort => [key, cohort, expectedRounds.get(cohort)]),
      'each admitted cohort charges exactly once; denials and readmissions add no round');
  };

  for (const [index, { descriptor, head, attempt, token, scope }] of launches.entries()) {
    assert.equal(descriptor.subject, summary.subject);
    assert.ok(head && attempt && token);
    // Admit from both checkouts, using the same explicit subject or whole-diff scope.
    const cwd = index % 2 ? main : descriptor.repo;
    assert.ok(cwd && path.isAbsolute(cwd) && fs.statSync(cwd).isDirectory(), `launch ${index} cwd`);
    const slice = `Review only src/a.txt lines 1-20 for ${index % 2 ? 'recovery identity' : 'artifact identity'}; return at most 4 findings.`;
    const cohort = `task5-cohort-${index}`;
    const toolCallId = `task5-launch-${index}`;
    const admit = (fields = {}, callId = toolCallId) => bridge({ op: 'check', payload: {
      event: 'tool_call', tool_name: 'subagent', cwd, tool_call_id: callId, native_review_cohort: { id: cohort },
      tool_input: { agent: 'breaker', task: slice, subject: descriptor.subject, scope, ...fields },
    } }, cwd);
    let children = 0;
    const round = index + 1;
    if (round >= 2) {
      const bare = admit();
      assert.equal(bare?.blocked, true, `round ${round} without a reason must be denied`);
      assert.match(bare.reason, new RegExp(`^Round ${round} review of .* requires reviewReason`));
      assert.equal(children, 0);
      summary.reasonDenials++;
      summary.deniedChildren += children;
      assertLedger();
    }
    const reason = round >= 2 ? 'Decide whether the repair is ready; verification of the prior finding is missing.' : null;
    // Exercise both ways the live hook accepts a reason.
    const fields = !reason ? {} : index % 2 ? { task: `${slice}\nRe-review reason: ${reason}` } : { reviewReason: reason };
    const assertAdmitted = result => {
      if (round > ceiling) {
        assert.equal(result?.blocked, false, result?.reason);
        assert.equal(result.explicitAllow, false, 'advisory is not explicit permission');
        assert.match(result.context.join('\n'), new RegExp(`Review round ${round} exceeds advisory threshold \\(${ceiling}\\)`));
      } else {
        assert.equal(result, null, `round ${round} is admitted without an advisory`);
      }
    };
    assertAdmitted(admit(fields));
    summary.admissions++;
    summary.rounds = round;
    if (round > ceiling) summary.thresholdAdvisories++;
    expectedRounds.set(`native:${cohort}`, reason);
    assertLedger();
    // The exact call can be replayed; a different tool call in the already
    // charged cohort also admits without a new reason or charge.
    assertAdmitted(admit(fields));
    summary.idempotentReadmissions++;
    assertLedger();
    assertAdmitted(admit({}, `${toolCallId}-sibling`));
    assertLedger();
    children++; // the synthetic runner starts only after admission, not for probes
    summary.children += children;
  }
  assert.equal(summary.rounds, ceiling + 1);
  console.log(JSON.stringify(summary));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
