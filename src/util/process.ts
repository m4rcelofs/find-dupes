import { spawn } from 'node:child_process';

export type ProcessResult = { stdout: Buffer; stderr: string; code: number | null };

export type RunOptions = {
  /** Kill the process after this many milliseconds. Defaults to 10 minutes. */
  timeoutMs?: number;
  /** Abort (and kill) once stdout exceeds this many bytes. Defaults to 512 MiB. */
  maxStdoutBytes?: number;
  /** Resolve instead of rejecting on a non-zero exit code. */
  allowFailure?: boolean;
};

/**
 * Runs a subprocess and collects its output, with a hard timeout.
 *
 * Long overnight scans must never hang on a corrupt file, so every external tool call goes
 * through here: the child is SIGKILLed when it exceeds `timeoutMs` and the promise rejects.
 * stderr is kept as text (ffmpeg writes its diagnostics there); stdout stays binary.
 */
export const runProcess = (cmd: string, args: string[], opts: RunOptions = {}): Promise<ProcessResult> => {
  const { timeoutMs = 10 * 60_000, maxStdoutBytes = 512 * 1024 * 1024, allowFailure = false } = opts;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let failure: Error | undefined;

    const timer = setTimeout(() => {
      failure = new Error(`${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`);
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > maxStdoutBytes) {
        failure ??= new Error(`${cmd} produced more than ${maxStdoutBytes} bytes`);
        child.kill('SIGKILL');
        return;
      }
      out.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      // ffmpeg can be chatty; keep at most 64 MiB of diagnostics.
      if (errBytes < 64 * 1024 * 1024) err.push(chunk);
      errBytes += chunk.length;
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const stderr = Buffer.concat(err).toString('utf8');
      if (failure) return reject(failure);
      if (code !== 0 && !allowFailure) {
        const tail = stderr.trim().split('\n').slice(-3).join(' | ');
        return reject(new Error(`${cmd} exited with code ${code}: ${tail}`));
      }
      resolve({ stdout: Buffer.concat(out), stderr, code });
    });
  });
};

/** Timeout for a tool that decodes a media file: generous base plus time proportional to its length. */
export const mediaTimeoutMs = (durationSeconds: number | undefined, perSecondMs = 200): number =>
  2 * 60_000 + Math.max(0, durationSeconds ?? 3 * 3600) * perSecondMs;
