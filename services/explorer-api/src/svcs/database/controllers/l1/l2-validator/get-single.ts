import {
  type ChicmozL1L2ValidatorState,
  type EthAddress,
} from "@chicmoz-pkg/types";
import { getDisplayedValidator, validatorScope } from "./displayed.js";

/**
 * The validator shown for the attester (any letter case) on `rollupAddress`,
 * else on the chain info's rollup; null when neither the roll call nor an L1
 * read places it there.
 */
export async function getL1L2Validator(
  attesterAddress: EthAddress,
  rollupAddress?: EthAddress,
): Promise<ChicmozL1L2ValidatorState | null> {
  const scope = await validatorScope(rollupAddress);
  return scope === null ? null : getDisplayedValidator(scope, attesterAddress);
}
