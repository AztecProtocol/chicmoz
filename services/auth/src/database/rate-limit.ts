import { type Logger } from "@chicmoz-pkg/logger-server";
import autoBind from "auto-bind";
import { createClient, RedisClientType } from "redis";
import { z } from "zod";

/**
 * Rate limiting is based on the following mechanism: https://redis.com/glossary/rate-limiting/
 */

const tierSchema = z.object({
  id: z.string(),
  requestsPerMonth: z.number(),
  requestsPer10Seconds: z.number(),
});
type Tier = z.infer<typeof tierSchema>;

export type Period = "seconds" | "month";
type PeriodKey = "s" | "m";

const PERIOD_TO_KEY: Record<Period, PeriodKey> = {
  month: "m",
  seconds: "s",
} as const;

const PERIOD_TO_EXP: Record<Period, number> = {
  month: 60 * 60 * 24 * 31 - 1,
  seconds: 9,
} as const;

interface RateLimitDbConfig {
  host: string;
  port: number;
  logger: Logger;
}

/**
 * The text logged for a Redis client error. Node's AggregateError, for a host
 * whose every address refused, has an empty message; its code says why.
 */
export const redisErrorText = (error: unknown): string => {
  if (!(error instanceof Error)) {
    return String(error);
  }
  if (error.message) {
    return error.message;
  }
  const { code } = error as { code?: unknown };
  return typeof code === "string" ? code : error.name;
};

export class RateLimitDb {
  private readonly client: RedisClientType;
  private readonly logger: Logger;

  constructor({ host, port, logger }: RateLimitDbConfig) {
    autoBind(this);

    this.logger = logger;
    this.client = createClient({
      socket: {
        host,
        port,
      },
      database: 0,
    });
  }

  async connect() {
    await this.client.connect();
    // An `error` event with no listener ends the process; the client reconnects
    // on its own after a lost connection. Attached only once connected, so an
    // error before then still ends startup, as it did with no listener.
    this.client.on("error", (error: unknown) => {
      this.logger.error(`Redis client error: ${redisErrorText(error)}`);
    });
  }

  disconnect() {
    return this.client.disconnect();
  }

  private tierRedisId(tierId: string, periodKey: PeriodKey) {
    return `tier:${tierId}:${periodKey}`;
  }

  private subscriptionTierRedisId(subscriptionId: string) {
    return `subscriptionTier:${subscriptionId}`;
  }

  private apiKeySubscriptionRedisId(apiKey: string) {
    return `apiKeySubscription:${apiKey}`;
  }

  private requestsRedisId(
    subscriptionId: string,
    periodKey: PeriodKey,
    periodNum: number
  ) {
    return `requests:${subscriptionId}:${periodKey}:${periodNum}`;
  }

  private async getTier(tierId: string, periodKey: PeriodKey) {
    const redisId = this.tierRedisId(tierId, periodKey);
    const tier = await this.client.get(redisId);
    if (!tier) {
      return 0;
    }
    return Number(tier);
  }

  private async getSubscriptionTier(subscriptionId: string) {
    const redisId = this.subscriptionTierRedisId(subscriptionId);
    const tier = await this.client.get(redisId);
    return tier;
  }

  private async getApiKeySubscription(apiKey: string) {
    const redisId = this.apiKeySubscriptionRedisId(apiKey);
    const subscription = await this.client.get(redisId);
    return subscription;
  }

  async setTier(tier: Tier) {
    const { id, requestsPer10Seconds, requestsPerMonth } = tier;

    const redisIdMonth = this.tierRedisId(id, "m");
    const redisIdSeconds = this.tierRedisId(id, "s");

    await this.client
      .multi()
      .set(redisIdMonth, requestsPerMonth)
      .set(redisIdSeconds, requestsPer10Seconds)
      .exec();
  }

  async setSubscriptionTier(subscriptionId: string, tierId: string) {
    const redisId = this.subscriptionTierRedisId(subscriptionId);
    await this.client.set(redisId, tierId);
  }

  async setApiKeySubscription(apiKey: string, subscriptionId: string) {
    const redisId = this.apiKeySubscriptionRedisId(apiKey);
    await this.client.set(redisId, subscriptionId);
  }

  async resetRequests(subscriptionId: string) {
    const redisIdMonth = this.requestsRedisId(
      subscriptionId,
      "m",
      this.getPeriodNum("month")
    );
    const redisIdSeconds = this.requestsRedisId(
      subscriptionId,
      "s",
      this.getPeriodNum("seconds")
    );

    await this.client
      .multi()
      .set(redisIdMonth, 0)
      .set(redisIdSeconds, 0)
      .exec();
  }

  async deleteApiKey(apiKey: string) {
    const redisId = this.apiKeySubscriptionRedisId(apiKey);
    await this.client.del(redisId);
  }

  private getPeriodNum(period: Period) {
    if (period === "seconds") {
      const second = new Date().getSeconds();
      return Math.floor(second / 10);
    } else {
      return new Date().getMonth();
    }
  }

  async checkRequestLimitReached(period: Period, apiKey: string) {
    const periodKey = PERIOD_TO_KEY[period];
    const periodNum = this.getPeriodNum(period);

    const subscriptionId = await this.getApiKeySubscription(apiKey);
    if (!subscriptionId) {
      return true;
    }

    const redisId = this.requestsRedisId(subscriptionId, periodKey, periodNum);
    const requestsInPeriod = await this.client
      .get(redisId)
      .then((val) => Number(val));
    const tierId = await this.getSubscriptionTier(subscriptionId);
    if (!tierId) {
      return true;
    }

    const periodLimit = await this.getTier(tierId, periodKey);
    if (requestsInPeriod >= periodLimit) {
      return true;
    }

    const expSeconds = PERIOD_TO_EXP[period];
    await this.client.multi().incr(redisId).expire(redisId, expSeconds).exec();

    return false;
  }
}
