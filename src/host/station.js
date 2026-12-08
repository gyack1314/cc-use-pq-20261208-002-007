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
import {
  dutyStatus, fileHandover, handoverInfo, handoverList, syncDuty, withdrawHandover
} from '../dispatch/handover.js';
import { confirmPatrol, dispatchPatrol, patrolInfo, patrolList, submitProof } from '../dispatch/patrol.js';
import { fail, integer, shape } from '../support/values.js';

export class RiverStation {
  constructor(path, clock = Date.now) {
    this.store = new StationStore(path);
    this.clock = clock;
  }

  now() {
    return integer(this.clock(), 'local time', 0, Number.MAX_SAFE_INTEGER - 366 * 86400000);
  }

  // 值班相关操作开工前先把到期的交接生效、把逾期且责任已转移的认领归位。
  synced(operation, input) {
    const now = this.now();
    return this.store.transaction(() => {
      const config = this.store.config();
      syncDuty(this.store, config, now);
      return operation(this.store, config, input, now);
    });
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
    return this.synced((store, config, body, now) => closeWindows(store, config, body, now), input);
  }

  claim(input) {
    return this.synced(claim, input);
  }

  settle(input) {
    return this.synced(settle, input);
  }

  fileHandover(input) {
    return this.synced(fileHandover, input);
  }

  withdrawHandover(input) {
    return this.synced(withdrawHandover, input);
  }

  dispatchPatrol(input) {
    return this.synced(dispatchPatrol, input);
  }

  patrolProof(input) {
    return this.synced(submitProof, input);
  }

  patrolConfirm(input) {
    return this.synced(confirmPatrol, input);
  }

  handoverInfo(input) {
    return this.synced((store, config, query) => handoverInfo(store, query), input);
  }

  handoverList(input) {
    return this.synced((store, config, query) => handoverList(store, query), input);
  }

  patrolInfo(input) {
    return this.synced((store, config, query) => patrolInfo(store, query), input);
  }

  patrolList(input) {
    return this.synced((store, config, query) => patrolList(store, query), input);
  }

  duty(input) {
    return this.synced(dutyStatus, input);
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
    return this.synced((store, config, query) => bulletinEvidence(store, query), input);
  }

  observations(input) {
    return observationLedger(this.store, input);
  }

  audit(input) {
    return this.synced((store, config, query) => auditLedger(store, query), input);
  }

  windows(input) {
    return this.store.transaction(() => windowsForReach(this.store, input), 'read');
  }

  watch(input) {
    return this.synced(dashboard, input);
  }

  preview(input) {
    return this.readQuery(preview, input);
  }

  deliveries(input) {
    return this.synced(deliveryHistory, input);
  }

  attempts(input) {
    return this.synced(attemptHistory, input);
  }

  close() {
    this.store.close();
  }
}
