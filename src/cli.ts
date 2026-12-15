#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { buildCliCommand } from './cli-builder.js';
import { findGrokCli, findClaudeCli, findCodexCli, findGeminiCli, findOpencodeCli, findPiCli } from './cli-utils.js';

/**
 * Minimal argv parser. No external dependencies.
 * Supports: --key value, --key=value
 */
function parseArgs(argv: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;

    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      // --key=value
      result[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
    } else {
      // --key value
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        result[key] = next;
        i++;
      } else {
        result[key] = '';
      }
    }
  }
  return result;
}

const USAGE = `Usage: npm run -s cli.run -- --model <model> --workFolder <path> --prompt "..." [options]

Options:
  --model              Model name or alias (e.g. sonnet, opus, sol, astra, codex-ultra, gpt-6.3-astra, gpt-6.2-sol, gpt-6.1-terra, gemini-ultra, grok-4.6, opencode, oc-openai/gpt-5.4, pi, pi-openai-codex/gpt-6-astra)
  --workFolder         Working directory (absolute path)
  --prompt             Prompt string (mutually exclusive with --prompt_file)
  --prompt_file        Path to a file containing the prompt
  --session_id         Session ID to resume, including Grok, OpenCode, and Pi in-place resumes
  --reasoning_effort   Claude/Codex/Antigravity/Grok/Pi: Pi=off|minimal|low|medium|high|xhigh|max; Antigravity=low|medium|high (Neon/Hydrogen also xhigh); unsupported for OpenCode
  --help               Show this help message

Codex: gpt-6.3-astra supports low/medium/high/xhigh/max/ultra/persistent. Antigravity: Gemini 4 Neon and Hydrogen support low/medium/high/xhigh.
Grok uses its configured model with --model grok. Grok effort: grok-4.6=low|medium|high|xhigh; grok-4.5 and grok=low|medium|high. Omitted effort uses the CLI default.

Raw CLI output goes to stdout. Use cli.run.parse to parse the output:
  npm run -s cli.run -- ... > raw.txt
  npm run -s cli.run.parse -- --agent claude < raw.txt
  npm run -s cli.run.parse -- --agent opencode < raw.txt
`;

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if ('help' in args) {
    process.stdout.write(USAGE);
    process.exit(0);
  }

  if (!args.workFolder) {
    process.stderr.write('Error: --workFolder is required\n\n');
    process.stderr.write(USAGE);
    process.exit(1);
  }

  if (!args.prompt && !args.prompt_file) {
    process.stderr.write('Error: --prompt or --prompt_file is required\n\n');
    process.stderr.write(USAGE);
    process.exit(1);
  }

  // Resolve CLI paths
  const cliPaths = {
    claude: findClaudeCli(),
    codex: findCodexCli(),
    gemini: findGeminiCli(),
    opencode: findOpencodeCli(),
    grok: findGrokCli(),
    pi: findPiCli(),
  };

  // Build command
  let cmd;
  try {
    cmd = buildCliCommand({
      prompt: args.prompt || undefined,
      prompt_file: args.prompt_file || undefined,
      workFolder: args.workFolder,
      model: args.model || undefined,
      session_id: args.session_id || undefined,
      reasoning_effort: args.reasoning_effort || undefined,
      cliPaths,
    });
  } catch (error: any) {
    process.stderr.write(`Error: ${error.message}\n`);
    process.exit(1);
  }

  // Log agent info to stderr (does not pollute stdout)
  process.stderr.write(`[cli.run] agent=${cmd.agent} model=${cmd.resolvedModel || '(default)'}\n`);

  // Spawn foreground process — raw output passthrough
  const child = spawn(cmd.cliPath, cmd.args, {
    cwd: cmd.cwd,
    stdio: 'inherit',
    detached: false,
  });

  const exitCode = await new Promise<number>((resolve) => {
    child.on('close', (code) => {
      resolve(code ?? 1);
    });
    child.on('error', (err) => {
      process.stderr.write(`Process error: ${err.message}\n`);
      resolve(1);
    });
  });

  process.exit(exitCode);
}

main().catch((err) => {
  process.stderr.write(`Fatal error: ${err.message}\n`);
  process.exit(1);
});
