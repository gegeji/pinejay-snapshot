import {
  clearContinuation,
  getSkillManifestFingerprint,
  migrateLegacyContinuation,
  rememberContinuationForResume,
  setContinuation,
  setSkillManifestFingerprint,
} from './db/session-state.js';
import { readSkillManifestSnapshot } from './skill-manifest-snapshot.js';

function log(msg: string): void {
  console.error(`[poll-loop] ${msg}`);
}

export class ContinuationState {
  private value: string | undefined;
  private readonly providerName: string;

  constructor(providerName: string) {
    this.providerName = providerName;
  }

  get current(): string | undefined {
    return this.value;
  }

  migrateLegacy(): void {
    this.value = migrateLegacyContinuation(this.providerName);
  }

  refreshForSkillManifest(): void {
    const snapshot = readSkillManifestSnapshot(this.providerName);
    if (!snapshot) return;

    const previous = getSkillManifestFingerprint(this.providerName);
    const changed = previous !== undefined && previous !== snapshot.fingerprint;
    const firstSeenWithCustomSkills = previous === undefined && snapshot.customSkillCount > 0;
    if (this.value && (changed || firstSeenWithCustomSkills)) {
      log(
        `Skill manifest changed for ${this.providerName} (${previous ? 'changed' : 'first custom manifest'}); starting fresh session`,
      );
      clearContinuation(this.providerName);
      this.value = undefined;
    }
    if (previous !== snapshot.fingerprint) {
      setSkillManifestFingerprint(this.providerName, snapshot.fingerprint);
    }
  }

  clearForRotation(): void {
    clearContinuation(this.providerName);
    this.value = undefined;
  }

  clearForCommand(): void {
    if (this.value) rememberContinuationForResume(this.providerName, this.value);
    this.value = undefined;
    clearContinuation(this.providerName);
  }

  adoptFromCompaction(value: string): void {
    this.value = value;
    setContinuation(this.providerName, value);
  }

  adoptFromCommand(value: string | undefined): void {
    this.value = value;
  }

  adoptFromResult(resultContinuation: string | undefined): void {
    if (resultContinuation && resultContinuation !== this.value) {
      this.value = resultContinuation;
      setContinuation(this.providerName, this.value);
    }
  }

  clearForSessionInvalid(): void {
    this.value = undefined;
    clearContinuation(this.providerName);
  }
}
