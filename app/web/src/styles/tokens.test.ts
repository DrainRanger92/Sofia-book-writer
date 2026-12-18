import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), "utf8");

const TOKENS = read("./tokens.css");
const COMPONENTS = read("./components.css");
const INDEX_HTML = read("../../index.html");

describe("дизайн-токены", () => {
  it("содержит палитру light/dark", () => {
    for (const token of [
      "--bg:",
      "--surface:",
      "--text:",
      "--muted:",
      "--accent:",
      "--danger:",
    ]) {
      expect(TOKENS).toContain(token);
    }
    expect(TOKENS).toMatch(/:root\[data-theme="dark"\]/);
    expect(TOKENS).toMatch(/:root\[data-theme="light"\]/);
    expect(TOKENS).toContain("color-scheme: dark");
    expect(TOKENS).toContain("color-scheme: light");
  });

  it("задаёт safe-area и зону нажатия 44×44 px", () => {
    for (const edge of ["top", "right", "bottom", "left"]) {
      expect(TOKENS).toContain(`--safe-${edge}: env(safe-area-inset-${edge}`);
    }
    expect(TOKENS).toContain("--tap-min: 44px");
  });

  it("ограничивает вёрстку mobile-first 320–430 px", () => {
    expect(TOKENS).toContain("--content-min: 320px");
    expect(TOKENS).toContain("--content-max: 430px");
    expect(COMPONENTS).toMatch(/\.screen\s*\{[^}]*max-width: var\(--content-max\)/s);
  });
});

describe("вёрстка компонентов", () => {
  it("учитывает safe-area в отступах экрана", () => {
    expect(COMPONENTS).toMatch(/\.screen\s*\{[^}]*var\(--safe-top\)/s);
    expect(COMPONENTS).toMatch(/\.screen\s*\{[^}]*var\(--safe-bottom\)/s);
    expect(COMPONENTS).toMatch(/\.screen\s*\{[^}]*var\(--safe-left\)/s);
    expect(COMPONENTS).toMatch(/\.screen\s*\{[^}]*var\(--safe-right\)/s);
  });

  it("держит кнопки и поля не меньше 44 px", () => {
    expect(COMPONENTS).toMatch(/\.button\s*\{[^}]*min-height: var\(--tap-min\)/s);
    expect(COMPONENTS).toMatch(/\.field__control\s*\{[^}]*min-height: var\(--tap-min\)/s);
    expect(COMPONENTS).toMatch(/\.header__back\s*\{[^}]*min-width: var\(--tap-min\)/s);
  });

  it("расширяет отступы на экранах от 380 px", () => {
    expect(COMPONENTS).toContain("@media (min-width: 380px)");
  });

  it("прокручивает длинный фрагмент правки, но не обрезает данные", () => {
    // Критерий T-015: фрагмент «до/после» прокручивается внутри блока, а не
    // обрезается; переводы строк сохранены, полный текст главы — на возврате.
    expect(COMPONENTS).toMatch(
      /\.edit-preview__fragment-text\s*\{[^}]*white-space:\s*pre-wrap/s,
    );
    expect(COMPONENTS).toMatch(
      /\.edit-preview__fragment-text\s*\{[^}]*max-height:[^;]+;/s,
    );
    expect(COMPONENTS).toMatch(
      /\.edit-preview__fragment-text\s*\{[^}]*overflow-y:\s*auto/s,
    );
    expect(COMPONENTS).not.toMatch(
      /\.edit-preview__fragment-text\s*\{[^}]*(overflow:\s*hidden|text-overflow)/s,
    );
  });

  it("прокручивает полный текст черновика, но не обрезает его", () => {
    // Критерий T-006: длинный текст черновика прокручивается в блоке, данные
    // не скрыты и не обрезаны, переводы строк сохранены.
    expect(COMPONENTS).toMatch(
      /\.drafts__full-text\s*\{[^}]*white-space:\s*pre-wrap/s,
    );
    expect(COMPONENTS).toMatch(
      /\.drafts__full-text\s*\{[^}]*max-height:[^;]+;/s,
    );
    expect(COMPONENTS).toMatch(
      /\.drafts__full-text\s*\{[^}]*overflow-y:\s*auto/s,
    );
    expect(COMPONENTS).not.toMatch(
      /\.drafts__full-text\s*\{[^}]*(overflow:\s*hidden|text-overflow)/s,
    );
    // Зоны нажатия раскрытия и выбора варианта — не меньше 44 px.
    expect(COMPONENTS).toMatch(
      /\.drafts__summary\s*\{[^}]*min-height:\s*var\(--tap-min\)/s,
    );
    expect(COMPONENTS).toMatch(
      /\.drafts__option\s*\{[^}]*min-height:\s*var\(--tap-min\)/s,
    );
  });

  it("скрывает неактивную панель диктовки через [hidden] и не перебивает это", () => {
    // Критерий T-003: `display: flex` у `.dictation__panel` перебивал
    // пользовательский `[hidden]`, поэтому у неактивной вкладки правила
    // скрытия нет — добавляем явное `display: none` и проверяем, что ни одно
    // другое правило или медиазапрос для `.dictation__panel` его не перебивает.
    const css = COMPONENTS.replace(/\/\*[\s\S]*?\*\//gu, "");
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].map(
      ([, selector, body]) => ({
        selector: selector?.trim() ?? "",
        body: body ?? "",
      }),
    );
    const panelRules = rules.filter(({ selector }) =>
      selector
        .split(",")
        .some((part) => /\.dictation__panel(?![a-zA-Z0-9_-])/u.test(part)),
    );
    const hiddenRule = panelRules.find(
      ({ selector }) => selector === ".dictation__panel[hidden]",
    );
    expect(hiddenRule?.body).toMatch(/display:\s*none\s*;/u);
    const displayRules = panelRules.filter(({ body }) =>
      /(?:^|[;\s])display\s*:/u.test(body),
    );
    expect(displayRules.map(({ selector }) => selector).sort()).toEqual([
      ".dictation__panel",
      ".dictation__panel[hidden]",
    ]);
  });

  it("сохраняет переводы строк в тексте главы и не обрезает его", () => {
    // Критерий T-009: длинный текст доступен целиком, `white-space: pre-wrap`.
    expect(COMPONENTS).toMatch(
      /\.chapter-view__text\s*\{[^}]*white-space:\s*pre-wrap/s,
    );
    // Высота блока не ограничена и текст не скрыт: прокручивается страница.
    expect(COMPONENTS).not.toMatch(
      /\.chapter-view__text\s*\{[^}]*(max-height|overflow:\s*hidden)/s,
    );
  });
});

describe("index.html", () => {
  it("русский язык, viewport-fit=cover и нет Telegram SDK", () => {
    expect(INDEX_HTML).toContain('lang="ru"');
    expect(INDEX_HTML).toContain("viewport-fit=cover");
    expect(INDEX_HTML).not.toContain("telegram.org");
    expect(INDEX_HTML).not.toContain("telegram-web-app");
    expect(INDEX_HTML).toContain('<div id="root"></div>');
  });
});
