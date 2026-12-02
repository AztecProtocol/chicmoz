import { RollupAbi } from "@aztec-foundation/l1-artifacts";
import { EventHandler } from "@chicmoz-pkg/message-bus";
import {
  ChicmozChainInfoEvent,
  generateL2TopicName,
  withKafkaNamespace,
} from "@chicmoz-pkg/message-registry";
import { type ChicmozChainInfo } from "@chicmoz-pkg/types";
import { isAddress } from "viem";
import { getPublicHttpClient } from "../../network-client/client/index.js";
import { SERVICE_NAME } from "../../constants.js";
import { L2_NETWORK_ID } from "../../environment.js";
import { emit } from "../index.js";
import { logger } from "../../logger.js";
import { describeError } from "../../utils/describe-error.js";
import { storeL1ContractAddresses } from "../../svcs/database/controllers/index.js";
import { ensureStarted } from "../../svcs/events-watcher/index.js";
export { governanceUriRequestHandler } from "./on-governance-uri-request.js";

const groupId = `${SERVICE_NAME}-${L2_NETWORK_ID}`;

const erc20MetadataAbi = [
  {
    inputs: [],
    name: "symbol",
    outputs: [{ internalType: "string", name: "", type: "string" }],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [],
    name: "decimals",
    outputs: [{ internalType: "uint8", name: "", type: "uint8" }],
    stateMutability: "view",
    type: "function",
  },
] as const;

type TokenMetadata = {
  symbol?: string;
  decimals?: number;
};

const getTokenMetadata = async ({
  address,
  tokenName,
}: {
  address: string;
  tokenName: string;
}): Promise<TokenMetadata> => {
  if (!address || !isAddress(address)) {
    logger.warn(
      `Skipping ${tokenName} metadata publish due to invalid address: ${address}`,
    );
    return {};
  }

  try {
    const [symbol, decimals] = await Promise.all([
      getPublicHttpClient().readContract({
        address: address,
        abi: erc20MetadataAbi,
        functionName: "symbol",
      }),
      getPublicHttpClient().readContract({
        address: address,
        abi: erc20MetadataAbi,
        functionName: "decimals",
      }),
    ]);

    if (decimals > 255) {
      throw new Error(
        `Invalid ${tokenName} decimals for ${address}: ${decimals}`,
      );
    }

    return {
      symbol,
      decimals: Number(decimals),
    };
  } catch (error) {
    logger.error(
      `Failed to fetch ${tokenName} metadata for ${address}: ${describeError(error)}`,
    );
    return {};
  }
};

// Its own failure is logged and leaves the epoch duration out, so the token
// metadata is still sent.
const getEpochDuration = async (
  rollupAddress: string,
): Promise<number | undefined> => {
  if (!isAddress(rollupAddress)) {
    logger.warn(
      `Skipping the epoch duration read due to invalid rollup address: ${rollupAddress}`,
    );
    return undefined;
  }
  try {
    return Number(
      await getPublicHttpClient().readContract({
        address: rollupAddress,
        abi: RollupAbi,
        functionName: "getEpochDuration",
      }),
    );
  } catch (error) {
    logger.error(
      `Failed to read the epoch duration of rollup ${rollupAddress}: ${describeError(error)}`,
    );
    return undefined;
  }
};

// The slot timing's bounds are those of the chain info fields, checked on the
// contract's uint256 before it becomes a number.
const SLOT_TIMING_READS = {
  getSlotDuration: { name: "slot duration", min: 1n, max: 2n ** 31n - 1n },
  getGenesisTime: {
    name: "genesis time",
    min: 0n,
    max: BigInt(Number.MAX_SAFE_INTEGER),
  },
} as const;

/** Like getEpochDuration, and a value out of its bounds is also left out. */
const getSlotTimingValue = async (
  rollupAddress: string,
  functionName: keyof typeof SLOT_TIMING_READS,
): Promise<number | undefined> => {
  const { name, min, max } = SLOT_TIMING_READS[functionName];
  if (!isAddress(rollupAddress)) {
    logger.warn(
      `Skipping the ${name} read due to invalid rollup address: ${rollupAddress}`,
    );
    return undefined;
  }
  try {
    const value = await getPublicHttpClient().readContract({
      address: rollupAddress,
      abi: RollupAbi,
      functionName,
    });
    if (value < min || value > max) {
      logger.warn(
        `Leaving out the ${name} of rollup ${rollupAddress}: ${value} is out of range`,
      );
      return undefined;
    }
    return Number(value);
  } catch (error) {
    logger.error(
      `Failed to read the ${name} of rollup ${rollupAddress}: ${describeError(error)}`,
    );
    return undefined;
  }
};

const publishChainInfoTokenMetadata = async (
  chainInfo: ChicmozChainInfo,
): Promise<void> => {
  const { stakingAssetAddress, feeJuiceAddress, rollupAddress } =
    chainInfo.l1ContractAddresses;

  const [
    stakingAssetMetadata,
    feeJuiceMetadata,
    epochDuration,
    slotDuration,
    genesisTime,
  ] = await Promise.all([
    getTokenMetadata({
      address: stakingAssetAddress,
      tokenName: "staking asset",
    }),
    getTokenMetadata({
      address: feeJuiceAddress,
      tokenName: "fee juice",
    }),
    getEpochDuration(rollupAddress),
    getSlotTimingValue(rollupAddress, "getSlotDuration"),
    getSlotTimingValue(rollupAddress, "getGenesisTime"),
  ]);

  await emit.stakingAssetInfo({
    chainInfo: {
      ...chainInfo,
      stakingAssetSymbol: stakingAssetMetadata.symbol,
      stakingAssetDecimals: stakingAssetMetadata.decimals,
      feeJuiceSymbol: feeJuiceMetadata.symbol,
      feeJuiceDecimals: feeJuiceMetadata.decimals,
      epochDuration,
      slotDuration,
      genesisTime,
    },
  });
};

export const onChainInfo = async (event: ChicmozChainInfoEvent) => {
  logger.info(`🔗 chain info event ${JSON.stringify(event)}`);
  await storeL1ContractAddresses(event.chainInfo.l1ContractAddresses);

  try {
    await publishChainInfoTokenMetadata(event.chainInfo);
  } catch (e) {
    logger.error(
      `Failed to publish chain info token metadata: ${describeError(e)}`,
    );
  }

  await ensureStarted();
};

export const connectedToAztec: EventHandler = {
  groupId: withKafkaNamespace(`${groupId}-connected-to-aztec`),
  cb: onChainInfo as (arg0: unknown) => Promise<void>,
  topic: generateL2TopicName(L2_NETWORK_ID, "CHAIN_INFO_EVENT"),
};
