"""
Lecteur / écrivain Excel (.xlsx, .xls) et CSV autonome en Python standard
(sans dépendance externe, sur le modèle de `docx_writer.py`).

- Écriture `.xlsx` conforme OOXML (ECMA-376) : multi-onglets, en-têtes stylés
  aux couleurs CICADA (#025359), ligne d'exemple grisée, volet figé, largeurs
  de colonnes, onglet masqué `Listes` et validations de données (listes déroulantes).
- Lecture `.xlsx` (OOXML), `.xls` (BIFF8 OLE2 / Excel 2003 XML / ZIP renommé)
  et `.csv` (UTF-8 BOM / Windows-1252, auto-détection `;`, `,`, tabulation).
"""
from __future__ import annotations

import csv
import datetime as _dt
import io
import re
import struct
import xml.etree.ElementTree as ET
import zipfile
from dataclasses import dataclass, field
from typing import Any

# Espaces de noms OOXML SpreadsheetML
MAIN_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
PKG_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
CT_NS = 'http://schemas.openxmlformats.org/package/2006/content-types'
DC_NS = 'http://purl.org/dc/elements/1.1/'
CP_NS = 'http://schemas.openxmlformats.org/package/2006/metadata/core-properties'
DCTERMS_NS = 'http://purl.org/dc/terms/'
XSI_NS = 'http://www.w3.org/2001/XMLSchema-instance'

# Palette CICADA
CICADA_PRIMARY = '025359'
CICADA_SECONDARY = '2D6E73'
CICADA_EXAMPLE_BG = 'F4F6F5'
CICADA_ALT_BG = 'F6FAF8'
CICADA_BANNER_BG = 'E8F4EE'
CICADA_BORDER = 'D2DFDA'
CICADA_GRAY = '746F6E'
CICADA_TEXT = '222222'

EXCEL_MAX_CELL_CHARS = 32767
OLE2_MAGIC = b'\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1'
ZIP_MAGIC = b'PK\x03\x04'

# Styles prédéfinis (indices dans cellXfs de xl/styles.xml)
STYLE_DEFAULT = 0
STYLE_HEADER_REQUIRED = 1
STYLE_HEADER_OPTIONAL = 2
STYLE_DATA = 3
STYLE_DATA_ALT = 4
STYLE_EXAMPLE = 5
STYLE_TITLE = 6
STYLE_HEADING = 7
STYLE_BOLD = 8
STYLE_HINT = 9

# Identifiants numFmt standards Excel correspondant à des dates (ECMA-376 §18.8.30)
_BUILTIN_DATE_NUMFMTS = frozenset({14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47})
_RE_COL_LETTERS = re.compile(r'^([A-Za-z]+)')
_RE_SHEET_INVALID = re.compile(r'[:\\/?*\[\]]')


def _sanitize_xml_text(text: str) -> str:
    cleaned = ''.join(
        ch for ch in text
        if ch in ('\t', '\n', '\r') or ord(ch) >= 0x20
    )
    if len(cleaned) > EXCEL_MAX_CELL_CHARS:
        cleaned = cleaned[:EXCEL_MAX_CELL_CHARS]
    return cleaned


def col_index_to_letter(idx: int) -> str:
    """Convertit un indice 1-based (1 -> 'A', 27 -> 'AA')."""
    if idx < 1:
        raise ValueError(f'Indice de colonne invalide: {idx}')
    letters: list[str] = []
    n = idx
    while n > 0:
        n, rem = divmod(n - 1, 26)
        letters.append(chr(65 + rem))
    return ''.join(reversed(letters))


def col_letter_to_index(letters: str) -> int:
    """Convertit un nom de colonne Excel ('A' -> 0, 'AA' -> 26)."""
    res = 0
    for ch in letters.upper():
        if 'A' <= ch <= 'Z':
            res = res * 26 + (ord(ch) - 64)
    return max(res - 1, 0)


def _safe_sheet_name(name: str, existing: set[str]) -> str:
    base = _RE_SHEET_INVALID.sub('_', str(name or 'Feuille').strip()) or 'Feuille'
    base = base.strip("'")[:31] or 'Feuille'
    candidate = base
    n = 2
    while candidate.lower() in existing:
        suffix = f' ({n})'
        candidate = f'{base[:31 - len(suffix)]}{suffix}'
        n += 1
    existing.add(candidate.lower())
    return candidate


@dataclass
class _DataValidationSpec:
    sqref: str
    formula1: str
    prompt_title: str = ''
    prompt: str = ''
    error_title: str = 'Valeur non reconnue'
    error: str = 'Choisissez une valeur dans la liste déroulante.'
    allow_blank: bool = True
    error_style: str = 'warning'


@dataclass
class _SheetData:
    name: str
    hidden: bool = False
    freeze_header: bool = False
    col_widths: list[float] = field(default_factory=list)
    rows: list[tuple[list[tuple[Any, int]], float | None]] = field(default_factory=list)
    validations: list[_DataValidationSpec] = field(default_factory=list)
    auto_filter_ref: str | None = None


class SimpleXlsxBuilder:
    """Constructeur minimal et conforme OOXML pour un classeur Excel (.xlsx)."""

    def __init__(self, title: str = 'Zonages réglementaires', created_iso: str = '') -> None:
        self.title = title
        self.created_iso = created_iso or _dt.datetime.now(_dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
        self._sheets: list[_SheetData] = []
        self._sheet_names_lower: set[str] = set()
        self._shared_strings: list[str] = []
        self._shared_index: dict[str, int] = {}

    def add_sheet(
        self,
        name: str,
        *,
        hidden: bool = False,
        freeze_header: bool = True,
        col_widths: list[float] | None = None,
    ) -> _SheetData:
        safe = _safe_sheet_name(name, self._sheet_names_lower)
        sheet = _SheetData(
            name=safe,
            hidden=hidden,
            freeze_header=freeze_header,
            col_widths=list(col_widths or []),
        )
        self._sheets.append(sheet)
        return sheet

    def append_row(
        self,
        sheet: _SheetData,
        values: list[Any],
        *,
        style: int = STYLE_DATA,
        styles: list[int] | None = None,
        height: float | None = None,
    ) -> int:
        cells: list[tuple[Any, int]] = []
        for idx, val in enumerate(values):
            st = styles[idx] if styles and idx < len(styles) else style
            cells.append((val, st))
        sheet.rows.append((cells, height))
        return len(sheet.rows)

    def add_list_validation(
        self,
        sheet: _SheetData,
        *,
        col_idx_1based: int,
        start_row: int,
        end_row: int,
        formula1: str,
        prompt_title: str = '',
        prompt: str = '',
        error_style: str = 'warning',
    ) -> None:
        col_let = col_index_to_letter(col_idx_1based)
        sqref = f'{col_let}{start_row}:{col_let}{end_row}'
        sheet.validations.append(
            _DataValidationSpec(
                sqref=sqref,
                formula1=formula1,
                prompt_title=prompt_title,
                prompt=prompt,
                error_style=error_style,
            )
        )

    def _intern_string(self, text: str) -> int:
        clean = _sanitize_xml_text(text)
        existing = self._shared_index.get(clean)
        if existing is not None:
            return existing
        idx = len(self._shared_strings)
        self._shared_strings.append(clean)
        self._shared_index[clean] = idx
        return idx

    def _build_worksheet_xml(self, sheet: _SheetData, is_first_visible: bool) -> bytes:
        ws = ET.Element(f'{{{MAIN_NS}}}worksheet')

        # 1. sheetViews
        views = ET.SubElement(ws, f'{{{MAIN_NS}}}sheetViews')
        sv_attrib: dict[str, str] = {'workbookViewId': '0'}
        if is_first_visible:
            sv_attrib['tabSelected'] = '1'
        sv = ET.SubElement(views, f'{{{MAIN_NS}}}sheetView', sv_attrib)
        if sheet.freeze_header:
            ET.SubElement(
                sv,
                f'{{{MAIN_NS}}}pane',
                {
                    'ySplit': '1',
                    'topLeftCell': 'A2',
                    'activePane': 'bottomLeft',
                    'state': 'frozen',
                },
            )

        # 2. sheetFormatPr
        ET.SubElement(ws, f'{{{MAIN_NS}}}sheetFormatPr', {'defaultRowHeight': '18'})

        # 3. cols
        if sheet.col_widths:
            cols_el = ET.SubElement(ws, f'{{{MAIN_NS}}}cols')
            for idx, width in enumerate(sheet.col_widths, start=1):
                ET.SubElement(
                    cols_el,
                    f'{{{MAIN_NS}}}col',
                    {
                        'min': str(idx),
                        'max': str(idx),
                        'width': f'{max(float(width), 6.0):.2f}',
                        'customWidth': '1',
                    },
                )

        # 4. sheetData
        sd = ET.SubElement(ws, f'{{{MAIN_NS}}}sheetData')
        for r_idx, (cells, height) in enumerate(sheet.rows, start=1):
            r_attrib: dict[str, str] = {'r': str(r_idx)}
            if height is not None:
                r_attrib['ht'] = f'{height:.1f}'
                r_attrib['customHeight'] = '1'
            row_el = ET.SubElement(sd, f'{{{MAIN_NS}}}row', r_attrib)
            for c_idx, (val, st) in enumerate(cells, start=1):
                ref = f'{col_index_to_letter(c_idx)}{r_idx}'
                if val is None or val == '':
                    if st != STYLE_DEFAULT:
                        ET.SubElement(row_el, f'{{{MAIN_NS}}}c', {'r': ref, 's': str(st)})
                    continue
                if isinstance(val, bool):
                    s_idx = self._intern_string('Oui' if val else 'Non')
                    c_el = ET.SubElement(row_el, f'{{{MAIN_NS}}}c', {'r': ref, 't': 's', 's': str(st)})
                    ET.SubElement(c_el, f'{{{MAIN_NS}}}v').text = str(s_idx)
                elif isinstance(val, (int, float)):
                    c_el = ET.SubElement(row_el, f'{{{MAIN_NS}}}c', {'r': ref, 's': str(st)})
                    ET.SubElement(c_el, f'{{{MAIN_NS}}}v').text = str(val)
                else:
                    s_idx = self._intern_string(str(val))
                    c_el = ET.SubElement(row_el, f'{{{MAIN_NS}}}c', {'r': ref, 't': 's', 's': str(st)})
                    ET.SubElement(c_el, f'{{{MAIN_NS}}}v').text = str(s_idx)

        # 5. autoFilter
        if sheet.auto_filter_ref:
            ET.SubElement(ws, f'{{{MAIN_NS}}}autoFilter', {'ref': sheet.auto_filter_ref})

        # 6. dataValidations
        if sheet.validations:
            dvs = ET.SubElement(
                ws,
                f'{{{MAIN_NS}}}dataValidations',
                {'count': str(len(sheet.validations))},
            )
            for dv in sheet.validations:
                dv_attrib: dict[str, str] = {
                    'type': 'list',
                    'allowBlank': '1' if dv.allow_blank else '0',
                    'showInputMessage': '1',
                    'showErrorMessage': '1',
                    'errorStyle': dv.error_style,
                    'sqref': dv.sqref,
                }
                if dv.prompt_title:
                    dv_attrib['promptTitle'] = _sanitize_xml_text(dv.prompt_title)[:32]
                if dv.prompt:
                    dv_attrib['prompt'] = _sanitize_xml_text(dv.prompt)[:255]
                if dv.error_title:
                    dv_attrib['errorTitle'] = _sanitize_xml_text(dv.error_title)[:32]
                if dv.error:
                    dv_attrib['error'] = _sanitize_xml_text(dv.error)[:255]
                dv_el = ET.SubElement(dvs, f'{{{MAIN_NS}}}dataValidation', dv_attrib)
                ET.SubElement(dv_el, f'{{{MAIN_NS}}}formula1').text = dv.formula1

        return ET.tostring(ws, encoding='utf-8', xml_declaration=True)

    def _build_shared_strings_xml(self) -> bytes:
        sst = ET.Element(
            f'{{{MAIN_NS}}}sst',
            {
                'count': str(len(self._shared_strings)),
                'uniqueCount': str(len(self._shared_strings)),
            },
        )
        for text in self._shared_strings:
            si = ET.SubElement(sst, f'{{{MAIN_NS}}}si')
            t_el = ET.SubElement(si, f'{{{MAIN_NS}}}t')
            if text.startswith(' ') or text.endswith(' ') or '\n' in text or '  ' in text:
                t_el.set('{http://www.w3.org/XML/1998/namespace}space', 'preserve')
            t_el.text = text
        return ET.tostring(sst, encoding='utf-8', xml_declaration=True)

    @staticmethod
    def _build_styles_xml() -> bytes:
        return (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
            f'<styleSheet xmlns="{MAIN_NS}">'
            '<fonts count="6">'
            f'<font><sz val="10"/><color rgb="FF{CICADA_TEXT}"/><name val="Calibri"/></font>'
            '<font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>'
            f'<font><i/><sz val="10"/><color rgb="FF{CICADA_GRAY}"/><name val="Calibri"/></font>'
            f'<font><b/><sz val="14"/><color rgb="FF{CICADA_PRIMARY}"/><name val="Calibri"/></font>'
            f'<font><b/><sz val="11"/><color rgb="FF{CICADA_PRIMARY}"/><name val="Calibri"/></font>'
            f'<font><b/><sz val="10"/><color rgb="FF{CICADA_TEXT}"/><name val="Calibri"/></font>'
            '</fonts>'
            '<fills count="7">'
            '<fill><patternFill patternType="none"/></fill>'
            '<fill><patternFill patternType="gray125"/></fill>'
            f'<fill><patternFill patternType="solid"><fgColor rgb="FF{CICADA_PRIMARY}"/><bgColor indexed="64"/></patternFill></fill>'
            f'<fill><patternFill patternType="solid"><fgColor rgb="FF{CICADA_SECONDARY}"/><bgColor indexed="64"/></patternFill></fill>'
            f'<fill><patternFill patternType="solid"><fgColor rgb="FF{CICADA_EXAMPLE_BG}"/><bgColor indexed="64"/></patternFill></fill>'
            f'<fill><patternFill patternType="solid"><fgColor rgb="FF{CICADA_ALT_BG}"/><bgColor indexed="64"/></patternFill></fill>'
            f'<fill><patternFill patternType="solid"><fgColor rgb="FF{CICADA_BANNER_BG}"/><bgColor indexed="64"/></patternFill></fill>'
            '</fills>'
            '<borders count="2">'
            '<border><left/><right/><top/><bottom/><diagonal/></border>'
            '<border>'
            f'<left style="thin"><color rgb="FF{CICADA_BORDER}"/></left>'
            f'<right style="thin"><color rgb="FF{CICADA_BORDER}"/></right>'
            f'<top style="thin"><color rgb="FF{CICADA_BORDER}"/></top>'
            f'<bottom style="thin"><color rgb="FF{CICADA_BORDER}"/></bottom>'
            '<diagonal/>'
            '</border>'
            '</borders>'
            '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
            '<cellXfs count="10">'
            # 0: default
            '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1">'
            '<alignment vertical="top" wrapText="1"/></xf>'
            # 1: header required
            '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
            '<alignment horizontal="left" vertical="center" wrapText="1"/></xf>'
            # 2: header optional
            '<xf numFmtId="0" fontId="1" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
            '<alignment horizontal="left" vertical="center" wrapText="1"/></xf>'
            # 3: data normal
            '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1">'
            '<alignment vertical="top" wrapText="1"/></xf>'
            # 4: data alt
            '<xf numFmtId="0" fontId="0" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
            '<alignment vertical="top" wrapText="1"/></xf>'
            # 5: example row
            '<xf numFmtId="0" fontId="2" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
            '<alignment vertical="top" wrapText="1"/></xf>'
            # 6: title banner
            '<xf numFmtId="0" fontId="3" fillId="6" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1">'
            '<alignment horizontal="left" vertical="center" wrapText="1"/></xf>'
            # 7: section heading
            '<xf numFmtId="0" fontId="4" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1">'
            '<alignment horizontal="left" vertical="center" wrapText="1"/></xf>'
            # 8: bold text
            '<xf numFmtId="0" fontId="5" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1">'
            '<alignment vertical="top" wrapText="1"/></xf>'
            # 9: hint/italic text
            '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1">'
            '<alignment vertical="top" wrapText="1"/></xf>'
            '</cellXfs>'
            '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
            '</styleSheet>'
        ).encode('utf-8')

    def to_bytes(self) -> bytes:
        ET.register_namespace('', MAIN_NS)
        ET.register_namespace('r', REL_NS)

        # Construire d'abord les feuilles pour peupler sharedStrings
        sheet_xmls: list[bytes] = []
        first_visible_done = False
        for sheet in self._sheets:
            is_first = not sheet.hidden and not first_visible_done
            if is_first:
                first_visible_done = True
            sheet_xmls.append(self._build_worksheet_xml(sheet, is_first_visible=is_first))

        # workbook.xml & workbook.xml.rels
        wb = ET.Element(f'{{{MAIN_NS}}}workbook')
        sheets_el = ET.SubElement(wb, f'{{{MAIN_NS}}}sheets')
        wb_rels = ET.Element(f'{{{PKG_REL_NS}}}Relationships')
        ct = ET.Element(f'{{{CT_NS}}}Types')
        ET.SubElement(
            ct,
            f'{{{CT_NS}}}Default',
            {'Extension': 'rels', 'ContentType': 'application/vnd.openxmlformats-package.relationships+xml'},
        )
        ET.SubElement(
            ct,
            f'{{{CT_NS}}}Default',
            {'Extension': 'xml', 'ContentType': 'application/xml'},
        )
        ET.SubElement(
            ct,
            f'{{{CT_NS}}}Override',
            {
                'PartName': '/xl/workbook.xml',
                'ContentType': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
            },
        )
        ET.SubElement(
            ct,
            f'{{{CT_NS}}}Override',
            {
                'PartName': '/xl/styles.xml',
                'ContentType': 'application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml',
            },
        )
        ET.SubElement(
            ct,
            f'{{{CT_NS}}}Override',
            {
                'PartName': '/xl/sharedStrings.xml',
                'ContentType': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml',
            },
        )
        ET.SubElement(
            ct,
            f'{{{CT_NS}}}Override',
            {
                'PartName': '/docProps/core.xml',
                'ContentType': 'application/vnd.openxmlformats-package.core-properties+xml',
            },
        )

        for idx, sheet in enumerate(self._sheets, start=1):
            rid = f'rId{idx}'
            attrib = {
                'name': sheet.name,
                'sheetId': str(idx),
                f'{{{REL_NS}}}id': rid,
            }
            if sheet.hidden:
                attrib['state'] = 'hidden'
            ET.SubElement(sheets_el, f'{{{MAIN_NS}}}sheet', attrib)
            ET.SubElement(
                wb_rels,
                f'{{{PKG_REL_NS}}}Relationship',
                {
                    'Id': rid,
                    'Type': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet',
                    'Target': f'worksheets/sheet{idx}.xml',
                },
            )
            ET.SubElement(
                ct,
                f'{{{CT_NS}}}Override',
                {
                    'PartName': f'/xl/worksheets/sheet{idx}.xml',
                    'ContentType': 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml',
                },
            )

        styles_rid = f'rId{len(self._sheets) + 1}'
        sst_rid = f'rId{len(self._sheets) + 2}'
        ET.SubElement(
            wb_rels,
            f'{{{PKG_REL_NS}}}Relationship',
            {
                'Id': styles_rid,
                'Type': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles',
                'Target': 'styles.xml',
            },
        )
        ET.SubElement(
            wb_rels,
            f'{{{PKG_REL_NS}}}Relationship',
            {
                'Id': sst_rid,
                'Type': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings',
                'Target': 'sharedStrings.xml',
            },
        )

        root_rels = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
            f'<Relationships xmlns="{PKG_REL_NS}">'
            '<Relationship Id="rId1" '
            'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
            'Target="xl/workbook.xml"/>'
            '<Relationship Id="rId2" '
            'Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" '
            'Target="docProps/core.xml"/>'
            '</Relationships>'
        ).encode('utf-8')

        core_xml = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
            f'<cp:coreProperties xmlns:cp="{CP_NS}" xmlns:dc="{DC_NS}" '
            f'xmlns:dcterms="{DCTERMS_NS}" xmlns:xsi="{XSI_NS}">'
            f'<dc:title>{_xml_escape(self.title)}</dc:title>'
            '<dc:creator>CICADA · Zonages réglementaires</dc:creator>'
            f'<dcterms:created xsi:type="dcterms:W3CDTF">{_xml_escape(self.created_iso)}</dcterms:created>'
            '</cp:coreProperties>'
        ).encode('utf-8')

        buf = io.BytesIO()
        with zipfile.ZipFile(buf, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr('[Content_Types].xml', ET.tostring(ct, encoding='utf-8', xml_declaration=True))
            zf.writestr('_rels/.rels', root_rels)
            zf.writestr('docProps/core.xml', core_xml)
            zf.writestr('xl/workbook.xml', ET.tostring(wb, encoding='utf-8', xml_declaration=True))
            zf.writestr('xl/_rels/workbook.xml.rels', ET.tostring(wb_rels, encoding='utf-8', xml_declaration=True))
            zf.writestr('xl/styles.xml', self._build_styles_xml())
            zf.writestr('xl/sharedStrings.xml', self._build_shared_strings_xml())
            for idx, xml_bytes in enumerate(sheet_xmls, start=1):
                zf.writestr(f'xl/worksheets/sheet{idx}.xml', xml_bytes)
        return buf.getvalue()


def _xml_escape(text: str) -> str:
    return (
        _sanitize_xml_text(text)
        .replace('&', '&amp;')
        .replace('<', '&lt;')
        .replace('>', '&gt;')
        .replace('"', '&quot;')
        .replace("'", '&apos;')
    )


# ============================================================================
# Lecture .xlsx (OOXML)
# ============================================================================


def _local_tag(tag: str) -> str:
    if '}' in tag:
        return tag.rsplit('}', 1)[1]
    return tag


def _excel_serial_to_iso(serial: float) -> str:
    # Système 1900 standard Excel (avec le bug historique du 29/02/1900)
    base = _dt.date(1899, 12, 30)
    try:
        days = int(serial)
        if 1 <= days <= 100000:
            return (base + _dt.timedelta(days=days)).isoformat()
    except (ValueError, OverflowError):
        pass
    return str(serial)


def _parse_date_style_indices(styles_bytes: bytes | None) -> set[int]:
    if not styles_bytes:
        return set()
    try:
        root = ET.fromstring(styles_bytes)
    except ET.ParseError:
        return set()
    custom_date_fmts: set[int] = set()
    for nf in root.iter():
        if _local_tag(nf.tag) == 'numFmt':
            try:
                nf_id = int(nf.attrib.get('numFmtId', '-1'))
            except ValueError:
                continue
            code = (nf.attrib.get('formatCode') or '').lower()
            # Retire les littéraux entre guillemets
            cleaned = re.sub(r'"[^"]*"', '', code)
            if any(tok in cleaned for tok in ('yyyy', 'yy', 'dd', 'jj')) and not any(
                tok in cleaned for tok in ('0.0', '#,#')
            ):
                custom_date_fmts.add(nf_id)

    date_xfs: set[int] = set()
    for el in root.iter():
        if _local_tag(el.tag) == 'cellXfs':
            for idx, xf in enumerate(el):
                if _local_tag(xf.tag) != 'xf':
                    continue
                try:
                    nf_id = int(xf.attrib.get('numFmtId', '0'))
                except ValueError:
                    continue
                if nf_id in _BUILTIN_DATE_NUMFMTS or nf_id in custom_date_fmts:
                    date_xfs.add(idx)
            break
    return date_xfs


def _parse_shared_strings(sst_bytes: bytes | None) -> list[str]:
    if not sst_bytes:
        return []
    try:
        root = ET.fromstring(sst_bytes)
    except ET.ParseError:
        return []
    strings: list[str] = []
    for si in root:
        if _local_tag(si.tag) != 'si':
            continue
        parts: list[str] = []
        for child in si.iter():
            if _local_tag(child.tag) == 't' and child.text:
                parts.append(child.text)
        strings.append(''.join(parts))
    return strings


def _format_number_str(raw: str) -> str:
    try:
        val = float(raw)
        if val.is_integer() and abs(val) < 1e15:
            return str(int(val))
        return f'{val:g}'
    except ValueError:
        return raw


def read_xlsx_sheets(raw: bytes) -> list[tuple[str, list[list[str]]]]:
    """Lit tous les onglets d'un fichier `.xlsx` -> liste de `(nom_onglet, lignes)`."""
    try:
        zf = zipfile.ZipFile(io.BytesIO(raw))
    except zipfile.BadZipFile as exc:
        raise ValueError("Le fichier .xlsx n'est pas une archive Excel valide.") from exc

    with zf:
        names = set(zf.namelist())
        if 'xl/workbook.xml' not in names:
            raise ValueError("Fichier .xlsx invalide : xl/workbook.xml manquant.")

        sst = _parse_shared_strings(zf.read('xl/sharedStrings.xml') if 'xl/sharedStrings.xml' in names else None)
        date_styles = _parse_date_style_indices(zf.read('xl/styles.xml') if 'xl/styles.xml' in names else None)

        rel_targets: dict[str, str] = {}
        if 'xl/_rels/workbook.xml.rels' in names:
            rels_root = ET.fromstring(zf.read('xl/_rels/workbook.xml.rels'))
            for rel in rels_root:
                if _local_tag(rel.tag) == 'Relationship':
                    rid = rel.attrib.get('Id', '')
                    target = rel.attrib.get('Target', '')
                    if rid and target:
                        target_clean = target.lstrip('/')
                        if not target_clean.startswith('xl/'):
                            target_clean = 'xl/' + target_clean
                        rel_targets[rid] = target_clean

        wb_root = ET.fromstring(zf.read('xl/workbook.xml'))
        sheet_defs: list[tuple[str, str]] = []
        for el in wb_root.iter():
            if _local_tag(el.tag) == 'sheet':
                s_name = el.attrib.get('name', 'Feuille')
                rid = ''
                for k, v in el.attrib.items():
                    if _local_tag(k) == 'id':
                        rid = v
                        break
                target = rel_targets.get(rid, '')
                if target and target in names:
                    sheet_defs.append((s_name, target))

        result: list[tuple[str, list[list[str]]]] = []
        for s_name, target in sheet_defs:
            ws_root = ET.fromstring(zf.read(target))
            rows_by_num: dict[int, dict[int, str]] = {}
            max_row = 0
            max_col = 0

            for el in ws_root.iter():
                if _local_tag(el.tag) != 'row':
                    continue
                try:
                    r_num = int(el.attrib.get('r') or (max_row + 1))
                except ValueError:
                    r_num = max_row + 1
                row_cells: dict[int, str] = rows_by_num.setdefault(r_num, {})
                next_col = 0

                for c_el in el:
                    if _local_tag(c_el.tag) != 'c':
                        continue
                    ref = c_el.attrib.get('r', '')
                    m_col = _RE_COL_LETTERS.match(ref)
                    c_idx = col_letter_to_index(m_col.group(1)) if m_col else next_col
                    next_col = c_idx + 1

                    c_type = c_el.attrib.get('t', '')
                    style_str = c_el.attrib.get('s', '')
                    style_idx = int(style_str) if style_str.isdigit() else -1

                    val_str = ''
                    if c_type == 'inlineStr':
                        parts = [t.text for t in c_el.iter() if _local_tag(t.tag) == 't' and t.text]
                        val_str = ''.join(parts)
                    else:
                        v_el = next((ch for ch in c_el if _local_tag(ch.tag) == 'v'), None)
                        raw_v = (v_el.text or '') if v_el is not None else ''
                        if c_type == 's':
                            if raw_v.isdigit() and int(raw_v) < len(sst):
                                val_str = sst[int(raw_v)]
                        elif c_type == 'b':
                            val_str = 'Oui' if raw_v == '1' else 'Non'
                        elif c_type in ('str', 'e'):
                            val_str = raw_v
                        elif raw_v != '':
                            if style_idx in date_styles:
                                try:
                                    val_str = _excel_serial_to_iso(float(raw_v))
                                except ValueError:
                                    val_str = raw_v
                            else:
                                val_str = _format_number_str(raw_v)

                    if val_str != '':
                        row_cells[c_idx] = val_str
                        if c_idx + 1 > max_col:
                            max_col = c_idx + 1
                if row_cells and r_num > max_row:
                    max_row = r_num

            matrix: list[list[str]] = []
            for r_num in range(1, max_row + 1):
                cells = rows_by_num.get(r_num, {})
                matrix.append([cells.get(c, '') for c in range(max_col)])
            result.append((s_name, matrix))

    return result


# ============================================================================
# Lecture .xls (OLE2 BIFF8 / Excel 2003 SpreadsheetML XML / xlrd si présent)
# ============================================================================


def _read_excel2003_xml_sheets(raw: bytes) -> list[tuple[str, list[list[str]]]]:
    try:
        root = ET.fromstring(raw)
    except ET.ParseError as exc:
        raise ValueError("Fichier XML Excel 2003 invalide.") from exc
    result: list[tuple[str, list[list[str]]]] = []
    for ws in root.iter():
        if _local_tag(ws.tag) != 'Worksheet':
            continue
        s_name = ''
        for k, v in ws.attrib.items():
            if _local_tag(k) == 'Name':
                s_name = v
                break
        s_name = s_name or f'Feuille{len(result) + 1}'
        table = next((ch for ch in ws if _local_tag(ch.tag) == 'Table'), None)
        if table is None:
            result.append((s_name, []))
            continue
        rows_map: dict[int, dict[int, str]] = {}
        max_row = 0
        max_col = 0
        cur_row = 0
        for r_el in table:
            if _local_tag(r_el.tag) != 'Row':
                continue
            r_idx_attr = next((v for k, v in r_el.attrib.items() if _local_tag(k) == 'Index'), None)
            cur_row = int(r_idx_attr) if r_idx_attr and r_idx_attr.isdigit() else (cur_row + 1)
            row_cells = rows_map.setdefault(cur_row, {})
            cur_col = 0
            for c_el in r_el:
                if _local_tag(c_el.tag) != 'Cell':
                    continue
                c_idx_attr = next((v for k, v in c_el.attrib.items() if _local_tag(k) == 'Index'), None)
                cur_col = (int(c_idx_attr) - 1) if c_idx_attr and c_idx_attr.isdigit() else cur_col
                data_el = next((ch for ch in c_el if _local_tag(ch.tag) == 'Data'), None)
                val = ''.join(data_el.itertext()) if data_el is not None else ''
                if val != '':
                    row_cells[cur_col] = val
                    max_col = max(max_col, cur_col + 1)
                    max_row = max(max_row, cur_row)
                cur_col += 1
        matrix = [
            [rows_map.get(r, {}).get(c, '') for c in range(max_col)]
            for r in range(1, max_row + 1)
        ]
        result.append((s_name, matrix))
    return result


def _extract_ole2_workbook_stream(raw: bytes) -> bytes:
    """Extrait le flux `Workbook` (ou `Book`) d'un conteneur OLE2 CFBF (.xls)."""
    if len(raw) < 512 or raw[:8] != OLE2_MAGIC:
        raise ValueError("En-tête OLE2 (.xls) invalide.")

    sector_shift = struct.unpack_from('<H', raw, 30)[0]
    mini_shift = struct.unpack_from('<H', raw, 32)[0]
    sector_size = 1 << sector_shift
    mini_sector_size = 1 << mini_shift
    first_dir_sector = struct.unpack_from('<i', raw, 48)[0]
    mini_cutoff = struct.unpack_from('<I', raw, 56)[0]
    first_minifat_sector = struct.unpack_from('<i', raw, 60)[0]
    first_difat_sector = struct.unpack_from('<i', raw, 68)[0]
    num_difat_sectors = struct.unpack_from('<I', raw, 72)[0]

    def _sector_bytes(sec_id: int) -> bytes:
        off = 512 + sec_id * sector_size
        return raw[off:off + sector_size]

    # Construction de la liste des secteurs FAT via DIFAT (109 entrées dans l'en-tête + chaîne DIFAT)
    fat_sectors: list[int] = []
    for i in range(109):
        sid = struct.unpack_from('<i', raw, 76 + i * 4)[0]
        if sid >= 0:
            fat_sectors.append(sid)

    difat_sec = first_difat_sector
    seen_difat: set[int] = set()
    entries_per_sec = sector_size // 4
    while difat_sec >= 0 and len(seen_difat) < max(num_difat_sectors, 1024):
        if difat_sec in seen_difat:
            break
        seen_difat.add(difat_sec)
        block = _sector_bytes(difat_sec)
        if len(block) < sector_size:
            break
        vals = struct.unpack(f'<{entries_per_sec}i', block)
        for sid in vals[:-1]:
            if sid >= 0:
                fat_sectors.append(sid)
        difat_sec = vals[-1]

    # Table FAT complète
    fat: list[int] = []
    for sid in fat_sectors:
        block = _sector_bytes(sid)
        if len(block) == sector_size:
            fat.extend(struct.unpack(f'<{entries_per_sec}i', block))

    def _read_chain(start_sec: int, size_limit: int | None = None) -> bytes:
        chunks: list[bytes] = []
        sec = start_sec
        seen: set[int] = set()
        while sec >= 0 and sec < len(fat) and sec not in seen:
            seen.add(sec)
            chunks.append(_sector_bytes(sec))
            if size_limit is not None and len(chunks) * sector_size >= size_limit:
                break
            sec = fat[sec]
        out = b''.join(chunks)
        return out[:size_limit] if size_limit is not None else out

    dir_stream = _read_chain(first_dir_sector)
    root_start = -1
    root_size = 0
    wb_entry: tuple[int, int] | None = None

    for off in range(0, len(dir_stream), 128):
        entry = dir_stream[off:off + 128]
        if len(entry) < 128:
            break
        name_len = struct.unpack_from('<H', entry, 64)[0]
        obj_type = entry[66]
        if obj_type == 0 or name_len < 2 or name_len > 64:
            continue
        name = entry[:name_len - 2].decode('utf-16-le', errors='ignore')
        start_sec = struct.unpack_from('<i', entry, 116)[0]
        stream_size = struct.unpack_from('<I', entry, 120)[0]
        if obj_type == 5:  # Root Entry
            root_start = start_sec
            root_size = stream_size
        elif obj_type == 2 and name.lower() in ('workbook', 'book'):
            wb_entry = (start_sec, stream_size)

    if wb_entry is None:
        raise ValueError("Flux Excel 'Workbook' introuvable dans le fichier .xls.")

    wb_start, wb_size = wb_entry
    if wb_size < mini_cutoff and root_start >= 0 and first_minifat_sector >= 0:
        mini_stream = _read_chain(root_start, root_size)
        minifat_raw = _read_chain(first_minifat_sector)
        minifat = list(struct.unpack(f'<{len(minifat_raw) // 4}i', minifat_raw[: (len(minifat_raw) // 4) * 4]))
        chunks = []
        sec = wb_start
        seen_m: set[int] = set()
        while sec >= 0 and sec < len(minifat) and sec not in seen_m:
            seen_m.add(sec)
            moff = sec * mini_sector_size
            chunks.append(mini_stream[moff:moff + mini_sector_size])
            if len(chunks) * mini_sector_size >= wb_size:
                break
            sec = minifat[sec]
        return b''.join(chunks)[:wb_size]

    return _read_chain(wb_start, wb_size)


def _decode_rk(rk: int) -> float:
    is_div100 = bool(rk & 0x01)
    is_int = bool(rk & 0x02)
    if is_int:
        val = float(rk >> 2)
    else:
        raw64 = struct.pack('<II', 0, rk & 0xFFFFFFFC)
        val = struct.unpack('<d', raw64)[0]
    if is_div100:
        val /= 100.0
    return val


def _parse_biff8_sst(chunks: list[bytes]) -> list[str]:
    """Décode la table SST BIFF8 (gère les enregistrements CONTINUE et les bascules ASCII/UTF-16)."""
    if not chunks or len(chunks[0]) < 8:
        return []
    unique_count = struct.unpack_from('<I', chunks[0], 4)[0]

    chunk_idx = 0
    pos = 8

    def _ensure_bytes(n: int) -> bytes:
        nonlocal chunk_idx, pos
        out = bytearray()
        while len(out) < n:
            if chunk_idx >= len(chunks):
                return bytes(out)
            cur = chunks[chunk_idx]
            avail = len(cur) - pos
            if avail <= 0:
                chunk_idx += 1
                pos = 0
                continue
            take = min(avail, n - len(out))
            out.extend(cur[pos:pos + take])
            pos += take
        return bytes(out)

    def _skip_bytes(n: int) -> None:
        nonlocal chunk_idx, pos
        rem = n
        while rem > 0 and chunk_idx < len(chunks):
            cur = chunks[chunk_idx]
            avail = len(cur) - pos
            if avail <= 0:
                chunk_idx += 1
                pos = 0
                continue
            take = min(avail, rem)
            pos += take
            rem -= take

    strings: list[str] = []
    for _ in range(unique_count):
        hdr = _ensure_bytes(3)
        if len(hdr) < 3:
            break
        n_chars = struct.unpack_from('<H', hdr, 0)[0]
        flags = hdr[2]
        is_utf16 = bool(flags & 0x01)
        has_ext = bool(flags & 0x04)
        has_rich = bool(flags & 0x08)
        rich_runs = struct.unpack('<H', _ensure_bytes(2))[0] if has_rich else 0
        ext_len = struct.unpack('<I', _ensure_bytes(4))[0] if has_ext else 0

        chars_left = n_chars
        parts: list[str] = []
        while chars_left > 0 and chunk_idx < len(chunks):
            cur = chunks[chunk_idx]
            if pos >= len(cur):
                chunk_idx += 1
                pos = 0
                if chunk_idx >= len(chunks):
                    break
                cur = chunks[chunk_idx]
                if pos < len(cur):
                    # Octet de drapeau d'encodage au début d'un CONTINUE en milieu de chaîne
                    is_utf16 = bool(cur[pos] & 0x01)
                    pos += 1
            bpc = 2 if is_utf16 else 1
            avail_chars = (len(cur) - pos) // bpc
            if avail_chars <= 0:
                chunk_idx += 1
                pos = 0
                continue
            take_chars = min(chars_left, avail_chars)
            n_bytes = take_chars * bpc
            seg = cur[pos:pos + n_bytes]
            pos += n_bytes
            chars_left -= take_chars
            parts.append(seg.decode('utf-16-le' if is_utf16 else 'latin-1', errors='replace'))

        if rich_runs:
            _skip_bytes(rich_runs * 4)
        if ext_len:
            _skip_bytes(ext_len)
        strings.append(''.join(parts))

    return strings


def _decode_biff8_short_str(data: bytes, offset: int, is_2byte_len: bool = False) -> str:
    if is_2byte_len:
        if offset + 3 > len(data):
            return ''
        n_chars = struct.unpack_from('<H', data, offset)[0]
        flags = data[offset + 2]
        start = offset + 3
    else:
        if offset + 2 > len(data):
            return ''
        n_chars = data[offset]
        flags = data[offset + 1]
        start = offset + 2
    if flags & 0x01:
        raw_s = data[start:start + n_chars * 2]
        return raw_s.decode('utf-16-le', errors='replace')
    raw_s = data[start:start + n_chars]
    return raw_s.decode('latin-1', errors='replace')


def _parse_biff8_workbook(stream: bytes) -> list[tuple[str, list[list[str]]]]:
    """Parse un flux BIFF8 `Workbook` (.xls) en onglets/lignes."""
    sst: list[str] = []
    sheet_entries: list[tuple[str, int]] = []  # (name, bof_offset)

    # Passe 1 : lecture des globaux (BOUNDSHEET + SST)
    pos = 0
    n = len(stream)
    while pos + 4 <= n:
        rec_id, rec_len = struct.unpack_from('<HH', stream, pos)
        payload = stream[pos + 4:pos + 4 + rec_len]
        pos += 4 + rec_len
        if rec_id == 0x0085 and len(payload) >= 8:  # BOUNDSHEET
            bof_off = struct.unpack_from('<I', payload, 0)[0]
            sheet_type = payload[5]
            if sheet_type == 0x00:  # Worksheet
                s_name = _decode_biff8_short_str(payload, 6, is_2byte_len=False) or f'Feuille{len(sheet_entries) + 1}'
                sheet_entries.append((s_name, bof_off))
        elif rec_id == 0x00FC:  # SST (+ CONTINUE suivants)
            sst_chunks = [payload]
            while pos + 4 <= n:
                nxt_id, nxt_len = struct.unpack_from('<HH', stream, pos)
                if nxt_id != 0x003C:  # CONTINUE
                    break
                sst_chunks.append(stream[pos + 4:pos + 4 + nxt_len])
                pos += 4 + nxt_len
            sst = _parse_biff8_sst(sst_chunks)
        elif rec_id == 0x000A:  # EOF du bloc global
            break

    # Passe 2 : lecture de chaque feuille à partir de son BOF
    result: list[tuple[str, list[list[str]]]] = []
    for s_name, bof_off in sheet_entries:
        rows_map: dict[int, dict[int, str]] = {}
        max_row = -1
        max_col = -1
        p = bof_off
        pending_formula_cell: tuple[int, int] | None = None

        while p + 4 <= n:
            rec_id, rec_len = struct.unpack_from('<HH', stream, p)
            payload = stream[p + 4:p + 4 + rec_len]
            p += 4 + rec_len

            if rec_id == 0x000A:  # EOF feuille
                break

            if rec_id == 0x0207 and pending_formula_cell is not None:  # STRING (résultat formule)
                r_idx, c_idx = pending_formula_cell
                val = _decode_biff8_short_str(payload, 0, is_2byte_len=True)
                if val != '':
                    rows_map.setdefault(r_idx, {})[c_idx] = val
                    max_row = max(max_row, r_idx)
                    max_col = max(max_col, c_idx)
                pending_formula_cell = None
                continue

            pending_formula_cell = None

            if rec_id == 0x00FD and len(payload) >= 10:  # LABELSST
                r_idx, c_idx, _, sst_idx = struct.unpack_from('<HHHI', payload, 0)
                val = sst[sst_idx] if sst_idx < len(sst) else ''
                if val != '':
                    rows_map.setdefault(r_idx, {})[c_idx] = val
                    max_row = max(max_row, r_idx)
                    max_col = max(max_col, c_idx)
            elif rec_id in (0x0204, 0x00D6) and len(payload) >= 8:  # LABEL / RSTRING
                r_idx, c_idx = struct.unpack_from('<HH', payload, 0)
                val = _decode_biff8_short_str(payload, 6, is_2byte_len=True)
                if val != '':
                    rows_map.setdefault(r_idx, {})[c_idx] = val
                    max_row = max(max_row, r_idx)
                    max_col = max(max_col, c_idx)
            elif rec_id == 0x0203 and len(payload) >= 14:  # NUMBER
                r_idx, c_idx = struct.unpack_from('<HH', payload, 0)
                num = struct.unpack_from('<d', payload, 6)[0]
                val = str(int(num)) if num.is_integer() and abs(num) < 1e15 else f'{num:g}'
                rows_map.setdefault(r_idx, {})[c_idx] = val
                max_row = max(max_row, r_idx)
                max_col = max(max_col, c_idx)
            elif rec_id == 0x027E and len(payload) >= 10:  # RK
                r_idx, c_idx = struct.unpack_from('<HH', payload, 0)
                rk = struct.unpack_from('<I', payload, 6)[0]
                num = _decode_rk(rk)
                val = str(int(num)) if num.is_integer() and abs(num) < 1e15 else f'{num:g}'
                rows_map.setdefault(r_idx, {})[c_idx] = val
                max_row = max(max_row, r_idx)
                max_col = max(max_col, c_idx)
            elif rec_id == 0x00BD and len(payload) >= 6:  # MULRK
                r_idx, first_col = struct.unpack_from('<HH', payload, 0)
                last_col = struct.unpack_from('<H', payload, len(payload) - 2)[0]
                rk_off = 4
                for c_idx in range(first_col, last_col + 1):
                    if rk_off + 6 > len(payload) - 2:
                        break
                    rk = struct.unpack_from('<I', payload, rk_off + 2)[0]
                    rk_off += 6
                    num = _decode_rk(rk)
                    val = str(int(num)) if num.is_integer() and abs(num) < 1e15 else f'{num:g}'
                    rows_map.setdefault(r_idx, {})[c_idx] = val
                    max_row = max(max_row, r_idx)
                    max_col = max(max_col, c_idx)
            elif rec_id == 0x0205 and len(payload) >= 8:  # BOOLERR
                r_idx, c_idx = struct.unpack_from('<HH', payload, 0)
                b_val, is_err = payload[6], payload[7]
                if not is_err:
                    rows_map.setdefault(r_idx, {})[c_idx] = 'Oui' if b_val else 'Non'
                    max_row = max(max_row, r_idx)
                    max_col = max(max_col, c_idx)
            elif rec_id == 0x0006 and len(payload) >= 14:  # FORMULA
                r_idx, c_idx = struct.unpack_from('<HH', payload, 0)
                res_bytes = payload[6:14]
                if res_bytes[6] == 0xFF and res_bytes[7] == 0xFF:
                    kind = res_bytes[0]
                    if kind == 0x00:
                        pending_formula_cell = (r_idx, c_idx)
                    elif kind == 0x01:
                        rows_map.setdefault(r_idx, {})[c_idx] = 'Oui' if res_bytes[2] else 'Non'
                        max_row = max(max_row, r_idx)
                        max_col = max(max_col, c_idx)
                else:
                    num = struct.unpack('<d', res_bytes)[0]
                    val = str(int(num)) if num.is_integer() and abs(num) < 1e15 else f'{num:g}'
                    rows_map.setdefault(r_idx, {})[c_idx] = val
                    max_row = max(max_row, r_idx)
                    max_col = max(max_col, c_idx)

        matrix = [
            [rows_map.get(r, {}).get(c, '') for c in range(max_col + 1)]
            for r in range(max_row + 1)
        ] if max_row >= 0 and max_col >= 0 else []
        result.append((s_name, matrix))

    return result


def read_xls_sheets(raw: bytes) -> list[tuple[str, list[list[str]]]]:
    """Lit un fichier `.xls` (BIFF8 OLE2, Excel 2003 XML ou `.xlsx` renommé)."""
    if raw.startswith(ZIP_MAGIC):
        return read_xlsx_sheets(raw)

    stripped = raw.lstrip()
    if stripped.startswith(b'<?xml') or stripped.startswith(b'<Workbook'):
        return _read_excel2003_xml_sheets(raw)

    if raw.startswith(OLE2_MAGIC):
        # Si xlrd est installé dans l'environnement, on l'utilise en priorité ;
        # sinon on s'appuie sur le parseur BIFF8 autonome ci-dessus.
        try:
            import xlrd  # type: ignore[import-not-found]

            book = xlrd.open_workbook(file_contents=raw)
            out: list[tuple[str, list[list[str]]]] = []
            for sh in book.sheets():
                rows: list[list[str]] = []
                for r in range(sh.nrows):
                    row_vals: list[str] = []
                    for c in range(sh.ncols):
                        cell = sh.cell(r, c)
                        if cell.ctype == xlrd.XL_CELL_EMPTY:
                            row_vals.append('')
                        elif cell.ctype == xlrd.XL_CELL_NUMBER:
                            v = float(cell.value)
                            row_vals.append(str(int(v)) if v.is_integer() and abs(v) < 1e15 else f'{v:g}')
                        elif cell.ctype == xlrd.XL_CELL_BOOLEAN:
                            row_vals.append('Oui' if cell.value else 'Non')
                        elif cell.ctype == xlrd.XL_CELL_DATE:
                            try:
                                dt_t = xlrd.xldate_as_tuple(cell.value, book.datemode)
                                row_vals.append(f'{dt_t[0]:04d}-{dt_t[1]:02d}-{dt_t[2]:02d}')
                            except Exception:
                                row_vals.append(str(cell.value))
                        else:
                            row_vals.append(str(cell.value))
                    rows.append(row_vals)
                out.append((sh.name, rows))
            return out
        except ImportError:
            pass
        stream = _extract_ole2_workbook_stream(raw)
        return _parse_biff8_workbook(stream)

    raise ValueError(
        "Format de fichier .xls non reconnu. Utilisez un classeur Excel (.xlsx ou .xls) ou un fichier CSV (.csv)."
    )


# ============================================================================
# Lecture .csv
# ============================================================================


def _decode_csv_text(raw: bytes) -> str:
    for enc in ('utf-8-sig', 'utf-8', 'cp1252', 'latin-1'):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode('utf-8', errors='replace')


def _detect_csv_delimiter(sample: str) -> str:
    first_lines = [ln for ln in sample.splitlines()[:5] if ln.strip()]
    probe = '\n'.join(first_lines)
    if not probe:
        return ';'
    # Heuristique sur la ligne d'en-tête (évite les faux positifs de csv.Sniffer sur du texte français)
    header = first_lines[0]
    counts = {sep: header.count(sep) for sep in (';', ',', '\t')}
    best_sep, best_cnt = max(counts.items(), key=lambda kv: kv[1])
    if best_cnt > 0:
        return best_sep
    try:
        dialect = csv.Sniffer().sniff(probe, delimiters=';,\t')
        return dialect.delimiter
    except csv.Error:
        return ';'


def read_csv_sheet(raw: bytes, sheet_name: str = 'CSV') -> list[tuple[str, list[list[str]]]]:
    text = _decode_csv_text(raw)
    delimiter = _detect_csv_delimiter(text)
    reader = csv.reader(io.StringIO(text), delimiter=delimiter)
    rows = [[str(cell) for cell in row] for row in reader]
    return [(sheet_name, rows)]


def read_spreadsheet(raw: bytes, filename: str = '') -> tuple[str, list[tuple[str, list[list[str]]]]]:
    """Détecte et lit un fichier `.xlsx`, `.xls` ou `.csv`."""
    if not raw:
        raise ValueError('Le fichier sélectionné est vide.')

    ext = filename.rsplit('.', 1)[-1].strip().lower() if '.' in filename else ''

    if ext == 'xlsx' or (ext == '' and raw.startswith(ZIP_MAGIC)):
        return 'xlsx', read_xlsx_sheets(raw)

    if ext == 'xls':
        if raw.startswith(ZIP_MAGIC):
            return 'xlsx', read_xlsx_sheets(raw)
        return 'xls', read_xls_sheets(raw)

    if ext == 'csv':
        return 'csv', read_csv_sheet(raw)

    # Fallback par signature binaire si l'extension est inhabituelle
    if raw.startswith(ZIP_MAGIC):
        return 'xlsx', read_xlsx_sheets(raw)
    if raw.startswith(OLE2_MAGIC):
        return 'xls', read_xls_sheets(raw)

    raise ValueError(
        "Format de fichier non pris en charge. Formats acceptés : Excel (.xlsx, .xls) et CSV (.csv)."
    )
