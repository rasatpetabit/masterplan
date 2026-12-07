// Joint-checkout C7 admission helper. Drives the live hook review admission
// (`hooks/lib/review_admission.py` `check(payload, policy)`) against an
// isolated AGENT_HOOKS_POLICY, SQLite state store and synthetic C1 map, plus the
// live governed breaker tool allowlist. Synthetic runners only: no provider,
// child Pi process or production counter store participates.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const { W, launches, ceiling, map: fixture } = JSON.parse(fs.readFileSync(0, 'utf8'));
assert.ok(W && path.isAbsolute(W) && fs.statSync(W).isDirectory());
const hooks = path.join(W, 'hooks');
for (const rel of ['hooks/lib/review_admission.py', 'hooks/lib/rules/review_circuit_breaker.py',
  'pi-subagents/engine/runs/shared/pi-args.ts'])
  assert.ok(fs.existsSync(path.join(W, rel)), `missing joint module: ${rel}`);
const { enforceGovernedRoleTools, GOVERNED_BREAKER_READ_ONLY_TOOLS } = await import(
  pathToFileURL(path.join(W, 'pi-subagents/engine/runs/shared/pi-args.ts')).href);
assert.equal(typeof enforceGovernedRoleTools, 'function');

// Breaker launches are read-only whatever the alias declares.
assert.deepEqual(enforceGovernedRoleTools('breaker', ['read', 'bash']),
  { tools: ['read'], mcpDirectTools: undefined, droppedTools: ['bash'] });
assert.ok(GOVERNED_BREAKER_READ_ONLY_TOOLS.includes('read') && !GOVERNED_BREAKER_READ_ONLY_TOOLS.includes('bash'));

// One bridge into the live hook package: `check` for admission, the circuit's
// REVIEW_AGENT_RE for review identity. Payload on stdin, JSON verdict on stdout.
const BRIDGE = String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
from lib import registry, review_admission, state
from lib.rules import review_circuit_breaker as circuit
request = json.load(sys.stdin)
if request["op"] == "agents":
    print(json.dumps({name: bool(circuit.REVIEW_AGENT_RE.search(name)) for name in request["names"]}))
    sys.exit(0)
policy = registry.load()
state.configure(policy.state_db)
result = review_admission.check(request["payload"], policy)
print(json.dumps({"blocked": bool(result.blocked), "verdict": result.verdict, "reason": result.reason,
                  "context": result.context, "system_messages": result.system_messages}))
`;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task5-c7-admission-'));
try {
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const db = path.join(root, 'state.db');
  const mapPath = path.join(root, 'dispatch-map.json');
  fs.writeFileSync(mapPath, JSON.stringify(fixture));
  const policy = path.join(root, 'policy.toml');
  fs.writeFileSync(policy, `[settings]\nstate_db = ${JSON.stringify(db)}\ndispatch_map = ${JSON.stringify(mapPath)}\n`);
  const env = { ...process.env, AGENT_HOOKS_POLICY: policy, HOME: home, USERPROFILE: home, PYTHONDONTWRITEBYTECODE: '1' };
  for (const key of ['PYTHONOPTIMIZE', 'REVIEW_CIRCUIT_BREAKER_FAIL_OPEN', 'NODE_TEST_CONTEXT']) delete env[key];
  const bridge = (request, cwd) => {
    const out = spawnSync('python3', ['-c', BRIDGE, hooks], { cwd, env, input: JSON.stringify(request),
      encoding: 'utf8', timeout: 30000 });
    assert.equal(out.status, 0, out.stderr + out.stdout);
    return JSON.parse(out.stdout);
  };

  // The plan reviewer is counted as a review agent; the planner is not.
  assert.deepEqual(bridge({ op: 'agents', names: ['mp-plan-reviewer', 'masterplan:mp-plan-reviewer', 'mp-planner'] }, root),
    { 'mp-plan-reviewer': true, 'masterplan:mp-plan-reviewer': true, 'mp-planner': false });

  const summary = { rounds: 0, admissions: 0, idempotentReadmissions: 0, reasonDenials: 0,
    thresholdAdvisories: 0, children: 0, deniedChildren: 0, subject: launches[0].descriptor.subject };
  assert.equal(launches.length, ceiling + 1);
  const counters = () => JSON.parse(execFileSync('python3', ['-c',
    'import json, sqlite3, sys; c=sqlite3.connect(sys.argv[1]); print(json.dumps(list(c.execute("select key, value from kv where scope=\'review_rounds\' and key like \'rounds:%\'"))))', db],
  { encoding: 'utf8' }));
  let counterKey;
  const assertRounds = (expected) => {
    const rows = counters();
    assert.equal(rows.length, 1, 'linked-worktree and primary-repository launches share one counter');
    counterKey ??= rows[0][0]; // Hook-owned hashed key; never reproduce its algorithm.
    assert.equal(rows[0][0], counterKey, 'the canonical episode keeps its counter');
    assert.equal(JSON.parse(rows[0][1]), expected, 'denials and re-admissions reserve no extra round');
  };
  const THRESHOLD = new RegExp(`Review reassessment threshold for .*: ${ceiling + 1} rounds launched \\(threshold ${ceiling}\\)`);

  for (const [index, { descriptor, head, attempt, token, map: launchMap }] of launches.entries()) {
    assert.equal(descriptor.subject, summary.subject);
    assert.ok(head && attempt && token);
    // A replaced C1 map (reordered synthetic reviewer pool) changes reviewer
    // identity, never the episode subject or its counter.
    fs.writeFileSync(mapPath, JSON.stringify(launchMap ?? fixture));
    // Admission alternates the linked checkout and its primary repository;
    // qualification must not create a second episode for either cwd.
    const cwd = index % 2 ? descriptor.subject.split('::')[0] : descriptor.repo;
    assert.ok(cwd && path.isAbsolute(cwd) && fs.statSync(cwd).isDirectory(), `launch ${index} cwd`);
    const slice = `Review only src/a.txt lines 1-20 for ${index % 2 ? 'recovery identity' : 'artifact identity'}; return at most 4 findings.`;
    const admit = (task) => bridge({ op: 'check', payload: { harness: 'pi', sessionId: 'isolated-task5', cwd,
      launchId: `task5-launch-${index}`, launch: { agent: 'breaker', task, cwd, subject: descriptor.subject } } }, cwd);
    let children = 0;
    const round = index + 1;
    if (round >= 2) {
      // A re-review without a reason is refused fail-closed and charges nothing.
      const bare = admit(slice);
      assert.equal(bare.blocked, true, `round ${round} without a reason must be denied`);
      assert.match(bare.reason, new RegExp(`re-review at round ${round}`));
      assert.equal(children, 0);
      summary.reasonDenials++;
      summary.deniedChildren += children;
      assertRounds(index);
    }
    const task = round >= 2 ? `${slice}\nRe-review reason: verify updated candidate after findings` : slice;
    const admitted = admit(task);
    assert.equal(admitted.blocked, false, admitted.reason);
    summary.admissions++;
    summary.rounds = round;
    assertRounds(round);
    const advisory = [...admitted.context, ...admitted.system_messages].some(m => THRESHOLD.test(m));
    // Past the ceiling the live circuit admits only with its reassessment
    // advisory; exhaustion is a reassessment prompt, not approval.
    assert.equal(advisory, index === ceiling, `round ${round} threshold advisory`);
    if (advisory) summary.thresholdAdvisories++;
    // Re-admitting the same logical launch is idempotent: no second round.
    const again = admit(task);
    assert.equal(again.blocked, false, again.reason);
    summary.idempotentReadmissions++;
    assertRounds(round);
    children++; // the synthetic runner starts only after admission
    summary.children += children;
  }
  assert.equal(summary.rounds, ceiling + 1);
  console.log(JSON.stringify(summary));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
