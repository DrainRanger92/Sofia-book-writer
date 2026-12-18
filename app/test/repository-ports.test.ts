import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Структурная проверка контракта: изоляция по владельцу держится не только на
 * SQL в реализации, но и на API портов. Метода «прочитать книгу/главу по
 * одному id» в контракте быть не должно — иначе его однажды вызовут из сервиса.
 */
const SOURCE = readFileSync(
  fileURLToPath(new URL("../src/ports/repositories.ts", import.meta.url)),
  "utf8",
);

interface MethodSignature {
  method: string;
  firstParameter: string;
}

function interfaceMethods(name: string): MethodSignature[] {
  const start = SOURCE.indexOf(`export interface ${name} {`);
  expect(start, `интерфейс ${name} найден`).toBeGreaterThanOrEqual(0);
  const end = SOURCE.indexOf("\n}", start);
  expect(end, `интерфейс ${name} закрыт`).toBeGreaterThan(start);
  const body = SOURCE.slice(start, end);

  const methods: MethodSignature[] = [];
  const pattern = /^\s{2}(\w+)\(([\s\S]*?)\):/gm;
  for (const match of body.matchAll(pattern)) {
    const method = match[1] ?? "";
    const firstParameter = (match[2] ?? "").split(",")[0]?.trim() ?? "";
    methods.push({ method, firstParameter });
  }
  return methods;
}

describe("порты репозиториев", () => {
  it("каждый метод книг, глав и аудио принимает ownerId первым аргументом", () => {
    for (const name of [
      "BookRepository",
      "ChapterRepository",
      "AudioFileRepository",
    ] as const) {
      const methods = interfaceMethods(name);
      expect(methods.length, `${name}: методы найдены`).toBeGreaterThan(0);
      for (const { method, firstParameter } of methods) {
        expect(
          firstParameter,
          `${name}.${method}: первым аргументом должен быть ownerId`,
        ).toMatch(/^ownerId: string/);
      }
    }
  });

  it("у правок ownerId — первый аргумент каждого метода", () => {
    const methods = interfaceMethods("EditRepository");
    expect(methods.length).toBeGreaterThan(0);
    for (const { method, firstParameter } of methods) {
      expect(
        firstParameter,
        `EditRepository.${method}: первым аргументом должен быть ownerId`,
      ).toMatch(/^ownerId: string/);
    }
  });

  it("у отложенных расшифровок ownerId — первый аргумент каждого метода", () => {
    const methods = interfaceMethods("PendingDictationRepository");
    expect(methods.length).toBeGreaterThan(0);
    for (const { method, firstParameter } of methods) {
      expect(
        firstParameter,
        `PendingDictationRepository.${method}: первым аргументом должен быть ownerId`,
      ).toMatch(/^ownerId: string/);
    }
  });

  it("у текстов диктовки ownerId — первый аргумент каждого метода", () => {
    const methods = interfaceMethods("DictationTextRepository");
    expect(methods.length).toBeGreaterThan(0);
    for (const { method, firstParameter } of methods) {
      expect(
        firstParameter,
        `DictationTextRepository.${method}: первым аргументом должен быть ownerId`,
      ).toMatch(/^ownerId: string/);
    }
    expect(methods.map((entry) => entry.method)).toEqual(
      expect.arrayContaining([
        "create",
        "listActive",
        "findById",
        "renameTitle",
        "searchActive",
        "markDraft",
        "requestFormat",
        "claimFormatTask",
        "finishFormatReady",
        "finishFormatFailed",
        "requeueFormatTask",
        "claimConfirmation",
        "releaseConfirmation",
        "completeConfirmation",
        "softDelete",
      ]),
    );
  });

  it("системная очередь форматирования не требует владельца", () => {
    const methods = interfaceMethods("DictationTextQueueRepository");
    expect(methods.map((entry) => entry.method)).toEqual(
      expect.arrayContaining(["listQueued", "requeueRunning"]),
    );
  });

  it("у ключей идемпотентности authorId — первый аргумент, чтения без владельца нет", () => {
    const methods = interfaceMethods("ApiRequestRepository");
    expect(methods.length).toBeGreaterThan(0);
    for (const { method, firstParameter } of methods) {
      expect(
        firstParameter,
        `ApiRequestRepository.${method}: первым аргументом должен быть authorId`,
      ).toMatch(/^authorId: string/);
    }

    const names = methods.map((entry) => entry.method);
    expect(names).toEqual(
      expect.arrayContaining([
        "reserve",
        "find",
        "complete",
        "release",
        "takeOverStale",
        "takeOverExpired",
        "deleteExpired",
      ]),
    );
    for (const forbidden of ["findById", "findByRequestId", "getByRequestId"]) {
      expect(names, `в контракте нет ${forbidden}`).not.toContain(forbidden);
    }
  });

  it("системная очистка ключей идемпотентности работает без владельца", () => {
    const methods = interfaceMethods("ApiRequestRetentionRepository");
    expect(methods.map((entry) => entry.method)).toEqual(["listExpired"]);
    expect(methods[0]?.firstParameter).toMatch(/^now: Date/);
  });

  it("у автора нет методов чтения по произвольному id", () => {
    const methods = interfaceMethods("AuthorRepository").map((entry) => entry.method);

    expect(methods).toEqual(expect.arrayContaining(["ensureByTelegramId", "findByTelegramId"]));
    expect(methods).not.toContain("findById");
    expect(methods).not.toContain("getById");
  });
});
