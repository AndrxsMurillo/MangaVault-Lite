"""
Genera PDFs GRANDES 100 % sintéticos (sin contenido protegido) para pruebas de
rendimiento y memoria: páginas de manga simuladas en alta resolución
(1600×2400 px, JPEG) con ruido para que no se compriman.

Uso:  python3 tests/fixtures/generate_large.py [carpeta_salida] [tamaños_MB...]
      python3 tests/fixtures/generate_large.py /tmp/mv_large 50 100 200
Requiere: Pillow.  Escribe el PDF a mano (imágenes DCTDecode) para no recomprimir.
"""
import io
import os
import random
import sys

from PIL import Image, ImageDraw, ImageFont

W_PX, H_PX = 1600, 2400          # resolución de cada página
PAGE_W, PAGE_H = 595.0, 892.5    # tamaño en puntos (proporción 2:3)


def make_page_jpeg(seed, page_no, noise=48, quality=90):
    rnd = random.Random(seed)
    img = Image.effect_noise((W_PX // 2, H_PX // 2), noise).convert("L").resize((W_PX, H_PX))
    img = Image.merge("RGB", (img, img.point(lambda v: v * 0.9), img.point(lambda v: min(255, v + 25))))
    d = ImageDraw.Draw(img)
    # viñetas
    y = 60
    for _ in range(rnd.choice([3, 4])):
        h = rnd.randint(450, 650)
        x = 60
        cols = rnd.choice([1, 2])
        cw = (W_PX - 120 - (cols - 1) * 30) // cols
        for _ in range(cols):
            d.rectangle([x, y, x + cw, min(y + h, H_PX - 60)], outline=(0, 0, 0), width=10)
            x += cw + 30
        y += h + 30
        if y > H_PX - 200:
            break
    try:
        font = ImageFont.load_default(size=220)
    except TypeError:
        font = ImageFont.load_default()
    d.text((W_PX // 2 - 150, H_PX // 2 - 120), str(page_no), fill=(139, 92, 246), font=font)
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=quality)
    return buf.getvalue()


def write_pdf(path, target_bytes, title):
    # Pool de imágenes distintas reutilizadas (el escritor NO deduplica: cada página
    # incrusta sus propios bytes, así el archivo alcanza el tamaño pedido).
    pool = [make_page_jpeg(i, i + 1) for i in range(8)]
    avg = sum(len(p) for p in pool) / len(pool)
    pages = max(2, int(target_bytes / avg))
    offsets = []
    out = open(path, "wb")
    pos = 0

    def w(b):
        nonlocal pos
        out.write(b)
        pos += len(b)

    def obj(num, body_bytes):
        offsets.append((num, pos))
        w(f"{num} 0 obj\n".encode() + body_bytes + b"\nendobj\n")

    w(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    # 1 catálogo, 2 páginas, 3 fuente; por página: página, contenido, imagen
    page_ids = [4 + i * 3 for i in range(pages)]
    obj(1, b"<< /Type /Catalog /Pages 2 0 R >>")
    kids = " ".join(f"{p} 0 R" for p in page_ids)
    obj(2, f"<< /Type /Pages /Count {pages} /Kids [{kids}] >>".encode())
    obj(3, b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    for i in range(pages):
        pid, cid, iid = page_ids[i], page_ids[i] + 1, page_ids[i] + 2
        jpeg = pool[i % len(pool)]
        label = f"{title} - pagina {i + 1}/{pages}".encode("latin-1", "replace")
        content = (f"q {PAGE_W} 0 0 {PAGE_H} 0 0 cm /Im0 Do Q\n"
                   f"BT /F1 14 Tf 20 12 Td ({label.decode('latin-1')}) Tj ET").encode("latin-1")
        obj(pid, (f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {PAGE_W} {PAGE_H}] "
                  f"/Resources << /XObject << /Im0 {iid} 0 R >> /Font << /F1 3 0 R >> >> "
                  f"/Contents {cid} 0 R >>").encode())
        obj(cid, f"<< /Length {len(content)} >>\nstream\n".encode() + content + b"\nendstream")
        obj(iid, (f"<< /Type /XObject /Subtype /Image /Width {W_PX} /Height {H_PX} "
                  f"/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length {len(jpeg)} >>\nstream\n").encode()
            + jpeg + b"\nendstream")
    xref = pos
    total = max(n for n, _ in offsets) + 1
    table = dict(offsets)
    w(f"xref\n0 {total}\n0000000000 65535 f \n".encode())
    for n in range(1, total):
        w(f"{table.get(n, 0):010d} 00000 n \n".encode())
    w(f"trailer\n<< /Size {total} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
    out.close()
    return pages


def main():
    outdir = sys.argv[1] if len(sys.argv) > 1 else "/tmp/mv_large"
    sizes = [int(x) for x in sys.argv[2:]] or [50, 100, 200]
    os.makedirs(outdir, exist_ok=True)
    for mb in sizes:
        path = os.path.join(outdir, f"Prueba Grande {mb}MB Vol 01.pdf")
        pages = write_pdf(path, mb * 1024 * 1024, f"Prueba {mb}MB")
        print(f"{path}: {os.path.getsize(path) / 1024 / 1024:.1f} MB, {pages} páginas")


if __name__ == "__main__":
    main()
