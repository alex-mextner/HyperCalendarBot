// A login process that is cancelled or replaced must never decide the state of the login that
// replaced it. All phone numbers, codes and session paths here are synthetic.
import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { SessionBridge } from '../../src/services/telegram-session/session-bridge.ts';

interface FakeAuthProcess {
  emit: (line: string) => void;
  killed: () => boolean;
}

/** Replaces Bun.spawn with scripted send_and_sign processes; each spawn gets the next fake. */
function fakeSpawns(): FakeAuthProcess[] {
  const processes: FakeAuthProcess[] = [];
  spyOn(Bun, 'spawn').mockImplementation(() => {
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({
      start: (c) => {
        controller = c;
      },
    });
    const exited = Promise.withResolvers<number>();
    let killed = false;
    const stop = () => {
      if (killed) return;
      killed = true;
      controller.close();
      exited.resolve(137);
    };
    processes.push({ emit: (line) => controller.enqueue(encoder.encode(`${line}\n`)), killed: () => killed });
    const proc = {
      stdout,
      stderr: new ReadableStream<Uint8Array>(),
      stdin: { write: () => 0, flush: () => 0, end: () => stop() },
      exited: exited.promise,
      kill: stop,
    };
    return proc as unknown as Bun.Subprocess<'pipe', 'pipe', 'pipe'>;
  });
  return processes;
}

async function startLogin(processes: FakeAuthProcess[], userId: number, sessionPath: string) {
  const index = processes.length;
  const started = SessionBridge.spawnSendAndSign('+15550100000', sessionPath, userId);
  await Promise.resolve();
  processes[index]!.emit(JSON.stringify({ phone_code_hash: `synthetic-hash-${index}` }));
  const result = await started;
  if (!result.handle) throw new Error('fake login did not produce a handle');
  return result.handle;
}

afterEach(() => {
  SessionBridge.removeLiveAuthHandle(731001);
  SessionBridge.removeLiveAuthHandle(731002);
  mock.restore();
});

test('the replaced login exiting late cannot remove the replacement login', async () => {
  const processes = fakeSpawns();
  const first = await startLogin(processes, 731001, '/tmp/synthetic-first.session');
  const pendingCode = first.submitCode('11111');
  const second = await startLogin(processes, 731001, '/tmp/synthetic-second.session');
  expect(processes[0]!.killed()).toBe(true);
  expect((await pendingCode).success).toBe(false);
  expect(first.aborted).toBe(true);
  expect(second.aborted).toBe(false);
  expect(SessionBridge.getLiveAuthHandle(731001)).toBe(second);
});

test('a sign-in answer that arrives after the login was replaced is marked aborted', async () => {
  const processes = fakeSpawns();
  const first = await startLogin(processes, 731002, '/tmp/synthetic-first.session');
  const pendingCode = first.submitCode('11111');
  // The old process already wrote a successful answer when the user restarted the login.
  processes[0]!.emit(JSON.stringify({ status: 'ok' }));
  const second = startLogin(processes, 731002, '/tmp/synthetic-second.session');
  expect((await pendingCode).success).toBe(true);
  expect(first.aborted).toBe(true);
  const replacement = await second;
  expect(replacement.aborted).toBe(false);
  expect(SessionBridge.getLiveAuthHandle(731002)).toBe(replacement);
});

test('cancelling marks the login aborted and a completed login is not aborted', async () => {
  const processes = fakeSpawns();
  const cancelled = await startLogin(processes, 731001, '/tmp/synthetic-cancelled.session');
  SessionBridge.removeLiveAuthHandle(731001);
  expect(cancelled.aborted).toBe(true);
  expect(SessionBridge.getLiveAuthHandle(731001)).toBeUndefined();

  const completed = await startLogin(processes, 731001, '/tmp/synthetic-completed.session');
  const signIn = completed.submitCode('22222');
  processes[1]!.emit(JSON.stringify({ status: 'ok' }));
  expect((await signIn).success).toBe(true);
  expect(completed.aborted).toBe(false);
  expect(SessionBridge.getLiveAuthHandle(731001)).toBeUndefined();
});
