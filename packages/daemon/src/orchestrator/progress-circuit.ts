import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ProgressCircuitState } from '@coveworker/shared';

const execFileAsync = promisify(execFile);

/** Hash the Git index without creating a commit. */
export async function computeRepoTreeHash(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['write-tree'], { cwd, timeout: 4000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export class ProgressCircuitBreaker {
  private readonly states = new Map<string, ProgressCircuitState>();
  private readonly noProgressLimit: number;
  private readonly unconfirmedLimit: number;

  constructor(options: { noProgressLimit?: number; unconfirmedLimit?: number } = {}) {
    this.noProgressLimit = options.noProgressLimit ?? 3;
    this.unconfirmedLimit = options.unconfirmedLimit ?? 10;
  }

  recordRound(input: {
    key: string;
    treeHash: string | null;
    failedTests: number | null;
  }): ProgressCircuitState {
    const { key, treeHash, failedTests } = input;
    const state = this.getState(key);
    state.unconfirmedRounds++;
    if (state.lastTreeHash !== treeHash || state.lastFailedTests !== failedTests) {
      state.noProgressRounds = 0;
    } else if (treeHash !== null) {
      state.noProgressRounds++;
    }
    state.lastTreeHash = treeHash;
    state.lastFailedTests = failedTests;
    state.updatedAt = Date.now();

    if (state.noProgressRounds >= this.noProgressLimit) {
      state.tripped = true;
      state.reason = `Unchanged git tree hash and failed test count for ${state.noProgressRounds} rounds.`;
    } else if (state.unconfirmedRounds >= this.unconfirmedLimit) {
      state.tripped = true;
      state.reason = `Reached the limit of ${this.unconfirmedLimit} unconfirmed autonomous rounds.`;
    }
    this.states.set(key, state);
    return { ...state };
  }

  recordHumanConfirmation(key: string): ProgressCircuitState {
    const state = this.getState(key);
    state.unconfirmedRounds = 0;
    state.noProgressRounds = 0;
    state.tripped = false;
    state.reason = null;
    state.updatedAt = Date.now();
    this.states.set(key, state);
    return { ...state };
  }

  getState(key: string): ProgressCircuitState {
    const state = this.states.get(key);
    if (state) return { ...state };
    return {
      key,
      lastTreeHash: null,
      lastFailedTests: null,
      noProgressRounds: 0,
      unconfirmedRounds: 0,
      tripped: false,
      reason: null,
      updatedAt: Date.now(),
    };
  }

  reset(key: string): void {
    this.states.delete(key);
  }
}
