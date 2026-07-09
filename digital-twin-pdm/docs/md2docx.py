"""Minimal, purpose-built Markdown -> .docx converter for Digital-Twin-PdM.md."""
import re, sys
from docx import Document
from docx.shared import Pt, RGBColor, Inches
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.oxml import OxmlElement

SRC, OUT = sys.argv[1], sys.argv[2]
lines = open(SRC, encoding="utf-8").read().split("\n")

doc = Document()
normal = doc.styles["Normal"]
normal.font.name = "Calibri"
normal.font.size = Pt(11)

TOKEN = re.compile(r'(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))')

def add_runs(p, text):
    for seg in TOKEN.split(text):
        if not seg:
            continue
        if seg.startswith("`") and seg.endswith("`"):
            r = p.add_run(seg[1:-1]); r.font.name = "Consolas"; r.font.size = Pt(9.5)
            r.font.color.rgb = RGBColor(0x0A, 0x5A, 0x55)
        elif seg.startswith("**") and seg.endswith("**"):
            p.add_run(seg[2:-2]).bold = True
        elif seg.startswith("["):
            m = re.match(r'\[([^\]]+)\]\(([^)]+)\)', seg)
            r = p.add_run(m.group(1)); r.font.color.rgb = RGBColor(0x0B, 0x5C, 0xAB); r.underline = True
        else:
            p.add_run(seg)

def shade(cell_or_p, hexcolor):
    el = OxmlElement("w:shd"); el.set(qn("w:val"), "clear"); el.set(qn("w:fill"), hexcolor)
    cell_or_p.get_or_add_tcPr().append(el) if hasattr(cell_or_p, "get_or_add_tcPr") else None

i = 0
n = len(lines)
while i < n:
    line = lines[i]
    stripped = line.strip()

    # fenced code block
    if stripped.startswith("```"):
        i += 1
        buf = []
        while i < n and not lines[i].strip().startswith("```"):
            buf.append(lines[i]); i += 1
        i += 1
        p = doc.add_paragraph()
        pf = p.paragraph_format; pf.left_indent = Inches(0.15); pf.space_before = Pt(4); pf.space_after = Pt(8)
        run = p.add_run("\n".join(buf))
        run.font.name = "Consolas"; run.font.size = Pt(8.5)
        # light shading box
        pPr = p._p.get_or_add_pPr()
        shd = OxmlElement("w:shd"); shd.set(qn("w:val"), "clear"); shd.set(qn("w:fill"), "F2F4F7"); pPr.append(shd)
        continue

    # table (block of | lines)
    if stripped.startswith("|") and i + 1 < n and set(lines[i+1].strip()) <= set("|-: "):
        rows = []
        while i < n and lines[i].strip().startswith("|"):
            rows.append([c.strip() for c in lines[i].strip().strip("|").split("|")])
            i += 1
        header = rows[0]; body = rows[2:]  # rows[1] is the --- separator
        t = doc.add_table(rows=1, cols=len(header)); t.style = "Light Grid Accent 1"
        for j, h in enumerate(header):
            c = t.rows[0].cells[j]; c.paragraphs[0].text = ""; add_runs(c.paragraphs[0], h)
            for rn in c.paragraphs[0].runs: rn.bold = True
        for row in body:
            cells = t.add_row().cells
            for j, val in enumerate(row[:len(header)]):
                cells[j].paragraphs[0].text = ""; add_runs(cells[j].paragraphs[0], val)
                for rn in cells[j].paragraphs[0].runs: rn.font.size = Pt(9.5)
        doc.add_paragraph()
        continue

    # headings
    if stripped.startswith("#"):
        lvl = len(stripped) - len(stripped.lstrip("#"))
        text = stripped[lvl:].strip()
        if lvl == 1:
            h = doc.add_heading("", level=0); add_runs(h, text)
        else:
            h = doc.add_heading("", level=min(lvl - 1, 4)); add_runs(h, text)
        i += 1
        continue

    # horizontal rule
    if stripped in ("---", "***", "___"):
        p = doc.add_paragraph(); pPr = p._p.get_or_add_pPr()
        pb = OxmlElement("w:pBdr"); bottom = OxmlElement("w:bottom")
        bottom.set(qn("w:val"), "single"); bottom.set(qn("w:sz"), "6"); bottom.set(qn("w:space"), "1"); bottom.set(qn("w:color"), "CBD5E1")
        pb.append(bottom); pPr.append(pb)
        i += 1
        continue

    # blockquote
    if stripped.startswith(">"):
        text = stripped.lstrip(">").strip()
        p = doc.add_paragraph(); p.paragraph_format.left_indent = Inches(0.3)
        add_runs(p, text)
        for r in p.runs: r.italic = True
        i += 1
        continue

    # ordered list
    m = re.match(r'^(\s*)(\d+)\.\s+(.*)', line)
    if m:
        indent = len(m.group(1)) // 2
        p = doc.add_paragraph(style="List Number" if indent == 0 else "List Number 2")
        add_runs(p, m.group(3)); i += 1
        continue

    # unordered list
    m = re.match(r'^(\s*)[-*]\s+(.*)', line)
    if m:
        indent = len(m.group(1)) // 2
        p = doc.add_paragraph(style="List Bullet" if indent == 0 else "List Bullet 2")
        add_runs(p, m.group(2)); i += 1
        continue

    # blank
    if stripped == "":
        i += 1
        continue

    # normal paragraph
    p = doc.add_paragraph(); add_runs(p, stripped); i += 1

doc.save(OUT)
print("wrote", OUT)
