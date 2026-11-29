const MINUTE = 60_000;
export const BOOT_TIMEOUT_MS = 5 * MINUTE;
export const PATIENT_BOOT_MS = 30 * MINUTE;
export const bootLimit = (record: { bootWaitMs?: number }): number => record.bootWaitMs ?? BOOT_TIMEOUT_MS;
