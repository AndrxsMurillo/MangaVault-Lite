"""PDF de demostración para las capturas visuales (títulos inventados, portadas genéricas)."""
import os
from reportlab.lib.pagesizes import A5
from reportlab.pdfgen import canvas

SERIES = [
    ("Luna de Acero", [(0.10, 0.12, 0.28), (0.95, 0.75, 0.30)], 3),
    ("Kitsune Express", [(0.55, 0.10, 0.12), (0.98, 0.55, 0.25)], 2),
    ("Jardin Silencioso", [(0.08, 0.25, 0.20), (0.60, 0.85, 0.55)], 1),
    ("Ronin del Norte", [(0.18, 0.10, 0.30), (0.75, 0.60, 0.98)], 4),
    ("Marea Roja", [(0.05, 0.18, 0.32), (0.95, 0.35, 0.40)], 2),
]


def make(out_dir):
    os.makedirs(out_dir, exist_ok=True)
    files = []
    w, h = A5
    for title, (bg, fg), n in SERIES:
        for vol in range(1, n + 1):
            if title == "Ronin del Norte" and vol == 3:
                continue  # hueco a propósito: «Falta: Tomo 3»
            path = os.path.join(out_dir, f"{title} Vol {vol:02d}.pdf")
            c = canvas.Canvas(path, pagesize=A5)
            c.setFillColorRGB(*bg); c.rect(0, 0, w, h, fill=1, stroke=0)
            c.setFillColorRGB(*fg)
            c.circle(w / 2, h * 0.58, w * (0.22 + 0.03 * vol), fill=1, stroke=0)
            c.setFillColorRGB(1, 1, 1)
            c.setFont("Helvetica-Bold", 22); c.drawCentredString(w / 2, h * 0.24, title.upper())
            c.setFont("Helvetica", 13); c.drawCentredString(w / 2, h * 0.24 - 22, f"Tomo {vol}")
            c.showPage()
            for p in range(2, 6):
                c.setFillColorRGB(1, 1, 1); c.rect(0, 0, w, h, fill=1, stroke=0)
                c.setFillColorRGB(0.2, 0.2, 0.2); c.setFont("Helvetica", 11); c.drawCentredString(w / 2, 30, f"{title} · {vol} · {p}")
                c.showPage()
            c.save()
            files.append(path)
    return files
