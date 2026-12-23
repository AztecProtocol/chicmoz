import { once } from "node:events";
import { type AddressInfo, type Socket, createServer } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const HOST = "127.0.0.1";
/** Far more than a client that gives up at some point makes. */
const MANY = 20;

/** A server that answers SET, GET and the client's own greetings. */
const startRedis = async (port = 0) => {
  const entries = new Map<string, string>();
  const sockets = new Set<Socket>();
  const answer = ([name, key, value]: string[]) => {
    if (name !== "GET") {
      entries.set(key, value);
      return "+OK\r\n";
    }
    const entry = entries.get(key);
    return entry === undefined ? "$-1\r\n" : `$${entry.length}\r\n${entry}\r\n`;
  };
  const server = createServer((socket) => {
    sockets.add(socket.on("error", () => undefined));
    socket.on("data", (data) => {
      const commands = data
        .toString()
        .split(/\*\d+\r\n/)
        .slice(1);
      for (const command of commands) {
        socket.write(answer(command.split("\r\n").filter((_, i) => i % 2)));
      }
    });
  }).listen(port, HOST);
  await once(server, "listening");
  return {
    port: (server.address() as AddressInfo).port,
    /** Reads nothing more, so what the client sends piles up at its end. */
    stopReading: () => sockets.forEach((socket) => socket.pause()),
    stop: async () => {
      const closed = once(server, "close");
      server.close();
      sockets.forEach((socket) => socket.destroy());
      await closed;
    },
  };
};

type Redis = Awaited<ReturnType<typeof startRedis>>;

describe("the cache, while Redis comes and goes", () => {
  let redis: Redis;
  let helper: typeof import("./svc.js");
  const errors = vi.spyOn(console, "error");

  /** Lets the client's waits pass at once, until `reached` or for long enough. */
  const until = async (reached: () => boolean) => {
    for (let turn = 0; turn < 1_000 && !reached(); turn++) {
      await vi.advanceTimersByTimeAsync(1_000);
      await new Promise(setImmediate);
    }
    expect(reached()).toBe(true);
  };
  const manyFailedAttempts = async () => {
    const before = errors.mock.calls.length;
    await until(() => errors.mock.calls.length > before + MANY);
  };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    errors.mockClear().mockReturnValue();
    vi.spyOn(console, "warn").mockReturnValue();
    vi.spyOn(console, "info").mockReturnValue();
    redis = await startRedis();
    vi.stubEnv("L2_NETWORK_ID", "SANDBOX");
    vi.stubEnv("REDIS_HOST", HOST);
    vi.stubEnv("REDIS_PORT", String(redis.port));
    vi.resetModules();
    helper = await import("./svc.js");
  });

  afterEach(async () => {
    await helper.cacheService.shutdown();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  const expectTheCacheToWork = async () => {
    expect(helper.cacheService.health()).toBe(true);
    expect(await helper.setEntry(["key"], "value", 60)).toBe("OK");
    expect((await helper.getEntry(["key"])).value).toBe("value");
  };
  const expectNoCache = async () => {
    expect(helper.cacheService.health()).toBe(false);
    expect(await helper.setEntry(["key"], "value", 60)).toBe(false);
    expect((await helper.getEntry(["key"])).value).toBeNull();
  };

  it("is used again after Redis was away, however long", async () => {
    await helper.cacheService.init();
    await expectTheCacheToWork();

    await redis.stop();
    await manyFailedAttempts();
    await expectNoCache();

    redis = await startRedis(redis.port);
    await until(() => helper.cacheService.health());
    await expectTheCacheToWork();
    await redis.stop();
  });

  it("lets the service start without Redis, and is used once Redis is there", async () => {
    await redis.stop();
    await helper.cacheService.init();
    await expectNoCache();
    await manyFailedAttempts();

    redis = await startRedis(redis.port);
    await until(() => helper.cacheService.health());
    await expectTheCacheToWork();
    await redis.stop();
  });

  it("answers a read that had not been sent when the connection was lost", async () => {
    await helper.cacheService.init();
    redis.stopReading();
    const large = helper.setEntry(["large"], "x".repeat(32 * 1024 ** 2), 60);
    const read = helper.getEntry(["key"]);

    await redis.stop();
    expect(await large).toBe(false);
    expect((await read).value).toBeNull();
  });
});
