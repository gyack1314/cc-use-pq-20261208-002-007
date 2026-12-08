import { canonical, distinct, fail, integer, list, shape, word } from '../support/values.js';

const MINUTE = 60000;
const DAY = 24 * 60 * MINUTE;

function readReach(reach) {
  shape(reach, [
    'id', 'minimumGauges', 'minimumSlots', 'stageWarning', 'stageAlarm',
    'stageClear', 'rainWarning', 'riseWindows', 'clearWindows'
  ], [], 'reach policy');
  const id = word(reach.id, 'reach');
  const stageClear = integer(reach.stageClear, 'clear stage', -10000, 100000);
  const stageWarning = integer(reach.stageWarning, 'warning stage', stageClear + 1, 100000);
  const stageAlarm = integer(reach.stageAlarm, 'alarm stage', stageWarning + 1, 100000);
  return {
    id,
    stageClear,
    stageWarning,
    stageAlarm,
    rainWarning: integer(reach.rainWarning, 'rain threshold', 1, 100000),
    minimumGauges: integer(reach.minimumGauges, 'minimum gauge count', 1, 16),
    minimumSlots: integer(reach.minimumSlots, 'minimum occupied slots', 1, 120),
    riseWindows: integer(reach.riseWindows, 'confirmation windows', 1, 12),
    clearWindows: integer(reach.clearWindows, 'clear windows', 1, 12)
  };
}

function readRecipients(values, reachIds) {
  const recipients = list(values, 'recipients', 1, 64).map((recipient) => {
    shape(recipient, ['id', 'reaches'], [], 'recipient');
    const reaches = distinct(list(recipient.reaches, 'assigned reaches', 1, reachIds.length)
      .map((id) => word(id, 'reach')), 'assigned reaches');
    for (const id of reaches) {
      if (!reachIds.includes(id)) {
        fail('invalid-config', 'unknown reach in duty assignment: ' + id);
      }
    }
    return { id: word(recipient.id, 'recipient'), reaches };
  });
  distinct(recipients.map(({ id }) => id), 'recipients');
  for (const id of reachIds) {
    if (!recipients.some(({ reaches }) => reaches.includes(id))) {
      fail('invalid-config', 'reach has no duty assignment: ' + id);
    }
  }
  return recipients;
}

export function validateDeployment(config) {
  shape(config, [
    'startAt', 'windowMs', 'slotMs', 'latenessMs', 'maxFutureMs', 'leaseMs',
    'retryBaseMs', 'retryLimit', 'reaches', 'recipients'
  ], [], 'deployment');
  const windowMs = integer(config.windowMs, 'window duration', MINUTE, DAY);
  const slotMs = integer(config.slotMs, 'sample slot duration', 1000, windowMs);
  const startAt = integer(config.startAt, 'monitoring start');
  if (windowMs % slotMs || windowMs / slotMs > 120 || startAt % windowMs) {
    fail('invalid-config', 'window and slot boundaries are incompatible');
  }
  const reaches = list(config.reaches, 'reaches', 1, 24).map(readReach);
  const reachIds = distinct(reaches.map(({ id }) => id), 'reaches');
  for (const policy of reaches) {
    if (policy.minimumSlots > windowMs / slotMs) {
      fail('invalid-config', 'minimum slots cannot fit in the window: ' + policy.id);
    }
  }
  return {
    startAt, windowMs, slotMs,
    latenessMs: integer(config.latenessMs, 'lateness budget', 0, 2 * DAY),
    maxFutureMs: integer(config.maxFutureMs, 'clock tolerance', 0, 10 * MINUTE),
    leaseMs: integer(config.leaseMs, 'duty lease', 1000, 30 * MINUTE),
    retryBaseMs: integer(config.retryBaseMs, 'retry delay', 1000, 10 * MINUTE),
    retryLimit: integer(config.retryLimit, 'delivery attempts', 1, 12),
    reaches,
    recipients: readRecipients(config.recipients, reachIds)
  };
}

export function configure(store, input, now) {
  const config = validateDeployment(input);
  const json = canonical(config);
  const existing = store.get('SELECT config FROM deployment WHERE id = 1');
  if (existing) {
    if (existing.config !== json) {
      fail('deployment-conflict', 'station already has a different deployment', 409);
    }
    return { created: false, config };
  }
  store.run('INSERT INTO deployment(id, config) VALUES (1, ?)', json);
  for (const { id } of config.reaches) {
    store.run(
      "INSERT INTO watch_state(reach, next_start, alarm, missing, rise_count, clear_count, incident) VALUES (?,?,'clear',0,0,0,0)",
      id, config.startAt
    );
  }
  store.audit(now, 'deployment-started', 'deployment', {
    startAt: config.startAt,
    reaches: config.reaches.map(({ id }) => id)
  });
  return { created: true, config };
}

