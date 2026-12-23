import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyWindowsStartupRegistration,
  getWindowsLoginItemSettings,
  MonitoringLifecycle,
  registerGlobalShortcut,
  shouldStartMonitoringAtLaunch,
  SingleInstanceLifecycle,
} from '../src/main/lifecycle';

test('only the primary instance initializes services and defers early activation', () => {
  let listener: (() => void) | undefined;
  let lockRequests = 0;
  let quitCount = 0;
  let activations = 0;
  const app = {
    requestSingleInstanceLock: () => {
      lockRequests += 1;
      return true;
    },
    quit: () => {
      quitCount += 1;
    },
    on: (_event: 'second-instance', callback: () => void) => {
      listener = callback;
    },
  };
  const instance = SingleInstanceLifecycle.acquire(app, () => {
    activations += 1;
  });
  assert.ok(instance);
  let monitorInitializations = 0;
  let trayInitializations = 0;
  if (instance) {
    monitorInitializations += 1;
    trayInitializations += 1;
  }

  listener?.();
  assert.equal(activations, 0);
  instance.markReady();
  assert.equal(activations, 1);
  listener?.();
  assert.equal(activations, 2);
  assert.equal(lockRequests, 1);
  assert.equal(quitCount, 0);
  assert.equal(monitorInitializations, 1);
  assert.equal(trayInitializations, 1);
});

test('a second process that cannot acquire the lock quits without initialization', () => {
  let quitCount = 0;
  const app = {
    requestSingleInstanceLock: () => false,
    quit: () => {
      quitCount += 1;
    },
    on: () => {
      throw new Error('A secondary instance must not register listeners');
    },
  };

  let serviceInitializations = 0;
  const instance = SingleInstanceLifecycle.acquire(app, () => {});
  if (instance) {
    serviceInitializations += 1;
  }
  assert.equal(instance, null);
  assert.equal(quitCount, 1);
  assert.equal(serviceInitializations, 0);
});

test('startup modes control monitoring and hidden sign-in launch policy', () => {
  assert.equal(shouldStartMonitoringAtLaunch('automatic', true), true);
  assert.equal(shouldStartMonitoringAtLaunch('semi-auto', true), false);
  assert.equal(shouldStartMonitoringAtLaunch('manual', true), true);
  assert.equal(shouldStartMonitoringAtLaunch('semi-auto', false), true);

  const automatic = getWindowsLoginItemSettings(
    'automatic',
    'C:\\Apps\\ClipStack\\app-1.0.0\\ClipStack.exe',
    'ClipStack',
    true,
  );
  assert.deepEqual(automatic, {
    openAtLogin: true,
    path: 'C:\\Apps\\ClipStack\\ClipStack.exe',
    args: ['--hidden'],
  });
  assert.deepEqual(
    getWindowsLoginItemSettings(
      'semi-auto',
      'C:\\Apps\\ClipStack\\app-1.0.0\\ClipStack.exe',
      'ClipStack',
      true,
    ),
    { ...automatic, openAtLogin: true },
  );
  assert.deepEqual(
    getWindowsLoginItemSettings(
      'manual',
      'C:\\Apps\\ClipStack\\app-1.0.0\\ClipStack.exe',
      'ClipStack',
      true,
    ),
    {
      openAtLogin: false,
      path: 'C:\\Apps\\ClipStack\\ClipStack.exe',
      args: [],
    },
  );
});

test('monitoring lock/unlock preserves user pause and semi-auto intent', () => {
  const actions: string[] = [];
  const lifecycle = new MonitoringLifecycle({
    start: () => actions.push('start'),
    pause: () => actions.push('pause'),
    resume: () => actions.push('resume'),
  });

  lifecycle.initialize('automatic', true);
  assert.deepEqual(actions, ['start']);
  lifecycle.lock();
  lifecycle.unlock();
  assert.deepEqual(actions, ['start', 'pause', 'resume']);

  lifecycle.setPaused(true);
  lifecycle.lock();
  lifecycle.unlock();
  assert.deepEqual(actions, ['start', 'pause', 'resume', 'pause']);
  assert.deepEqual(lifecycle.getStatus(), { isPaused: true, reason: 'user' });

  const semiAutoActions: string[] = [];
  const semiAuto = new MonitoringLifecycle({
    start: () => semiAutoActions.push('start'),
    pause: () => semiAutoActions.push('pause'),
    resume: () => semiAutoActions.push('resume'),
  });
  semiAuto.initialize('semi-auto', true);
  semiAuto.lock();
  semiAuto.unlock();
  assert.deepEqual(semiAutoActions, []);
  assert.deepEqual(semiAuto.getStatus(), {
    isPaused: true,
    reason: 'semi-auto',
  });
});

test('shortcut registration failures are reported clearly', () => {
  const failures: Error[] = [];
  let registerCalls = 0;
  const register = (accelerator: string, callback: () => void): boolean => {
    registerCalls += 1;
    assert.equal(accelerator, 'CommandOrControl+Shift+V');
    assert.equal(typeof callback, 'function');
    return false;
  };

  assert.equal(
    registerGlobalShortcut(
      register,
      () => {},
      (error) => failures.push(error),
    ),
    false,
  );
  assert.equal(registerCalls, 1);
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /unavailable/);

  assert.equal(
    registerGlobalShortcut(
      () => {
        throw new Error('OS denied shortcut registration');
      },
      () => {},
      (error) => failures.push(error),
    ),
    false,
  );
  assert.match(failures[1].message, /OS denied/);
});

test('successful global shortcut registration occurs once', () => {
  let calls = 0;
  const failures: Error[] = [];
  const registered = registerGlobalShortcut(
    () => {
      calls += 1;
      return true;
    },
    () => {},
    (error) => failures.push(error),
  );
  assert.equal(registered, true);
  assert.equal(calls, 1);
  assert.deepEqual(failures, []);
});

test('Windows startup registration must be confirmed by the operating system', () => {
  let requested: ReturnType<typeof getWindowsLoginItemSettings> | undefined;
  applyWindowsStartupRegistration(
    'semi-auto',
    'C:\\Apps\\ClipStack\\app-1.0.0\\ClipStack.exe',
    'ClipStack',
    true,
    (settings) => {
      requested = settings;
    },
    (options) => ({
      openAtLogin: options.args.includes('--hidden'),
    }),
  );
  assert.deepEqual(requested?.args, ['--hidden']);

  assert.throws(
    () =>
      applyWindowsStartupRegistration(
        'automatic',
        'C:\\Apps\\ClipStack\\app-1.0.0\\ClipStack.exe',
        'ClipStack',
        true,
        () => {},
        () => ({ openAtLogin: false }),
      ),
    /did not apply/,
  );
});

test('monitoring start is idempotent and lock events do not duplicate services', () => {
  const actions: string[] = [];
  const lifecycle = new MonitoringLifecycle({
    start: () => actions.push('start'),
    pause: () => actions.push('pause'),
    resume: () => actions.push('resume'),
  });
  lifecycle.initialize('automatic', false);
  lifecycle.initialize('automatic', false);
  lifecycle.lock();
  lifecycle.lock();
  assert.throws(() => lifecycle.setPaused(false), /while Windows is locked/);
  lifecycle.unlock();
  lifecycle.unlock();

  assert.deepEqual(actions, ['start', 'pause', 'resume']);
});

test('storage pressure pauses monitoring without overriding user or lock pauses', () => {
  const actions: string[] = [];
  const lifecycle = new MonitoringLifecycle({
    start: () => actions.push('start'),
    pause: () => actions.push('pause'),
    resume: () => actions.push('resume'),
  });
  lifecycle.initialize('automatic', false);
  lifecycle.setStoragePressure(true);
  assert.deepEqual(lifecycle.getStatus(), {
    isPaused: true,
    reason: 'storage-pressure',
  });
  lifecycle.setPaused(true);
  lifecycle.setStoragePressure(false);
  assert.deepEqual(lifecycle.getStatus(), { isPaused: true, reason: 'user' });
  lifecycle.lock();
  lifecycle.setStoragePressure(true);
  assert.throws(() => lifecycle.setPaused(false), /while Windows is locked/);
  assert.deepEqual(lifecycle.getStatus(), {
    isPaused: true,
    reason: 'system-locked',
  });
  lifecycle.unlock();
  assert.deepEqual(lifecycle.getStatus(), {
    isPaused: true,
    reason: 'user',
  });
  lifecycle.setPaused(false);
  assert.deepEqual(lifecycle.getStatus(), {
    isPaused: true,
    reason: 'storage-pressure',
  });
  lifecycle.setStoragePressure(false);
  assert.deepEqual(actions, ['start', 'pause', 'resume']);
});
