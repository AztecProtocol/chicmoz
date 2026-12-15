import {
  ContractStandard,
  ContractStandardName,
  ContractStandardVersion,
} from "@chicmoz-pkg/types";
import {
  NoirCompiledContract,
  loadContractArtifact,
} from "@aztec-labs/aztec.js/abi";
import { getContractClassFromArtifact } from "@aztec-labs/aztec.js/contracts";
import { type Fr } from "@aztec-labs/aztec.js/fields";
import {
  type ArtifactVerification,
  verifyArtifactPayload,
} from "@chicmoz-pkg/contract-verification";
import DripperContractJson from "@aztec-foundation/aztec-standards/target/dripper-Dripper.json" with { type: "json" };
import EscrowContractJson from "@aztec-foundation/aztec-standards/target/escrow_contract-Escrow.json" with { type: "json" };
import MultiTokenContractJson from "@aztec-foundation/aztec-standards/target/multitoken_contract-MultiToken.json" with { type: "json" };
import NftContractJson from "@aztec-foundation/aztec-standards/target/nft_contract-NFT.json" with { type: "json" };
import TokenContractJson from "@aztec-foundation/aztec-standards/target/token_contract-Token.json" with { type: "json" };
import VaultContractJson from "@aztec-foundation/aztec-standards/target/vault_contract-Vault.json" with { type: "json" };
import VaultDeployerContractJson from "@aztec-foundation/aztec-standards/target/vault_deployer-VaultDeployer.json" with { type: "json" };

// The package's two ARC-403 artifacts are not offered: its README calls them
// interface stubs with empty bodies, never to be deployed.
const contracts: Record<
  ContractStandardVersion,
  Record<ContractStandardName<ContractStandardVersion>, NoirCompiledContract>
> = {
  "6.0.0": {
    // TODO: these types are not actually checked
    token: TokenContractJson as unknown as NoirCompiledContract,
    dripper: DripperContractJson as unknown as NoirCompiledContract,
    escrow: EscrowContractJson as unknown as NoirCompiledContract,
    nft: NftContractJson as unknown as NoirCompiledContract,
    multitoken: MultiTokenContractJson as unknown as NoirCompiledContract,
    vault: VaultContractJson as unknown as NoirCompiledContract,
    vault_deployer:
      VaultDeployerContractJson as unknown as NoirCompiledContract,
  },
};

export const getContractJson = (
  args: ContractStandard,
): NoirCompiledContract => {
  const { name, version } = args;
  const contract = contracts[version]?.[name];
  if (!contract) {
    throw new Error(`Contract ${name} version ${version} not found`);
  }
  return contract;
};

export const getVersions = () => {
  return Object.keys(contracts).map((version) => ({
    version,
    // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
    contracts: Object.keys(contracts[version as ContractStandardVersion]),
  }));
};

export type VerifiedStandard = {
  classId: Fr;
  /** The artifact as the artifact check stores it. */
  artifact: Extract<ArtifactVerification, { isMatchingClassId: true }>;
};

// The bundle never changes, so each standard's class is computed once per
// process; a rejected attempt is dropped, and the next call computes again.
const verifiedStandards = new Map<string, Promise<VerifiedStandard>>();

const verifyStandard = async (
  { name, version }: ContractStandard,
  json: NoirCompiledContract,
): Promise<VerifiedStandard> => {
  try {
    const { id } = await getContractClassFromArtifact(
      loadContractArtifact(json),
    );
    const artifact = await verifyArtifactPayload(
      { stringifiedArtifactJson: JSON.stringify(json) },
      { contractClassId: id.toString() },
    );
    if (!artifact.isMatchingClassId) {
      throw new Error(artifact.reason);
    }
    return { classId: id, artifact };
  } catch (cause) {
    // A bundled artifact the check refuses is the server's fault, never a
    // request's: no artifact refusal leaves here.
    throw new Error(
      `Bundled standard ${name} ${version} failed the artifact check`,
      { cause },
    );
  }
};

/**
 * The bundled standard's class id and verified artifact. Throws
 * `getContractJson`'s error for a standard that is not bundled; rejects with
 * a plain `Error` when the bundled artifact fails the artifact check.
 */
export const getVerifiedStandard = (
  standard: ContractStandard,
): Promise<VerifiedStandard> => {
  const key = `${standard.version}/${standard.name}`;
  const cached = verifiedStandards.get(key);
  if (cached) {
    return cached;
  }
  const pending = verifyStandard(standard, getContractJson(standard));
  verifiedStandards.set(key, pending);
  pending.catch(() => {
    verifiedStandards.delete(key);
  });
  return pending;
};
