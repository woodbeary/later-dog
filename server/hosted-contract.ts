export const HOSTED_CONTRACT_VERSION = 1;
export const HOSTED_CONTRACT_HEADER = "x-laterdog-hosted-contract-version";
export const HOSTED_CONTRACT_METADATA = Object.freeze({
  contractVersion: HOSTED_CONTRACT_VERSION,
  supportedContractVersions: Object.freeze([HOSTED_CONTRACT_VERSION]),
  legacyPolicy: "legacy-v1",
});
