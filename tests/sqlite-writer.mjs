import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { sessionRepository } from '../services/identity/session-store.mjs';
import { userStateRepository } from '../services/identity/repositories/user-state.mjs';

const db = new DatabaseSync(workerData);
sessionRepository(db);
const { userStateWrite } = userStateRepository(db);
parentPort.on('message', ({ person, key, completed }) => {
  const value = JSON.stringify({ completed });
  let base = 0;
  const attempts = [];
  // At most three distinct steps can be committed. On conflict only a
  // client ahead of the winner needs another attempt.
  for (let n = 0; n < 3; n++) {
    const result = userStateWrite(person, key, base, value, false);
    attempts.push({ base, ...result });
    if (!result.conflict || JSON.parse(result.record.value).completed >= completed) break;
    base = result.record.revision;
  }
  parentPort.postMessage(attempts);
});
parentPort.postMessage('ready');
