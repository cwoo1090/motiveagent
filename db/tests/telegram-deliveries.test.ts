import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import {
  deliverTelegramOnce,
  TelegramDeliveryRejected,
} from "@db/services/telegram-deliveries";

const client = new PGlite();
const database = drizzle(client, { schema });

beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: The test database uses the production schema through the same Drizzle query API.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Same Drizzle schema and queries backed by the test database.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
}, 20_000);
afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});

it("retries a failed bubble and records one accepted native message per chat", async () => {
  const task = "00000000-0000-4000-8000-000000000001";
  const key = `task:${task}:2:0:text:0`;
  const send = vi
    .fn<() => Promise<string>>()
    .mockRejectedValueOnce(new TelegramDeliveryRejected("send failed"))
    .mockResolvedValue("79");
  await expect(deliverTelegramOnce("123", key, send)).rejects.toThrow(
    "send failed"
  );
  await Promise.all([
    deliverTelegramOnce("123", key, send),
    deliverTelegramOnce("123", key, send),
  ]);
  expect(send).toHaveBeenCalledTimes(2);
  await deliverTelegramOnce("456", key, send);
  expect(send).toHaveBeenCalledTimes(3);
  expect(await database.select().from(schema.telegramDeliveries)).toHaveLength(
    2
  );
});

it("retains an unconfirmed send across retries and returns a confirmed receipt", async () => {
  const uncertain = vi
    .fn<() => Promise<string>>()
    .mockRejectedValueOnce(new Error("disconnected"));
  await expect(
    deliverTelegramOnce("123", "timeout", uncertain)
  ).rejects.toThrow("disconnected");
  await expect(
    deliverTelegramOnce("123", "timeout", uncertain)
  ).rejects.toThrow("unconfirmed");
  expect(uncertain).toHaveBeenCalledOnce();
  const confirmed = vi.fn<() => Promise<string>>().mockResolvedValue("82");
  await expect(deliverTelegramOnce("123", "known", confirmed)).resolves.toBe(
    "82"
  );
  await expect(deliverTelegramOnce("123", "known", confirmed)).resolves.toBe(
    "82"
  );
  expect(confirmed).toHaveBeenCalledOnce();
});
