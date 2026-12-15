import { EventHandler } from "@chicmoz-pkg/message-bus";
import {
  generateL2TopicName,
  getConsumerGroupId,
} from "@chicmoz-pkg/message-registry";
import { SERVICE_NAME } from "../../constants.js";
import { L2_NETWORK_ID } from "../../environment.js";
import { storeContractInstanceBalance } from "../../svcs/database/controllers/contract-instance-balance/index.js";

export const contractInstanceBalanceHandler: EventHandler = {
  groupId: getConsumerGroupId({
    serviceName: SERVICE_NAME,
    networkId: L2_NETWORK_ID,
    handlerName: "contractInstanceBalanceHandler",
  }),
  topic: generateL2TopicName(L2_NETWORK_ID, "CONTRACT_INSTANCE_BALANCE_EVENT"),
  cb: storeContractInstanceBalance as (arg0: unknown) => Promise<void>,
};
