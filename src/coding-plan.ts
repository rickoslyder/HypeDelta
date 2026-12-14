import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

export const PLAN_MODEL = 'glm-5.4';

// Use the supported Claude Code client. Feed untrusted article text on stdin
// with all tools disabled, no shared config/session, and no other credentials.
export async function completeViaPlan(token: string, prompt: string, signal: AbortSignal): Promise<Response> {
  const cwd = await mkdtemp(join(tmpdir(), 'hypedelta-plan-'));
  try {
    const raw = await new Promise<string>((resolve, reject) => {
      const manifest = createRequire(import.meta.url).resolve('@anthropic-ai/claude-code/package.json');
      const child = execFile(
        join(dirname(manifest), 'bin', 'claude.exe'),
        [
          '-p',
          '--bare',
          '--model',
          PLAN_MODEL,
          '--output-format',
          'json',
          '--no-session-persistence',
          '--tools',
          '',
          '--disable-slash-commands',
          '--strict-mcp-config',
          '--max-turns',
          '1',
          '--effort',
          'low',
        ],
        {
          cwd,
          signal,
          killSignal: 'SIGKILL',
          maxBuffer: 512 * 1024,
          encoding: 'utf8',
          env: {
            HOME: cwd,
            PATH: process.env.PATH,
            ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
            ANTHROPIC_AUTH_TOKEN: token,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            CLAUDE_CODE_MAX_RETRIES: '0',
          },
        },
        (err, stdout) => {
          if (signal.aborted) reject(signal.reason);
          else if (err && !stdout) reject(new Error('Coding Plan unavailable'));
          else resolve(stdout);
        },
      );
      // An early CLI exit can close stdin before the write completes.
      child.stdin?.on('error', () => reject(new Error('Coding Plan input failed')));
      child.stdin?.end(prompt);
    });
    const data = JSON.parse(raw);
    if (data.is_error || data.subtype !== 'success') {
      const status = [400, 401, 403, 429, 500, 503].includes(data.api_error_status)
        ? data.api_error_status
        : 502;
      return new Response(null, { status });
    }
    const models = Object.keys(data.modelUsage ?? {});
    if (models.length !== 1 || data.num_turns !== 1 || typeof data.result !== 'string') {
      return Response.json({});
    }
    const content = data.result.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
    const input = data.usage?.input_tokens;
    const output = data.usage?.output_tokens;
    return Response.json({
      model: models[0],
      choices: [{ message: { content } }],
      usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output },
    });
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}
