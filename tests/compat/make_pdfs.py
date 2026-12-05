"""PDF de prueba con distintos tipos de imagen (para evaluar PDF.js con y sin WebAssembly).
- jpeg.pdf: imagen JPEG (DCTDecode)  → la decodifica el navegador, no necesita WebAssembly
- png.pdf:  imagen sin pérdida (FlateDecode) → JavaScript puro
- jpx.pdf:  imagen JPEG 2000 (JPXDecode) → PDF.js usa openjpeg.wasm
"""
import io, os, sys, zlib
from PIL import Image, ImageDraw

def art(w=600, h=900):
    im = Image.new("RGB", (w, h), (30, 20, 60))
    d = ImageDraw.Draw(im)
    for i in range(0, h, 40):
        d.rectangle([0, i, w, i + 18], fill=(139, 92, 246) if (i // 40) % 2 else (196, 181, 253))
    d.ellipse([w * .2, h * .3, w * .8, h * .7], fill=(245, 243, 255))
    return im

def pdf_with_image(stream, filt, w, h, extra=b""):
    objs = []
    objs.append(b"<< /Type /Catalog /Pages 2 0 R >>")
    objs.append(b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>")
    objs.append(b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>")
    objs.append(b"<< /Type /XObject /Subtype /Image /Width %d /Height %d /BitsPerComponent 8 /ColorSpace /DeviceRGB /Filter /%s %s/Length %d >>\nstream\n" % (w, h, filt, extra, len(stream)) + stream + b"\nendstream")
    content = b"q 400 0 0 600 0 0 cm /Im0 Do Q"
    objs.append(b"<< /Length %d >>\nstream\n" % len(content) + content + b"\nendstream")
    out = io.BytesIO(); out.write(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n"); offs = []
    for i, o in enumerate(objs, 1):
        offs.append(out.tell()); out.write(b"%d 0 obj\n" % i + o + b"\nendobj\n")
    x = out.tell()
    out.write(b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1))
    for o in offs: out.write(b"%010d 00000 n \n" % o)
    out.write(b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, x))
    return out.getvalue()

def make(d):
    os.makedirs(d, exist_ok=True)
    im = art(); w, h = im.size
    b = io.BytesIO(); im.save(b, "JPEG", quality=85)
    open(os.path.join(d, "Compat JPEG Vol 01.pdf"), "wb").write(pdf_with_image(b.getvalue(), b"DCTDecode", w, h))
    open(os.path.join(d, "Compat PNG Vol 01.pdf"), "wb").write(pdf_with_image(zlib.compress(im.tobytes()), b"FlateDecode", w, h))
    b = io.BytesIO(); im.save(b, "JPEG2000")
    open(os.path.join(d, "Compat JPX Vol 01.pdf"), "wb").write(pdf_with_image(b.getvalue(), b"JPXDecode", w, h))
    return [os.path.join(d, f) for f in ("Compat JPEG Vol 01.pdf", "Compat PNG Vol 01.pdf", "Compat JPX Vol 01.pdf")]

if __name__ == "__main__":
    print(make(sys.argv[1] if len(sys.argv) > 1 else "/tmp/compat_pdfs"))
