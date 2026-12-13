#!/usr/bin/env python3
"""Проверка DOCX независимым читателем (OOXML + python-docx).

Запуск: python3 verify-docx.py <файл.docx> [<файл.docx> …]
Печатает zip-целостность, число частей, well-formed XML, обязательные части,
стили и начало текста. `xml=ok` печатается только после разбора всех XML-частей;
ошибка разбора, битый zip, отсутствие обязательной части и сбой python-docx
попадают в строку файла, а не в необработанную трассировку.

Код возврата: 0 — все файлы прошли, 1 — хотя бы один файл с проблемой,
2 — нет зависимости python-docx. LibreOffice Writer эта проверка не заменяет
(ручной шаг оператора, §12.2 отчёта пилота).
"""
import sys
import xml.etree.ElementTree as ET
import zipfile

try:
    import docx
except ImportError:
    print("нужен python-docx: pip install python-docx", file=sys.stderr)
    sys.exit(2)

REQUIRED_PARTS = ("[Content_Types].xml", "word/document.xml")


def verify(path):
    """Проверяет один файл; возвращает (успех, строки для печати)."""
    problems = []
    parts_count = 0
    zip_ok = False
    xml_ok = False
    required_ok = False

    try:
        with zipfile.ZipFile(path) as archive:
            broken_member = archive.testzip()
            parts = archive.namelist()
            parts_count = len(parts)
            zip_ok = broken_member is None
            if not zip_ok:
                problems.append(f"zip: повреждена часть {broken_member}")

            missing = [part for part in REQUIRED_PARTS if part not in parts]
            required_ok = not missing
            if missing:
                problems.append(f"required: нет частей {', '.join(missing)}")

            parse_error = None
            for part in parts:
                if part.endswith((".xml", ".rels")):
                    try:
                        ET.fromstring(archive.read(part))
                    except ET.ParseError as error:
                        parse_error = f"{part}: {error}"
                        break
            xml_ok = parse_error is None
            if parse_error is not None:
                problems.append(f"xml: {parse_error}")
    except (OSError, zipfile.BadZipFile) as error:
        problems.append(f"zip: {type(error).__name__}: {error}")

    styles = None
    preview = None
    docx_ok = False
    if zip_ok and required_ok:
        try:
            document = docx.Document(path)
            styles = sorted(
                {p.style.name for p in document.paragraphs if p.text.strip()}
            )
            preview = " | ".join(p.text for p in document.paragraphs if p.text.strip())
            docx_ok = True
        except Exception as error:  # noqa: BLE001 — нужен любой сбой читателя
            problems.append(f"python-docx: {type(error).__name__}: {error}")

    status = (
        f"{path}: zip={'ok' if zip_ok else 'FAIL'}, parts={parts_count}, "
        f"xml={'ok' if xml_ok else 'FAIL'}, "
        f"required={'ok' if required_ok else 'FAIL'}, "
        f"docx={'ok' if docx_ok else 'FAIL'}"
    )
    lines = [status]
    if styles is not None:
        lines.append(f"  styles={styles}")
    if preview is not None:
        lines.append(f"  text[:120]= {preview[:120]}")
    for problem in problems:
        lines.append(f"  problem: {problem}")
    return not problems, lines


def main(paths):
    if not paths:
        print("укажите хотя бы один .docx", file=sys.stderr)
        return 1
    failed = False
    for path in paths:
        ok, lines = verify(path)
        for line in lines:
            print(line)
        failed = failed or not ok
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
