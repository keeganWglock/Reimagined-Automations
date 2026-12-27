/**
 * Purpose: Creates IDs for saved embeds.
 * Edit: Change only with a plan for existing saved records.
 * Stability: Low: small helper; ID format is persisted.
 * Data: No persistent data.
 * Debug: IDs are embedded in old messages; changing them can strand controls.
 */
import { randomBytes } from "node:crypto";

/** Generate a random ID for a newly saved embed. */
export function createId(): string {
  return randomBytes(4).toString("hex");
}
