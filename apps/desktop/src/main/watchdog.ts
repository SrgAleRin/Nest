import { Worker } from 'node:worker_threads';

/**
 * Source of the hard-deadline watchdog. It runs on its own thread so the timer
 * still fires while the main thread is blocked in a native call, which is
 * exactly where a stuck quit spends its time.
 */
const WATCHDOG_SOURCE = `
const { workerData } = require('node:worker_threads');
const { appendFileSync } = require('node:fs');
setTimeout(() => {
  const { logFile } = workerData;
  if (logFile) {
    try {
      appendFileSync(logFile, new Date().toISOString() + ' hard-deadline\\n');
    } catch {
      // A log that cannot be written must not stop the kill.
    }
  }
  try {
    // On Windows process.kill is TerminateProcess, so it also kills a process
    // whose main thread never returns from the native call it is stuck in.
    process.kill(process.pid);
  } catch {
    // Nothing else can force the exit from here.
  }
}, workerData.ms);
`;

/**
 * Arms a watchdog that kills this process after `ms` even when the main thread
 * is blocked. The worker is unref'd, so it never keeps the process alive by
 * itself: it only fires when something else already keeps the app running or
 * the main thread is stuck. Never throws; a watchdog that cannot be started is
 * skipped.
 */
export function armSelfTerminate(ms: number, logFile?: string): void {
  try {
    const worker = new Worker(WATCHDOG_SOURCE, {
      eval: true,
      workerData: { ms, logFile },
    });
    worker.unref();
    // A worker failure must not surface as an unhandled error in the main
    // process: the deadline is best effort.
    worker.on('error', () => {});
  } catch {
    // No watchdog available; the soft deadline still applies.
  }
}
