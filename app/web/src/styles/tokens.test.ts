import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), "utf8");

const TOKENS = read("./tokens.css");
const GLOBAL = read("./global.css");
const COMPONENTS = read("./components.css");
const INDEX_HTML = read("../../index.html");

const stripComments = (css: string): string =>
  css.replace(/\/\*[\s\S]*?\*\//gu, "");

interface CssRule {
  readonly selector: string;
  readonly body: string;
}

const cssRules = (css: string): CssRule[] =>
  [...stripComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/gu)].map(
    ([, selector, body]) => ({
      selector: selector?.trim() ?? "",
      body: body ?? "",
    }),
  );

const selectorsOf = (rule: CssRule): string[] =>
  rule.selector.split(",").map((part) => part.trim());

const ruleBody = (css: string, selector: string): string => {
  const rule = cssRules(css).find((entry) =>
    selectorsOf(entry).includes(selector),
  );
  if (!rule) {
    throw new Error(`В components.css нет правила ${selector}`);
  }
  return rule.body;
};

const parseVars = (block: string): Record<string, string> => {
  const vars: Record<string, string> = {};
  for (const match of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/gu)) {
    const [, name, value] = match;
    if (name && value) {
      vars[name] = value.trim().replace(/\s+/gu, " ");
    }
  }
  return vars;
};

const themeBlock = (css: string, selector: string): string => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, "u").exec(
    stripComments(css),
  );
  if (!match?.[1]) {
    throw new Error(`В tokens.css нет блока ${selector}`);
  }
  return match[1];
};

const LIGHT_VARS = parseVars(themeBlock(TOKENS, ":root"));
const DARK_VARS = parseVars(themeBlock(TOKENS, ':root[data-theme="dark"]'));
const THEMES: ReadonlyArray<{
  name: string;
  vars: Record<string, string>;
}> = [
  { name: "light", vars: LIGHT_VARS },
  { name: "dark", vars: DARK_VARS },
];

const hexToRgb = (hex: string): [number, number, number] => {
  const value = hex.trim().replace(/^#/u, "");
  const full =
    value.length === 3
      ? [...value].map((char) => char + char).join("")
      : value;
  if (!/^[0-9a-f]{6}$/iu.test(full)) {
    throw new Error(`Ожидался hex-цвет, получено: ${hex}`);
  }
  return [
    Number.parseInt(full.slice(0, 2), 16),
    Number.parseInt(full.slice(2, 4), 16),
    Number.parseInt(full.slice(4, 6), 16),
  ];
};

const luminance = (hex: string): number => {
  const channel = (value: number): number => {
    const normalized = value / 255;
    return normalized <= 0.03928
      ? normalized / 12.92
      : ((normalized + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = hexToRgb(hex);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
};

const contrastRatio = (foreground: string, background: string): number => {
  const first = luminance(foreground);
  const second = luminance(background);
  const [high, low] =
    first >= second ? [first, second] : [second, first];
  return (high + 0.05) / (low + 0.05);
};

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

  it("сохраняет обязательные токены и задаёт палитру обеих тем", () => {
    const required = [
      "--bg",
      "--surface",
      "--surface-muted",
      "--text",
      "--muted",
      "--border",
      "--accent",
      "--accent-text",
      "--danger",
      "--success",
      "--shadow",
      "--radius",
      "--radius-sm",
      "--space-1",
      "--space-2",
      "--space-3",
      "--space-4",
      "--space-5",
      "--space-6",
      "--font-family",
      "--font-size-sm",
      "--font-size-md",
      "--font-size-lg",
      "--font-size-xl",
      "--line-height",
    ];
    for (const token of required) {
      expect(LIGHT_VARS[token], `нет обязательного токена ${token}`).toBeDefined();
    }
    expect(LIGHT_VARS["--tap-min"]).toBe("44px");
    expect(LIGHT_VARS["--content-min"]).toBe("320px");
    expect(LIGHT_VARS["--content-max"]).toBe("430px");

    const palette = [
      "--bg",
      "--bg-gradient",
      "--surface",
      "--surface-elevated",
      "--surface-muted",
      "--text",
      "--muted",
      "--border",
      "--border-strong",
      "--accent",
      "--accent-text",
      "--accent-soft",
      "--danger",
      "--danger-soft",
      "--success",
      "--success-soft",
      "--shadow",
      "--shadow-sm",
      "--shadow-md",
      "--shadow-lg",
    ];
    for (const theme of THEMES) {
      for (const token of palette) {
        expect(
          theme.vars[token],
          `${theme.name}: нет токена палитры ${token}`,
        ).toBeDefined();
      }
    }

    expect(DARK_VARS["--bg"]).not.toBe(LIGHT_VARS["--bg"]);
    expect(DARK_VARS["--surface"]).not.toBe(LIGHT_VARS["--surface"]);
    expect(DARK_VARS["--text"]).not.toBe(LIGHT_VARS["--text"]);
    expect(DARK_VARS["--accent"]).not.toBe(LIGHT_VARS["--accent"]);
    expect(DARK_VARS["--bg-gradient"]).not.toBe(LIGHT_VARS["--bg-gradient"]);
  });

  it("добавляет токены нового стиля и использует их в базовых стилях", () => {
    const newTokens = [
      "--accent-soft",
      "--danger-soft",
      "--success-soft",
      "--surface-elevated",
      "--border-strong",
      "--bg-gradient",
      "--shadow-sm",
      "--shadow-md",
      "--shadow-lg",
      "--radius-lg",
      "--radius-pill",
      "--font-size-xs",
      "--font-weight-regular",
      "--font-weight-medium",
      "--font-weight-semibold",
      "--font-weight-bold",
      "--line-height-tight",
      "--focus-ring",
      "--focus-ring-offset",
      "--transition-fast",
      "--transition-base",
      "--ease-standard",
    ];
    for (const token of newTokens) {
      expect(LIGHT_VARS[token], `нет нового токена ${token}`).toBeDefined();
    }

    for (const token of [
      "--bg-gradient",
      "--border-strong",
      "--accent-soft",
      "--focus-ring",
      "--focus-ring-offset",
      "--transition-fast",
      "--transition-base",
      "--ease-standard",
      "--font-size-xs",
      "--font-weight-regular",
      "--font-weight-semibold",
      "--font-weight-bold",
      "--line-height-tight",
    ]) {
      expect(GLOBAL, `global.css не использует ${token}`).toContain(
        `var(${token})`,
      );
    }

    // Новые правила не содержат «магических» цветов и длительностей:
    // палитра и движение берутся только из токенов.
    const globalCss = stripComments(GLOBAL);
    expect(globalCss).not.toMatch(/#[0-9a-f]{3,8}\b/iu);
    expect(globalCss).not.toMatch(/\b(?:rgb|rgba|hsl|hsla)\(/iu);
    expect(globalCss).not.toMatch(/\b\d+(?:\.\d+)?m?s\b/u);
    expect(globalCss).not.toMatch(/@import|url\(|https?:/iu);
  });

  it("держит контраст ключевых пар в обеих темах", () => {
    const pairs: ReadonlyArray<readonly [string, string, number]> = [
      ["--text", "--bg", 4.5],
      ["--text", "--surface", 4.5],
      ["--text", "--surface-muted", 4.5],
      ["--muted", "--bg", 4.5],
      ["--muted", "--surface", 4.5],
      ["--muted", "--surface-muted", 4.5],
      ["--accent", "--bg", 4.5],
      ["--accent", "--surface", 4.5],
      ["--accent-text", "--accent", 3],
      ["--danger", "--surface", 3],
      ["--success", "--surface", 3],
      ["--accent", "--accent-soft", 4.5],
      ["--success", "--success-soft", 4.5],
      ["--danger", "--danger-soft", 4.5],
      ["--text", "--success-soft", 4.5],
    ];
    for (const theme of THEMES) {
      for (const [foreground, background, minimum] of pairs) {
        const fg = theme.vars[foreground];
        const bg = theme.vars[background];
        expect(fg, `${theme.name}: нет ${foreground}`).toBeDefined();
        expect(bg, `${theme.name}: нет ${background}`).toBeDefined();
        const ratio = contrastRatio(fg ?? "", bg ?? "");
        expect(
          ratio,
          `${theme.name}: ${foreground} на ${background} = ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(minimum);
      }
    }
  });

  it("делает фокус видимым из --focus-ring", () => {
    expect(GLOBAL).toMatch(
      /:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring\)/su,
    );
    expect(GLOBAL).toMatch(
      /:focus-visible\s*\{[^}]*outline-offset:\s*var\(--focus-ring-offset\)/su,
    );
    expect(GLOBAL).toMatch(
      /:focus-visible\s*\{[^}]*box-shadow:\s*var\(--focus-ring-shadow\)/su,
    );
  });

  it("добавляет prefers-reduced-motion, отключающий анимации и переходы", () => {
    expect(GLOBAL).toContain("@media (prefers-reduced-motion: reduce)");
    const reducedMotion = GLOBAL.slice(
      GLOBAL.indexOf("@media (prefers-reduced-motion: reduce)"),
    );
    expect(reducedMotion).toMatch(
      /\*\s*,\s*\*\s*::before\s*,\s*\*\s*::after\s*\{/su,
    );
    expect(reducedMotion).toMatch(
      /\*\s*,\s*\*\s*::before\s*,\s*\*\s*::after\s*\{[^}]*animation:\s*none\s*!important/su,
    );
    expect(reducedMotion).toMatch(
      /\*\s*,\s*\*\s*::before\s*,\s*\*\s*::after\s*\{[^}]*transition:\s*none\s*!important/su,
    );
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

describe("вёрстка экранов «Книги», «Главы», «Глава», «Диктовка»", () => {
  it("оформляет карточки книг и глав: иерархия, активная и бейдж", () => {
    const cards = [
      [".book", ".book--active", ".book__title", ".book__badge"],
      [".chapter", ".chapter--active", ".chapter__title", ".chapter__badge"],
    ] as const;

    for (const [card, active, title, badge] of cards) {
      const cardBody = ruleBody(COMPONENTS, card);
      expect(cardBody).toMatch(/border-radius:\s*var\(--radius-lg\)/);
      expect(cardBody).toMatch(/background:\s*var\(--surface\)/);
      expect(cardBody).toMatch(/box-shadow:\s*var\(--shadow-sm\)/);
      expect(cardBody).toMatch(/overflow-wrap:\s*anywhere/);

      const activeBody = ruleBody(COMPONENTS, active);
      expect(activeBody).toMatch(/border-color:\s*var\(--accent\)/);
      expect(activeBody).toMatch(/background:\s*var\(--surface-elevated\)/);

      const titleBody = ruleBody(COMPONENTS, title);
      expect(titleBody).toMatch(/min-width:\s*0/);
      expect(titleBody).toMatch(/overflow-wrap:\s*anywhere/);

      const badgeBody = ruleBody(COMPONENTS, badge);
      expect(badgeBody).toMatch(/background:\s*var\(--accent\)/);
      expect(badgeBody).toMatch(/color:\s*var\(--accent-text\)/);
      expect(badgeBody).toMatch(/border-radius:\s*var\(--radius-pill\)/);
      expect(badgeBody).toMatch(/font-size:\s*var\(--font-size-xs\)/);
    }
  });

  it("переносит действия на 320 px и не растягивает кнопку удаления", () => {
    for (const group of [
      ".book__actions",
      ".chapter__actions",
      ".chapter-view__actions",
      ".dictation__actions",
    ]) {
      const body = ruleBody(COMPONENTS, group);
      expect(body, `${group}: flex-перенос`).toMatch(/display:\s*flex/);
      expect(body, `${group}: flex-wrap`).toMatch(/flex-wrap:\s*wrap/);
      expect(body, `${group}: min-width`).toMatch(/min-width:\s*0/);
    }

    const actionButtons = [
      [".book__actions > .button", ".book__actions > .button.book__delete"],
      [
        ".chapter__actions > .button",
        ".chapter__actions > .button.chapter__delete",
      ],
    ] as const;
    for (const [button, deleteButton] of actionButtons) {
      expect(ruleBody(COMPONENTS, button)).toMatch(/flex:\s*1 1 auto/);
      expect(ruleBody(COMPONENTS, deleteButton)).toMatch(/flex:\s*0 0 auto/);
    }
  });

  it("оформляет инлайн-подтверждение удаления в едином стиле", () => {
    const confirmBody = ruleBody(COMPONENTS, ".book__confirm");
    expect(confirmBody).toMatch(/border:\s*1px solid var\(--danger\)/);
    expect(confirmBody).toMatch(/background:\s*var\(--danger-soft\)/);
    expect(confirmBody).toMatch(/border-radius:\s*var\(--radius\)/);
    const shared = cssRules(COMPONENTS).find((rule) =>
      selectorsOf(rule).includes(".book__confirm"),
    );
    expect(selectorsOf(shared as CssRule)).toContain(".chapter__confirm");
    expect(ruleBody(COMPONENTS, ".book__confirm-text")).toMatch(
      /color:\s*var\(--danger\)/,
    );
    expect(ruleBody(COMPONENTS, ".chapter__confirm-text")).toMatch(
      /color:\s*var\(--danger\)/,
    );
  });

  it("делает главу читаемой: заголовок, действия и блок текста", () => {
    const viewBody = ruleBody(COMPONENTS, ".chapter-view");
    expect(viewBody).toMatch(/border-radius:\s*var\(--radius-lg\)/);

    const titleBody = ruleBody(COMPONENTS, ".chapter-view__title");
    expect(titleBody).toMatch(/font-size:\s*var\(--font-size-xl\)/);
    expect(titleBody).toMatch(/font-weight:\s*var\(--font-weight-bold\)/);
    expect(titleBody).toMatch(/overflow-wrap:\s*anywhere/);

    const textBody = ruleBody(COMPONENTS, ".chapter-view__text");
    expect(textBody).toMatch(/white-space:\s*pre-wrap/);
    expect(textBody).toMatch(/overflow-wrap:\s*anywhere/);
    expect(textBody).toMatch(/line-height:/);
    expect(textBody).not.toMatch(/max-height|overflow:\s*hidden/);
  });

  it("оформляет вкладки и панели диктовки с явным активным состоянием", () => {
    const tabsBody = ruleBody(COMPONENTS, ".dictation__tabs");
    expect(tabsBody).toMatch(/background:\s*var\(--surface-muted\)/);

    const tabBody = ruleBody(COMPONENTS, ".dictation__tab");
    expect(tabBody).toMatch(/min-height:\s*var\(--tap-min\)/);
    expect(tabBody).toMatch(/min-width:\s*0/);

    const activeBody = ruleBody(
      COMPONENTS,
      '.dictation__tab[aria-selected="true"]',
    );
    expect(activeBody).toMatch(/border-color:\s*var\(--accent\)/);
    expect(activeBody).toMatch(/background:\s*var\(--surface-elevated\)/);
    expect(activeBody).toMatch(/color:\s*var\(--text\)/);
    expect(activeBody).toMatch(/inset 0 -2px 0 var\(--accent\)/);

    const panelBody = ruleBody(COMPONENTS, ".dictation__panel");
    expect(panelBody).toMatch(/display:\s*flex/);
    expect(panelBody).toMatch(/border-radius:\s*var\(--radius-lg\)/);
    expect(ruleBody(COMPONENTS, ".dictation__panel[hidden]")).toMatch(
      /display:\s*none/,
    );

    const variantBody = ruleBody(COMPONENTS, ".dictation__variant");
    expect(variantBody).toMatch(/min-height:\s*var\(--tap-min\)/);
    expect(ruleBody(COMPONENTS, ".dictation__actions > legend")).toMatch(
      /flex:\s*1 1 100%/,
    );
  });

  it("не использует жёстких цветов и переносит длинные подписи", () => {
    const css = stripComments(COMPONENTS);
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/iu);
    expect(css).not.toMatch(/\b(?:rgb|rgba|hsl|hsla)\(/iu);

    const buttonBody = ruleBody(COMPONENTS, ".button");
    expect(buttonBody).toMatch(/min-height:\s*var\(--tap-min\)/);
    expect(buttonBody).toMatch(/overflow-wrap:\s*anywhere/);

    expect(ruleBody(COMPONENTS, ".screen > *")).toMatch(/min-width:\s*0/);

    for (const selector of [
      ".book__title",
      ".chapter__title",
      ".chapter-view__title",
      ".dictation__chapter",
      ".dictation__result-title",
    ]) {
      expect(ruleBody(COMPONENTS, selector), selector).toMatch(
        /overflow-wrap:\s*anywhere/,
      );
    }
  });
});

describe("вёрстка экранов «Черновики», «Правка», «Предпросмотр», «Экспорт» и стартового", () => {
  it("оформляет карточки черновиков со статусами, целью и действиями", () => {
    const card = ruleBody(COMPONENTS, ".drafts__card");
    expect(card).toMatch(/border-radius:\s*var\(--radius-lg\)/);
    expect(card).toMatch(/background:\s*var\(--surface\)/);
    expect(card).toMatch(/box-shadow:\s*var\(--shadow-sm\)/);
    expect(card).toMatch(/overflow-wrap:\s*anywhere/);
    expect(card).toMatch(/transition:/);

    const head = ruleBody(COMPONENTS, ".drafts__head");
    expect(head).toMatch(/display:\s*flex/);
    expect(head).toMatch(/flex-wrap:\s*wrap/);
    expect(head).toMatch(/min-width:\s*0/);

    const status = ruleBody(COMPONENTS, ".drafts__status");
    expect(status).toMatch(/border-radius:\s*var\(--radius-pill\)/);
    expect(status).toMatch(/font-size:\s*var\(--font-size-sm\)/);
    expect(status).toMatch(/font-weight:\s*var\(--font-weight-semibold\)/);
    expect(status).toMatch(/overflow-wrap:\s*anywhere/);
    expect(ruleBody(COMPONENTS, ".drafts__status--unconfirmed")).toMatch(
      /background:\s*var\(--accent\)/,
    );
    expect(ruleBody(COMPONENTS, ".drafts__status--busy")).toMatch(
      /background:\s*var\(--accent-soft\)/,
    );
    expect(ruleBody(COMPONENTS, ".drafts__stage--busy")).toMatch(
      /color:\s*var\(--accent\)/,
    );
    expect(ruleBody(COMPONENTS, ".drafts__status--ready")).toMatch(
      /background:\s*var\(--success-soft\)/,
    );
    expect(ruleBody(COMPONENTS, ".drafts__stage--ready")).toMatch(
      /color:\s*var\(--success\)/,
    );
    expect(ruleBody(COMPONENTS, ".drafts__status--failed")).toMatch(
      /background:\s*var\(--danger-soft\)/,
    );
    expect(ruleBody(COMPONENTS, ".drafts__stage--failed")).toMatch(
      /color:\s*var\(--danger\)/,
    );
    expect(ruleBody(COMPONENTS, ".drafts__status--draft")).toMatch(
      /background:\s*var\(--surface-elevated\)/,
    );

    expect(ruleBody(COMPONENTS, ".drafts__target")).toMatch(
      /overflow-wrap:\s*anywhere/,
    );
    expect(ruleBody(COMPONENTS, ".drafts__preview")).toMatch(
      /overflow-wrap:\s*anywhere/,
    );

    const actions = ruleBody(COMPONENTS, ".drafts__actions");
    expect(actions).toMatch(/display:\s*flex/);
    expect(actions).toMatch(/flex-wrap:\s*wrap/);
    expect(actions).toMatch(/min-width:\s*0/);
    expect(ruleBody(COMPONENTS, ".drafts__actions > .button")).toMatch(
      /flex:\s*1 1 auto/,
    );

    const summary = ruleBody(COMPONENTS, ".drafts__summary");
    expect(summary).toMatch(/min-height:\s*var\(--tap-min\)/);
    expect(summary).toMatch(/min-width:\s*var\(--tap-min\)/);
    expect(ruleBody(COMPONENTS, ".drafts__summary:focus-visible")).toMatch(
      /outline:\s*var\(--focus-ring\)/,
    );
    const option = ruleBody(COMPONENTS, ".drafts__option");
    expect(option).toMatch(/min-height:\s*var\(--tap-min\)/);
    expect(option).toMatch(/overflow-wrap:\s*anywhere/);
    expect(ruleBody(COMPONENTS, ".drafts__option:focus-within")).toMatch(
      /outline:\s*var\(--focus-ring\)/,
    );
    const checked = ruleBody(COMPONENTS, ".drafts__option:has(input:checked)");
    expect(checked).toMatch(/border-color:\s*var\(--accent\)/);
    expect(checked).toMatch(/background:\s*var\(--accent-soft\)/);
  });

  it("оформляет вкладки, панели и состояние отправки правки", () => {
    const panel = ruleBody(COMPONENTS, ".edit__panel");
    expect(panel).toMatch(/border-radius:\s*var\(--radius-lg\)/);
    expect(panel).toMatch(/background:\s*var\(--surface\)/);
    expect(panel).toMatch(/box-shadow:\s*var\(--shadow-md\)/);
    expect(panel).toMatch(/min-width:\s*0/);
    expect(panel).toMatch(/overflow-wrap:\s*anywhere/);
    expect(ruleBody(COMPONENTS, ".edit__panel[hidden]")).toMatch(
      /display:\s*none/,
    );
    expect(ruleBody(COMPONENTS, ".edit__panel-title")).toMatch(
      /font-weight:\s*var\(--font-weight-bold\)/,
    );
    expect(ruleBody(COMPONENTS, ".edit__chapter")).toMatch(
      /overflow-wrap:\s*anywhere/,
    );
    expect(ruleBody(COMPONENTS, ".edit__hint")).toMatch(
      /overflow-wrap:\s*anywhere/,
    );

    const timer = ruleBody(COMPONENTS, ".edit__timer");
    expect(timer).toMatch(/background:\s*var\(--surface-muted\)/);
    expect(timer).toMatch(/font-variant-numeric:\s*tabular-nums/);
    expect(timer).toMatch(/font-weight:\s*var\(--font-weight-bold\)/);

    const sending = ruleBody(COMPONENTS, ".edit__sending");
    expect(sending).toMatch(/border-radius:\s*var\(--radius-lg\)/);
    expect(sending).toMatch(/box-shadow:\s*var\(--shadow-sm\)/);
  });

  it("оформляет блоки «до/после» и сохраняет прокрутку фрагмента", () => {
    const preview = ruleBody(COMPONENTS, ".edit-preview");
    expect(preview).toMatch(/border-radius:\s*var\(--radius-lg\)/);
    expect(preview).toMatch(/background:\s*var\(--surface\)/);
    expect(preview).toMatch(/box-shadow:\s*var\(--shadow-md\)/);
    expect(preview).toMatch(/overflow-wrap:\s*anywhere/);

    expect(ruleBody(COMPONENTS, ".edit-preview__title")).toMatch(
      /font-weight:\s*var\(--font-weight-bold\)/,
    );
    expect(ruleBody(COMPONENTS, ".edit-preview__summary")).toMatch(
      /overflow-wrap:\s*anywhere/,
    );
    expect(ruleBody(COMPONENTS, ".edit-preview__meta")).toMatch(
      /overflow-wrap:\s*anywhere/,
    );

    const part = ruleBody(COMPONENTS, ".edit-preview__fragment-part");
    expect(part).toMatch(/border-radius:\s*var\(--radius\)/);
    expect(part).toMatch(/background:\s*var\(--surface-muted\)/);
    expect(part).toMatch(/min-width:\s*0/);
    expect(ruleBody(COMPONENTS, ".edit-preview__fragment-part--before")).toMatch(
      /border-color:\s*var\(--border-strong\)/,
    );
    const after = ruleBody(COMPONENTS, ".edit-preview__fragment-part--after");
    expect(after).toMatch(/border-color:\s*var\(--success\)/);
    expect(after).toMatch(/background:\s*var\(--success-soft\)/);
    expect(
      ruleBody(
        COMPONENTS,
        ".edit-preview__fragment-part--after .edit-preview__fragment-title",
      ),
    ).toMatch(/color:\s*var\(--success\)/);

    const text = ruleBody(COMPONENTS, ".edit-preview__fragment-text");
    expect(text).toMatch(/white-space:\s*pre-wrap/);
    expect(text).toMatch(/max-height:[^;]+;/);
    expect(text).toMatch(/overflow-y:\s*auto/);
    expect(text).not.toMatch(/overflow:\s*hidden|text-overflow/);

    const actions = ruleBody(COMPONENTS, ".edit-preview__actions");
    expect(actions).toMatch(/display:\s*flex/);
    expect(actions).toMatch(/flex-wrap:\s*wrap/);
    expect(actions).toMatch(/min-width:\s*0/);
  });

  it("оформляет формы, варианты и квитанцию экспорта", () => {
    expect(ruleBody(COMPONENTS, ".export")).toMatch(/min-width:\s*0/);
    const group = ruleBody(COMPONENTS, ".export__group");
    expect(group).toMatch(/border-radius:\s*var\(--radius-lg\)/);
    expect(group).toMatch(/background:\s*var\(--surface\)/);
    expect(group).toMatch(/box-shadow:\s*var\(--shadow-sm\)/);
    expect(group).toMatch(/min-width:\s*0/);
    expect(group).toMatch(/overflow-wrap:\s*anywhere/);
    expect(ruleBody(COMPONENTS, ".export__summary")).toMatch(
      /overflow-wrap:\s*anywhere/,
    );

    const options = ruleBody(COMPONENTS, ".export__options");
    expect(options).toMatch(/flex-wrap:\s*wrap/);
    expect(options).toMatch(/min-width:\s*0/);
    const option = ruleBody(COMPONENTS, ".export__option");
    expect(option).toMatch(/min-height:\s*var\(--tap-min\)/);
    expect(option).toMatch(/overflow-wrap:\s*anywhere/);
    expect(ruleBody(COMPONENTS, ".export__option:focus-within")).toMatch(
      /outline:\s*var\(--focus-ring\)/,
    );
    const checked = ruleBody(COMPONENTS, ".export__option:has(input:checked)");
    expect(checked).toMatch(/border-color:\s*var\(--accent\)/);
    expect(checked).toMatch(/background:\s*var\(--accent-soft\)/);

    const result = ruleBody(COMPONENTS, ".export__result");
    expect(result).toMatch(/border-radius:\s*var\(--radius-lg\)/);
    expect(result).toMatch(/box-shadow:\s*var\(--shadow-md\)/);
    expect(result).toMatch(/overflow-wrap:\s*anywhere/);
    expect(ruleBody(COMPONENTS, ".export__result--sent")).toMatch(
      /border-color:\s*var\(--success\)/,
    );
    expect(ruleBody(COMPONENTS, ".export__result--sent")).toMatch(
      /background:\s*var\(--success-soft\)/,
    );
    expect(ruleBody(COMPONENTS, ".export__result--empty")).toMatch(
      /border-style:\s*dashed/,
    );
    const file = ruleBody(COMPONENTS, ".export__result-file");
    expect(file).toMatch(/border-radius:\s*var\(--radius-sm\)/);
    expect(file).toMatch(/background:\s*var\(--surface-muted\)/);
    expect(file).toMatch(/overflow-wrap:\s*anywhere/);
    expect(ruleBody(COMPONENTS, ".export__result-text")).toMatch(
      /overflow-wrap:\s*anywhere/,
    );
  });

  it("оформляет стартовый экран в стиле карточек", () => {
    const start = ruleBody(COMPONENTS, ".open-from-bot");
    expect(start).toMatch(/border-radius:\s*var\(--radius-lg\)/);
    expect(start).toMatch(/background:\s*var\(--surface\)/);
    expect(start).toMatch(/box-shadow:\s*var\(--shadow-md\)/);
    expect(start).toMatch(/text-align:\s*center/);
    expect(start).toMatch(/overflow-wrap:\s*anywhere/);
    expect(ruleBody(COMPONENTS, ".open-from-bot__text")).toMatch(
      /line-height:\s*var\(--line-height\)/,
    );
  });

  it("переносит длинные подписи и держит зоны нажатия ≥44 px на всех экранах", () => {
    for (const selector of [
      ".drafts__status",
      ".drafts__stage",
      ".drafts__target",
      ".drafts__preview",
      ".drafts__full-text",
      ".drafts__option",
      ".edit__chapter",
      ".edit__hint",
      ".edit__panel-title",
      ".edit-preview__title",
      ".edit-preview__summary",
      ".edit-preview__meta",
      ".edit-preview__fragment-text",
      ".export__summary",
      ".export__result",
      ".export__result-file",
      ".export__result-text",
      ".open-from-bot",
    ]) {
      expect(ruleBody(COMPONENTS, selector), selector).toMatch(
        /overflow-wrap:\s*anywhere/,
      );
    }

    for (const selector of [
      ".button",
      ".field__control",
      ".edit__tab",
      ".drafts__summary",
      ".drafts__option",
      ".export__option",
    ]) {
      expect(ruleBody(COMPONENTS, selector), selector).toMatch(
        /min-height:\s*var\(--tap-min\)/,
      );
    }
  });
});

describe("переходы, микро-анимации и reduced-motion", () => {
  it("плавно показывает экран, карточки и списки за ≤250 ms", () => {
    expect(LIGHT_VARS["--motion-enter-y"]).toBeDefined();
    expect(LIGHT_VARS["--motion-press-scale"]).toBeDefined();
    const baseDuration = LIGHT_VARS["--transition-base"];
    expect(baseDuration).toMatch(/^\d+ms$/u);
    const durationMs = Number.parseInt(baseDuration ?? "", 10);
    expect(durationMs).toBeGreaterThan(0);
    expect(durationMs).toBeLessThanOrEqual(250);

    const css = stripComments(COMPONENTS);
    expect(css).toMatch(
      /@keyframes enter-up\s*\{\s*from\s*\{[^}]*opacity:\s*0;[^}]*transform:\s*translateY\(var\(--motion-enter-y\)\);[^}]*\}\s*to\s*\{[^}]*opacity:\s*1;[^}]*transform:\s*none;[^}]*\}/su,
    );
    expect(css).not.toMatch(/animation-delay\s*:/u);

    const entryRules = cssRules(COMPONENTS).filter((rule) =>
      /animation:\s*enter-up\b/u.test(rule.body),
    );
    const animatedSelectors = entryRules.flatMap(selectorsOf);
    for (const selector of [
      ".screen",
      ".card",
      ".book",
      ".chapter",
      ".drafts__card",
      ".state",
      ".books__list",
      ".chapters__list",
      ".drafts__list",
    ]) {
      expect(animatedSelectors, `нет появления для ${selector}`).toContain(
        selector,
      );
    }
    for (const rule of entryRules) {
      expect(rule.body).toMatch(
        /animation:\s*enter-up var\(--transition-base\) var\(--ease-standard\)/u,
      );
    }
  });

  it("добавляет отклик нажатия, переходы вкладок/полей/тостов и раскрытие details", () => {
    expect(ruleBody(COMPONENTS, ".button:active:not(:disabled)")).toMatch(
      /transform:\s*translateY\([^)]*\)\s*scale\(var\(--motion-press-scale\)\)/u,
    );
    expect(ruleBody(COMPONENTS, ".header__back:active")).toMatch(
      /transform:\s*translateY\([^)]*\)\s*scale\(var\(--motion-press-scale\)\)/u,
    );
    expect(
      ruleBody(COMPONENTS, ".dictation__tab:active:not(:disabled)"),
    ).toMatch(/transform:\s*scale\(var\(--motion-press-scale\)\)/u);
    expect(ruleBody(COMPONENTS, ".edit__tab:active:not(:disabled)")).toMatch(
      /transform:\s*scale\(var\(--motion-press-scale\)\)/u,
    );
    expect(ruleBody(COMPONENTS, ".drafts__summary:active")).toMatch(
      /transform:\s*scale\(var\(--motion-press-scale\)\)/u,
    );

    expect(ruleBody(COMPONENTS, ".dictation__tab")).toMatch(
      /transition:[\s\S]*transform/u,
    );
    expect(ruleBody(COMPONENTS, ".field__control")).toMatch(
      /transition:[\s\S]*color/u,
    );
    expect(ruleBody(COMPONENTS, ".toast")).toMatch(/transition:/u);
    expect(ruleBody(COMPONENTS, ".toast")).toMatch(
      /animation:\s*toast-in var\(--transition-base\)/u,
    );

    const css = stripComments(COMPONENTS);
    expect(css).toMatch(/@keyframes details-reveal\s*\{/u);
    const detailsSelectors = cssRules(COMPONENTS)
      .filter((rule) => /animation:\s*details-reveal\b/u.test(rule.body))
      .flatMap(selectorsOf);
    expect(detailsSelectors).toContain(".drafts__details[open] > :not(summary)");
    expect(detailsSelectors).toContain(".drafts__picker[open] > :not(summary)");
  });

  it("в prefers-reduced-motion отключает движение и масштаб, оставляя индикатор загрузки", () => {
    const globalStart = GLOBAL.indexOf("@media (prefers-reduced-motion: reduce)");
    expect(globalStart).toBeGreaterThan(-1);
    const globalReduced = stripComments(GLOBAL.slice(globalStart));
    expect(globalReduced).toMatch(/animation:\s*none\s*!important/u);
    expect(globalReduced).toMatch(/transition:\s*none\s*!important/u);
    expect(globalReduced).toMatch(/transform:\s*none\s*!important/u);

    const componentsStart = COMPONENTS.indexOf(
      "@media (prefers-reduced-motion: reduce)",
    );
    expect(componentsStart).toBeGreaterThan(-1);
    const componentsReduced = stripComments(COMPONENTS.slice(componentsStart));

    for (const selector of [
      ".button:active:not(:disabled)",
      ".header__back:active",
      ".dictation__tab:active:not(:disabled)",
      ".edit__tab:active:not(:disabled)",
      ".drafts__summary:active",
    ]) {
      expect(componentsReduced, selector).toContain(selector);
    }
    expect(componentsReduced).toMatch(/transform:\s*none/u);

    for (const selector of [
      ".screen",
      ".card",
      ".book",
      ".chapter",
      ".drafts__card",
      ".state",
      ".books__list",
      ".chapters__list",
      ".drafts__list",
      ".toast",
      ".drafts__details[open] > :not(summary)",
      ".drafts__picker[open] > :not(summary)",
    ]) {
      expect(componentsReduced, selector).toContain(selector);
    }
    expect(componentsReduced).toMatch(
      /\.button__spinner,\s*\.loading__skeleton-line\s*\{[^}]*animation:\s*none/su,
    );
    expect(componentsReduced).toMatch(
      /\.loading__skeleton-line\s*\{[^}]*background:\s*var\(--surface-muted\)/su,
    );

    // Понятный индикатор загрузки остаётся: статичные полосы и подпись.
    expect(COMPONENTS).toMatch(/\.loading__label\s*\{/u);
    expect(componentsReduced).not.toMatch(
      /\.loading__label\s*\{[^}]*display:\s*none/u,
    );
    expect(componentsReduced).not.toMatch(
      /\.loading__label\s*\{[^}]*opacity:\s*0\b/u,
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
