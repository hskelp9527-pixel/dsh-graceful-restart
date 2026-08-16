// dsh-graceful-restart — host side.
//
// Why this exists: updating plugins rewrites files under the profile's
// node_modules while the server runs. Plugin-level changes can hot-reload,
// but version bumps touch framework-level modules, and the official escape
// hatch for those is a full process restart. The dsh launcher exposes the
// graceful path as the `appExit` service (bounded shutdown: dispose the
// plugin tree — sessions flush, MCP children tear down — then exit), and the
// desktop shell runs a watchdog that revives a dead server. This plugin is
// the missing trigger:
//
//   - `/restart` command — drains first: waits for every live conversation
//     to finish its in-flight turn, then exits. `/restart now` skips the wait.
//   - `gracefulRestart/restart` RPC — same drain semantics via
//     `{ drain: true }` (default) or `{ drain: false }` for immediate exit.
//   - `gracefulRestart/status` RPC — live drain state for UIs.
//   - Auto-restart authorization — a persistent, user-granted permission
//     (`$DSH_HOME/graceful-restart.json`). Once granted, host-side flows
//     (plugin-market install/uninstall) call `autoRestartIfAuthorized()`
//     directly: no button, no browser round-trip, drains before exiting.
//   - Continuation — a restart that DOES cut a turn short (`/restart now`, a
//     drain that ran out of budget) records those sessions before exiting and
//     queues one "carry on" message into each when it comes back, so the user
//     never has to notice the restart and re-ask. A drained restart records
//     nothing: it interrupted nothing.
//
// Why drain: one process serves every session, so a restart interrupts all
// in-flight turns at once. Waiting for `ctx.agents` to report no `running`
// agent lets parallel conversations reach a durable checkpoint (turn end
// flushes to session.jsonl) before the process goes away; sessions blocked
// on user input already count as idle and are not delayed.

import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { Remote, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";

const EXIT_DELAY_MS = 600;
const DRAIN_POLL_MS = 1000;
const DEFAULT_DRAIN_TIMEOUT_MS = 600_000;
const MIN_DRAIN_TIMEOUT_MS = 5_000;
const MAX_DRAIN_TIMEOUT_MS = 86_400_000;
const STORE_FILENAME = "graceful-restart.json";
/** Older marks are dropped: a machine that was off overnight resumes nothing. */
const RESUME_FRESH_MS = 15 * 60 * 1000;
/** restart → continue → restart → … stops here. The loop guard. */
const MAX_RESUME_CHAIN = 3;
// Deliberately tells the model the interrupted output may be gone: a turn is
// only durable at its end, so the cut-short half is NOT in the session log.
// Without this the model answers with a puzzled "I see no record of it".
const RESUME_PROMPT = "（系统消息）DSH 服务刚刚重启，你上一个回合被中途打断了，那一回合的输出可能没有留下记录。请先看一下现在的实际状态（文件、已完成的步骤），然后继续没做完的部分；如果看不到任何进展痕迹，就按最近一条用户请求重新开始执行；如果那件事其实已经完成了，说明一下即可，不要重复执行。";

function dshHome() {
	return process.env.DSH_HOME || join(homedir(), ".dsh");
}

function storePath() {
	return join(dshHome(), STORE_FILENAME);
}

async function readStore() {
	try {
		const raw = await readFile(storePath(), "utf8");
		const parsed = JSON.parse(raw);
		return typeof parsed === "object" && parsed !== null ? parsed : {};
	} catch (error) {
		if (error?.code === "ENOENT") return {};
		throw error;
	}
}

async function writeStore(store) {
	await writeFile(storePath(), `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
}

/** Keep the drain budget inside sane bounds. */
function clampDrainTimeout(value) {
	const n = Number(value);
	return Number.isFinite(n) ? Math.min(MAX_DRAIN_TIMEOUT_MS, Math.max(MIN_DRAIN_TIMEOUT_MS, Math.round(n))) : DEFAULT_DRAIN_TIMEOUT_MS;
}

function markRemote(prototype, method) {
	Remote(method)(void 0, {
		private: false,
		static: false,
		name: method,
		addInitializer(init) {
			init.call(Object.create(prototype));
		},
	});
}

class GracefulRestartService extends TypertRemoteService {
	static inject = ["commands"];

	constructor(ctx) {
		super(ctx, "gracefulRestart");
		this.exiting = false;
		this.pending = null;
		// sessionId → chain depth of the continuation this boot already queued.
		// Carried into the next mark so a restart/continue ping-pong dies out.
		this.continued = new Map();
		// sessionId → chain depth, waiting for that session to come back live.
		this.pendingResume = new Map();
		// A session becomes live again when the UI reopens it (or a configured
		// resume does) — that is the moment to hand it the continuation.
		ctx.on("agent/created", ({ agent }) => this.continueIfPending(agent));
		this.armContinuations().catch(() => {});
		ctx.commands.register({
			name: "restart",
			description: "重启 DSH 服务：默认等其他会话完成当前回合（now 立即重启）",
			handler: (invocation) => this.handleRestartCommand(invocation),
		});
	}

	/**
	 * `/restart` drains by default so parallel conversations keep working;
	 * `/restart now` exits immediately.
	 */
	async handleRestartCommand(invocation) {
		const immediate = String(invocation.rawInput ?? "").trim().toLowerCase() === "now";
		const { drainTimeoutMs } = await this.getSettings();
		if (immediate) {
			this.scheduleExit(EXIT_DELAY_MS);
			return { kind: "success", text: "正在重启 DSH 服务：会话已保存，桌面壳会自动拉起新进程。" };
		}
		this.startDrain(drainTimeoutMs);
		return {
			kind: "success",
			text: `重启已排队：正在等待所有会话完成当前回合（最多 ${Math.round(drainTimeoutMs / 1000)} 秒），完成后自动重启。输入 /restart now 可立即重启。`,
		};
	}

	/**
	 * Request a graceful restart. Typert SRC maps `args` object fields onto
	 * these named parameters: `{ drain, drainTimeoutMs, delayMs }`.
	 * @param drain - `false` exits immediately; anything else drains first.
	 * @param drainTimeoutMs - optional drain budget override.
	 * @param delayMs - immediate-exit delay (only used with `drain: false`).
	 */
	async restart(drain, drainTimeoutMs, delayMs) {
		if (this.exiting) return { ok: true, restarting: true, alreadyExiting: true };
		if (drain === false) {
			const exitDelay = Number.isFinite(delayMs) ? delayMs : EXIT_DELAY_MS;
			this.scheduleExit(exitDelay);
			return { ok: true, restarting: true, draining: false };
		}
		const settings = await this.getSettings();
		const budget = clampDrainTimeout(drainTimeoutMs ?? settings.drainTimeoutMs);
		const activeCount = this.countRunningAgents();
		if (activeCount === 0) {
			this.scheduleExit(EXIT_DELAY_MS);
			return { ok: true, restarting: true, draining: false, activeCount: 0 };
		}
		this.startDrain(budget);
		const pending = this.pending;
		return {
			ok: true,
			restarting: true,
			draining: true,
			activeCount: pending.activeCount,
			drainTimeoutMs: pending.drainTimeoutMs,
		};
	}

	/** Live drain state for UIs; null when nothing is pending. */
	async status() {
		if (this.pending === null) return { pending: false, exiting: this.exiting };
		const pending = this.pending;
		return {
			pending: true,
			exiting: this.exiting,
			activeCount: pending.activeCount,
			drainTimeoutMs: pending.drainTimeoutMs,
			deadlineMs: pending.deadline - Date.now(),
		};
	}

	/** Read the persisted auto-restart authorization and drain budget. */
	async getSettings() {
		const store = await readStore();
		return {
			autoRestart: store.autoRestart === true,
			drainTimeoutMs: clampDrainTimeout(store.drainTimeoutMs),
		};
	}

	/** Grant or revoke the auto-restart authorization / adjust the budget. */
	async setSettings(autoRestart, drainTimeoutMs) {
		const value = autoRestart === true;
		const budget = clampDrainTimeout(drainTimeoutMs);
		// Merge: a settings write must not drop a pending continuation mark.
		const store = await readStore();
		await writeStore({ ...store, autoRestart: value, drainTimeoutMs: budget });
		return { ok: true, autoRestart: value, drainTimeoutMs: budget };
	}

	/**
	 * Host-side auto-restart gate for unattended flows. Reads the persisted
	 * authorization; when granted, queues the same draining restart the manual
	 * paths use. Not RPC-exposed: a direct service call between host plugins.
	 */
	async autoRestartIfAuthorized() {
		if (this.exiting) return { scheduled: true, alreadyExiting: true };
		const settings = await this.getSettings();
		if (!settings.autoRestart) return { scheduled: false };
		const activeCount = this.countRunningAgents();
		if (activeCount === 0) {
			this.scheduleExit(EXIT_DELAY_MS);
			return { scheduled: true, draining: false, activeCount: 0 };
		}
		this.startDrain(settings.drainTimeoutMs);
		return { scheduled: true, draining: true, activeCount, drainTimeoutMs: settings.drainTimeoutMs };
	}

	/** Live agents, or an empty list when the registry is absent. */
	liveAgents() {
		const agents = this.ctx.get("agents");
		if (agents === void 0 || typeof agents.list !== "function") return [];
		try {
			return agents.list();
		} catch {
			return [];
		}
	}

	/** Synchronous count of live agents with an in-flight turn. */
	countRunningAgents() {
		return this.liveAgents().filter((agent) => agent?.status === "running").length;
	}

	/**
	 * Persist the sessions this exit cuts short, so the next boot can carry
	 * them on. A drained restart records nothing — by then no agent is running.
	 * `chain` counts consecutive restart-continuations of the same session:
	 * past MAX_RESUME_CHAIN the session is dropped, which is what stops a
	 * plugin that restarts on every boot from ping-ponging forever.
	 */
	async recordInterrupted() {
		const sessions = this.liveAgents()
			.filter((agent) => agent?.status === "running")
			.map((agent) => ({ id: String(agent.id), chain: (this.continued.get(String(agent.id)) ?? 0) + 1 }))
			.filter((entry) => entry.id !== "" && entry.chain <= MAX_RESUME_CHAIN);
		const store = await readStore();
		await writeStore(sessions.length === 0
			? { ...store, pendingResume: void 0 }
			: { ...store, pendingResume: { at: Date.now(), sessions } });
	}

	/**
	 * Load the previous exit's mark and arm one continuation per session. The
	 * mark is cleared from disk BEFORE anything is injected: a continuation is
	 * one-shot per restart, so a crash midway through can never replay it.
	 */
	async armContinuations() {
		const store = await readStore();
		const mark = store.pendingResume;
		if (mark === null || typeof mark !== "object") return;
		await writeStore({ ...store, pendingResume: void 0 });
		if (!Number.isFinite(mark.at) || Date.now() - mark.at > RESUME_FRESH_MS) return;
		for (const entry of Array.isArray(mark.sessions) ? mark.sessions : []) {
			const id = String(entry?.id ?? "");
			const chain = Number(entry?.chain ?? 1);
			if (id === "" || !Number.isFinite(chain) || chain > MAX_RESUME_CHAIN) continue;
			this.pendingResume.set(id, chain);
		}
		// Sessions already live before this read landed (a configured resume at
		// boot) never fire `agent/created` for us — sweep them here.
		for (const agent of this.liveAgents()) this.continueIfPending(agent);
	}

	/** Hand one interrupted session its single "carry on" message. */
	continueIfPending(agent) {
		const id = String(agent?.id ?? "");
		const chain = this.pendingResume.get(id);
		if (chain === void 0) return;
		this.pendingResume.delete(id);
		this.continued.set(id, chain);
		const agents = this.ctx.get("agents");
		const message = createUserMessage({ content: [{ type: "text", text: RESUME_PROMPT }], source: { kind: "user" } });
		try {
			// Host-initiated, like the goal-round driver: no initiator scope.
			if (agents !== void 0 && typeof agents.withoutInitiator === "function") agents.withoutInitiator(() => agent.followup(message));
			else agent.followup(message);
		} catch (error) {
			this.ctx.logger?.warn?.(`dsh-graceful-restart: 会话 ${id} 续跑排队失败：${error?.message ?? error}`);
		}
	}

	/**
	 * Wait until no live agent is running, then exit. Polls the agent
	 * registry; turns that end flush their sessions durably, so exiting at a
	 * zero-running boundary never cuts an in-flight step. The budget bounds
	 * the wait — past it the restart proceeds anyway (sessions still persist;
	 * only the interrupted turn is lost).
	 */
	startDrain(drainTimeoutMs) {
		if (this.exiting || this.pending !== null) return;
		const deadline = Date.now() + drainTimeoutMs;
		this.pending = { activeCount: this.countRunningAgents(), drainTimeoutMs, deadline };
		const timer = setInterval(() => {
			const pending = this.pending;
			if (pending === null) return;
			pending.activeCount = this.countRunningAgents();
			if (pending.activeCount > 0 && Date.now() < pending.deadline) return;
			clearInterval(timer);
			this.pending = null;
			this.scheduleExit(EXIT_DELAY_MS);
		}, DRAIN_POLL_MS);
		this.ctx.effect(() => () => {
			clearInterval(timer);
			this.pending = null;
		}, "dsh-graceful-restart: drain poller");
	}

	/**
	 * Arm the one-shot exit timer. `ctx.appExit` is provided by the launcher
	 * on the host context; if it is ever absent (unusual composition), fall
	 * back to a plain exit code so the supervisor still sees a clean death.
	 */
	scheduleExit(delayMs) {
		if (this.exiting) return;
		this.exiting = true;
		this.pending = null;
		const timer = setTimeout(() => {
			const exit = () => {
				const appExit = this.ctx.get("appExit");
				if (typeof appExit === "function") appExit(0);
				else process.exit(0);
			};
			// Mark the turns this exit interrupts first — but never let a
			// failed write hold the restart hostage.
			this.recordInterrupted().then(exit, exit);
		}, delayMs);
		// A teardown before the timer fires cancels the restart — the fiber
		// is going away anyway and a second exit path would race it.
		this.ctx.effect(() => () => clearTimeout(timer), "dsh-graceful-restart: exit timer");
	}
}

markRemote(GracefulRestartService.prototype, "restart");
markRemote(GracefulRestartService.prototype, "status");
markRemote(GracefulRestartService.prototype, "getSettings");
markRemote(GracefulRestartService.prototype, "setSettings");

export default GracefulRestartService;
export { GracefulRestartService };
