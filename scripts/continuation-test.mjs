// Guard test for restart continuation: the mark written at exit, the one-shot
// arming at boot, and the chain cap that keeps a restart→continue→restart
// ping-pong from running forever.
//
// The service methods are exercised on a bare prototype instance with a stub
// ctx — constructing the real service needs the whole host (commands registry,
// remote namespace, agent registry), none of which this logic touches.
//
// Usage: node scripts/continuation-test.mjs

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const home = await mkdtemp(join(tmpdir(), "dsh-graceful-restart-"));
process.env.DSH_HOME = home;
const { GracefulRestartService } = await import("../lib/index.js");

/** A live agent stub that records the messages queued into it. */
function agent(id, status) {
  return { id, status, queued: [], followup(message) { this.queued.push(message); } };
}

/** A service instance wired to a fixed set of live agents. */
function service(agents) {
  const instance = Object.create(GracefulRestartService.prototype);
  instance.ctx = {
    get: (name) => (name === "agents" ? { list: () => agents, withoutInitiator: (run) => run() } : void 0),
    logger: { warn() {} },
  };
  instance.continued = new Map();
  instance.pendingResume = new Map();
  return instance;
}

const readMark = async () => JSON.parse(await readFile(join(home, "graceful-restart.json"), "utf8")).pendingResume;

try {
  // A cut-short turn is marked; an idle session in the same process is not.
  const busy = agent("s1", "running");
  const exiting = service([busy, agent("s2", "idle")]);
  await exiting.recordInterrupted();
  assert.deepEqual((await readMark()).sessions, [{ id: "s1", chain: 1 }]);

  // Boot: the mark is consumed (cleared from disk BEFORE injecting) and the
  // session gets exactly one continuation when it comes back live.
  const revived = agent("s1", "idle");
  const booted = service([revived]);
  await booted.armContinuations();
  assert.equal(await readMark(), undefined, "mark must be one-shot");
  assert.equal(revived.queued.length, 1);
  assert.match(revived.queued[0].content[0].text, /重启/);
  booted.continueIfPending(revived);
  assert.equal(revived.queued.length, 1, "a session is continued at most once per restart");

  // Chain: restarting again while that continuation runs carries the depth.
  revived.status = "running";
  await booted.recordInterrupted();
  assert.deepEqual((await readMark()).sessions, [{ id: "s1", chain: 2 }]);

  // Chain cap: a session already at the last allowed depth is dropped, so the
  // restart→continue→restart ping-pong ends instead of running forever.
  const deep = agent("s1", "running");
  const looping = service([deep]);
  looping.continued.set("s1", 3);
  await looping.recordInterrupted();
  assert.equal(await readMark(), undefined, "chain cap must stop the loop");

  // A stale mark (machine was off) resumes nothing.
  const staleAgent = agent("s9", "idle");
  const stale = service([staleAgent]);
  stale.continued.set("s9", 0);
  staleAgent.status = "running";
  await stale.recordInterrupted();
  const raw = JSON.parse(await readFile(join(home, "graceful-restart.json"), "utf8"));
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(home, "graceful-restart.json"),
    JSON.stringify({ ...raw, pendingResume: { ...raw.pendingResume, at: Date.now() - 60 * 60 * 1000 } }));
  staleAgent.status = "idle";
  const late = service([staleAgent]);
  await late.armContinuations();
  assert.equal(staleAgent.queued.length, 0, "a stale mark must not resume anything");
  assert.equal(await readMark(), undefined);

  console.log("✓ continuation: marked on interrupt, one-shot on boot, chain capped, stale dropped");
} finally {
  await rm(home, { recursive: true, force: true });
}
