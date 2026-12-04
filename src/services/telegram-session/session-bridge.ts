import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { z } from 'zod';
import { logger } from '../../utils/logger.ts';
import { reportTimeout } from '../incident/timeout-reporter.ts';

const bridgeLogger = logger.child({ module: 'session-bridge' });

const PYTHON_PATH = 'venv/bin/python';
const CONNECT_SCRIPT = 'scripts/connect-session.py';
const SEND_SCRIPT = 'scripts/send-as-user.py';
const SPAWN_TIMEOUT_MS = 60_000;
/** The whole send_and_sign flow (code request, OTP, optional 2FA) must finish inside this. */
const AUTH_FLOW_TIMEOUT_MS = 5 * 60 * 1000;

// --- zod codecs: JSON string -> parsed schema (no bare JSON.parse) ---

function jsonStringCodec<T extends z.ZodTypeAny>(inner: T) {
  return z.codec(z.string(), inner, {
    decode: (raw, ctx) => {
      try {
        return JSON.parse(raw);
      } catch {
        ctx.issues.push({ code: 'custom', message: 'Invalid JSON from Python bridge', input: raw });
        return {};
      }
    },
    encode: (value) => JSON.stringify(value),
  });
}

// --- Success schemas (one per Python subcommand output shape) ---

const SendCodeSchema = z.object({ phone_code_hash: z.string() });
const SignInSchema = z.object({ status: z.enum(['ok', '2fa_required']) });
const CheckPasswordSchema = z.object({ status: z.literal('ok') });
const SendAsUserSchema = z.object({ status: z.literal('ok') });
const LogOutSchema = z.object({ status: z.literal('ok') });

const AuthorizationSchema = z.object({
  hash: z.number(),
  device_model: z.string(),
  platform: z.string(),
  system_version: z.string(),
  app_name: z.string(),
  country: z.string(),
  region: z.string(),
  ip: z.string(),
  date_active: z.number(),
  current: z.boolean(),
});

const GetAuthorizationsSchema = z.object({ authorizations: z.array(AuthorizationSchema) });

const SuccessSchema = z.union([
  SendCodeSchema,
  SignInSchema,
  CheckPasswordSchema,
  SendAsUserSchema,
  LogOutSchema,
  GetAuthorizationsSchema,
]);

export type BridgeSuccessData = z.infer<typeof SuccessSchema>;
export type Authorization = z.infer<typeof AuthorizationSchema>;

// --- Error schema (message optional: send-as-user.py FLOOD_WAIT omits it) ---

const ErrorSchema = z.object({
  error: z.string(),
  message: z.string().optional(),
  retry_after: z.number().optional(),
  reason: z.enum(['revoked', 'expired', 'local', 'account_unavailable']).optional(),
});

const SuccessStringCodec = jsonStringCodec(SuccessSchema);
const ErrorStringCodec = jsonStringCodec(ErrorSchema);
const AuthFrameStringCodec = jsonStringCodec(z.union([SendCodeSchema, SignInSchema, ErrorSchema]));

// --- Result types ---

export interface BridgeSuccess {
  success: true;
  data: BridgeSuccessData;
}

export interface BridgeError {
  success: false;
  error: string;
  message: string;
  retryAfter?: number;
  reason?: import('./session-loss.ts').SessionLossReason;
}

export type BridgeResult = BridgeSuccess | BridgeError;

// --- Internal spawn helper ---

async function spawnBridge(args: string[], stdinData?: Buffer): Promise<BridgeResult> {
  const proc = Bun.spawn([PYTHON_PATH, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: stdinData ?? undefined,
  });

  const startedAt = performance.now();
  const timeout = setTimeout(() => {
    reportTimeout({
      kind: 'mtproto_bridge',
      elapsedMs: performance.now() - startedAt,
      limitMs: SPAWN_TIMEOUT_MS,
      recovered: false,
    });
    proc.kill();
  }, SPAWN_TIMEOUT_MS);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return parseResult(stdout, stderr, exitCode);
  } finally {
    clearTimeout(timeout);
  }
}

// --- Public functions ---

/**
 * Parse stdout/stderr from a Python bridge process into a typed result.
 * Exit 0 = success JSON, exit 1 = known error JSON, exit >= 2 = unexpected.
 */
function parseResult(stdout: string, stderr: string, exitCode: number): BridgeResult {
  const trimmedStdout = stdout.trim();

  if (stderr.trim()) {
    bridgeLogger.debug({ stderr: stderr.trim(), exitCode }, 'Bridge stderr');
  }

  if (exitCode === 0) {
    const parsed = SuccessStringCodec.safeParse(trimmedStdout);
    if (parsed.success) {
      return { success: true, data: parsed.data };
    }
    bridgeLogger.debug({ stdout: trimmedStdout }, 'Unexpected success output from Python bridge');
    return { success: false, error: 'UNEXPECTED', message: 'Bridge returned unparseable success output' };
  }

  if (exitCode === 1) {
    const parsed = ErrorStringCodec.safeParse(trimmedStdout);
    if (parsed.success) {
      return {
        success: false,
        error: parsed.data.error,
        message: parsed.data.message ?? parsed.data.error,
        ...(parsed.data.reason !== undefined && { reason: parsed.data.reason }),
        ...(parsed.data.retry_after !== undefined && { retryAfter: parsed.data.retry_after }),
      };
    }
  }

  // exit >= 2 or unparseable exit-1 output — log raw output, return sanitized message
  bridgeLogger.debug({ stdout: trimmedStdout, stderr: stderr.trim(), exitCode }, 'Unexpected bridge error');
  return {
    success: false,
    error: 'UNEXPECTED',
    message: `Bridge process failed (exit ${exitCode})`,
  };
}

/** Auth frames describe one response while the Python process may still be waiting for input. */
function parseAuthFrame(line: string): BridgeResult {
  const parsed = AuthFrameStringCodec.safeParse(line.trim());
  if (!parsed.success) {
    return { success: false, error: 'UNEXPECTED', message: 'Bridge returned an invalid auth response' };
  }
  if (!('error' in parsed.data)) return { success: true, data: parsed.data };
  return {
    success: false,
    error: parsed.data.error,
    message: parsed.data.message ?? parsed.data.error,
    ...(parsed.data.reason !== undefined && { reason: parsed.data.reason }),
    ...(parsed.data.retry_after !== undefined && { retryAfter: parsed.data.retry_after }),
  };
}

/** OTP/2FA replies may contain a status or an error, never another code-request frame. */
function parseAuthReply(line: string): BridgeResult {
  const result = parseAuthFrame(line);
  if (!result.success || 'status' in result.data) return result;
  return { success: false, error: 'UNEXPECTED', message: 'Bridge returned an invalid auth response' };
}

/** Decode the first frame without changing the owning auth run. */
function parseAuthStartFrame(line: string): BridgeError | { success: true; phoneCodeHash: string } {
  const result = parseAuthFrame(line);
  if (!result.success) return result;
  const phoneCodeHash = 'phone_code_hash' in result.data ? result.data.phone_code_hash : undefined;
  if (!phoneCodeHash) {
    return { success: false, error: 'UNEXPECTED', message: 'No phone_code_hash in output' };
  }
  return { success: true, phoneCodeHash };
}

/** SHA-256 hex of a phone number (for logging without leaking the number). */
function phoneHash(phone: string): string {
  return createHash('sha256').update(phone).digest('hex');
}

/**
 * Create a temp session file with strict permissions (0o600).
 * O_CREAT|O_EXCL: fail if path exists (collision/preemptive attack).
 * O_NOFOLLOW: refuse to follow symlinks (symlink-race protection).
 * O_WRONLY: write-only (no read-back through this fd).
 */
async function createTempSessionFile(userId: number, contents: Buffer): Promise<string> {
  const rand = randomBytes(8).toString('hex');
  const path = `/tmp/tgsess_${userId}_${rand}.session`;
  const flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW;
  const fh = await open(path, flags, 0o600);
  try {
    await fh.writeFile(contents);
  } finally {
    await fh.close();
  }
  return path;
}

/**
 * Generate a random temp session path without creating the file.
 * 16 random bytes (128-bit) make brute-force path prediction infeasible.
 * The file is created by the Python Pyrogram process; we only generate the path.
 */
function reserveEmptySessionPath(userId: number): string {
  const rand = randomBytes(16).toString('hex');
  return `/tmp/tgsess_${userId}_${rand}.session`;
}

/** Submit 2FA password (piped via stdin to avoid ps aux leak). */
async function checkPassword(password: string, sessionPath: string): Promise<BridgeResult> {
  return spawnBridge([CONNECT_SCRIPT, 'check_password', '--session_path', sessionPath], Buffer.from(`${password}\n`));
}

/** Invalidate a Pyrogram session. */
async function logOut(sessionPath: string): Promise<BridgeResult> {
  return spawnBridge([CONNECT_SCRIPT, 'log_out', '--session_path', sessionPath]);
}

/** List active Telegram sessions/authorizations. */
async function getAuthorizations(sessionPath: string): Promise<BridgeResult> {
  return spawnBridge([CONNECT_SCRIPT, 'get_authorizations', '--session_path', sessionPath]);
}

/** Send a message as the connected user. */
async function sendAsUser(sessionPath: string, userId: number, text: string, username?: string): Promise<BridgeResult> {
  const args = [SEND_SCRIPT, '--session_path', sessionPath, '--user_id', userId.toString(), '--text', text];
  if (username) args.push('--username', username);
  return spawnBridge(args);
}

/**
 * Long-lived auth handle: one Python process does send_code + sign_in + check_password
 * within the same MTProto session (avoids CODE_EXPIRED and auth_key overwrites).
 */
interface AuthHandle {
  /** Phone code hash from send_code */
  phoneCodeHash: string;
  /** Send OTP code to the process and get sign_in result */
  submitCode(code: string): Promise<BridgeResult>;
  /** Send 2FA password (same process, same MTProto connection) */
  submitPassword(password: string): Promise<BridgeResult>;
  /** Kill the process if user cancels */
  kill(): void;
}

/** Ownership begins before the first Python reply, so pending startups can also be cancelled. */
interface AuthRun {
  handle?: AuthHandle;
  cancel(): void;
}

const liveAuthRuns = new Map<number, AuthRun>();

function getLiveAuthHandle(userId: number): AuthHandle | undefined {
  return liveAuthRuns.get(userId)?.handle;
}

function removeLiveAuthHandle(userId: number): void {
  liveAuthRuns.get(userId)?.cancel();
}

type AuthStopReason = 'AUTH_CANCELLED' | 'AUTH_TIMEOUT';

function stoppedAuthResult(error: AuthStopReason): BridgeError {
  return {
    success: false,
    error,
    message: error === 'AUTH_TIMEOUT' ? 'Authentication timed out' : 'Authentication was cancelled or superseded',
  };
}

function spawnAuthProcess(phone: string, sessionPath: string) {
  return Bun.spawn([PYTHON_PATH, CONNECT_SCRIPT, 'send_and_sign', '--phone', phone, '--session_path', sessionPath], {
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'pipe',
  });
}

/**
 * Spawn a single Python process that sends the code and waits for the OTP on stdin.
 * Returns an AuthHandle; call handle.submitCode(code) when the user enters the code.
 */
async function spawnSendAndSign(
  phone: string,
  sessionPath: string,
  userId: number,
): Promise<BridgeResult & { handle?: AuthHandle }> {
  bridgeLogger.info({ phoneMask: `+***${phone.slice(-4)}` }, 'Spawning send_and_sign process');

  removeLiveAuthHandle(userId);

  let proc: ReturnType<typeof spawnAuthProcess> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let stopReason: AuthStopReason | undefined;
  let pendingReplies = 1;
  const run: AuthRun = {
    cancel() {
      stopReason = 'AUTH_CANCELLED';
      stop();
    },
  };
  /** A completed or cancelled login may release only its own reservation. */
  function release(): void {
    if (liveAuthRuns.get(userId) === run) liveAuthRuns.delete(userId);
  }
  function stop(releaseOwnership = true): void {
    clearTimeout(timeout);
    if (releaseOwnership) release();
    proc?.kill();
  }
  function finishStoppedStartup(reason: AuthStopReason): BridgeError {
    release();
    return stoppedAuthResult(reason);
  }
  liveAuthRuns.set(userId, run);

  try {
    proc = spawnAuthProcess(phone, sessionPath);
  } catch {
    stop();
    return { success: false, error: 'UNEXPECTED', message: 'Failed to start auth process' };
  }
  const authProcess = proc;

  const startedAt = performance.now();
  timeout = setTimeout(() => {
    if (liveAuthRuns.get(userId) !== run) return;
    reportTimeout({
      kind: 'mtproto_bridge',
      elapsedMs: performance.now() - startedAt,
      limitMs: AUTH_FLOW_TIMEOUT_MS,
      // The flow waits for the user to type the login code: expiry means they walked away, nothing failed.
      recovered: true,
    });
    stopReason = 'AUTH_TIMEOUT';
    run.handle = undefined;
    // An in-flight reply retains ownership until it finishes, so a newer login can supersede the timeout.
    stop(pendingReplies === 0);
  }, AUTH_FLOW_TIMEOUT_MS);

  // Read the first line from stdout (phone_code_hash JSON)
  const reader = authProcess.stdout.getReader();
  let firstLine = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      firstLine += new TextDecoder().decode(value);
      if (firstLine.includes('\n')) break;
    }
  } catch {
    if (stopReason) return finishStoppedStartup(stopReason);
    stop();
    return { success: false, error: 'UNEXPECTED', message: 'Failed to read send_code output' };
  }
  if (stopReason) return finishStoppedStartup(stopReason);

  const firstFrame = parseAuthStartFrame(firstLine.split('\n')[0]!.trim());
  if (!firstFrame.success) {
    stop();
    return firstFrame;
  }
  const { phoneCodeHash } = firstFrame;

  // Buffer for partial reads — stdout may deliver multiple lines at once or split across reads
  let readBuffer = firstLine.includes('\n') ? firstLine.split('\n').slice(1).join('\n') : '';

  /** Read the next complete line from stdout (blocks until \n arrives or stream ends). */
  async function readNextLine(): Promise<string | null> {
    while (!readBuffer.includes('\n')) {
      const { done, value } = await reader.read();
      if (done) return readBuffer.trim() || null;
      readBuffer += new TextDecoder().decode(value);
    }
    const nlIndex = readBuffer.indexOf('\n');
    const line = readBuffer.slice(0, nlIndex).trim();
    readBuffer = readBuffer.slice(nlIndex + 1);
    return line;
  }

  /** Write a line to stdin and read the response line from stdout. */
  async function sendAndRead(input: string): Promise<BridgeResult> {
    if (stopReason) return stoppedAuthResult(stopReason);
    try {
      authProcess.stdin.write(`${input}\n`);
      await authProcess.stdin.flush();
      const line = await readNextLine();
      if (stopReason) return stoppedAuthResult(stopReason);
      if (!line) return { success: false, error: 'UNEXPECTED', message: 'Process closed stdout' };
      return parseAuthReply(line);
    } catch {
      if (stopReason) return stoppedAuthResult(stopReason);
      // Keep ownership until finalize observes exit; a replacement must still be able to cancel this result.
      clearTimeout(timeout);
      authProcess.kill();
      return { success: false, error: 'UNEXPECTED', message: 'Failed to exchange auth response' };
    }
  }

  /** Close stdin, wait for process exit, clean up. */
  async function finalize(): Promise<void> {
    clearTimeout(timeout);
    try {
      authProcess.stdin.end();
    } catch {
      /* already closed */
    }
    await authProcess.exited;
    release();
  }

  const handle: AuthHandle = {
    phoneCodeHash,
    async submitCode(code: string): Promise<BridgeResult> {
      pendingReplies++;
      try {
        const result = await sendAndRead(code);
        // If 2fa_required, keep the process alive for submitPassword.
        if (result.success && result.data && 'status' in result.data && result.data.status === '2fa_required') {
          return result;
        }
        // For ok, error, or anything else — process will exit.
        await finalize();
        return stopReason ? stoppedAuthResult(stopReason) : result;
      } finally {
        pendingReplies--;
      }
    },
    async submitPassword(password: string): Promise<BridgeResult> {
      pendingReplies++;
      try {
        const result = await sendAndRead(password);
        // PASSWORD_INVALID — process stays alive for retry.
        if (!result.success && result.error === 'PASSWORD_INVALID') {
          return result;
        }
        // ok or fatal error — process exits.
        await finalize();
        return stopReason ? stoppedAuthResult(stopReason) : result;
      } finally {
        pendingReplies--;
      }
    },
    kill: () => run.cancel(),
  };

  pendingReplies--;
  run.handle = handle;
  return { success: true, data: { phone_code_hash: phoneCodeHash }, handle };
}

/** Remove a temp session file. Does not throw if already gone. */
async function cleanupTempFile(sessionPath: string): Promise<void> {
  try {
    await unlink(sessionPath);
  } catch (err) {
    // File may have already been cleaned up or never created
    bridgeLogger.debug({ err, sessionPath }, 'Temp session file cleanup: file did not exist');
  }
}

export const SessionBridge = {
  parseResult,
  phoneHash,
  createTempSessionFile,
  reserveEmptySessionPath,
  spawnSendAndSign,
  getLiveAuthHandle,
  removeLiveAuthHandle,
  checkPassword,
  logOut,
  getAuthorizations,
  sendAsUser,
  cleanupTempFile,
};
