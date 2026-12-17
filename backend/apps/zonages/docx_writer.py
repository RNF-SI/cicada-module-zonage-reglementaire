"""
Générateur Word (.docx / OOXML) autonome en Python standard (sans dépendance externe).
Produit un document Microsoft Word / LibreOffice Writer valide, mis en page aux
couleurs CICADA (#025359), avec styles de titres, tableaux à en-têtes répétés et
cellules insécables.
"""
from __future__ import annotations

import io
import xml.etree.ElementTree as ET
import zipfile
from typing import Iterable

W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
XML_NS = 'http://www.w3.org/XML/1998/namespace'

PRIMARY_HEX = '025359'
TERRA_HEX = 'B74D5D'
GRAY_HEX = '666666'
TEXT_HEX = '222222'
HEADER_BG_HEX = '025359'
SUBHEADER_BG_HEX = 'E8F4EE'
ROW_ALT_BG_HEX = 'F6FAF8'
BORDER_HEX = 'D2DFDA'

# Page A4 (210 x 297 mm) avec marges de 1,8 cm -> largeur utile 9866 twips
PAGE_WIDTH_TWIPS = 11906
PAGE_HEIGHT_TWIPS = 16838
PAGE_MARGIN_TWIPS = 1020
CONTENT_WIDTH_TWIPS = PAGE_WIDTH_TWIPS - 2 * PAGE_MARGIN_TWIPS


def _w(tag: str) -> str:
    return f'{{{W_NS}}}{tag}'


def _sub(parent: ET.Element, tag: str, attrib: dict[str, str] | None = None) -> ET.Element:
    el = ET.SubElement(parent, _w(tag))
    if attrib:
        for k, v in attrib.items():
            el.set(_w(k), v)
    return el


def _sanitize_xml_text(text: str) -> str:
    """Retire les caractères de contrôle interdits en XML 1.0."""
    return ''.join(
        ch for ch in text
        if ch in ('\t', '\n', '\r') or ord(ch) >= 0x20
    )


def _add_run(
    p: ET.Element,
    text: str,
    *,
    bold: bool = False,
    italic: bool = False,
    size_pt: float | None = None,
    color_hex: str | None = None,
) -> ET.Element:
    r = _sub(p, 'r')
    rpr = _sub(r, 'rPr')
    if bold:
        _sub(rpr, 'b')
    if italic:
        _sub(rpr, 'i')
    if color_hex:
        _sub(rpr, 'color', {'val': color_hex})
    if size_pt is not None:
        half_pt = str(int(round(size_pt * 2)))
        _sub(rpr, 'sz', {'val': half_pt})
        _sub(rpr, 'szCs', {'val': half_pt})

    clean = _sanitize_xml_text(text)
    lines = clean.split('\n')
    for idx, line in enumerate(lines):
        if idx > 0:
            _sub(r, 'br')
        t = _sub(r, 't')
        if line.startswith(' ') or line.endswith(' ') or '  ' in line:
            t.set(f'{{{XML_NS}}}space', 'preserve')
        t.text = line
    return r


class SimpleDocxBuilder:
    """Constructeur minimal et conforme OOXML pour une fiche Word (.docx)."""

    def __init__(self, title: str, created_iso: str) -> None:
        self.title = title
        self.created_iso = created_iso
        ET.register_namespace('w', W_NS)
        self.doc = ET.Element(_w('document'))
        self.body = _sub(self.doc, 'body')

    def add_banner(self, kicker: str, title: str, summary: str) -> None:
        tbl = _sub(self.body, 'tbl')
        tbl_pr = _sub(tbl, 'tblPr')
        _sub(tbl_pr, 'tblW', {'w': str(CONTENT_WIDTH_TWIPS), 'type': 'dxa'})
        _sub(tbl_pr, 'tblLayout', {'type': 'fixed'})
        borders = _sub(tbl_pr, 'tblBorders')
        for side in ('top', 'left', 'bottom', 'right', 'insideH', 'insideV'):
            _sub(borders, side, {'val': 'none', 'sz': '0', 'space': '0', 'color': 'auto'})
        grid = _sub(tbl, 'tblGrid')
        _sub(grid, 'gridCol', {'w': str(CONTENT_WIDTH_TWIPS)})

        tr = _sub(tbl, 'tr')
        tr_pr = _sub(tr, 'trPr')
        _sub(tr_pr, 'cantSplit')
        tc = _sub(tr, 'tc')
        tc_pr = _sub(tc, 'tcPr')
        _sub(tc_pr, 'tcW', {'w': str(CONTENT_WIDTH_TWIPS), 'type': 'dxa'})
        _sub(tc_pr, 'shd', {'val': 'clear', 'color': 'auto', 'fill': PRIMARY_HEX})
        tc_mar = _sub(tc_pr, 'tcMar')
        _sub(tc_mar, 'top', {'w': '200', 'type': 'dxa'})
        _sub(tc_mar, 'bottom', {'w': '200', 'type': 'dxa'})
        _sub(tc_mar, 'left', {'w': '240', 'type': 'dxa'})
        _sub(tc_mar, 'right', {'w': '240', 'type': 'dxa'})

        p_kicker = _sub(tc, 'p')
        ppr = _sub(p_kicker, 'pPr')
        _sub(ppr, 'spacing', {'before': '0', 'after': '60'})
        _add_run(p_kicker, kicker.upper(), bold=True, size_pt=8.5, color_hex='C0E3CF')

        p_title = _sub(tc, 'p')
        ppr = _sub(p_title, 'pPr')
        _sub(ppr, 'spacing', {'before': '0', 'after': '80'})
        _add_run(p_title, title, bold=True, size_pt=16, color_hex='FFFFFF')

        p_sum = _sub(tc, 'p')
        ppr = _sub(p_sum, 'pPr')
        _sub(ppr, 'spacing', {'before': '0', 'after': '0'})
        _add_run(p_sum, summary, size_pt=9.5, color_hex='E8F4EE')

        # Petit espace après le bandeau
        spacer = _sub(self.body, 'p')
        _sub(_sub(spacer, 'pPr'), 'spacing', {'before': '0', 'after': '100'})

    def add_heading(self, text: str, level: int = 1, subtitle: str = '') -> None:
        p = _sub(self.body, 'p')
        ppr = _sub(p, 'pPr')
        style_id = f'Heading{min(max(level, 1), 3)}'
        _sub(ppr, 'pStyle', {'val': style_id})
        _sub(ppr, 'keepNext')
        if level == 1:
            _sub(ppr, 'spacing', {'before': '220', 'after': '100'})
            p_bdr = _sub(ppr, 'pBdr')
            _sub(p_bdr, 'bottom', {'val': 'single', 'sz': '8', 'space': '4', 'color': 'C0E3CF'})
            _add_run(p, text, bold=True, size_pt=13, color_hex=PRIMARY_HEX)
        elif level == 2:
            _sub(ppr, 'spacing', {'before': '200', 'after': '80'})
            _add_run(p, text, bold=True, size_pt=11.5, color_hex=PRIMARY_HEX)
        else:
            _sub(ppr, 'spacing', {'before': '140', 'after': '60'})
            _add_run(p, text, bold=True, size_pt=10.5, color_hex=PRIMARY_HEX)

        if subtitle:
            _add_run(p, f'   ({subtitle})', size_pt=9.5, color_hex=GRAY_HEX)

    def add_paragraph(
        self,
        text: str,
        *,
        bold: bool = False,
        italic: bool = False,
        size_pt: float = 9.5,
        color_hex: str = TEXT_HEX,
        space_before: int = 0,
        space_after: int = 100,
        align: str | None = None,
    ) -> None:
        p = _sub(self.body, 'p')
        ppr = _sub(p, 'pPr')
        _sub(ppr, 'spacing', {'before': str(space_before), 'after': str(space_after)})
        if align:
            _sub(ppr, 'jc', {'val': align})
        _add_run(p, text, bold=bold, italic=italic, size_pt=size_pt, color_hex=color_hex)

    def add_kv_table(self, items: Iterable[tuple[str, str]]) -> None:
        rows = list(items)
        if not rows:
            return
        col_widths = [2600, CONTENT_WIDTH_TWIPS - 2600]
        tbl = self._create_table(col_widths)
        for idx, (label, val) in enumerate(rows):
            tr = _sub(tbl, 'tr')
            _sub(_sub(tr, 'trPr'), 'cantSplit')
            bg = ROW_ALT_BG_HEX if idx % 2 == 1 else None
            self._add_cell(
                tr,
                col_widths[0],
                [(label, True, False, 9.0, PRIMARY_HEX)],
                fill_hex=SUBHEADER_BG_HEX,
            )
            self._add_cell(
                tr,
                col_widths[1],
                [(val, False, False, 9.5, TEXT_HEX)],
                fill_hex=bg,
            )
        spacer = _sub(self.body, 'p')
        _sub(_sub(spacer, 'pPr'), 'spacing', {'before': '0', 'after': '80'})

    def add_data_table(
        self,
        headers: list[str],
        col_widths: list[int],
        rows: list[tuple[list[list[tuple[str, bool, bool, float, str]]], str | None]],
    ) -> None:
        """
        Ajoute un tableau structuré avec en-tête répété sur chaque page.
        Chaque ligne est `(cells, row_fill_hex)` où chaque cellule est une liste de runs
        `(text, bold, italic, size_pt, color_hex)`.
        """
        tbl = self._create_table(col_widths)

        # Ligne d'en-tête
        hdr_tr = _sub(tbl, 'tr')
        hdr_pr = _sub(hdr_tr, 'trPr')
        _sub(hdr_pr, 'tblHeader')
        _sub(hdr_pr, 'cantSplit')
        for h_text, width in zip(headers, col_widths):
            self._add_cell(
                hdr_tr,
                width,
                [(h_text, True, False, 8.5, 'FFFFFF')],
                fill_hex=HEADER_BG_HEX,
            )

        # Lignes de données
        for cells, fill_hex in rows:
            tr = _sub(tbl, 'tr')
            _sub(_sub(tr, 'trPr'), 'cantSplit')
            for cell_runs, width in zip(cells, col_widths):
                self._add_cell(tr, width, cell_runs, fill_hex=fill_hex)

        spacer = _sub(self.body, 'p')
        _sub(_sub(spacer, 'pPr'), 'spacing', {'before': '0', 'after': '100'})

    def _create_table(self, col_widths: list[int]) -> ET.Element:
        tbl = _sub(self.body, 'tbl')
        tbl_pr = _sub(tbl, 'tblPr')
        _sub(tbl_pr, 'tblStyle', {'val': 'TableGrid'})
        _sub(tbl_pr, 'tblW', {'w': str(sum(col_widths)), 'type': 'dxa'})
        _sub(tbl_pr, 'tblLayout', {'type': 'fixed'})
        borders = _sub(tbl_pr, 'tblBorders')
        for side in ('top', 'left', 'bottom', 'right', 'insideH', 'insideV'):
            _sub(borders, side, {'val': 'single', 'sz': '4', 'space': '0', 'color': BORDER_HEX})
        grid = _sub(tbl, 'tblGrid')
        for w in col_widths:
            _sub(grid, 'gridCol', {'w': str(w)})
        return tbl

    def _add_cell(
        self,
        tr: ET.Element,
        width: int,
        runs: list[tuple[str, bool, bool, float, str]],
        *,
        fill_hex: str | None = None,
    ) -> None:
        tc = _sub(tr, 'tc')
        tc_pr = _sub(tc, 'tcPr')
        _sub(tc_pr, 'tcW', {'w': str(width), 'type': 'dxa'})
        if fill_hex:
            _sub(tc_pr, 'shd', {'val': 'clear', 'color': 'auto', 'fill': fill_hex})
        tc_mar = _sub(tc_pr, 'tcMar')
        _sub(tc_mar, 'top', {'w': '80', 'type': 'dxa'})
        _sub(tc_mar, 'bottom', {'w': '80', 'type': 'dxa'})
        _sub(tc_mar, 'left', {'w': '100', 'type': 'dxa'})
        _sub(tc_mar, 'right', {'w': '100', 'type': 'dxa'})

        p = _sub(tc, 'p')
        _sub(_sub(p, 'pPr'), 'spacing', {'before': '0', 'after': '0', 'line': '240', 'lineRule': 'auto'})
        for text, bold, italic, size_pt, color_hex in runs:
            _add_run(p, text, bold=bold, italic=italic, size_pt=size_pt, color_hex=color_hex)

    def to_bytes(self) -> bytes:
        # Section finale (page A4 + marges)
        sect_pr = _sub(self.body, 'sectPr')
        _sub(sect_pr, 'pgSz', {'w': str(PAGE_WIDTH_TWIPS), 'h': str(PAGE_HEIGHT_TWIPS)})
        _sub(sect_pr, 'pgMar', {
            'top': str(PAGE_MARGIN_TWIPS),
            'right': str(PAGE_MARGIN_TWIPS),
            'bottom': str(PAGE_MARGIN_TWIPS),
            'left': str(PAGE_MARGIN_TWIPS),
            'header': '720',
            'footer': '720',
            'gutter': '0',
        })

        document_xml = ET.tostring(self.doc, encoding='utf-8', xml_declaration=True)
        styles_xml = _build_styles_xml()
        content_types_xml = _build_content_types_xml()
        root_rels_xml = _build_root_rels_xml()
        doc_rels_xml = _build_document_rels_xml()
        core_xml = _build_core_props_xml(self.title, self.created_iso)
        app_xml = _build_app_props_xml()

        buf = io.BytesIO()
        with zipfile.ZipFile(buf, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr('[Content_Types].xml', content_types_xml)
            zf.writestr('_rels/.rels', root_rels_xml)
            zf.writestr('word/_rels/document.xml.rels', doc_rels_xml)
            zf.writestr('word/document.xml', document_xml)
            zf.writestr('word/styles.xml', styles_xml)
            zf.writestr('docProps/core.xml', core_xml)
            zf.writestr('docProps/app.xml', app_xml)
        return buf.getvalue()


def _build_content_types_xml() -> bytes:
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/word/document.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        '<Override PartName="/word/styles.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
        '<Override PartName="/docProps/core.xml" '
        'ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
        '<Override PartName="/docProps/app.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>'
        '</Types>'
    ).encode('utf-8')


def _build_root_rels_xml() -> bytes:
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
        'Target="word/document.xml"/>'
        '<Relationship Id="rId2" '
        'Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" '
        'Target="docProps/core.xml"/>'
        '<Relationship Id="rId3" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" '
        'Target="docProps/app.xml"/>'
        '</Relationships>'
    ).encode('utf-8')


def _build_document_rels_xml() -> bytes:
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" '
        'Target="styles.xml"/>'
        '</Relationships>'
    ).encode('utf-8')


def _build_styles_xml() -> bytes:
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<w:styles xmlns:w="{W_NS}">'
        '<w:docDefaults>'
        '<w:rPrDefault><w:rPr>'
        '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/>'
        '<w:sz w:val="19"/><w:szCs w:val="19"/>'
        f'<w:color w:val="{TEXT_HEX}"/>'
        '</w:rPr></w:rPrDefault>'
        '</w:docDefaults>'
        '<w:style w:type="paragraph" w:default="1" w:styleId="Normal">'
        '<w:name w:val="Normal"/>'
        '</w:style>'
        '<w:style w:type="paragraph" w:styleId="Heading1">'
        '<w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:qFormat/>'
        '<w:pPr><w:outlineLvl w:val="0"/></w:pPr>'
        f'<w:rPr><w:b/><w:color w:val="{PRIMARY_HEX}"/><w:sz w:val="26"/></w:rPr>'
        '</w:style>'
        '<w:style w:type="paragraph" w:styleId="Heading2">'
        '<w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:qFormat/>'
        '<w:pPr><w:outlineLvl w:val="1"/></w:pPr>'
        f'<w:rPr><w:b/><w:color w:val="{PRIMARY_HEX}"/><w:sz w:val="23"/></w:rPr>'
        '</w:style>'
        '<w:style w:type="paragraph" w:styleId="Heading3">'
        '<w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:qFormat/>'
        '<w:pPr><w:outlineLvl w:val="2"/></w:pPr>'
        f'<w:rPr><w:b/><w:color w:val="{PRIMARY_HEX}"/><w:sz w:val="21"/></w:rPr>'
        '</w:style>'
        '<w:style w:type="table" w:styleId="TableGrid">'
        '<w:name w:val="Table Grid"/>'
        '</w:style>'
        '</w:styles>'
    ).encode('utf-8')


def _build_core_props_xml(title: str, created_iso: str) -> bytes:
    cp_ns = 'http://schemas.openxmlformats.org/package/2006/metadata/core-properties'
    dc_ns = 'http://purl.org/dc/elements/1.1/'
    dcterms_ns = 'http://purl.org/dc/terms/'
    xsi_ns = 'http://www.w3.org/2001/XMLSchema-instance'
    ET.register_namespace('cp', cp_ns)
    ET.register_namespace('dc', dc_ns)
    ET.register_namespace('dcterms', dcterms_ns)
    ET.register_namespace('xsi', xsi_ns)

    root = ET.Element(f'{{{cp_ns}}}coreProperties')
    ET.SubElement(root, f'{{{dc_ns}}}title').text = _sanitize_xml_text(title)
    ET.SubElement(root, f'{{{dc_ns}}}creator').text = 'CICADA · Zonages réglementaires'
    created = ET.SubElement(root, f'{{{dcterms_ns}}}created')
    created.set(f'{{{xsi_ns}}}type', 'dcterms:W3CDTF')
    created.text = created_iso
    modified = ET.SubElement(root, f'{{{dcterms_ns}}}modified')
    modified.set(f'{{{xsi_ns}}}type', 'dcterms:W3CDTF')
    modified.text = created_iso
    return ET.tostring(root, encoding='utf-8', xml_declaration=True)


def _build_app_props_xml() -> bytes:
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">'
        '<Application>CICADA Zonages réglementaires</Application>'
        '</Properties>'
    ).encode('utf-8')
