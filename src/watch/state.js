export function decide(previous, signal, policy, patrolHold = false) {
  const next = { ...previous };
  const changes = [];
  if (signal === 'gap') {
    if (!previous.missing) {
      changes.push('coverage-lost');
    }
    next.missing = 1;
    next.rise_count = 0;
    next.clear_count = 0;
    return { next, changes };
  }

  if (previous.missing) {
    changes.push('coverage-restored');
  }
  next.missing = 0;
  next.rise_count = signal === 'watch' ? previous.rise_count + 1 : 0;
  next.clear_count = signal === 'clear' ? previous.clear_count + 1 : 0;
  if (signal === 'alarm' && previous.alarm !== 'alarm') {
    next.alarm = 'alarm';
    if (previous.alarm === 'clear') {
      next.incident += 1;
      changes.push('incident-opened');
    } else {
      changes.push('incident-escalated');
    }
  } else if (previous.alarm === 'clear' && next.rise_count >= policy.riseWindows) {
    next.alarm = 'watch';
    next.incident += 1;
    changes.push('incident-opened');
  } else if (previous.alarm !== 'clear' && next.clear_count >= policy.clearWindows) {
    if (patrolHold) {
      // 警情已进入人工巡查：水位回落先挂起解除，待责任人确认巡查后放行。
      if (previous.clear_count < policy.clearWindows) {
        changes.push('incident-clearing-held');
      }
    } else {
      next.alarm = 'clear';
      changes.push('incident-cleared');
    }
  }
  next.rise_count = Math.min(next.rise_count, policy.riseWindows);
  next.clear_count = Math.min(next.clear_count, policy.clearWindows);
  return { next, changes };
}

export function stateView({ reach, next_start, alarm, missing, rise_count, clear_count, incident }) {
  return {
    reach,
    nextWindow: next_start,
    alarm,
    coverage: missing ? 'missing' : 'unflagged',
    watchStreak: rise_count,
    clearStreak: clear_count,
    lastIncident: incident,
    activeIncident: alarm === 'clear' ? null : incident
  };
}

