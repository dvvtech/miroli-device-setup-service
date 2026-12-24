export class LedgerError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "LedgerError";
    this.code = code;
    if (details) Object.assign(this, details);
  }
}

export function ledgerUnavailable(message = "Operation ledger is unavailable", details = undefined) {
  return new LedgerError("ledger_unavailable", message, details);
}

export function identityUnavailable(message = "Device identity is unavailable", details = undefined) {
  return new LedgerError("identity_unavailable", message, details);
}
