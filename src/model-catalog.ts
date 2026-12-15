import { loadUserModelAliases } from './model-config.js';
import { getReasoningEffort, resolveModelSelection, type Agent } from './model-selection.js';

export const CLAUDE_MODELS = ['sonnet', 'sonnet[1m]', 'opus', 'opusplan', 'fable', 'haiku'] as const;
export const CODEX_MODELS = [
  'gpt-6.3-astra',
  'gpt-6.2-astra',
  'gpt-6.2-sol',
  'gpt-6.1-terra',
  'gpt-6-astra',
  'gpt-6.1-sol',
  'gpt-6-sol',
  'gpt-6-luna',
  'gpt-5.4',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gpt-5.5',
  'gpt-5.4-mini',
  'gpt-5.3-codex',
  'gpt-5.3-codex-spark',
  'gpt-5.2',
] as const;
export const GEMINI_MODELS = [
  'gemini-4-neon-xhigh',
  'gemini-4-neon-high',
  'gemini-4-neon-medium',
  'gemini-4-neon-low',
  'gemini-4-hydrogen-xhigh',
  'gemini-4-hydrogen-high',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-low',
  'gemini-3.8-flash-high',
  'gemini-3.8-flash-medium',
  'gemini-3.8-flash-low',
  'gemini-3.7-flash-high',
  'gemini-3.7-flash-medium',
  'gemini-3.7-flash-low',
  'gemini-3.6-flash-high',
  'gemini-3.6-flash-medium',
  'gemini-3.6-flash-low',
  'gemini-3.1-pro-high',
  'gemini-3.1-pro-low',
] as const;
export const GROK_MODELS = ['grok', 'grok-4.6', 'grok-4.5'] as const;
export const GROK_REASONING_EFFORTS = {
  grok: ['low', 'medium', 'high'],
  'grok-4.6': ['low', 'medium', 'high', 'xhigh'],
  'grok-4.5': ['low', 'medium', 'high'],
} as const;

export const OPENCODE_MODELS = ['opencode'] as const;
export const PI_MODELS = ['pi'] as const;
export const PI_REASONING_EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export interface ModelAliasDetails {
  name: string;
  resolvesTo: string;
  agent: Agent;
  defaultReasoningEffort?: string;
}

export const MODEL_ALIAS_DETAILS: readonly ModelAliasDetails[] = [
  { name: 'claude-ultra', resolvesTo: 'opus', agent: 'claude', defaultReasoningEffort: 'max' },
  { name: 'codex-ultra', resolvesTo: 'gpt-6.3-astra', agent: 'codex', defaultReasoningEffort: 'ultra' },
  { name: 'gemini-ultra', resolvesTo: 'gemini-4-neon-xhigh', agent: 'gemini' },
  { name: 'sol', resolvesTo: 'gpt-6.2-sol', agent: 'codex' },
  { name: 'astra', resolvesTo: 'gpt-6.3-astra', agent: 'codex' },
  { name: 'luna', resolvesTo: 'gpt-6-luna', agent: 'codex' },
] as const;

export const MODEL_ALIASES: Record<string, string> = Object.fromEntries(
  MODEL_ALIAS_DETAILS.map((alias) => [alias.name, alias.resolvesTo]),
);

export function getModelAliases(config = loadUserModelAliases()): ModelAliasDetails[] {
  const aliases = new Map(MODEL_ALIAS_DETAILS.map((alias) => [alias.name, alias]));
  const nativeModels = new Set<string>([
    'codex', ...CLAUDE_MODELS, ...CODEX_MODELS, ...GEMINI_MODELS, ...GROK_MODELS, ...OPENCODE_MODELS, ...PI_MODELS,
  ]);

  for (const [name, value] of config.aliases) {
    try {
      // Preserve preexisting aliases named grok when introducing the provider key.
      if (nativeModels.has(name) && name !== 'grok') {
        throw new Error('alias names cannot replace native model names.');
      }
      if (aliases.has(value.model) || config.aliases.has(value.model)) {
        throw new Error(`use a native model instead of alias "${value.model}"; alias chaining is not supported.`);
      }
      const { agent } = resolveModelSelection(value.model);
      const effort = getReasoningEffort(value.model, value.reasoning_effort);
      aliases.set(name, {
        name,
        resolvesTo: value.model,
        agent,
        ...(effort ? { defaultReasoningEffort: effort } : {}),
      });
    } catch (error: any) {
      throw new Error(`Invalid model alias "${name}" in ${config.path}: ${error.message}`);
    }
  }

  return [...aliases.values()];
}

export interface DynamicModelBackendDescription {
  explicitPrefix: string;
  explicitPattern: string;
  discoveryCommand: string;
  modelsAreDynamic: boolean;
  discovery?: {
    status: 'success' | 'error';
    checkedAt: string;
    cached: boolean;
    error?: string;
  };
}

export function getSupportedModelsDescription(): string {
  return [
    ...getModelAliases().map((alias) => `"${alias.name}"`),
    ...CLAUDE_MODELS.map((model) => `"${model}"`),
    ...CODEX_MODELS.map((model) => `"${model}"`),
    ...GEMINI_MODELS.map((model) => `"${model}"`),
    ...GROK_MODELS.map((model) => `"${model}"`),
    ...OPENCODE_MODELS.map((model) => `"${model}"`),
    ...PI_MODELS.map((model) => `"${model}"`),
    '"oc-<provider/model>"',
    '"pi-<provider/model>"',
  ].join(', ');
}

export function getModelParameterDescription(): string {
  const aliases = getModelAliases().map((alias) =>
    `"${alias.name}" (${alias.resolvesTo}${alias.defaultReasoningEffort ? `; auto ${alias.defaultReasoningEffort} reasoning` : ''})`
  ).join(', ');
  return `The model to use. Aliases (including user config): ${aliases}. An explicit reasoning_effort overrides the alias default. Standard: ${[...CLAUDE_MODELS, ...CODEX_MODELS, ...GEMINI_MODELS, ...GROK_MODELS, ...OPENCODE_MODELS, ...PI_MODELS].map((model) => `"${model}"`).join(', ')}. Gemini models run through Antigravity CLI (agy); use agy models for current availability. Model effort suffixes must match reasoning_effort when supplied. Fable may require usage credits. Grok accepts native grok-* model names; grok uses its CLI-configured default unless a user alias named grok exists; that alias retains precedence. Native model names such as grok-4.6 select the Grok backend. Omitted effort uses the CLI default; grok and unknown Grok models accept low/medium/high, grok-4.6 also accepts xhigh. OpenCode accepts explicit dynamic models using "oc-<provider/model>". Pi accepts its configured default with "pi" or an explicit dynamic model using "pi-<provider/model>"; discover current choices with "pi --list-models".`;
}

export function getModelsPayload(): {
  aliases: ReadonlyArray<ModelAliasDetails>;
  claude: ReadonlyArray<string>;
  codex: ReadonlyArray<string>;
  gemini: ReadonlyArray<string>;
  grok: ReadonlyArray<string>;
  pi: ReadonlyArray<string>;
  reasoningEfforts: { grok: typeof GROK_REASONING_EFFORTS; pi: typeof PI_REASONING_EFFORTS };
  opencode: ReadonlyArray<string>;
  dynamicModelBackends: {
    opencode: DynamicModelBackendDescription;
    pi: DynamicModelBackendDescription;
  };
} {
  return {
    aliases: getModelAliases(),
    claude: CLAUDE_MODELS,
    codex: CODEX_MODELS,
    gemini: GEMINI_MODELS,
    grok: GROK_MODELS,
    pi: PI_MODELS,
    reasoningEfforts: { grok: GROK_REASONING_EFFORTS, pi: PI_REASONING_EFFORTS },
    opencode: OPENCODE_MODELS,
    dynamicModelBackends: {
      opencode: {
        explicitPrefix: 'oc-',
        explicitPattern: 'oc-<provider/model>',
        discoveryCommand: 'opencode models',
        modelsAreDynamic: true,
      },
      pi: {
        explicitPrefix: 'pi-',
        explicitPattern: 'pi-<provider/model>',
        discoveryCommand: 'pi --list-models',
        modelsAreDynamic: true,
      },
    },
  };
}
