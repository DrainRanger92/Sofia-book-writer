import { afterEach, describe, expect, it } from "vitest";
import {
  createDatabaseReadiness,
  createUnavailableReadiness,
} from "../src/db/readiness.js";
import type { Queryable, QueryRow } from "../src/db/query.js";
import { startTestServer, type TestServer } from "./helpers/http.js";
import { createTestApp, type TestApp } from "./helpers/services.js";

function fakeDb(handler: () => Promise<QueryRow[]>): Queryable {
  return {
    async query<Row extends QueryRow>(): Promise<{ rows: Row[] }> {
      return { rows: (await handler()) as Row[] };
    },
  };
}

describe("проверка готовности /ready", () => {
  let app: TestApp | undefined;
  let server: TestServer | undefined;

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
    if (app !== undefined) {
      await app.close();
      app = undefined;
    }
  });

  it("готов после применённых миграций и отвечает 200 по HTTP", async () => {
    app = await createTestApp();
    const readiness = createDatabaseReadiness(app.database.pool);
    expect(await readiness.check()).toEqual({
      ready: true,
      db: "ok",
      migrations: "ok",
    });

    server = await startTestServer({ app, readiness });
    const response = await fetch(`${server.baseUrl}/ready`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: "ready",
      db: "ok",
      migrations: "ok",
    });
  });

  it("не готов, если запрос к пулу падает, и не раскрывает причину", async () => {
    const readiness = createDatabaseReadiness(
      fakeDb(async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
      }),
    );

    expect(await readiness.check()).toEqual({
      ready: false,
      db: "unavailable",
      migrations: "unknown",
    });
  });

  it("не готов, если таблица миграций пуста", async () => {
    const readiness = createDatabaseReadiness(fakeDb(async () => []));

    expect(await readiness.check()).toEqual({
      ready: false,
      db: "ok",
      migrations: "pending",
    });
  });

  it("без базы всегда не готов", async () => {
    expect(await createUnavailableReadiness().check()).toEqual({
      ready: false,
      db: "unknown",
      migrations: "unknown",
    });
  });
});
