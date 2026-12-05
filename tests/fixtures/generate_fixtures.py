"""
Genera PDFs de prueba 100 % sintéticos (sin contenido protegido).

Uso:  python3 tests/fixtures/generate_fixtures.py
Requiere: reportlab (pip install reportlab)
"""
import os
import random
from reportlab.lib.colors import HexColor, white, black
from reportlab.pdfgen import canvas

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "pdfs")
W, H = 595, 842  # A4 vertical, proporción típica de un tomo


def draw_page(c, series, vol, page, total, accent, chapter=None):
    rnd = random.Random(f"{series}-{vol}-{page}")
    c.setFillColor(white)
    c.rect(0, 0, W, H, fill=1, stroke=0)
    if page == 1:
        # Portada
        c.setFillColor(HexColor("#111118"))
        c.rect(0, 0, W, H, fill=1, stroke=0)
        c.setFillColor(HexColor(accent))
        c.circle(W / 2, H * 0.58, 170, fill=1, stroke=0)
        c.setFillColor(white)
        c.setFont("Helvetica-Bold", 44)
        c.drawCentredString(W / 2, H * 0.22, series.upper())
        c.setFont("Helvetica", 26)
        c.drawCentredString(W / 2, H * 0.16, f"Tomo {vol}")
        c.setFont("Helvetica", 11)
        c.drawCentredString(W / 2, 40, "Contenido de prueba generado para MangaVault")
        return
    # Viñetas aleatorias tipo manga
    c.setStrokeColor(black)
    c.setLineWidth(3)
    y = H - 40
    rows = rnd.choice([2, 3, 3, 4])
    row_h = (H - 80 - (rows - 1) * 12) / rows
    for _ in range(rows):
        cols = rnd.choice([1, 2, 2, 3])
        x = 30
        col_w = (W - 60 - (cols - 1) * 12) / cols
        for _ in range(cols):
            c.setFillColor(HexColor(rnd.choice(["#f4f4f4", "#e6e6e6", "#fafafa"])))
            c.rect(x, y - row_h, col_w, row_h, fill=1, stroke=1)
            c.setFillColor(HexColor(accent))
            c.circle(x + col_w * rnd.uniform(.3, .7), y - row_h * rnd.uniform(.3, .7), min(col_w, row_h) * .18, fill=1, stroke=0)
            x += col_w + 12
        y -= row_h + 12
    c.setFillColor(black)
    c.setFont("Helvetica-Bold", 64)
    c.drawCentredString(W / 2, H / 2 - 20, str(page))
    c.setFont("Helvetica", 12)
    label = f"{series} · Tomo {vol} · Página {page}/{total}"
    if chapter:
        label += f" · Capítulo {chapter}"
    c.drawCentredString(W / 2, 16, label)


def make(file_name, series, vol, pages, accent, chapters=None):
    path = os.path.join(OUT, file_name)
    c = canvas.Canvas(path, pagesize=(W, H))
    c.setTitle(f"{series} Tomo {vol}")
    starts = {s: n for n, s in (chapters or [])}
    current = None
    for p in range(1, pages + 1):
        if p in starts:
            current = starts[p]
            key = f"cap{current}"
            c.bookmarkPage(key)
            c.addOutlineEntry(f"Capítulo {current}", key, level=0)
        draw_page(c, series, vol, p, pages, accent, current)
        c.showPage()
    c.save()
    return path


def main():
    os.makedirs(OUT, exist_ok=True)
    make("Demo Ronin Vol 01.pdf", "Demo Ronin", 1, 12, "#8b5cf6", chapters=[(1, 2), (2, 6), (3, 9)])
    make("Demo Ronin Vol 02.pdf", "Demo Ronin", 2, 8, "#a78bfa")
    make("estrellas_del_cafe_tomo_1.pdf", "Estrellas del Café", 1, 6, "#f59e0b")
    with open(os.path.join(OUT, "no_es_pdf.pdf"), "w", encoding="utf-8") as f:
        f.write("Esto es texto plano con extensión .pdf\n")
    print("Fixtures generados en", OUT)


if __name__ == "__main__":
    main()
