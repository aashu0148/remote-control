import { spawn } from 'node:child_process';
import type { LiveConfig } from '@steward/shared';
import { DEEP_CODING_OR_ARCH_PATTERN } from './session-continuity.js';

export type CodexReasoningEffort = 'none' | 'low' | 'medium' | 'high';

export interface CodexCatalogModel {
  id: string;
  defaultEffort?: string;
  supportedEfforts: string[];
}

export interface CodexSpeedSelection {
  model?: string;
  effort: CodexReasoningEffort;
}

export const FAST_MODEL_PREFERENCE = [
  'gpt-6.2-sol',
  'gpt-6.1-terra',
  'gpt-6.1-sol',
  'gpt-5.6-luna',
  'gpt-6-sol',
  'gpt-6-luna',
] as const;

export const DEEP_MODEL_PREFERENCE = [
  'gpt-6.3-astra',
  'gpt-6.2-astra',
  'gpt-6-astra',
  'gpt-6.2-sol',
] as const;

export function pickAvailableModel(
  preferred: readonly string[],
  catalog: readonly CodexCatalogModel[],
): CodexCatalogModel | undefined {
  if (catalog.length === 0) return undefined;
  for (const id of preferred) {
    const hit = catalog.find((m) => m.id === id);
    if (hit) return hit;
  }
  return catalog[0];
}

function clampEffort(desired: CodexReasoningEffort, model?: CodexCatalogModel): CodexReasoningEffort {
  if (!model || model.supportedEfforts.length === 0) {
    return desired === 'none' ? 'low' : desired;
  }
  if (model.supportedEfforts.includes(desired)) return desired;
  if (desired === 'none' && model.id.includes('terra')) return 'none';
  if (model.supportedEfforts.includes('low')) return 'low';
  return 'medium';
}

export function extractRawUserRequestText(prompt: string): string {
  const marker = '\n[User Request]\n';
  const idx = prompt.lastIndexOf(marker);
  const sliced = idx >= 0 ? prompt.slice(idx + marker.length) : prompt;
  return sliced.trim();
}

/**
 * Maps Steward's `LiveConfig.modelSpeed` (`fast` | `balanced` | `deep`) onto
 * Codex models and reasoning efforts for Skydive-grade interactive latency.
 */
export function selectCodexSpeedProfile(params: {
  prompt: string;
  liveConfig?: LiveConfig;
  catalog?: readonly CodexCatalogModel[];
}): CodexSpeedSelection {
  const catalog = params.catalog ?? [];
  const mode = params.liveConfig?.modelSpeed ?? 'balanced';
  const fastModel = pickAvailableModel(FAST_MODEL_PREFERENCE, catalog);
  const deepModel = pickAvailableModel(DEEP_MODEL_PREFERENCE, catalog);

  if (mode === 'fast') {
    const terra = catalog.find((m) => m.id === 'gpt-6.1-terra');
    if (terra) {
      return { model: terra.id, effort: 'none' };
    }
    return {
      model: fastModel?.id,
      effort: clampEffort('low', fastModel),
    };
  }

  if (mode === 'deep') {
    return {
      model: deepModel?.id,
      effort: clampEffort('high', deepModel),
    };
  }

  const text = extractRawUserRequestText(params.prompt);
  if (text.length > 900 || DEEP_CODING_OR_ARCH_PATTERN.test(text)) {
    return {
      model: deepModel?.id,
      effort: clampEffort('medium', deepModel),
    };
  }

  return {
    model: fastModel?.id,
    effort: clampEffort('low', fastModel),
  };
}

export function runToolGuardCheck(
  guardScriptPath: string,
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<{ allowed: boolean; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [guardScriptPath], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve({ allowed: false, stderr: 'Tool guard approval timed out' });
    }, 90_000);

    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ allowed: false, stderr: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ allowed: code === 0, stderr: stderr.trim() });
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(JSON.stringify(payload));
  });
}
