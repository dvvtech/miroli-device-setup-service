import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { canonicalConnectBytes, fingerprintsEqual, normalizeUuidV4 } from "./canonicalize-operation.js";
import { createInitialKeyring, loadKeyring, writeJsonAtomic } from "./hmac-keyring.js";
import { LedgerRepository } from "./ledger-repository.js";
import { openLedgerDatabase } from "./ledger-database.js";
import { identityUnavailable, ledgerUnavailable, LedgerError } from "./ledger-errors.js";
import { assertProtectedFile } from "./protected-file.js";

export const RESET_JOURNAL_FILENAME = "reset-journal.json";
export const IDENTITY_MANIFEST_FILENAME = "identity-manifest.json";
export const KEYRING_MANIFEST_FILENAME = "keyring-manifest.json";
export const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_TOMBSTONES = 1_000_000;

const SAFE_RESULT_CODES = new Set([
  "wrong_password", "network_not_found", "ipv4_not_obtained", "connection_failed",
  "network_manager_unavailable", "scan_failed",
]);

const GATE_RESOURCE_TYPE = "connect-attempt";

export class OperationLedger {
  #lifecycles = new Map();

  constructor({ repository, keyring, deviceEpoch, adapter = null, now = () => Date.now(),
    retentionMs = DEFAULT_RETENTION_MS, maxTombstones = DEFAULT_MAX_TOMBSTONES, hooks = {} }) {
    this.repository = repository;
    this.keyring = keyring;
    this.deviceEpoch = deviceEpoch;
    this.adapter = adapter;
    this.now = now;
    this.retentionMs = retentionMs;
    this.maxTombstones = maxTombstones;
    this.hooks = hooks;
  }

  close() { this.repository.close(); }

  // ---- admission -------------------------------------------------------

  async beginConnect({ operationId: rawId, ssid, password }) {
    const operationId = normalizeUuidV4(rawId);
    if (!operationId) throw new LedgerError("invalid_request", "operationId must be a UUID v4");
    const bytes = canonicalConnectBytes({ deviceEpoch: this.deviceEpoch, operationId, ssid, password });
    const fingerprint = this.keyring.fingerprint(bytes);

    let created = false;
    let existing = null;
    try {
      this.repository.transaction(() => {
        const found = this.repository.getOperation(this.deviceEpoch, operationId);
        if (found) {
          const expected = this.keyring.fingerprint(bytes, found.keyVersion);
          if (!fingerprintsEqual(expected, found.fingerprint)) {
            throw new LedgerError("idempotency_conflict", "operationId was already used with different parameters");
          }
          existing = found;
          return;
        }
        if (this.repository.tombstone(this.deviceEpoch, operationId)) {
          throw new LedgerError("operation_unknown", "operationId has expired into a tombstone");
        }
        if (this.repository.tombstoneCount() >= this.maxTombstones) {
          throw ledgerUnavailable("Tombstone capacity reached", { reason: "capacity_reached" });
        }
        const slot = this.repository.connectSlot();
        if (slot) {
          throw new LedgerError("operation_in_progress", "Another connect operation is active", { activeOperationId: slot.operationId });
        }
        const now = this.now();
        this.repository.insertOperation({
          deviceEpoch: this.deviceEpoch, operationId, operationType: "begin-connect",
          fingerprint, keyVersion: this.keyring.currentVersion, now,
        });
        if (!this.repository.acquireConnectSlot(this.deviceEpoch, operationId)) {
          throw new LedgerError("operation_in_progress", "Another connect operation is active");
        }
        created = true;
      });
    } catch (error) {
      if (error instanceof LedgerError) throw error;
      throw ledgerUnavailable("Ledger admission transaction failed", { cause: error });
    }

    if (!created) {
      if (existing.state === "accepted" || existing.state === "starting") {
        const resumed = await this.#runLifecycle(existing, { ssid, password });
        return resumed ?? this.#public(this.#requireRow(operationId));
      }
      return this.#public(existing);
    }
    const row = this.#requireRow(operationId);
    const result = await this.#runLifecycle(row, { ssid, password });
    return result ?? this.#public(this.#requireRow(operationId));
  }

  async #runLifecycle(row, credentials) {
    const { operationId } = row;
    const active = this.#lifecycles.get(operationId);
    if (active) return active;
    const promise = this.#runLifecycleInner(row, credentials)
      .finally(() => { if (this.#lifecycles.get(operationId) === promise) this.#lifecycles.delete(operationId); });
    this.#lifecycles.set(operationId, promise);
    return promise;
  }

  async #runLifecycleInner(row, credentials) {
    const { deviceEpoch, operationId } = row;
    // Entries already decided / in-flight applying without outcome: never re-call.
    let entries = this.repository.listResourceChanges(deviceEpoch, operationId).filter((e) => e.kind === "connect");
    if (entries.some((e) => e.changeState === "applying")) {
      this.repository.transaction(() => {
        this.repository.updateOperation(deviceEpoch, operationId, { state: "unknown" }, this.now());
      });
      return this.#public(this.#requireRow(operationId));
    }

    if (row.state === "accepted") {
      const claimed = this.repository.transaction(() => this.repository.claimStarting(deviceEpoch, operationId, this.now()));
      if (!claimed) return this.#public(this.#requireRow(operationId));
    } else if (row.state !== "starting") {
      return this.#public(this.#requireRow(operationId));
    }

    // The resource plan is fixed exactly once: the first lifecycle run stores
    // every intent entry in one transaction A. A resumed run (state starting)
    // reuses the stored entries and never calls planResourceChanges again, so
    // a changed adapter plan after restart cannot silently alter the operation.
    let planned;
    if (entries.length > 0) {
      planned = entries.filter((e) => e.resourceType !== GATE_RESOURCE_TYPE);
    } else {
      planned = await this.#plannedEntries({ operationId, ...credentials });
      const all = [gateEntry(operationId), ...planned];
      this.repository.transaction(() => {
        for (const entry of all) {
          this.repository.insertResourceChange({ deviceEpoch, operationId, kind: "connect", ...entry });
        }
      });
      for (const entry of all) await this.hooks.afterIntent?.(entry);
      entries = this.repository.listResourceChanges(deviceEpoch, operationId).filter((e) => e.kind === "connect");
    }
    const undecided = entries.filter((e) => e.changeState === "intent");
    // Transaction B per entry: separate durable applying commit.
    for (const entry of undecided) {
      this.repository.transaction(() => {
        this.repository.setResourceChangeState(deviceEpoch, operationId, "connect", entry.resourceId, "applying");
      });
      await this.hooks.afterApplying?.(entry);
    }
    await this.hooks.beforeAdapterCall?.();
    let native;
    try {
      native = await this.adapter.beginConnect({ ssid: credentials.ssid, password: credentials.password });
    } catch (error) {
      if (error?.code === "__simulated_crash__") throw error;
      if (error?.confirmedFailure === true) {
        // Adapter explicitly confirmed a terminal failure with no ambiguous
        // side effect: this is the only adapter-error path allowed to fail.
        const code = SAFE_RESULT_CODES.has(error?.code) ? error.code : "connection_failed";
        this.repository.transaction(() => {
          for (const entry of entries) {
            this.repository.setResourceChangeState(deviceEpoch, operationId, "connect", entry.resourceId, "failed_confirmed", code);
          }
          this.#finishOperationTxn(operationId, "failed", code, planned.length > 0);
        });
      } else {
        // An exception may mean the action happened and only the reply was
        // lost: outcome is unproven, so the operation becomes unknown, the
        // entries stay `applying`, the slot stays held, and no retry is made.
        this.repository.transaction(() => {
          this.repository.updateOperation(deviceEpoch, operationId, { state: "unknown" }, this.now());
        });
      }
      return this.#public(this.#requireRow(operationId));
    }
    await this.hooks.afterAdapterCall?.(native);
    const nativeId = native?.operationId ?? native?.id ?? null;
    this.repository.transaction(() => {
      for (const entry of entries) {
        this.repository.setResourceChangeState(deviceEpoch, operationId, "connect", entry.resourceId, "applied_confirmed");
      }
      this.repository.updateOperation(deviceEpoch, operationId, { state: "in_progress", nativeOperationId: nativeId }, this.now());
    });
    return this.#public(this.#requireRow(operationId));
  }

  async #plannedEntries(input) {
    if (typeof this.adapter?.planResourceChanges !== "function") return [];
    const planned = await this.adapter.planResourceChanges(input);
    if (!Array.isArray(planned)) return [];
    return planned.map((entry) => ({
      resourceId: String(entry.resourceId),
      resourceType: String(entry.resourceType ?? "profile"),
      existedBefore: Boolean(entry.existedBefore),
      createdForOperation: entry.createdForOperation !== false,
      changedByOperation: Boolean(entry.changedByOperation),
      proofMethod: entry.proofMethod ?? null,
      before: entry.before ?? null,
      after: entry.after ?? null,
      canRestore: entry.canRestore !== false,
    }));
  }

  // ---- status / refresh -------------------------------------------------

  getOperation(operationId) {
    const normalized = normalizeUuidV4(operationId);
    if (!normalized) throw new LedgerError("invalid_request", "operationId must be a UUID v4");
    const row = this.repository.getOperation(this.deviceEpoch, normalized);
    if (!row) {
      if (this.repository.tombstone(this.deviceEpoch, normalized)) {
        throw new LedgerError("operation_unknown", "operationId has expired into a tombstone");
      }
      throw new LedgerError("operation_unknown", "operation not found");
    }
    return this.#public(row);
  }

  async refreshOperation(operationId) {
    const normalized = normalizeUuidV4(operationId);
    if (!normalized) throw new LedgerError("invalid_request", "operationId must be a UUID v4");
    let row = this.repository.getOperation(this.deviceEpoch, normalized);
    if (!row) return this.getOperation(normalized);
    if (row.state !== "in_progress" || !this.adapter) return this.#public(row);

    let status;
    try {
      status = await this.adapter.getOperationStatus(row.nativeOperationId ?? normalized);
    } catch (error) {
      if (error?.code === "operation_not_found") {
        this.repository.transaction(() => {
          this.repository.updateOperation(this.deviceEpoch, normalized, { state: "unknown" }, this.now());
        });
        return this.#public(this.#requireRow(normalized));
      }
      return this.#public(row); // transient read failure: state unchanged, never failed
    }
    const planned = this.#plannedOf(normalized);
    if (status?.state === "connected" && status?.ipv4Address) {
      this.repository.transaction(() => {
        this.#finishOperationTxn(normalized, "completed", null, false, status.ipv4Address);
      });
    } else if (status?.state === "connected" || status?.state === "connecting-without-ipv4") {
      this.repository.transaction(() => {
        this.#finishOperationTxn(normalized, "failed", "ipv4_not_obtained", planned.length > 0);
      });
    } else if (status?.state === "failed") {
      const code = SAFE_RESULT_CODES.has(status.error) ? status.error : "connection_failed";
      this.repository.transaction(() => {
        this.#finishOperationTxn(normalized, "failed", code, planned.length > 0);
      });
    } else if (status?.state === "unknown") {
      this.repository.transaction(() => {
        this.repository.updateOperation(this.deviceEpoch, normalized, { state: "unknown" }, this.now());
      });
    }
    return this.#public(this.#requireRow(normalized));
  }

  // ---- rollback ----------------------------------------------------------

  async rollback(operationId) {
    const normalized = normalizeUuidV4(operationId);
    if (!normalized) throw new LedgerError("invalid_request", "operationId must be a UUID v4");
    let row = this.repository.getOperation(this.deviceEpoch, normalized);
    if (!row) throw new LedgerError("operation_unknown", "operation not found");
    if (row.rollbackState === "completed" || row.rollbackState === "failed") return this.#public(row);
    if (row.state !== "failed") throw new LedgerError("invalid_operation_state", "Rollback requires a failed connect operation");

    const planned = this.#plannedOf(normalized);
    if (row.rollbackRequired === null) {
      const required = planned.length > 0;
      this.repository.transaction(() => {
        this.repository.updateOperation(this.deviceEpoch, normalized, { rollbackRequired: required }, this.now());
      });
      row = this.#requireRow(normalized);
      if (!required) return this.#public(row);
    }
    if (!row.rollbackRequired) return this.#public(row);

    const rollbackEntries = this.repository.listResourceChanges(this.deviceEpoch, normalized).filter((e) => e.kind === "rollback");
    if (rollbackEntries.some((e) => e.changeState === "applying" || e.changeState === "applied_confirmed")) {
      this.repository.transaction(() => {
        this.repository.updateOperation(this.deviceEpoch, normalized, { rollbackState: "unknown" }, this.now());
      });
      return this.#public(this.#requireRow(normalized));
    }

    const safe = await this.#rollbackIsSafe(planned);
    if (!safe) {
      this.repository.transaction(() => {
        this.repository.updateOperation(this.deviceEpoch, normalized, { rollbackState: "unknown", resultCode: row.resultCode }, this.now());
      });
      return this.#public(this.#requireRow(normalized));
    }

    this.repository.transaction(() => {
      this.repository.updateOperation(this.deviceEpoch, normalized, { rollbackState: "requested" }, this.now());
    });
    this.repository.transaction(() => {
      for (const entry of planned) {
        this.repository.insertResourceChange({
          deviceEpoch: this.deviceEpoch, operationId: normalized, kind: "rollback",
          resourceId: entry.resourceId, resourceType: entry.resourceType,
          existedBefore: entry.existedBefore, createdForOperation: entry.createdForOperation,
          changedByOperation: entry.changedByOperation, proofMethod: entry.proofMethod,
          before: entry.after, after: entry.before, canRestore: entry.canRestore,
        });
      }
    });
    for (const entry of planned) await this.hooks.afterIntent?.({ ...entry, kind: "rollback" });
    for (const entry of planned) {
      this.repository.transaction(() => {
        this.repository.setResourceChangeState(this.deviceEpoch, normalized, "rollback", entry.resourceId, "applying");
      });
      await this.hooks.afterApplying?.({ ...entry, kind: "rollback" });
    }
    await this.hooks.beforeAdapterCall?.();
    try {
      await this.adapter.rollback(row.nativeOperationId ?? normalized);
    } catch (error) {
      if (error?.code === "__simulated_crash__") throw error;
      if (error?.confirmedFailure === true) {
        this.repository.transaction(() => {
          for (const entry of planned) {
            this.repository.setResourceChangeState(this.deviceEpoch, normalized, "rollback", entry.resourceId, "failed_confirmed", "connection_failed");
          }
          this.repository.updateOperation(this.deviceEpoch, normalized, { rollbackState: "failed" }, this.now());
        });
      } else {
        // Unconfirmed rollback outcome: entries stay applying, rollback is
        // unknown, slot stays held; no blind retry.
        this.repository.transaction(() => {
          this.repository.updateOperation(this.deviceEpoch, normalized, { rollbackState: "unknown" }, this.now());
        });
      }
      return this.#public(this.#requireRow(normalized));
    }
    await this.hooks.afterAdapterCall?.();
    this.repository.transaction(() => {
      for (const entry of planned) {
        this.repository.setResourceChangeState(this.deviceEpoch, normalized, "rollback", entry.resourceId, "applied_confirmed");
      }
      this.repository.updateOperation(this.deviceEpoch, normalized, { rollbackState: "completed" }, this.now());
      this.repository.releaseConnectSlot(this.deviceEpoch, normalized);
    });
    return this.#public(this.#requireRow(normalized));
  }

  // Rollback safety (contract §4.2): every planned entry must be proven owned
  // by this operation and the adapter must freshly confirm the resource still
  // matches the expected post-operation state (optimistic concurrency), is
  // not active/in use, and has the recorded identity. Any doubt -> not safe.
  async #rollbackIsSafe(planned) {
    if (typeof this.adapter?.inspectResourceState !== "function") return false;
    for (const entry of planned) {
      if (entry.changeState !== "applied_confirmed" || !entry.canRestore) return false;
      if (!entry.proofMethod || (!entry.createdForOperation && !entry.changedByOperation)) return false;
      let current;
      try {
        current = await this.adapter.inspectResourceState({ ...entry });
      } catch {
        return false;
      }
      if (!current || current.resourceId !== entry.resourceId) return false;
      if (current.exists !== true || current.matchesExpected !== true) return false;
      if (current.active === true || current.inUse === true) return false;
    }
    return true;
  }

  // ---- retention / recovery ----------------------------------------------

  sweepExpired() {
    const cutoff = this.now() - this.retentionMs;
    let moved = 0;
    this.repository.transaction(() => {
      for (const row of this.repository.listTerminalOperationsBefore(cutoff)) {
        const slot = this.repository.connectSlot();
        if (slot?.operationId === row.operationId) continue;
        const rollbackDone = row.rollbackState === "completed" || row.rollbackRequired === false;
        if (!rollbackDone) continue;
        this.repository.insertTombstone(row.deviceEpoch, row.operationId, this.now());
        this.repository.deleteOperation(row.deviceEpoch, row.operationId);
        moved += 1;
      }
    });
    return moved;
  }

  recover() {
    const summary = { accepted: 0, startingContinuable: 0, markedUnknown: 0, inProgress: 0 };
    this.repository.transaction(() => {
      for (const row of this.repository.listOperationsByState(["accepted", "starting", "in_progress"])) {
        if (row.state === "accepted") { summary.accepted += 1; continue; }
        if (row.state === "in_progress") { summary.inProgress += 1; continue; }
        const entries = this.repository.listResourceChanges(row.deviceEpoch, row.operationId);
        if (entries.some((e) => e.changeState === "applying")) {
          this.repository.updateOperation(row.deviceEpoch, row.operationId, { state: "unknown" }, this.now());
          summary.markedUnknown += 1;
        } else {
          summary.startingContinuable += 1;
        }
      }
    });
    return summary;
  }

  // ---- internals ----------------------------------------------------------

  #finishOperationTxn(operationId, state, resultCode, rollbackRequired, ipv4Address = null) {
    const now = this.now();
    this.repository.updateOperation(this.deviceEpoch, operationId, {
      state, resultCode, ipv4Address, rollbackRequired, completedAt: now,
    }, now);
    if (state === "completed" || (state === "failed" && rollbackRequired === false)) {
      this.repository.releaseConnectSlot(this.deviceEpoch, operationId);
    }
  }

  #plannedOf(operationId) {
    return this.repository.listResourceChanges(this.deviceEpoch, operationId)
      .filter((e) => e.kind === "connect" && e.resourceType !== GATE_RESOURCE_TYPE);
  }

  #requireRow(operationId) {
    const normalized = normalizeUuidV4(operationId) ?? operationId;
    const row = this.repository.getOperation(this.deviceEpoch, normalized);
    if (!row) throw new LedgerError("operation_unknown", "operation not found");
    return row;
  }

  #public(row) {
    const rollback = { state: row.rollbackState };
    if (row.rollbackRequired !== null) rollback.required = row.rollbackRequired;
    const out = {
      operationId: row.operationId,
      deviceEpoch: row.deviceEpoch,
      state: row.state,
      rollback,
      createdAt: new Date(row.createdAt).toISOString(),
      updatedAt: new Date(row.updatedAt).toISOString(),
    };
    if (row.state === "completed" && row.ipv4Address) out.ipv4Address = row.ipv4Address;
    if (row.state === "failed" && row.resultCode) out.error = row.resultCode;
    if (row.state === "unknown") out.error = "operation_outcome_unknown";
    return out;
  }
}

function gateEntry(operationId) {
  return {
    resourceId: operationId,
    resourceType: GATE_RESOURCE_TYPE,
    existedBefore: false,
    createdForOperation: true,
    changedByOperation: true,
    proofMethod: "operation-ledger-gate",
    before: null,
    after: null,
    canRestore: true,
  };
}

// Opens (or, only with explicit initial provisioning, creates) the ledger and
// validates epoch agreement across journal, manifests, keyring manifest and DB.
export function openOperationLedger({ stateDir, adapter = null, initialProvisioning = false, now, retentionMs, maxTombstones, hooks } = {}) {
  if (!stateDir) throw new TypeError("stateDir is required");
  const journalPath = path.join(stateDir, RESET_JOURNAL_FILENAME);
  const identityPath = path.join(stateDir, IDENTITY_MANIFEST_FILENAME);
  const manifestPath = path.join(stateDir, KEYRING_MANIFEST_FILENAME);
  const markers = [journalPath, identityPath, manifestPath].filter((p) => existsSync(p));
  const dbExisted = existsSync(path.join(stateDir, "operation-ledger.sqlite"));

  let deviceEpoch;
  let keyring;
  if (!initialProvisioning && markers.length === 0 && !dbExisted) {
    throw identityUnavailable("Operation ledger is not provisioned", { reason: "not_provisioned" });
  }

  if (initialProvisioning && markers.length === 0 && !dbExisted) {
    deviceEpoch = randomUUID();
    // Journal first, then the replicas, then the DB (contract §8.1 provisioning order).
    writeJsonAtomic(journalPath, { deviceEpoch, resetPhase: "not_requested", resetId: null }, 0o600);
    writeJsonAtomic(identityPath, { deviceEpoch }, 0o600);
    keyring = createInitialKeyring(stateDir);
    writeJsonAtomic(manifestPath, {
      deviceEpoch, currentKeyVersion: keyring.currentVersion, keyVersions: keyring.versions(),
    }, 0o600);
  } else {
    if (markers.length !== 3) {
      throw identityUnavailable("Device identity artifacts are incomplete or damaged", { reason: "identity_artifacts_incomplete" });
    }
    assertProtectedFile(journalPath, 0o600, "Reset journal file");
    assertProtectedFile(identityPath, 0o600, "Identity manifest file");
    assertProtectedFile(manifestPath, 0o600, "Keyring manifest file");
    const journal = readJson(journalPath, "reset journal");
    const identity = readJson(identityPath, "identity manifest");
    const manifest = readJson(manifestPath, "keyring manifest");
    deviceEpoch = normalizeUuidV4(journal?.deviceEpoch);
    if (!deviceEpoch
        || normalizeUuidV4(identity?.deviceEpoch) !== deviceEpoch
        || normalizeUuidV4(manifest?.deviceEpoch) !== deviceEpoch) {
      throw identityUnavailable("Device epoch disagreement across identity artifacts");
    }
    keyring = loadKeyring(stateDir);
    const manifestVersions = Array.isArray(manifest.keyVersions) ? [...manifest.keyVersions].sort((a, b) => a - b) : null;
    if (manifest.currentKeyVersion !== keyring.currentVersion
        || !manifestVersions
        || manifestVersions.length !== keyring.versions().length
        || manifestVersions.some((v, i) => v !== keyring.versions()[i])) {
      throw identityUnavailable("Keyring manifest disagrees with keyring");
    }
  }

  const { db } = openLedgerDatabase(stateDir);
  const repository = new LedgerRepository(db);
  try {
    repository.assertSchemaVersion();
    const identity = repository.identity();
    if (!identity) {
      if (!initialProvisioning) throw identityUnavailable("Ledger has no device identity metadata");
      repository.transaction(() => repository.setIdentity(deviceEpoch, "not_requested", null));
    } else if (normalizeUuidV4(identity.device_epoch) !== deviceEpoch) {
      throw identityUnavailable("Ledger device epoch disagrees with reset journal");
    }
  } catch (error) {
    try { repository.close(); } catch { /* ignore */ }
    throw error;
  }

  const ledger = new OperationLedger({ repository, keyring, deviceEpoch, adapter, now, retentionMs, maxTombstones, hooks });
  ledger.recover();
  ledger.sweepExpired();
  return ledger;
}

function readJson(filePath, label) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    throw identityUnavailable(`Cannot read ${label}`, { cause: error });
  }
}
