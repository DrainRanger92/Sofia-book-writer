/**
 * Разбор артефактов деплоя (T-021) для офлайн-гейтов (T-028).
 *
 * В среде гейтов нет `docker` и `caddy`, поэтому конфигурация проверяется как
 * структура, а не как текст: минимальный YAML-парсер (блоки, списки, скаляры,
 * flow-массивы), токенизатор Caddyfile и разбор стадий Dockerfile. Каждая
 * проверка — чистая функция «файл → список проблем»: тест подаёт настоящий файл
 * и заведомо испорченную копию, поэтому гейт не может быть вакуумным.
 *
 * **Это подмножество форматов, а не их реализация.** Парсеры понимают только
 * перечисленные ниже конструкции и не заменяют `docker compose config` и
 * `caddy validate`. Поэтому критерий №6 T-021 («конфигурация проверена
 * статически») офлайн-гейтом не доказан: настоящие инструменты запускает
 * opt-in `npm run test:deploy` (`SOFIA_DEPLOY_TOOLS=1`,
 * `test/deploy-tools.test.ts`) на машине с Docker, а живое развёртывание и
 * HTTPS подтверждает T-023.
 *
 * Ограничения парсеров (сознательно, без внешних зависимостей):
 * - YAML: поддерживаются только блочные mapping/sequence, скаляры и flow-массивы
 *   скаляров. Нет anchors/aliases, flow-mapping (`{a: b}`), блочных скаляров
 *   (`|`, `>`) и inline-комментариев после значения (`restart: unless-stopped #
 *   …` попадёт в значение) — такой файл нужно переписать в поддерживаемом виде;
 * - Caddyfile: токенизатор разбирает блоки и кавычки, но не знает списка
 *   директив и их аргументов, поэтому опечатка в необязательной директиве
 *   (`encode`, `header`, `tls`) пройдёт незамеченной;
 * - Dockerfile: инструкции читаются построчно (с продолжениями через `\`), но
 *   не исполняются; `HEALTHCHECK` сравнивается как текст.
 * Синтаксис и семантику целиком принимают только `docker compose config` и
 * `caddy validate`; офлайн-гейт проверяет инварианты артефактов без сети и
 * Docker.
 *
 * Один источник истины для проверок: `test/deploy-config.test.ts` только
 * вызывает функции и утверждает, что проблем нет (или что они есть).
 */

export type YamlValue = string | YamlValue[] | YamlMap;

export interface YamlMap {
  [key: string]: YamlValue;
}

interface SourceLine {
  indent: number;
  text: string;
}

interface ParserState {
  lines: SourceLine[];
  index: number;
}

/** Строки без пустых строк и комментариев; отступ считается по пробелам. */
function sourceLines(source: string): SourceLine[] {
  const lines: SourceLine[] = [];
  for (const raw of source.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }
    lines.push({ indent: raw.length - raw.trimStart().length, text: trimmed });
  }
  return lines;
}

/** Позиция `:`, после которого пробел или конец строки (ключ YAML-объекта). */
function keySeparatorIndex(text: string): number {
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted || char !== ":") {
      continue;
    }
    const next = text[index + 1];
    if (next === undefined || next === " ") {
      return index;
    }
  }
  return -1;
}

function splitFlowItems(text: string): string[] {
  const items: string[] = [];
  let current = "";
  let quoted = false;
  let depth = 0;
  for (const char of text) {
    if (char === '"') {
      quoted = !quoted;
    }
    if (!quoted) {
      if (char === "[" || char === "{") {
        depth += 1;
      }
      if (char === "]" || char === "}") {
        depth -= 1;
      }
      if (char === "," && depth === 0) {
        items.push(current);
        current = "";
        continue;
      }
    }
    current += char;
  }
  if (current.trim() !== "") {
    items.push(current);
  }
  return items.map((item) => item.trim()).filter((item) => item !== "");
}

function parseScalar(raw: string): YamlValue {
  const text = raw.trim();
  if (text.startsWith("[") && text.endsWith("]")) {
    return splitFlowItems(text.slice(1, -1)).map((item) => parseScalar(item));
  }
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    return text.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  return text;
}

function parseBlock(state: ParserState, indent: number): YamlValue {
  const line = state.lines[state.index];
  if (line === undefined) {
    throw new Error("YAML: неожиданный конец файла");
  }
  if (line.indent !== indent) {
    throw new Error(`YAML: отступ ${line.indent} вместо ${indent} в строке «${line.text}»`);
  }
  if (line.text.startsWith("- ")) {
    return parseSequence(state, indent);
  }
  return parseMapping(state, indent);
}

function parseSequence(state: ParserState, indent: number): YamlValue[] {
  const items: YamlValue[] = [];
  for (;;) {
    const line = state.lines[state.index];
    if (line === undefined || line.indent !== indent || !line.text.startsWith("- ")) {
      return items;
    }
    const rest = line.text.slice(2).trim();
    if (rest === "" || keySeparatorIndex(rest) >= 0) {
      throw new Error(`YAML: поддерживаются только скалярные элементы списка: «${line.text}»`);
    }
    items.push(parseScalar(rest));
    state.index += 1;
  }
}

function parseMapping(state: ParserState, indent: number): YamlMap {
  const result: YamlMap = {};
  for (;;) {
    const line = state.lines[state.index];
    if (line === undefined || line.indent !== indent || line.text.startsWith("- ")) {
      return result;
    }
    const separator = keySeparatorIndex(line.text);
    if (separator < 0) {
      throw new Error(`YAML: ожидался ключ в строке «${line.text}»`);
    }
    const key = line.text.slice(0, separator).trim();
    const rest = line.text.slice(separator + 1).trim();
    state.index += 1;
    if (rest !== "") {
      result[key] = parseScalar(rest);
      continue;
    }
    const next = state.lines[state.index];
    result[key] = next !== undefined && next.indent > indent ? parseBlock(state, next.indent) : "";
  }
}

export function parseYaml(source: string): YamlMap {
  const lines = sourceLines(source);
  const first = lines[0];
  if (first === undefined) {
    return {};
  }
  const state: ParserState = { lines, index: 0 };
  const parsed = parseBlock(state, first.indent);
  if (state.index !== lines.length) {
    throw new Error(`YAML: не разобрана строка «${lines[state.index]?.text ?? ""}»`);
  }
  if (!isMap(parsed)) {
    throw new Error("YAML: ожидался объект верхнего уровня");
  }
  return parsed;
}

export function isMap(value: YamlValue | undefined): value is YamlMap {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asMap(value: YamlValue | undefined): YamlMap | undefined {
  return isMap(value) ? value : undefined;
}

export function asString(value: YamlValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function stringList(value: YamlValue | undefined): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function describeValue(value: YamlValue | undefined): string {
  if (value === undefined) {
    return "нет";
  }
  return isMap(value) ? "объект" : Array.isArray(value) ? "список" : `«${value}»`;
}

interface Checker {
  problems: string[];
}

function expectEquals(checker: Checker, actual: YamlValue | undefined, expected: string, label: string): void {
  if (actual !== expected) {
    checker.problems.push(`${label}: ожидалось «${expected}», получено ${describeValue(actual)}`);
  }
}

function expectContains(checker: Checker, list: string[], expected: string, label: string): void {
  if (!list.includes(expected)) {
    checker.problems.push(`${label}: нет «${expected}»`);
  }
}

function isInterpolation(value: string): boolean {
  return /^\$\{[A-Z][A-Z0-9_]*(?::[^}]*)?\}$/.test(value.trim());
}

/** Проверка `docker-compose.yml`: сервисы, healthcheck, volumes, ротация логов. */
export function checkCompose(source: string): string[] {
  const checker: Checker = { problems: [] };
  let root: YamlMap;
  try {
    root = parseYaml(source);
  } catch (error) {
    return [`docker-compose.yml: YAML не разобран: ${error instanceof Error ? error.message : String(error)}`];
  }

  const services = asMap(root["services"]);
  if (services === undefined) {
    return ["docker-compose.yml: нет секции services"];
  }
  for (const name of ["app", "db", "caddy"]) {
    if (asMap(services[name]) === undefined) {
      checker.problems.push(`services.${name}: сервис отсутствует`);
    }
  }

  const app = asMap(services["app"]);
  const db = asMap(services["db"]);
  const caddy = asMap(services["caddy"]);

  if (app !== undefined) {
    expectEquals(checker, app["restart"], "unless-stopped", "app.restart");
    expectContains(checker, stringList(app["env_file"]), ".env", "app.env_file");
    expectContains(checker, stringList(app["volumes"]), "app-data:/data", "app.volumes");
    expectContains(checker, stringList(app["expose"]), "3000", "app.expose");

    const environment = asMap(app["environment"]);
    const audioDir = asString(environment?.["AUDIO_DIR"]);
    const exportDir = asString(environment?.["EXPORT_DIR"]);
    if (audioDir === undefined || !audioDir.startsWith("/data/")) {
      checker.problems.push(`app.environment.AUDIO_DIR: ожидался каталог в /data, получено ${audioDir ?? "нет"}`);
    }
    if (exportDir === undefined || !exportDir.startsWith("/data/")) {
      checker.problems.push(`app.environment.EXPORT_DIR: ожидался каталог в /data, получено ${exportDir ?? "нет"}`);
    }

    const healthcheck = asMap(app["healthcheck"]);
    const healthcheckCommand = stringList(healthcheck?.["test"]).join(" ");
    if (!healthcheckCommand.includes("/ready")) {
      checker.problems.push("app.healthcheck: healthcheck должен проверять /ready");
    }
    const dependsOn = asMap(app["depends_on"]);
    expectEquals(
      checker,
      asString(asMap(dependsOn?.["db"])?.["condition"]),
      "service_healthy",
      "app.depends_on.db.condition",
    );
    const build = asMap(app["build"]);
    expectEquals(checker, asString(build?.["context"]), "..", "app.build.context");
    expectEquals(checker, asString(build?.["dockerfile"]), "deploy/Dockerfile", "app.build.dockerfile");
  }

  if (db !== undefined) {
    expectEquals(checker, db["image"], "postgres:16-alpine", "db.image");
    expectEquals(checker, db["restart"], "unless-stopped", "db.restart");
    expectContains(
      checker,
      stringList(db["volumes"]),
      "db-data:/var/lib/postgresql/data",
      "db.volumes",
    );
    const healthcheckCommand = stringList(asMap(db["healthcheck"])?.["test"]).join(" ");
    if (!healthcheckCommand.includes("pg_isready")) {
      checker.problems.push("db.healthcheck: ожидался pg_isready");
    }
    const environment = asMap(db["environment"]);
    for (const key of ["POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD"]) {
      const value = asString(environment?.[key]);
      if (value === undefined || !isInterpolation(value)) {
        checker.problems.push(`db.environment.${key}: значение должно быть ссылкой на deploy/.env`);
      }
    }
  }

  if (caddy !== undefined) {
    expectEquals(checker, caddy["restart"], "unless-stopped", "caddy.restart");
    const ports = stringList(caddy["ports"]);
    expectContains(checker, ports, "80:80", "caddy.ports");
    expectContains(checker, ports, "443:443", "caddy.ports");
    const volumes = stringList(caddy["volumes"]);
    expectContains(checker, volumes, "./Caddyfile:/etc/caddy/Caddyfile:ro", "caddy.volumes");
    expectContains(checker, volumes, "caddy-data:/data", "caddy.volumes");
    expectContains(checker, volumes, "caddy-config:/config", "caddy.volumes");
    const domain = asString(asMap(caddy["environment"])?.["APP_DOMAIN"]);
    if (domain === undefined || !domain.includes("APP_DOMAIN")) {
      checker.problems.push("caddy.environment.APP_DOMAIN: ожидалась подстановка из deploy/.env");
    }
  }

  for (const [name, service] of Object.entries(services)) {
    const map = asMap(service);
    if (map === undefined) {
      continue;
    }
    const logging = asMap(map["logging"]);
    expectEquals(checker, asString(logging?.["driver"]), "json-file", `services.${name}.logging.driver`);
    const options = asMap(logging?.["options"]);
    if (asString(options?.["max-size"]) === undefined || asString(options?.["max-file"]) === undefined) {
      checker.problems.push(`services.${name}.logging.options: нужна ротация max-size/max-file`);
    }
  }

  const volumes = asMap(root["volumes"]) ?? {};
  for (const name of ["app-data", "db-data", "caddy-data", "caddy-config"]) {
    if (!(name in volumes)) {
      checker.problems.push(`volumes.${name}: том не объявлен`);
    }
  }

  return checker.problems;
}

export interface DockerStage {
  name: string;
  body: string[];
}

/** Стадии Dockerfile: `FROM … AS name` и строки между ними. */
export function dockerStages(source: string): DockerStage[] {
  const stages: DockerStage[] = [];
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim();
    const match = /^FROM\s+(\S+)(?:\s+AS\s+(\S+))?$/i.exec(line);
    if (match !== null) {
      stages.push({ name: match[2] ?? "", body: [] });
      continue;
    }
    const current = stages[stages.length - 1];
    current?.body.push(line);
  }
  return stages;
}

/** Инструкция с продолжениями через `\`: строка и её хвост. */
function instructionBlock(body: string[], name: string): string | undefined {
  const start = body.findIndex((line) => new RegExp(`^${name}\\b`, "i").test(line));
  if (start < 0) {
    return undefined;
  }
  const parts: string[] = [];
  for (let index = start; index < body.length; index += 1) {
    const line = body[index] ?? "";
    parts.push(line);
    if (!line.endsWith("\\")) {
      break;
    }
  }
  return parts.join("\n");
}

/**
 * Команда `HEALTHCHECK … CMD` runtime-стадии без обёртки. Тот же текст, что
 * перекрывает `healthcheck.test` в compose; паритет проверяет
 * `checkHealthcheckParity`, чтобы команды не разошлись при правке одного файла.
 */
export function dockerHealthcheckCommand(source: string): string | undefined {
  const stages = dockerStages(source);
  const runtime = stages.find((stage) => stage.name === "runtime") ?? stages[stages.length - 1];
  const block = runtime === undefined ? undefined : instructionBlock(runtime.body, "HEALTHCHECK");
  if (block === undefined) {
    return undefined;
  }
  const singleLine = block.replace(/\\\r?\n\s*/g, " ");
  return /\bCMD\s+(.+)$/is.exec(singleLine)?.[1]?.trim();
}

/** Команда healthcheck приложения из `docker-compose.yml` (общая форма `test`). */
export function composeHealthcheckCommand(source: string): string | undefined {
  const app = asMap(asMap(parseYaml(source)["services"])?.["app"]);
  const command = stringList(asMap(app?.["healthcheck"])?.["test"]).slice(1).join(" ");
  return command === "" ? undefined : command;
}

const normalizeHealthcheck = (text: string): string =>
  text.replace(/["']/gu, "").replace(/\s+/gu, " ").trim();

/**
 * Контракт healthcheck: команда записана и в образе, и в compose, потому что
 * `healthcheck.test` compose **перекрывает** `HEALTHCHECK` Dockerfile. Без
 * паритета правка одной копии оставила бы вторую с устаревшей командой —
 * контейнер проверял бы не тот endpoint. Мутация любой из копий обязана давать
 * проблему (мутационная проверка — в `test/deploy-config.test.ts`).
 */
export function checkHealthcheckParity(
  composeSource: string,
  dockerfileSource: string,
): string[] {
  const problems: string[] = [];
  let composeCommand: string | undefined;
  try {
    composeCommand = composeHealthcheckCommand(composeSource);
  } catch (error) {
    return [
      `docker-compose.yml: YAML не разобран: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
  const imageCommand = dockerHealthcheckCommand(dockerfileSource);
  if (composeCommand === undefined) {
    problems.push("docker-compose.yml: нет healthcheck.test у сервиса app");
  }
  if (imageCommand === undefined) {
    problems.push("Dockerfile: нет HEALTHCHECK в runtime-стадии");
  }
  if (composeCommand === undefined || imageCommand === undefined) {
    return problems;
  }
  if (normalizeHealthcheck(composeCommand) !== normalizeHealthcheck(imageCommand)) {
    problems.push(
      `healthcheck: команда compose не совпадает с HEALTHCHECK образа: «${normalizeHealthcheck(
        composeCommand,
      )}» ≠ «${normalizeHealthcheck(imageCommand)}»`,
    );
  }
  return problems;
}

/** Проверка `Dockerfile`: стадии, production-зависимости, non-root, `/ready`. */
export function checkDockerfile(source: string): string[] {
  const problems: string[] = [];
  const stages = dockerStages(source);
  if (stages.length < 3) {
    problems.push(`Dockerfile: нужен multi-stage, найдено стадий ${stages.length}`);
  }

  const named = (name: string): DockerStage | undefined => stages.find((stage) => stage.name === name);
  const build = named("build");
  const deps = named("deps");
  const runtime = named("runtime") ?? stages[stages.length - 1];

  if (build === undefined) {
    problems.push("Dockerfile: нет стадии build");
  } else {
    const body = build.body.join("\n");
    if (!/^RUN\s+npm ci\b/m.test(body)) {
      problems.push("build: ожидался npm ci");
    }
    if (!/^RUN\s+npm run build\b/m.test(body)) {
      problems.push("build: ожидался npm run build (backend + vite)");
    }
  }

  if (deps === undefined) {
    problems.push("Dockerfile: нет стадии deps");
  } else if (!/^RUN\s+npm ci --omit=dev\b/m.test(deps.body.join("\n"))) {
    problems.push("deps: runtime-зависимости должны ставиться npm ci --omit=dev");
  }

  if (runtime === undefined) {
    problems.push("Dockerfile: нет runtime-стадии");
    return problems;
  }

  const runtimeBody = runtime.body.join("\n");
  if (!runtime.body.some((line) => /^USER\s+node$/i.test(line))) {
    problems.push("runtime: образ должен работать от непривилегированного USER node");
  }
  if (runtime.body.some((line) => /^USER\s+(root|0)$/i.test(line))) {
    problems.push("runtime: запуск от root запрещён");
  }
  if (!/^COPY --from=deps \/app\/node_modules \.\/node_modules$/m.test(runtimeBody)) {
    problems.push("runtime: node_modules должны копироваться из deps (без devDependencies)");
  }
  if (/^RUN\s+npm ci\b/m.test(runtimeBody)) {
    problems.push("runtime: установка зависимостей в runtime-стадии не нужна");
  }
  if (!/^CMD \["node", "dist\/index\.js"\]$/m.test(runtimeBody)) {
    problems.push("runtime: CMD должен запускать node dist/index.js");
  }

  const healthcheck = dockerHealthcheckCommand(source);
  if (healthcheck === undefined || !healthcheck.includes("/ready")) {
    problems.push("runtime: нет HEALTHCHECK на /ready");
  }

  for (const stage of stages) {
    const body = stage.body.join("\n");
    if (/^(COPY|ADD)\s+\.\s/m.test(body)) {
      problems.push(`${stage.name || "стадия"}: COPY . копирует .env и node_modules — нужны явные пути`);
    }
    if (/^(COPY|ADD)\s+.*\.env\b/m.test(body)) {
      problems.push(`${stage.name || "стадия"}: .env не должен попадать в образ`);
    }
  }

  return problems;
}

export interface CaddyNode {
  tokens: string[];
  children: CaddyNode[];
  line: number;
}

function tokenizeCaddyLine(text: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quoted = false;
  for (const char of text) {
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && /\s/u.test(char)) {
      if (current !== "") {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (quoted) {
    throw new Error(`Caddyfile: незакрытая кавычка в строке «${text}»`);
  }
  if (current !== "") {
    tokens.push(current);
  }
  return tokens;
}

/** Разбор Caddyfile в дерево блоков: директива = токены + вложенные блоки. */
export function parseCaddyfile(source: string): CaddyNode[] {
  const roots: CaddyNode[] = [];
  const stack: CaddyNode[] = [];
  source.split(/\r?\n/).forEach((raw, index) => {
    const text = raw.trim();
    if (text === "" || text.startsWith("#")) {
      return;
    }
    if (text === "}") {
      if (stack.pop() === undefined) {
        throw new Error(`Caddyfile: лишняя «}» в строке ${index + 1}`);
      }
      return;
    }
    const opensBlock = text.endsWith("{");
    const body = opensBlock ? text.slice(0, -1).trim() : text;
    const node: CaddyNode = { tokens: tokenizeCaddyLine(body), children: [], line: index + 1 };
    const parent = stack[stack.length - 1];
    (parent === undefined ? roots : parent.children).push(node);
    if (opensBlock) {
      stack.push(node);
    }
  });
  if (stack.length > 0) {
    throw new Error("Caddyfile: не закрыт блок");
  }
  return roots;
}

function childNamed(node: CaddyNode | undefined, name: string): CaddyNode | undefined {
  return node?.children.find((child) => child.tokens[0] === name);
}

function parseSeconds(value: string | undefined): number | undefined {
  const match = /^(\d+)(ms|s|m|h)$/u.exec(value ?? "");
  if (match === null) {
    return undefined;
  }
  const amount = Number(match[1]);
  const unit = match[2];
  return unit === "ms" ? amount / 1000 : unit === "s" ? amount : unit === "m" ? amount * 60 : amount * 3600;
}

function parseSize(value: string | undefined): number | undefined {
  const match = /^(\d+)(B|KB|MB|GB)$/u.exec(value ?? "");
  if (match === null) {
    return undefined;
  }
  const amount = Number(match[1]);
  const unit = match[2];
  return amount * (unit === "B" ? 1 : unit === "KB" ? 1024 : unit === "MB" ? 1024 * 1024 : 1024 * 1024 * 1024);
}

const CADDY_TIMEOUT_FLOOR_SEC = 240;
const CADDY_BODY_LIMIT_BYTES = 21 * 1024 * 1024;

/** Проверка `Caddyfile`: ACME, редирект, прокси, лимит тела, таймауты, HSTS. */
export function checkCaddyfile(source: string): string[] {
  const problems: string[] = [];
  let roots: CaddyNode[];
  try {
    roots = parseCaddyfile(source);
  } catch (error) {
    return [`Caddyfile: не разобран: ${error instanceof Error ? error.message : String(error)}`];
  }

  const global = roots.find((node) => node.tokens.length === 0);
  const timeouts = childNamed(childNamed(global, "servers"), "timeouts");
  for (const name of ["read_body", "write"]) {
    const seconds = parseSeconds(childNamed(timeouts, name)?.tokens[1]);
    if (seconds === undefined || seconds < CADDY_TIMEOUT_FLOOR_SEC) {
      problems.push(
        `Caddyfile: servers.timeouts.${name} должен быть не меньше ${CADDY_TIMEOUT_FLOOR_SEC}s`,
      );
    }
  }

  const httpSite = roots.find((node) => node.tokens[0]?.startsWith("http://") === true);
  const redirect = childNamed(httpSite, "redir");
  const redirectArgs = redirect?.tokens.slice(1) ?? [];
  if (httpSite === undefined) {
    problems.push("Caddyfile: нет сайта http:// для редиректа на HTTPS");
  } else if (
    !redirectArgs.some((arg) => arg.includes("https://")) ||
    !redirectArgs.includes("permanent")
  ) {
    problems.push("Caddyfile: http-сайт должен отдавать permanent-редирект на https://");
  }

  const site = roots.find(
    (node) =>
      node.tokens.length > 0 &&
      node.tokens[0]?.includes("{$APP_DOMAIN}") === true &&
      node.tokens[0]?.startsWith("http://") !== true &&
      node.tokens[0]?.startsWith("https://") !== true,
  );
  if (site === undefined) {
    problems.push("Caddyfile: нет сайта {$APP_DOMAIN}");
    return problems;
  }

  const tls = childNamed(site, "tls");
  const acme =
    tls !== undefined &&
    (childNamed(tls, "issuer")?.tokens.slice(1).includes("acme") === true ||
      tls.tokens.slice(1).includes("acme"));
  if (!acme) {
    problems.push("Caddyfile: нет ACME-issuer для TLS");
  }

  const bodyLimit = parseSize(childNamed(childNamed(site, "request_body"), "max_size")?.tokens[1]);
  if (bodyLimit !== CADDY_BODY_LIMIT_BYTES) {
    problems.push(`Caddyfile: request_body.max_size должен быть 21MB, получено ${bodyLimit ?? "нет"}`);
  }

  const headers = childNamed(site, "header");
  const headerValue = (name: string): string | undefined =>
    headers?.children.find((child) => child.tokens[0]?.toLowerCase() === name)?.tokens[1];
  const hsts = /max-age=(\d+)/u.exec(headerValue("strict-transport-security") ?? "");
  if (hsts === null || Number(hsts[1]) < 31_536_000) {
    problems.push("Caddyfile: нужен Strict-Transport-Security max-age не меньше года");
  }
  if (headerValue("x-content-type-options") !== "nosniff") {
    problems.push("Caddyfile: нужен X-Content-Type-Options: nosniff");
  }
  if (headerValue("referrer-policy") !== "no-referrer") {
    problems.push("Caddyfile: нужен Referrer-Policy: no-referrer");
  }
  if (!(headerValue("permissions-policy") ?? "").includes("microphone=(self)")) {
    problems.push("Caddyfile: нужен Permissions-Policy: microphone=(self)");
  }
  // TMA открывается во фрейме Telegram Web; DENY сломал бы мини-приложение.
  if ((headerValue("x-frame-options") ?? "").toUpperCase().includes("DENY")) {
    problems.push("Caddyfile: X-Frame-Options: DENY сломает TMA в Telegram Web");
  }

  const proxy = childNamed(site, "reverse_proxy");
  if (proxy?.tokens[1] !== "app:3000") {
    problems.push("Caddyfile: reverse_proxy должен вести на app:3000");
  }
  const transport = childNamed(proxy, "transport");
  if (transport?.tokens[1] !== "http") {
    problems.push("Caddyfile: у reverse_proxy нужен transport http с таймаутами");
  }
  for (const name of ["read_timeout", "write_timeout"]) {
    const seconds = parseSeconds(childNamed(transport, name)?.tokens[1]);
    if (seconds === undefined || seconds < CADDY_TIMEOUT_FLOOR_SEC) {
      problems.push(
        `Caddyfile: reverse_proxy.transport.http.${name} должен быть не меньше ${CADDY_TIMEOUT_FLOOR_SEC}s`,
      );
    }
  }

  return problems;
}

/**
 * Обязательные переменные шаблона — ровно набор критерия T-021:
 * `APP_DOMAIN`, `POSTGRES_*`, `TELEGRAM_BOT_TOKEN`, `GEMINI_API_KEY`,
 * `GROQ_API_KEY`, `DATABASE_URL`, `TMA_PUBLIC_URL`.
 */
const DEPLOY_ENV_REQUIRED_KEYS = [
  "APP_DOMAIN",
  "POSTGRES_DB",
  "POSTGRES_USER",
  "POSTGRES_PASSWORD",
  "TELEGRAM_BOT_TOKEN",
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "DATABASE_URL",
  "TMA_PUBLIC_URL",
] as const;

/**
 * Допустимые, но не обязательные переменные: `DATABASE_SSL` нужен только
 * оператору managed Postgres (раздел 3 runbook), поэтому его отсутствие в
 * шаблоне не ошибка, а посторонняя переменная — ошибка.
 */
const DEPLOY_ENV_OPTIONAL_KEYS = ["DATABASE_SSL"] as const;

const DEPLOY_ENV_ALLOWED_KEYS: readonly string[] = [
  ...DEPLOY_ENV_REQUIRED_KEYS,
  ...DEPLOY_ENV_OPTIONAL_KEYS,
];

/** Проверка `deploy/.env.example`: обязательный набор, допустимые имена, пустые значения. */
export function checkDeployEnvExample(source: string): string[] {
  const problems: string[] = [];
  const assignments = source.split(/\r?\n/).filter((line) => /^[A-Z][A-Z0-9_]*=/.test(line));
  const keys = assignments.map((line) => line.slice(0, line.indexOf("=")));
  for (const key of DEPLOY_ENV_REQUIRED_KEYS) {
    if (!keys.includes(key)) {
      problems.push(`.env.example: нет переменной ${key}`);
    }
  }
  for (const key of keys) {
    if (!DEPLOY_ENV_ALLOWED_KEYS.includes(key)) {
      problems.push(`.env.example: переменная ${key} не входит в deploy-набор`);
    }
  }
  for (const line of assignments) {
    const value = line.slice(line.indexOf("=") + 1);
    if (value !== "") {
      problems.push(`.env.example: ${line.slice(0, line.indexOf("="))} должна быть пустой`);
    }
  }
  return problems;
}

/**
 * Права файла с секретами: только владелец читает и пишет (`0600`). Функция
 * отделена от `statSync`, чтобы тест мог доказать проверку на временном файле:
 * `0644` обязан дать проблему, иначе гейт вакуумен (файла `deploy/.env` в
 * репозитории нет).
 */
export function checkSecretFileMode(mode: number): string[] {
  const permissions = mode & 0o777;
  if (permissions !== 0o600) {
    return [`deploy/.env: права ${permissions.toString(8).padStart(3, "0")} вместо 600`];
  }
  return [];
}

/**
 * Утверждение, что критерий №6 T-021 уже доказан (офлайн-гейтом или вообще).
 * Правило docs-гейтов — не проверять формулировки, поэтому запрет оформлен
 * негативной проверкой: runbook вправе переписать абзац про ограничения, но не
 * вправе объявить критерий закрытым. `(?:\s)не\s` перед словом снимает
 * отрицание («офлайн-гейтом **не** доказан» — допустимо).
 */
const CRITERION_6_CLAIM = /№\s*6[\s\S]{0,200}?(доказан|закрыт|выполнен|подтверждён)/giu;

/**
 * Проверка runbook `deploy/README.md`: DNS, порты, BotFather, запуск, бэкап,
 * откат. Якоря — команды, пути и контрактные идентификаторы (`HEALTHCHECK`,
 * `healthcheck.test`, `npm run test:deploy`, `test/helpers/deploy.ts`), а не
 * формулировки: runbook можно переписать, не ломая гейт (замечание ревью).
 */
export function checkDeployReadme(source: string): string[] {
  const problems: string[] = [];
  const required: ReadonlyArray<{ name: string; pattern: RegExp }> = [
    { name: "DNS-записи A/AAAA", pattern: /A\/AAAA/u },
    { name: "открытые порты 80/tcp и 443/tcp", pattern: /80\/tcp/u },
    { name: "порт 443/tcp", pattern: /443\/tcp/u },
    { name: "BotFather", pattern: /BotFather/u },
    { name: "BotFather /setdomain", pattern: /\/setdomain/u },
    { name: "TMA_PUBLIC_URL", pattern: /TMA_PUBLIC_URL/u },
    { name: "запуск docker compose up -d --build", pattern: /docker compose up -d --build/u },
    { name: "миграции при старте", pattern: /(миграци|runMigrations)/u },
    { name: "проверка /health", pattern: /\/health/u },
    { name: "проверка /ready", pattern: /\/ready/u },
    { name: "проверка curl", pattern: /curl/u },
    { name: "статус контейнеров docker compose ps", pattern: /docker compose ps/u },
    { name: "логи docker compose logs", pattern: /docker compose logs/u },
    { name: "ротация логов", pattern: /ротаци/iu },
    { name: "обновление", pattern: /^##+\s.*Обновление/mu },
    { name: "бэкап pg_dump", pattern: /pg_dump/u },
    { name: "восстановление psql", pattern: /psql/u },
    { name: "откат", pattern: /^##+\s.*Откат/mu },
    { name: "откат на голосового бота", pattern: /голосов/iu },
    { name: "остановка Caddy", pattern: /docker compose stop caddy/u },
    { name: "Troubleshooting", pattern: /Troubleshooting/u },
    { name: "static-проверка docker compose config", pattern: /docker compose config/u },
    { name: "static-проверка в отдельном каталоге", pattern: /mktemp -d/u },
    { name: "предупреждение не трогать боевой deploy/.env", pattern: /боевым `deploy\/\.env`/u },
    { name: "проверка caddy validate", pattern: /caddy:2-alpine\s+caddy validate/u },
    { name: "APP_DOMAIN для caddy validate", pattern: /docker run[^\n]*-e APP_DOMAIN=/u },
    { name: "код редиректа 301 (permanent)", pattern: /301/u },
    { name: "DATABASE_SSL для managed Postgres", pattern: /DATABASE_SSL/u },
    { name: "права 0600 на deploy/.env", pattern: /chmod 600/u },
    // T-028: офлайн-гейт — подмножество форматов и не подменяет настоящие
    // инструменты. Якоря ниже — идентификаторы контракта, а не фразы: путь к
    // ограничениям парсеров, сам opt-in тест, скрипт и номер критерия.
    { name: "ограничения парсеров test/helpers/deploy.ts", pattern: /test\/helpers\/deploy\.ts/u },
    { name: "opt-in тест test/deploy-tools.test.ts", pattern: /test\/deploy-tools\.test\.ts/u },
    { name: "критерий №6 T-021", pattern: /критери[йя]\s*№\s*6/u },
    { name: "opt-in гейт npm run test:deploy", pattern: /npm run test:deploy/u },
    // Compose перекрывает HEALTHCHECK образа, поэтому команда записана в двух
    // файлах; runbook называет оба идентификатора.
    { name: "HEALTHCHECK образа", pattern: /HEALTHCHECK/u },
    { name: "healthcheck.test в compose", pattern: /healthcheck\.test/u },
  ];
  for (const { name, pattern } of required) {
    if (!pattern.test(source)) {
      problems.push(`deploy/README.md: нет раздела/команды «${name}»`);
    }
  }
  // Негативная проверка вместо якоря на фразу «не доказан»: любое утверждение,
  // что критерий №6 уже доказан/закрыт/выполнен, — ошибка runbook.
  for (const match of source.matchAll(CRITERION_6_CLAIM)) {
    const claim = match[1] ?? "";
    const claimIndex = (match.index ?? 0) + match[0].length - claim.length;
    const before = source.slice(match.index ?? 0, claimIndex);
    if (!/(?:^|\s)не\s/u.test(before)) {
      problems.push(
        "deploy/README.md: критерий №6 T-021 не должен объявляться доказанным офлайн-гейтом",
      );
      break;
    }
  }
  // `cp .env.example .env` уместен только в §3 и во временном каталоге §4;
  // `rm .env` в каталоге деплоя удалил бы боевые секреты.
  if (/(^|\n)\s*rm\s+\.env\s*(\r?\n|$)/u.test(source)) {
    problems.push("deploy/README.md: удаление боевого deploy/.env командой rm .env недопустимо");
  }
  return problems;
}
