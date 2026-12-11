import { describe, expect, it } from "vitest";
import { closePool, createPool, toPoolConfig } from "../src/db/pool.js";
import { describeError } from "../src/logging.js";

const LOCAL_URL = "postgresql://sofia:local-only@127.0.0.1:5432/sofia";
const CLOUD_URL = "postgresql://sofia:cloud-only@db.example.com:5432/sofia";

describe("пул подключений", () => {
  it("локальный режим работает без TLS", () => {
    const config = toPoolConfig({ url: LOCAL_URL, ssl: "disable" });

    expect(config.ssl).toBeUndefined();
    expect(config.connectionString).toBe(LOCAL_URL);
    expect(config.max).toBe(10);
    expect(config.connectionTimeoutMillis).toBe(5_000);
  });

  it("DATABASE_SSL=require включает TLS для облачного Postgres", () => {
    const config = toPoolConfig({ url: CLOUD_URL, ssl: "require" });

    expect(config.ssl).toEqual({ rejectUnauthorized: false });
  });

  it("пул создаётся лениво и закрывается без открытых соединений", async () => {
    const pool = createPool({ url: LOCAL_URL, ssl: "disable" });

    expect(pool.totalCount).toBe(0);
    await expect(closePool(pool)).resolves.toBeUndefined();
    await expect(pool.query("select 1")).rejects.toThrow(/end/);
  });

  it("описание ошибки скрывает строку подключения и пароль", () => {
    const error = new Error(`не удалось подключиться: ${CLOUD_URL} недоступен`);
    const description = describeError(error, [CLOUD_URL]);

    expect(description).not.toContain("cloud-only");
    expect(description).not.toContain(CLOUD_URL);
    expect(description).toContain("[redacted]");
  });

  it("описание ошибки вычищает учётные данные из URL", () => {
    const description = describeError(
      new Error("connection failed for postgresql://sofia:hunter2@db.example.com/sofia"),
    );

    expect(description).not.toContain("hunter2");
    expect(description).toContain("postgresql://[redacted]@db.example.com/sofia");
  });
});
