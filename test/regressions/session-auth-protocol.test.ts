import { afterEach, expect, spyOn, test } from 'bun:test';
import { SessionBridge } from '../../src/services/telegram-session/session-bridge.ts';
import { captureDeadlines, type DeadlineCapture } from '../helpers/hanging-process.ts';

const USER_ID = 7_200_001;

/** Only the process launcher is redirected: real TS and Python exchange their production frames. */
function usePythonClient(
  options: {
    startFrame?: string;
    deferFirstReply?: boolean;
    deferPasswordReply?: boolean;
    deferFirstFrame?: boolean;
    failFirstExchange?: boolean;
    deferFirstExit?: boolean;
  } = {},
) {
  const spawnPython = Bun.spawn;
  const replyReady = Promise.withResolvers<void>();
  const releaseReply = Promise.withResolvers<void>();
  const exitReady = Promise.withResolvers<void>();
  const releaseExit = Promise.withResolvers<void>();
  const processes: ReturnType<typeof launch>[] = [];
  function launch() {
    return spawnPython(
      options.startFrame
        ? ['python3', '-c', 'import sys; print(sys.argv[1])', options.startFrame]
        : [
            'python3',
            'test/python/auth_contract_client.py',
            'send_and_sign',
            '--phone',
            '+10000000000',
            '--session_path',
            '/synthetic/session',
          ],
      { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, PYTHONUNBUFFERED: '' } },
    );
  }
  function redirect() {
    const process = launch();
    processes.push(process);
    let stdout = process.stdout;
    if ((options.deferFirstReply || options.deferFirstFrame || options.deferPasswordReply) && processes.length === 1) {
      let chunksSeen = 0;
      const holdFromChunk = options.deferFirstFrame ? 1 : options.deferPasswordReply ? 3 : 2;
      stdout = stdout.pipeThrough(
        new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
          async transform(chunk, controller) {
            chunksSeen++;
            if (chunksSeen >= holdFromChunk) {
              replyReady.resolve();
              await releaseReply.promise;
            }
            controller.enqueue(chunk);
          },
        }),
      );
    }
    const stdin =
      options.failFirstExchange && processes.length === 1
        ? {
            write: () => {
              throw new Error('synthetic stdin failure');
            },
            flush: () => process.stdin.flush(),
            end: () => process.stdin.end(),
          }
        : process.stdin;
    const exited =
      options.deferFirstExit && processes.length === 1
        ? process.exited.then(async (code) => {
            exitReady.resolve();
            await releaseExit.promise;
            return code;
          })
        : process.exited;
    return {
      stdout,
      stderr: process.stderr,
      stdin,
      exited,
      kill: () => process.kill(),
    };
  }
  const spawn = spyOn(Bun, 'spawn').mockImplementation(redirect as unknown as typeof Bun.spawn);
  return {
    replyReady: replyReady.promise,
    releaseReply: () => releaseReply.resolve(),
    exitReady: exitReady.promise,
    releaseExit: () => releaseExit.resolve(),
    async firstExit() {
      const first = processes[0];
      if (!first) throw new Error('no Python process was started');
      return first.exited;
    },
    async close() {
      spawn.mockRestore();
      releaseReply.resolve();
      releaseExit.resolve();
      for (const process of processes) process.kill();
      await Promise.all(processes.map((process) => process.exited));
    },
  };
}

let client: ReturnType<typeof usePythonClient> | undefined;
const deadlines: DeadlineCapture[] = [];
afterEach(async () => {
  SessionBridge.removeLiveAuthHandle(USER_ID);
  await client?.close();
  client = undefined;
  for (const deadline of deadlines.reverse()) deadline.restore();
  deadlines.length = 0;
});

async function startAuth() {
  client ??= usePythonClient();
  const started = await SessionBridge.spawnSendAndSign('+10000000000', '/synthetic/session', USER_ID);
  expect(started.success).toBe(true);
  if (!started.success || !started.handle) throw new Error('synthetic auth did not start');
  return started.handle;
}

test('wrong 2FA passwords preserve the live Python session and a correct retry completes it', async () => {
  const auth = await startAuth();
  expect(await auth.submitCode('22222')).toEqual({ success: true, data: { status: '2fa_required' } });

  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await auth.submitPassword('wrong synthetic password')).toEqual({
      success: false,
      error: 'PASSWORD_INVALID',
      message: 'Wrong 2FA password',
    });
    expect(SessionBridge.getLiveAuthHandle(USER_ID)).toBe(auth);
  }

  expect(await auth.submitPassword('correct synthetic password')).toEqual({ success: true, data: { status: 'ok' } });
  expect(SessionBridge.getLiveAuthHandle(USER_ID)).toBeUndefined();
});

test('an invalid OTP preserves its Python error code and closes the failed auth flow', async () => {
  const auth = await startAuth();
  expect(await auth.submitCode('11111')).toEqual({
    success: false,
    error: 'CODE_INVALID',
    message: 'Invalid verification code',
  });
  expect(SessionBridge.getLiveAuthHandle(USER_ID)).toBeUndefined();
});

test('a 2FA flood wait preserves the retry delay and closes the auth flow', async () => {
  const auth = await startAuth();
  expect(await auth.submitCode('22222')).toEqual({ success: true, data: { status: '2fa_required' } });
  expect(await auth.submitPassword('rate limited synthetic password')).toEqual({
    success: false,
    error: 'FLOOD_WAIT',
    message: 'Rate limited for 120s',
    retryAfter: 120,
  });
  expect(SessionBridge.getLiveAuthHandle(USER_ID)).toBeUndefined();
});

test('killing a retired auth handle does not unregister a newer login for the same user', async () => {
  const oldAuth = await startAuth();
  const currentAuth = await startAuth();
  oldAuth.kill();
  expect(SessionBridge.getLiveAuthHandle(USER_ID)).toBe(currentAuth);
  expect(await currentAuth.submitCode('22222')).toEqual({ success: true, data: { status: '2fa_required' } });
});

test('a delayed terminal reply from the old Python process cannot unregister a replacement login', async () => {
  client = usePythonClient({ deferFirstReply: true });
  const oldAuth = await startAuth();
  const pending = oldAuth.submitCode('11111');
  await client.replyReady;
  const currentAuth = await startAuth();
  client.releaseReply();
  expect(await pending).toMatchObject({ success: false, error: 'AUTH_CANCELLED' });
  expect(SessionBridge.getLiveAuthHandle(USER_ID)).toBe(currentAuth);
  expect(await currentAuth.submitCode('22222')).toEqual({ success: true, data: { status: '2fa_required' } });
});

test('a retired auth timeout cannot unregister a replacement login', async () => {
  const oldDeadline = captureDeadlines(5 * 60_000);
  deadlines.push(oldDeadline);
  await startAuth();
  const currentDeadline = captureDeadlines(5 * 60_000);
  deadlines.push(currentDeadline);
  const currentAuth = await startAuth();
  oldDeadline.fire(5 * 60_000);
  expect(SessionBridge.getLiveAuthHandle(USER_ID)).toBe(currentAuth);
  expect(await currentAuth.submitCode('22222')).toEqual({ success: true, data: { status: '2fa_required' } });
});

test('a delayed first frame cannot replace a newer auth startup', async () => {
  client = usePythonClient({ deferFirstFrame: true });
  const pending = SessionBridge.spawnSendAndSign('+10000000000', '/synthetic/old-session', USER_ID);
  await client.replyReady;
  const currentAuth = await startAuth();
  client.releaseReply();
  expect(await pending).toMatchObject({ success: false, error: 'AUTH_CANCELLED' });
  expect(SessionBridge.getLiveAuthHandle(USER_ID)).toBe(currentAuth);
  expect(await currentAuth.submitCode('22222')).toEqual({ success: true, data: { status: '2fa_required' } });
});

test('cancelling before the first frame prevents publication and kills the pending Python process', async () => {
  client = usePythonClient({ deferFirstFrame: true });
  const pending = SessionBridge.spawnSendAndSign('+10000000000', '/synthetic/session', USER_ID);
  await client.replyReady;
  SessionBridge.removeLiveAuthHandle(USER_ID);
  client.releaseReply();
  expect(await pending).toMatchObject({ success: false, error: 'AUTH_CANCELLED' });
  expect(SessionBridge.getLiveAuthHandle(USER_ID)).toBeUndefined();
  expect(await client.firstExit()).not.toBe(0);
});

test('an auth startup that times out cannot publish a late first frame', async () => {
  const deadline = captureDeadlines(5 * 60_000);
  deadlines.push(deadline);
  client = usePythonClient({ deferFirstFrame: true });
  const pending = SessionBridge.spawnSendAndSign('+10000000000', '/synthetic/session', USER_ID);
  await client.replyReady;
  deadline.fire(5 * 60_000);
  client.releaseReply();
  expect(await pending).toMatchObject({ success: false, error: 'AUTH_TIMEOUT' });
  expect(SessionBridge.getLiveAuthHandle(USER_ID)).toBeUndefined();
});

test('a process startup failure releases its reservation so the next login can start', async () => {
  const spawn = spyOn(Bun, 'spawn').mockImplementationOnce(() => {
    throw new Error('synthetic spawn failure');
  });
  try {
    expect(await SessionBridge.spawnSendAndSign('+10000000000', '/synthetic/session', USER_ID)).toMatchObject({
      success: false,
      error: 'UNEXPECTED',
    });
  } finally {
    spawn.mockRestore();
  }
  expect(SessionBridge.getLiveAuthHandle(USER_ID)).toBeUndefined();
  const currentAuth = await startAuth();
  expect(await currentAuth.submitCode('22222')).toEqual({ success: true, data: { status: '2fa_required' } });
});

test('a failed exchange retains cancellation ownership while awaiting the old process exit', async () => {
  client = usePythonClient({ failFirstExchange: true, deferFirstExit: true });
  const oldAuth = await startAuth();
  const pending = oldAuth.submitPassword('synthetic password');
  await client.exitReady;
  const currentAuth = await startAuth();
  client.releaseExit();
  expect(await pending).toMatchObject({ success: false, error: 'AUTH_CANCELLED' });
  expect(SessionBridge.getLiveAuthHandle(USER_ID)).toBe(currentAuth);
  expect(await currentAuth.submitCode('22222')).toEqual({ success: true, data: { status: '2fa_required' } });
});

test.each([
  { error: 'FLOOD_WAIT', message: 'Rate limited for 120s', retry_after: 120 },
  { error: 'SESSION_EXPIRED', message: 'Session revoked', reason: 'revoked' },
])('a first-frame $error preserves its error details without publishing a handle', async (frame) => {
  client = usePythonClient({ startFrame: JSON.stringify(frame) });
  const result = await SessionBridge.spawnSendAndSign('+10000000000', '/synthetic/session', USER_ID);
  expect(result).toEqual(
    'retry_after' in frame
      ? { success: false, error: frame.error, message: frame.message, retryAfter: frame.retry_after }
      : { success: false, error: frame.error, message: frame.message, reason: frame.reason },
  );
  expect(SessionBridge.getLiveAuthHandle(USER_ID)).toBeUndefined();
});

test('a deadline during a password exchange returns an explicit timeout and closes the flow', async () => {
  const deadline = captureDeadlines(5 * 60_000);
  deadlines.push(deadline);
  client = usePythonClient({ deferPasswordReply: true });
  const auth = await startAuth();
  expect(await auth.submitCode('22222')).toEqual({ success: true, data: { status: '2fa_required' } });
  const pending = auth.submitPassword('wrong synthetic password');
  await client.replyReady;
  deadline.fire(5 * 60_000);
  client.releaseReply();
  expect(await pending).toMatchObject({ success: false, error: 'AUTH_TIMEOUT' });
  expect(SessionBridge.getLiveAuthHandle(USER_ID)).toBeUndefined();
});

test('a timed-out exchange superseded before its reply stays silent for the replacement login', async () => {
  const deadline = captureDeadlines(5 * 60_000);
  deadlines.push(deadline);
  client = usePythonClient({ deferPasswordReply: true });
  const auth = await startAuth();
  expect(await auth.submitCode('22222')).toEqual({ success: true, data: { status: '2fa_required' } });
  const pending = auth.submitPassword('wrong synthetic password');
  await client.replyReady;
  deadline.fire(5 * 60_000);
  const replacement = await startAuth();
  client.releaseReply();
  expect(await pending).toMatchObject({ success: false, error: 'AUTH_CANCELLED' });
  expect(SessionBridge.getLiveAuthHandle(USER_ID)).toBe(replacement);
  expect(await replacement.submitCode('22222')).toEqual({ success: true, data: { status: '2fa_required' } });
});

test('a timed-out startup superseded before its first frame cannot end a newer login', async () => {
  const deadline = captureDeadlines(5 * 60_000);
  deadlines.push(deadline);
  client = usePythonClient({ deferFirstFrame: true });
  const pending = SessionBridge.spawnSendAndSign('+10000000000', '/synthetic/old-session', USER_ID);
  await client.replyReady;
  deadline.fire(5 * 60_000);
  const replacement = await startAuth();
  client.releaseReply();
  expect(await pending).toMatchObject({ success: false, error: 'AUTH_CANCELLED' });
  expect(SessionBridge.getLiveAuthHandle(USER_ID)).toBe(replacement);
  expect(await replacement.submitCode('22222')).toEqual({ success: true, data: { status: '2fa_required' } });
});
