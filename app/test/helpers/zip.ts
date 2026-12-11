/**
 * Разбор ZIP-контейнера DOCX и проверка XML без внешних зависимостей.
 *
 * Тест обязан доказать, что файл — валидный OOXML-архив: распаковать его и
 * прочитать `word/document.xml`. `unzip` и LibreOffice в гейтах недоступны,
 * поэтому здесь минимальный читатель центрального каталога ZIP (`stored` и
 * `deflate`) поверх `node:zlib`. Этого хватает для небольших документов `docx`.
 */
import { inflateRawSync } from "node:zlib";

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_MIN_LENGTH = 22;
const MAX_COMMENT_LENGTH = 0xffff;

/** Сжатые данные и метод из центрального каталога. */
interface ZipRecord {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function findEndOfCentralDirectory(archive: Uint8Array): number {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const firstPossible = Math.max(0, archive.byteLength - EOCD_MIN_LENGTH - MAX_COMMENT_LENGTH);
  for (let offset = archive.byteLength - EOCD_MIN_LENGTH; offset >= firstPossible; offset -= 1) {
    if (view.getUint32(offset, true) === EOCD_SIGNATURE) {
      return offset;
    }
  }
  throw new Error("DOCX: не найден конец центрального каталога ZIP");
}

function readRecords(archive: Uint8Array): ZipRecord[] {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const eocd = findEndOfCentralDirectory(archive);
  const entries = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const records: ZipRecord[] = [];

  for (let index = 0; index < entries; index += 1) {
    if (view.getUint32(offset, true) !== CENTRAL_SIGNATURE) {
      throw new Error(`DOCX: повреждён центральный каталог на записи ${index}`);
    }
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);
    const nameBytes = archive.subarray(offset + 46, offset + 46 + nameLength);
    records.push({
      name: decoder.decode(nameBytes),
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return records;
}

function readEntry(archive: Uint8Array, record: ZipRecord): Uint8Array {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const local = record.localHeaderOffset;
  if (view.getUint32(local, true) !== LOCAL_SIGNATURE) {
    throw new Error(`DOCX: повреждён локальный заголовок «${record.name}»`);
  }
  const nameLength = view.getUint16(local + 26, true);
  const extraLength = view.getUint16(local + 28, true);
  const start = local + 30 + nameLength + extraLength;
  const compressed = archive.subarray(start, start + record.compressedSize);
  if (record.method === 0) {
    return compressed;
  }
  if (record.method === 8) {
    const inflated = inflateRawSync(compressed);
    if (inflated.byteLength !== record.uncompressedSize) {
      throw new Error(`DOCX: размер «${record.name}» не совпал после распаковки`);
    }
    return new Uint8Array(inflated);
  }
  throw new Error(`DOCX: неподдерживаемый метод сжатия ${record.method}`);
}

/** Распаковывает архив: имя части → байты. */
export function readZipEntries(archive: Uint8Array): Map<string, Uint8Array> {
  const entries = new Map<string, Uint8Array>();
  for (const record of readRecords(archive)) {
    if (entries.has(record.name)) {
      throw new Error(`DOCX: повторяющаяся часть «${record.name}»`);
    }
    entries.set(record.name, readEntry(archive, record));
  }
  return entries;
}

/** Текст части архива как UTF-8; невалидная кодировка — ошибка теста. */
export function readZipText(archive: Uint8Array, name: string): string {
  const entries = readZipEntries(archive);
  const data = entries.get(name);
  if (data === undefined) {
    throw new Error(`DOCX: нет обязательной части «${name}»`);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(data);
}

/**
 * Минимальная проверка well-formed XML: теги парные, вложенность корректна,
 * ровно один корневой элемент, атрибуты в кавычках. Не полный парсер, но
 * ловит обрезанный или склеенный XML, который LibreOffice считает повреждённым.
 */
export function assertWellFormedXml(xml: string, label = "XML"): void {
  const source = xml
    .replace(/<\?[\s\S]*?\?>/gu, "")
    .replace(/<!--[\s\S]*?-->/gu, "")
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/gu, "");
  const tag = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[A-Za-z_][\w:.-]*\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/gu;
  const stack: string[] = [];
  let rootCount = 0;
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = tag.exec(source)) !== null) {
    const text = source.slice(cursor, match.index);
    if (text.includes("<")) {
      throw new Error(`${label}: некорректный тег рядом с «${text.slice(0, 40)}»`);
    }
    cursor = match.index + match[0].length;
    const [, closing, name, , selfClosing] = match;
    if (name === undefined) {
      throw new Error(`${label}: тег без имени`);
    }
    if (closing === "/") {
      const expected = stack.pop();
      if (expected !== name) {
        throw new Error(`${label}: закрыт «${name}», ожидался «${expected ?? "корень"}»`);
      }
      continue;
    }
    if (stack.length === 0) {
      rootCount += 1;
    }
    if (selfClosing !== "/") {
      stack.push(name);
    }
  }

  if (source.slice(cursor).includes("<")) {
    throw new Error(`${label}: незакрытый тег в конце документа`);
  }
  if (stack.length > 0) {
    throw new Error(`${label}: не закрыты теги ${stack.join(", ")}`);
  }
  if (rootCount !== 1) {
    throw new Error(`${label}: ожидался один корневой элемент, найдено ${rootCount}`);
  }
}

/** Абзац `word/document.xml`: стиль заголовка (`Heading1`/`Heading2`) и текст. */
export interface DocxParagraph {
  style: string | null;
  text: string;
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&amp;/gu, "&");
}

/** Текст параграфов в порядке документа: заголовки и абзацы рукописи. */
export function docxParagraphs(documentXml: string): DocxParagraph[] {
  const paragraphs: DocxParagraph[] = [];
  const paragraph = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/gu;
  for (const match of documentXml.matchAll(paragraph)) {
    const body = match[1] ?? "";
    const styleMatch = /<w:pStyle\s+w:val="([^"]+)"/u.exec(body);
    const text = [...body.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/gu)]
      .map((part) => unescapeXml(part[1] ?? ""))
      .join("");
    paragraphs.push({ style: styleMatch?.[1] ?? null, text });
  }
  return paragraphs;
}
