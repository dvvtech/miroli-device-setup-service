import { chmodSync, lstatSync } from "node:fs";
import { identityUnavailable } from "./ledger-errors.js";

const isPosix = process.platform !== "win32";

// For privileged helper files: must be a regular file (never a symlink),
// owned by the current user, and carry no group/other permission bits.
// On POSIX a pre-existing file with wider permissions is tightened to the
// required mode when possible and re-verified; failure is fail-closed.
export function assertProtectedFile(filePath, mode = 0o600, label = "protected file") {
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch (error) {
    throw identityUnavailable(`${label} cannot be inspected`, { cause: error });
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw identityUnavailable(`${label} has an unexpected type`, { reason: "unexpected_file_type" });
  }
  if (!isPosix) return stat;
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw identityUnavailable(`${label} has an unexpected owner`, { reason: "unexpected_file_owner" });
  }
  if ((stat.mode & 0o077) !== 0) {
    try { chmodSync(filePath, mode); } catch (error) {
      throw identityUnavailable(`${label} permissions cannot be tightened`, { cause: error });
    }
    stat = lstatSync(filePath);
    if ((stat.mode & 0o777) !== mode) {
      throw identityUnavailable(`${label} has unexpected permissions`, { reason: "unexpected_file_permissions" });
    }
  }
  return stat;
}
