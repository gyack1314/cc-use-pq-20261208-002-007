import { StationStore } from '../store/database.js';
import { configure } from '../survey/deployment.js';
import { releaseSurvey, surveyAt } from '../survey/catalog.js';
import { bootStart, inspectBoot } from '../receiver/clock.js';
import { frameEvidence, receive } from '../receiver/intake.js';
import { receiveSpool, spoolEvidence } from '../receiver/spool.js';
import { auditLedger, observationLedger } from '../receiver/ledger.js';
import { cancelRecovery, outstandingForBoot, recordUnavailable, recoveryInfo, requestRecovery } from '../receiver/recovery.js';
import { deviceReadiness } from '../receiver/health.js';
import { bulletinEvidence, traceWindow } from '../watch/trace.js';
import { exportBundle } from '../watch/bundle.js';
import { closeWindows, windowsForReach } from '../watch/seal.js';
import { dashboard, preview } from '../watch/desk.js';
import { attemptHistory, claim, deliveryHistory, settle } from '../dispatch/outbox.js';
import { fail, integer, shape } from '../support/values.js';

export class RiverStation {
  constructor(path, clock = Date.now) {
    this.store = new StationStore(path);
    this.clock = clock;
  }

  now() {
    return integer(this.clock(), 'local time', 0, Number.MAX_SAFE_INTEGER - 366 * 86400000);
  }

  initialize(input) {
    shape(input, ['deployment', 'survey'], [], 'initialization');
    const now = this.now();
    return this.store.transaction(() => {
      const deployment = configure(this.store, input.deployment, now);
      const survey = releaseSurvey(this.store, input.survey, deployment.config, now);
      return { deployment, survey };
    });
  }

  survey(input) {
    return this.write(releaseSurvey, input);
  }

  boot(input) {
    return this.write(bootStart, input);
  }

  frame(bytes) {
    const now = this.now();
    return this.store.transaction(() => receive(this.store, bytes, this.store.config(), now));
  }

  spool(input) {
    return this.write(receiveSpool, input);
  }

  seal(input) {
    const now = this.now();
    return this.store.transaction(() => closeWindows(this.store, this.store.config(), input, now));
  }

  claim(input) {
    const now = this.now();
    return this.store.transaction(() => claim(this.store, this.store.config(), input, now));
  }

  settle(input) {
    const now = this.now();
    return this.store.transaction(() => settle(this.store, this.store.config(), input, now));
  }

  write(operation, input) {
    const now = this.now();
    return this.store.transaction(() => operation(this.store, input, this.store.config(), now));
  }

  readQuery(operation, input) {
    const now = this.now();
    return this.store.transaction(() => operation(this.store, this.store.config(), input, now), 'read');
  }

  frameInfo(input) {
    shape(input, ['device', 'boot', 'sequence'], [], 'frame lookup');
    return frameEvidence(this.store, integer(input.device, 'device', 1, 0xffffffff),
      integer(input.boot, 'boot', 1, 0xffffffff), integer(input.sequence, 'sequence', 0, 0xffffffff));
  }

  bootInfo(input) {
    shape(input, ['device', 'boot', 'from', 'to'], [], 'boot lookup');
    return this.store.transaction(
      () => inspectBoot(this.store, input.device, input.boot, input.from, input.to),
      'read'
    );
  }

  spoolInfo(input) {
    shape(input, ['device', 'spool'], [], 'spool lookup');
    return spoolEvidence(this.store, input.device, input.spool);
  }

  surveyInfo(input) {
    shape(input, [], ['at'], 'survey lookup');
    const at = integer(input.at ?? this.now(), 'survey lookup time');
    const survey = surveyAt(this.store, at);
    if (!survey) {
      fail('missing-survey', 'no survey effective at that time', 404);
    }
    return survey;
  }

  requestRecovery(input) {
    return this.write(requestRecovery, input);
  }

  recordUnavailable(input) {
    return this.write(recordUnavailable, input);
  }

  cancelRecovery(input) {
    return this.write(cancelRecovery, input);
  }

  recoveryInfo(input) {
    return this.store.transaction(() => recoveryInfo(this.store, input), 'read');
  }

  recoveryWork(input) {
    return this.store.transaction(() => outstandingForBoot(this.store, input), 'read');
  }

  deviceReadiness(input) {
    const now = this.now();
    return this.store.transaction(() => deviceReadiness(this.store, input, now), 'read');
  }

  trace(input) {
    return this.store.transaction(() => traceWindow(this.store, input), 'read');
  }

  evidenceBundle(input) {
    return this.readQuery((store, config, query) => exportBundle(store, config, query), input);
  }

  bulletin(input) {
    return this.store.transaction(() => bulletinEvidence(this.store, input), 'read');
  }

  observations(input) {
    return observationLedger(this.store, input);
  }

  audit(input) {
    return auditLedger(this.store, input);
  }

  windows(input) {
    return this.store.transaction(() => windowsForReach(this.store, input), 'read');
  }

  watch(input) {
    return this.readQuery(dashboard, input);
  }

  preview(input) {
    return this.readQuery(preview, input);
  }

  deliveries(input) {
    return this.readQuery(deliveryHistory, input);
  }

  attempts(input) {
    return this.readQuery(attemptHistory, input);
  }

  close() {
    this.store.close();
  }
}

