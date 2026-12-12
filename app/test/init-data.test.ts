import { describe, expect, it } from "vitest";
import {
  InitDataError,
  INIT_DATA_MAX_BYTES,
  initDataFromHeader,
  isOriginAllowed,
  verifyTelegramInitData,
  type InitDataFailure,
} from "../src/http/api/auth.js";
import {
  TEST_BOT_TOKEN,
  TEST_PUBLIC_URL,
  TEST_TELEGRAM_ID,
  buildSignedInitData,
  signDataCheckString,
} from "./helpers/init-data.js";

const NOW_MS = 1_800_000_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);
const OPTIONS = { botToken: TEST_BOT_TOKEN, maxAgeSec: 86_400, now: NOW_MS };

function failureOf(initData: string | undefined): InitDataFailure | "ok" {
  try {
    verifyTelegramInitData(initData, OPTIONS);
    return "ok";
  } catch (error) {
    expect(error).toBeInstanceOf(InitDataError);
    return (error as InitDataError).reason;
  }
}

describe("проверка Telegram initData", () => {
  it("принимает валидную подпись и берёт telegram_id из user.id", () => {
    const initData = buildSignedInitData({
      authDate: NOW_SEC - 10,
      userId: TEST_TELEGRAM_ID,
      firstName: "София",
      username: "sofia",
    });

    const profile = verifyTelegramInitData(initData, OPTIONS);

    expect(profile).toEqual({
      telegramId: TEST_TELEGRAM_ID,
      firstName: "София",
      username: "sofia",
    });
  });

  it("не пускает подделанный hash", () => {
    const initData = buildSignedInitData({
      authDate: NOW_SEC,
      hash: "a".repeat(64),
    });

    expect(failureOf(initData)).toBe("hash");
  });

  it("не пускает данные, подписанные другим токеном", () => {
    const initData = buildSignedInitData({
      authDate: NOW_SEC,
      botToken: "000000000:another-test-token",
    });

    expect(failureOf(initData)).toBe("hash");
  });

  it("не пускает изменённого пользователя после подписи", () => {
    const params = new URLSearchParams(
      buildSignedInitData({ authDate: NOW_SEC, userId: TEST_TELEGRAM_ID }),
    );
    params.set("user", JSON.stringify({ id: 999_999, first_name: "Чужой" }));

    expect(failureOf(params.toString())).toBe("hash");
  });

  it("отклоняет просроченный auth_date, но принимает границу окна", () => {
    expect(failureOf(buildSignedInitData({ authDate: NOW_SEC - 86_400 }))).toBe("ok");
    expect(failureOf(buildSignedInitData({ authDate: NOW_SEC - 86_401 }))).toBe(
      "expired",
    );
  });

  it("отклоняет auth_date из будущего больше чем на минуту", () => {
    expect(failureOf(buildSignedInitData({ authDate: NOW_SEC + 60 }))).toBe("ok");
    expect(failureOf(buildSignedInitData({ authDate: NOW_SEC + 61 }))).toBe("future");
  });

  it("отклоняет initData без user", () => {
    expect(failureOf(buildSignedInitData({ authDate: NOW_SEC, omitUser: true }))).toBe(
      "user",
    );
  });

  it("отклоняет user без корректного id даже с валидной подписью", () => {
    const params = new URLSearchParams();
    params.set("auth_date", String(NOW_SEC));
    params.set("user", JSON.stringify({ first_name: "Без id" }));
    params.set("hash", signDataCheckString(params));

    expect(failureOf(params.toString())).toBe("user");
  });

  it("отклоняет отсутствие initData и переполнение 8 КиБ", () => {
    expect(failureOf(undefined)).toBe("missing");
    expect(failureOf("")).toBe("missing");
    expect(failureOf("a".repeat(INIT_DATA_MAX_BYTES + 1))).toBe("too-long");
  });

  it("отклоняет hash неверного формата и отсутствие auth_date", () => {
    expect(
      failureOf(buildSignedInitData({ authDate: NOW_SEC, hash: "not-a-valid-hash" })),
    ).toBe("hash");

    const params = new URLSearchParams(buildSignedInitData({ authDate: NOW_SEC }));
    params.delete("auth_date");
    expect(failureOf(params.toString())).toBe("malformed");
  });

  it("не включает поле signature в data_check_string", () => {
    const initData = buildSignedInitData({
      authDate: NOW_SEC,
      extra: { signature: "telegram-signature-value" },
    });

    expect(verifyTelegramInitData(initData, OPTIONS).telegramId).toBe(TEST_TELEGRAM_ID);
  });

  it("достаёт initData из заголовка и не доверяет массиву значений", () => {
    expect(initDataFromHeader("abc")).toBe("abc");
    expect(initDataFromHeader("")).toBeUndefined();
    expect(initDataFromHeader(["abc"])).toBe("abc");
    expect(initDataFromHeader(["a", "b"])).toBeUndefined();
    expect(initDataFromHeader(undefined)).toBeUndefined();
  });
});

describe("проверка Origin", () => {
  it("GET без Origin допускается, POST без Origin отклоняется", () => {
    expect(isOriginAllowed("GET", undefined, TEST_PUBLIC_URL)).toBe(true);
    expect(isOriginAllowed("HEAD", undefined, TEST_PUBLIC_URL)).toBe(true);
    expect(isOriginAllowed("POST", undefined, TEST_PUBLIC_URL)).toBe(false);
    expect(isOriginAllowed("PATCH", "", TEST_PUBLIC_URL)).toBe(false);
    expect(isOriginAllowed("DELETE", undefined, TEST_PUBLIC_URL)).toBe(false);
  });

  it("принимает только origin TMA_PUBLIC_URL", () => {
    expect(isOriginAllowed("POST", TEST_PUBLIC_URL, TEST_PUBLIC_URL)).toBe(true);
    expect(isOriginAllowed("GET", TEST_PUBLIC_URL, TEST_PUBLIC_URL)).toBe(true);
    expect(isOriginAllowed("POST", "https://evil.example.test", TEST_PUBLIC_URL)).toBe(
      false,
    );
    expect(isOriginAllowed("GET", "https://evil.example.test", TEST_PUBLIC_URL)).toBe(
      false,
    );
    expect(isOriginAllowed("POST", "null", TEST_PUBLIC_URL)).toBe(false);
  });
});
