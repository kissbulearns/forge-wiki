import * as crypto from 'node:crypto';
import type { Ctx } from '../context';
import { getKb, kbPath, listSources, type Kb } from '../kb';
import { BudgetError } from '../llm/gateway';
import { HttpError, log } from '../util/misc';
import { azureBrain, demoBrain, type Brain } from './brain';
import { STAGE1_STEPS } from './stage1';
import { STAGE2_STEPS } from './stage2';
import { STAGE3_STEPS } from './stage3';
import { STAGE4_STEPS } from './stage4';
import { STAGE5_STEPS } from './stage5';
import type { Lane, Run, StepState } from './types';

/**
 * Orchestrator. Runs the steps of the requested stages in order, one wave at a time per knowledge base.
 *  - Each step's state is saved after every change (run.json), so a restart resumes at the first step that
 *    is not done: finished steps are never repeated, their registers are reused.
 *  - A step may fan out to sub-agents ("lanes"); their output is checked by code before the step ends.
 *  - A stage ends in a gate. FAIL or BLOCKED stops the run; the next stage starts only after a passing gate.
 *  - Pause is honoured between steps and between lanes.
 */

export interface Job {
  ctx: Ctx;
  kb: Kb;
  run: Run;
  brain: Brain;
  /** Wave folder (relative to the data folder). */
  w: (...p: string[]) => string;
  /** Knowledge-base folder (relative). */
  k: (...p: string[]) => string;
  event(kind: string, detail: Record<string, unknown>): void;
  lanes(l: Lane[]): void;
  lane(i: number, patch: Partial<Lane>): void;
  checkPause(): void;
}

export interface StepDef {
  id: string;
  stage: number;
  title: string;
  /** Plain-language description shown in the UI. */
  about: string;
  run(job: Job): Promise<Pick<StepState, 'summary' | 'counts'>>;
}

export const STEPS: StepDef[] = [...STAGE1_STEPS, ...STAGE2_STEPS, ...STAGE3_STEPS, ...STAGE4_STEPS, ...STAGE5_STEPS];

class Paused extends Error {}
const active = new Map<string, Promise<void>>();

export function runPath(kbId: string, runId: string, ...rest: string[]): string {
  return kbPath(kbId, 'waves', runId, ...rest);
}
export function getRun(ctx: Ctx, kbId: string, runId: string): Run {
  if (!/^w-[0-9a-z-]+$/.test(runId) || !ctx.store.exists(runPath(kbId, runId, 'run.json'))) throw new HttpError(404, 'No such run.');
  return ctx.store.readJson<Run>(runPath(kbId, runId, 'run.json'));
}
export function listRuns(ctx: Ctx, kbId: string): Run[] {
  return ctx.store
    .list(kbPath(kbId, 'waves'))
    .filter((id) => ctx.store.exists(runPath(kbId, id, 'run.json')))
    .map((id) => ctx.store.readJson<Run>(runPath(kbId, id, 'run.json')))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function startRun(ctx: Ctx, kbId: string, user: string, stages: number[] = [1, 2, 3, 4, 5]): Run {
  const kb = getKb(ctx, kbId);
  if (listRuns(ctx, kbId).some((r) => r.status === 'running' || r.status === 'queued')) throw new HttpError(409, 'A run is already in progress for this knowledge base.');
  const sources = listSources(ctx, kbId).filter((s) => !s.retired);
  if (!sources.length) throw new HttpError(400, 'Add at least one source first.');
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const run: Run = {
    id: `w-${stamp}-${crypto.randomBytes(2).toString('hex')}`,
    kbId: kb.id,
    createdAt: new Date().toISOString(),
    createdBy: user,
    status: 'queued',
    stages: stages.filter((s) => s >= 1 && s <= 5).sort(),
    steps: Object.fromEntries(STEPS.filter((s) => stages.includes(s.stage)).map((s) => [s.id, { status: 'pending' } as StepState])),
    gates: {},
    provider: ctx.cfg.llm.provider,
    sourceIds: sources.map((s) => s.id),
  };
  ctx.store.writeJson(runPath(kb.id, run.id, 'run.json'), run);
  resume(ctx, kb.id, run.id, user);
  return run;
}

export function pauseRun(ctx: Ctx, kbId: string, runId: string): Run {
  const run = getRun(ctx, kbId, runId);
  if (run.status !== 'running' && run.status !== 'queued') throw new HttpError(409, 'The run is not running.');
  run.pauseRequested = true;
  ctx.store.writeJson(runPath(kbId, runId, 'run.json'), run);
  return run;
}

export function resume(ctx: Ctx, kbId: string, runId: string, user: string): Run {
  const run = getRun(ctx, kbId, runId);
  if (active.has(runId)) return run;
  if (run.status === 'done') throw new HttpError(409, 'This run has finished. Start a new wave instead.');
  run.status = 'queued';
  run.pauseRequested = false;
  run.error = undefined;
  for (const s of Object.values(run.steps)) if (s.status === 'running' || s.status === 'failed') s.status = 'pending';
  ctx.store.writeJson(runPath(kbId, runId, 'run.json'), run);
  const p = execute(ctx, kbId, runId, user).finally(() => active.delete(runId));
  active.set(runId, p);
  return run;
}

/** On start-up: runs that were running when the server stopped are marked paused (resume is one click). */
export function recoverRuns(ctx: Ctx): void {
  for (const kbId of ctx.store.list('kb'))
    for (const r of listRuns(ctx, kbId))
      if (r.status === 'running' || r.status === 'queued') {
        r.status = 'paused';
        for (const s of Object.values(r.steps)) if (s.status === 'running') s.status = 'pending';
        ctx.store.writeJson(runPath(kbId, r.id, 'run.json'), r);
      }
}

export async function waitForRun(runId: string): Promise<void> {
  await active.get(runId);
}

async function execute(ctx: Ctx, kbId: string, runId: string, user: string): Promise<void> {
  const kb = getKb(ctx, kbId);
  let run = getRun(ctx, kbId, runId);
  const save = () => ctx.store.writeJson(runPath(kbId, runId, 'run.json'), run);
  const job: Job = {
    ctx,
    kb,
    run,
    brain: ctx.cfg.llm.provider === 'azure' ? azureBrain(ctx, kbId, user) : demoBrain(),
    w: (...p) => runPath(kbId, runId, ...p),
    k: (...p) => kbPath(kbId, ...p),
    event: (kind, detail) => ctx.store.append(runPath(kbId, runId, 'events.jsonl'), { at: new Date().toISOString(), kind, ...detail }),
    lanes: () => undefined,
    lane: () => undefined,
    checkPause: () => {
      const disk = ctx.store.readJson<Run>(runPath(kbId, runId, 'run.json'));
      if (disk.pauseRequested) throw new Paused();
    },
  };
  run.status = 'running';
  save();
  job.event('run_started', { stages: run.stages, provider: run.provider });
  try {
    for (const step of STEPS.filter((s) => run.steps[s.id])) {
      const st = run.steps[step.id];
      if (st.status === 'done' || st.status === 'skipped') continue;
      // A stage starts only after the previous stage's gate passed.
      if (step.stage > 1 && run.stages.includes(step.stage - 1)) {
        const g = run.gates[String(step.stage - 1)];
        if (g !== 'PASS' && g !== 'PASS_WITH_GAPS') throw new Error(`Stage ${step.stage} cannot start: stage ${step.stage - 1} gate is ${g ?? 'not run'}.`);
      }
      job.checkPause();
      Object.assign(st, { status: 'running', startedAt: new Date().toISOString(), error: undefined, lanes: undefined });
      job.lanes = (l) => {
        st.lanes = l;
        save();
      };
      job.lane = (i, patch) => {
        if (st.lanes?.[i]) Object.assign(st.lanes[i], patch);
        save();
      };
      save();
      job.event('step_started', { step: step.id });
      const out = await step.run(job);
      run = job.run;
      Object.assign(st, out, { status: 'done', endedAt: new Date().toISOString() });
      if (st.lanes && st.lanes.length > 24) st.lanes = st.lanes.filter((l) => l.status !== 'done').concat(st.lanes.filter((l) => l.status === 'done').slice(0, 24 - st.lanes.filter((l) => l.status !== 'done').length));
      save();
      job.event('step_done', { step: step.id, summary: out.summary });
      const g = run.gates[String(step.stage)];
      if (g === 'FAIL' || g === 'BLOCKED' || g === 'SECURITY_BLOCK') {
        run.status = g === 'FAIL' ? 'failed' : 'blocked';
        run.error = `Stage ${step.stage} gate: ${g}. Open the gate to see which checks failed.`;
        run.endedAt = new Date().toISOString();
        save();
        job.event('run_stopped', { gate: g });
        return;
      }
    }
    run.status = 'done';
    run.endedAt = new Date().toISOString();
    save();
    job.event('run_done', { gates: run.gates });
  } catch (e) {
    const cur = Object.values(run.steps).find((s) => s.status === 'running');
    if (e instanceof Paused) {
      if (cur) cur.status = 'pending';
      run.status = 'paused';
      run.pauseRequested = false;
      save();
      job.event('run_paused', {});
      return;
    }
    if (cur) Object.assign(cur, { status: 'failed', error: (e as Error).message, endedAt: new Date().toISOString() });
    run.status = e instanceof BudgetError ? 'paused' : 'failed';
    run.error = (e as Error).message;
    save();
    job.event('run_failed', { error: (e as Error).message });
    log('error', `Run ${runId} (${kbId}): ${(e as Error).message}`);
  }
}
