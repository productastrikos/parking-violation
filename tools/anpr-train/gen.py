"""
Synthetic UAE number plates for fine-tuning the plate reader (fast-plate-ocr CCT-S).

Each sample is what the app's plate DETECTOR hands the reader: a loosely cropped
plate, perspective-skewed, blurred, noisy, low-res, JPEG'd, then resized to 128x64.

Label format (10 slots, '_' = pad):  slots 0-1 = code (left-justified),
slots 2.. = number.  "13" + "48217" -> "1348217";  "5" + "12345" -> "5_12345";
"A" + "27654" -> "A_27654";  no code -> "__12345".  Empty label = not a plate.

usage: python gen.py OUT_DIR COUNT [SEED]
"""
import csv
import math
import os
import random
import sys
from multiprocessing import Pool

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

FONTS = "C:/Windows/Fonts/" if os.name == "nt" else "/fonts/"
NUM_FONTS = ["bahnschrift.ttf", "arialbd.ttf", "ARIALNB.TTF", "ARIALN.TTF", "tahomabd.ttf", "segoeuib.ttf",
             "verdanab.ttf", "calibrib.ttf", "trebucbd.ttf", "impact.ttf", "arial.ttf", "consolab.ttf"]
NUM_FONT_W = [6, 6, 4, 2, 3, 2, 1, 2, 1, 1, 2, 1]
TXT_FONTS = ["arialbd.ttf", "arial.ttf", "tahoma.ttf", "segoeuib.ttf", "bahnschrift.ttf", "verdana.ttf"]
AR_FONTS = ["arial.ttf", "tahoma.ttf", "ARIALUNI.ttf", "segoeui.ttf"]

EMIRATES = {
    # name: (EN texts, AR text, code generator)
    "AbuDhabi": (["ABU DHABI", "A.D", "ABU DHABI U.A.E", "AD"], "أبوظبي", lambda r: str(r.choice(list(range(1, 22)) + [50, 50, 1, 1, 2, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18]))),
    "Dubai": (["DUBAI", "DUBAI U.A.E", "Dubai"], "دبي", lambda r: r.choice("ABCDEFGHIJKLMNOPQRSTUVWXYZ") if r.random() < 0.72 else r.choice(["AA", "BB", "CC", "DD", "EE", "FF", "GG", "HH", "II", "JJ", "KK"])),
    "Sharjah": (["SHARJAH", "SHJ", "SHARJAH U.A.E"], "الشارقة", lambda r: r.choice(["1", "2", "3", "4", "1", "2", "3"]) if r.random() < 0.8 else r.choice("ABCDEFGH")),
    "Ajman": (["AJMAN", "AJMAN U.A.E"], "عجمان", lambda r: r.choice("ABCDEHK")),
    "RAK": (["RAS AL KHAIMAH", "R.A.K", "RAK"], "رأس الخيمة", lambda r: r.choice("ABCDIKMNSVY")),
    "Fujairah": (["FUJAIRAH", "FUJ"], "الفجيرة", lambda r: r.choice("ABCDEFGKMPRST")),
    "UAQ": (["UMM AL QAIWAIN", "U.A.Q", "UAQ"], "أم القيوين", lambda r: r.choice("ABCDFGHIX")),
}
EMIRATE_W = {"AbuDhabi": 30, "Dubai": 30, "Sharjah": 14, "Ajman": 7, "RAK": 7, "Fujairah": 6, "UAQ": 6}
BOX_COLORS = [(178, 30, 36), (200, 40, 40), (30, 70, 160), (20, 120, 60), (110, 60, 30), (20, 20, 20), (230, 110, 20), (90, 40, 120), (0, 140, 160)]
ARABIC_DIGITS = "٠١٢٣٤٥٦٧٨٩"
DEALERS = ["AL FUTTAIM", "AL TAYER MOTORS", "ARABIAN AUTOMOBILES", "AL NABOODAH", "GARGASH", "AL HABTOOR", "JUMA AL MAJID", "EMIRATES MOTOR CO", "TRADING ENTERPRISES", "AUTO CITY", "NISSAN", "TOYOTA", "LEXUS"]

_font_cache = {}


def font(name, size):
    k = (name, size)
    if k not in _font_cache:
        try:
            _font_cache[k] = ImageFont.truetype(FONTS + name, size)
        except OSError:
            _font_cache[k] = ImageFont.truetype(FONTS + "arial.ttf", size)
    return _font_cache[k]


def rnd_number(r):
    n = r.choices([5, 4, 3, 2, 1], [44, 30, 14, 8, 4])[0]
    first = r.choice("123456789")
    return first + "".join(r.choice("0123456789") for _ in range(n - 1))


def fit_text(draw, text, fname, box_w, box_h, squeeze=1.0):
    """Largest font size so text fits (box_w, box_h); returns font and size of text."""
    lo, hi = 6, 400
    while lo < hi:
        mid = (lo + hi + 1) // 2
        f = font(fname, mid)
        b = draw.textbbox((0, 0), text, font=f)
        if (b[2] - b[0]) * squeeze <= box_w and (b[3] - b[1]) <= box_h:
            lo = mid
        else:
            hi = mid - 1
    f = font(fname, lo)
    b = draw.textbbox((0, 0), text, font=f)
    return f, b


def draw_text_in(img, text, fname, x, y, w, h, color, squeeze=1.0, align="center", tracking=0):
    """Draw text fitted in a box, optionally horizontally squeezed (condensed plate fonts)."""
    tmp = ImageDraw.Draw(img)
    f, b = fit_text(tmp, text, fname, w, h, squeeze)
    tw, th = b[2] - b[0], b[3] - b[1]
    if tw <= 0 or th <= 0:
        return
    layer = Image.new("L", (tw + 4 + tracking * len(text), th + 4), 0)
    d = ImageDraw.Draw(layer)
    if tracking:
        cx = 2
        for ch in text:
            cb = d.textbbox((0, 0), ch, font=f)
            d.text((cx - cb[0], 2 - b[1]), ch, font=f, fill=255)
            cx += (cb[2] - cb[0]) + tracking
        layer = layer.crop((0, 0, cx + 2, layer.height))
    else:
        d.text((2 - b[0], 2 - b[1]), text, font=f, fill=255)
    if squeeze != 1.0:
        layer = layer.resize((max(1, int(layer.width * squeeze)), layer.height), Image.BILINEAR)
    if layer.width > w:
        layer = layer.resize((w, layer.height), Image.BILINEAR)
    if align == "center":
        px = x + (w - layer.width) // 2
    elif align == "left":
        px = x
    else:
        px = x + w - layer.width
    py = y + (h - layer.height) // 2
    img.paste(Image.new("RGB", layer.size, color), (px, py), layer)


def ar(text):
    # No text shaping available: reversed, unjoined Arabic still looks like Arabic clutter.
    return text[::-1]


def logo(img, r, x, y, w, h, color):
    """A vague emblem: circles / falcon-ish blob."""
    d = ImageDraw.Draw(img)
    kind = r.random()
    if kind < 0.4:
        d.ellipse((x, y, x + w, y + h), outline=color, width=max(2, w // 14))
        d.ellipse((x + w * 0.3, y + h * 0.3, x + w * 0.7, y + h * 0.7), fill=color)
    elif kind < 0.7:
        pts = [(x + r.random() * w, y + r.random() * h) for _ in range(6)]
        d.polygon(pts, fill=color)
    else:
        for i in range(3):
            d.arc((x + i * w / 8, y + i * h / 8, x + w - i * w / 8, y + h - i * h / 8), r.randint(0, 180), r.randint(200, 360), fill=color, width=max(2, w // 12))


def plate_image(r, emirate, code, number):
    """Render one plate (RGB, high-res) in one of the real designs seen in real/DESIGNS.md."""
    en_texts, ar_text, _ = EMIRATES[emirate]
    en = r.choice(en_texts)
    base = r.choice([(250, 250, 250)] * 8 + [(245, 242, 230), (236, 238, 240), (250, 246, 220), (230, 230, 230)])
    numfont = r.choices(NUM_FONTS, NUM_FONT_W)[0]
    ink = r.choice([(10, 10, 10)] * 6 + [(30, 30, 40), (40, 20, 20)])
    # Real plates use a tall, condensed face.
    squeeze = r.uniform(0.6, 0.95) if numfont not in ("ARIALNB.TTF", "ARIALN.TTF", "impact.ttf") else r.uniform(0.85, 1.05)
    tracking = r.choice([0, 0, 0, 6, 12])
    TF = lambda: r.choice(TXT_FONTS)
    AF = lambda: r.choice(AR_FONTS)
    red = r.choice([(178, 30, 36), (200, 35, 40), (160, 25, 30)])

    def canvas(short):
        W, H = (600, 300) if short else (1040, r.randint(200, 235))
        img = Image.new("RGB", (W, H), base)
        return img, ImageDraw.Draw(img), W, H

    def date_sticker(img, x, y, w, h):
        if r.random() < 0.35:
            ImageDraw.Draw(img).rectangle((x, y, x + w, y + h), fill=r.choice([(40, 90, 170), (250, 250, 250), (200, 60, 60), (60, 140, 80)]))
            col = (255, 255, 255) if r.random() < 0.5 else (20, 20, 20)
            draw_text_in(img, f"{r.randint(1, 12):02d}", "arialbd.ttf", x + 2, y + 2, w - 4, h // 2 - 2, col)
            draw_text_in(img, str(r.randint(2008, 2026)), "arialbd.ttf", x + 2, y + h // 2, w - 4, h // 2 - 2, col)

    def long_code_left(img, d, W, H, code_box=None, block_lines=(None, None), logo_mid=False):
        """Code at the far left (plain or in a coloured square), a small 2-line text block, the number right."""
        m = int(H * 0.07)
        if code_box:
            bw = int(H * r.uniform(0.8, 1.0))
            d.rectangle((m, m, m + bw, H - m), fill=code_box)
            draw_text_in(img, code, numfont, m + 6, int(H * 0.14), bw - 12, int(H * 0.72), (255, 255, 255), squeeze)
            x = m + bw + int(W * 0.015)
        else:
            cw = int(W * r.uniform(0.09, 0.14)) * max(1, len(code.strip()))
            draw_text_in(img, code, numfont, m, int(H * 0.1), cw, int(H * 0.8), ink, squeeze)
            x = m + cw + int(W * 0.015)
        bw2 = int(W * r.uniform(0.09, 0.13))
        top, bot = block_lines
        if top:
            draw_text_in(img, top, AF() if top != en else TF(), x, int(H * 0.22), bw2, int(H * 0.25), ink)
        if bot:
            draw_text_in(img, bot, TF(), x, int(H * 0.52), bw2, int(H * 0.22), ink)
        x += bw2 + int(W * 0.015)
        if logo_mid:
            lg = int(H * 0.75)
            for k in range(3):  # multicoloured calligraphy-like swoosh
                c = r.choice([(30, 90, 200), (200, 30, 140), (220, 40, 40), (20, 150, 200)])
                d.arc((x + k * lg // 8, int(H * 0.12) + k * 6, x + lg, int(H * 0.12) + lg), r.randint(0, 120), r.randint(180, 360), fill=c, width=max(4, lg // 10))
            x += lg + int(W * 0.02)
        elif r.random() < 0.3:
            date_sticker(img, x, int(H * 0.3), int(H * 0.28), int(H * 0.36))
            x += int(H * 0.32)
        draw_text_in(img, number, numfont, x, int(H * 0.08), W - x - m, int(H * 0.84), ink, squeeze, tracking=tracking)
        return img

    def two_row(title_parts, number_band=None, band_col=None, band_ink=None):
        """Title row (band or plain) holding the code and emirate names; the number large below."""
        img, d, W, H = canvas(True)
        th = int(H * r.uniform(0.3, 0.38))
        if band_col:
            d.rectangle((0, 0, W, th), fill=band_col)
        tink = band_ink or ink
        n = len(title_parts)
        x = int(W * 0.04)
        slot = (W - 2 * x) // n
        for kind, txt in title_parts:
            if kind == "code":
                draw_text_in(img, txt, numfont, x, int(th * 0.08), slot, int(th * 0.84), tink, squeeze)
            elif kind == "ar":
                draw_text_in(img, ar(txt), AF(), x + slot // 8, int(th * 0.2), slot * 3 // 4, int(th * 0.6), tink)
            else:
                draw_text_in(img, txt, TF(), x + slot // 8, int(th * 0.25), slot * 3 // 4, int(th * 0.5), tink)
            x += slot
        draw_text_in(img, number, numfont, int(W * 0.06), th + int(H * 0.04), int(W * 0.88), H - th - int(H * 0.1), number_band or ink, squeeze, tracking=tracking)
        return img

    if emirate == "Dubai":
        k = r.random()
        if k < 0.4:  # old long plate
            img, d, W, H = canvas(False)
            return long_code_left(img, d, W, H, block_lines=("دبي"[::-1], "DUBAI"))
        if k < 0.62:  # two-row: code + number on TOP row, DUBAI + Arabic below
            img, d, W, H = canvas(True)
            th = int(H * r.uniform(0.58, 0.68))
            cw = int(W * 0.14) * max(1, len(code.strip()))
            draw_text_in(img, code, numfont, int(W * 0.04), int(H * 0.06), cw, th - int(H * 0.06), ink, squeeze)
            draw_text_in(img, number, numfont, int(W * 0.06) + cw, int(H * 0.06), W - cw - int(W * 0.1), th - int(H * 0.06), ink, squeeze, tracking=tracking)
            draw_text_in(img, "DUBAI", TF(), int(W * 0.08), th + 6, int(W * 0.35), H - th - 20, ink)
            draw_text_in(img, ar("دبي"), AF(), int(W * 0.6), th + 6, int(W * 0.3), H - th - 20, ink)
            if r.random() < 0.3:
                date_sticker(img, int(W * 0.45), th + 6, int(W * 0.1), H - th - 20)
            return img
        if k < 0.76:  # 2017: code left, multicoloured logo, number right
            img, d, W, H = canvas(False)
            return long_code_left(img, d, W, H, logo_mid=True)
        if k < 0.92:  # 2023: DUBAI wordmark top-left
            if r.random() < 0.65:
                img, d, W, H = canvas(False)
                lw = int(W * 0.25)
                draw_text_in(img, "DUBAI", TF(), int(W * 0.04), int(H * 0.08), lw, int(H * 0.3), ink)
                draw_text_in(img, code, numfont, int(W * 0.04), int(H * 0.42), lw, int(H * 0.5), ink, squeeze)
                draw_text_in(img, number, numfont, int(W * 0.32), int(H * 0.08), int(W * 0.64), int(H * 0.84), ink, squeeze, tracking=tracking)
                return img
            img, d, W, H = canvas(True)
            th = int(H * 0.36)
            draw_text_in(img, "DUBAI", TF(), int(W * 0.05), int(H * 0.06), int(W * 0.4), th - int(H * 0.08), ink)
            draw_text_in(img, code, numfont, int(W * 0.62), int(H * 0.04), int(W * 0.3), th, ink, squeeze)
            draw_text_in(img, number, numfont, int(W * 0.06), th + int(H * 0.04), int(W * 0.88), H - th - int(H * 0.1), ink, squeeze, tracking=tracking)
            return img
        # Export (blue, white characters) — code on top row, number below.
        img = two_row([("en", "DUBAI"), ("code", code), ("ar", "تصدير")])
        arr = np.array(img)
        blue = np.array(r.choice([(30, 70, 160), (40, 110, 190)]), np.uint8)
        light = arr.mean(axis=2) > 128
        arr[light] = blue
        arr[~light] = (250, 250, 250)
        return Image.fromarray(arr)

    if emirate == "AbuDhabi":
        k = r.random()
        if k < 0.45:  # short red-band: white code centred in a red top band
            return two_row([("ar", "أبوظبي"), ("code", code), ("en", r.choice(["A.D", "U.A.E", "A.D U.A.E"]))], band_col=red, band_ink=(255, 255, 255))
        if k < 0.85:  # long plate, solid red square at far left with the white code
            img, d, W, H = canvas(False)
            return long_code_left(img, d, W, H, code_box=red, block_lines=("أبوظبي"[::-1], r.choice(["UAE AD", "A.D", "ABU DHABI"])))
        if k < 0.93:  # other band colours (transport/commercial)
            return two_row([("en", r.choice(["TRP.", "A.D", "PRIVATE"])), ("code", code), ("ar", "أبوظبي")], band_col=r.choice(BOX_COLORS), band_ink=(255, 255, 255))
        img, d, W, H = canvas(False)
        return long_code_left(img, d, W, H, block_lines=("أبوظبي"[::-1], "A.D"))

    if emirate == "Sharjah":
        k = r.random()
        if k < 0.55:  # current two-row: SHARJAH + code + Arabic, number, U.A.E + Arabic
            img, d, W, H = canvas(True)
            th = int(H * 0.27)
            draw_text_in(img, "SHARJAH", TF(), int(W * 0.04), int(H * 0.05), int(W * 0.32), th - int(H * 0.06), ink)
            draw_text_in(img, code, numfont, int(W * 0.42), int(H * 0.02), int(W * 0.16), th, ink, squeeze)
            draw_text_in(img, ar("الشارقة"), AF(), int(W * 0.64), int(H * 0.05), int(W * 0.32), th - int(H * 0.06), ink)
            bt = int(H * 0.8)
            draw_text_in(img, number, numfont, int(W * 0.06), th + 4, int(W * 0.88), bt - th - 8, ink, squeeze, tracking=tracking)
            draw_text_in(img, "U.A.E", TF(), int(W * 0.1), bt, int(W * 0.3), H - bt - 8, ink)
            draw_text_in(img, ar("الإمارات"), AF(), int(W * 0.6), bt, int(W * 0.3), H - bt - 8, ink)
            return img
        orange = r.choice([(232, 112, 32), (220, 90, 30), (240, 140, 40)])
        if k < 0.8:  # orange left panel, long
            img, d, W, H = canvas(False)
            return long_code_left(img, d, W, H, code_box=orange, block_lines=("الشارقة"[::-1], "SHJ."))
        return two_row([("en", "SHARJAH"), ("code", code), ("ar", "الشارقة")], band_col=orange, band_ink=(255, 255, 255))

    # RAK, Ajman, Fujairah, UAQ: few real photos — two-row with the code in the title row, or long code-left.
    short_names = {"RAK": "RAK", "Ajman": "AJ", "Fujairah": "F", "UAQ": "UAQ"}
    if r.random() < 0.55:
        return two_row([("en", "UAE " + short_names[emirate]), ("code", code), ("ar", ar_text)])
    img, d, W, H = canvas(False)
    box = r.choice([None, None, r.choice(BOX_COLORS)])
    return long_code_left(img, d, W, H, code_box=box, block_lines=(ar(ar_text), short_names[emirate]))


def finish_plate(r, img, number):
    """Distractors, border and screws on top of any design."""
    W, H = img.size
    d = ImageDraw.Draw(img)
    ink = (20, 20, 20)
    # Small distractors: U.A.E, Arabic-Indic digits, divider line.
    if r.random() < 0.3:
        draw_text_in(img, "U.A.E", r.choice(TXT_FONTS), int(W * 0.8), int(H * 0.82), int(W * 0.15), int(H * 0.14), ink)
    if r.random() < 0.15:
        draw_text_in(img, "".join(ARABIC_DIGITS[int(c)] for c in number), r.choice(AR_FONTS), int(W * 0.35), int(H * 0.82), int(W * 0.3), int(H * 0.15), ink)
    # Border.
    bwid = r.choice([0, 3, 6, 10])
    if bwid:
        d.rounded_rectangle((0, 0, W - 1, H - 1), radius=r.choice([0, 12, 24]), outline=r.choice([(10, 10, 10), (60, 60, 60), (150, 150, 150)]), width=bwid)
    # Screws.
    if r.random() < 0.4:
        for sx in (0.12, 0.88):
            cx, cy = int(W * sx + r.randint(-20, 20)), int(H * r.choice([0.12, 0.5, 0.88]))
            rr = int(H * 0.04)
            d.ellipse((cx - rr, cy - rr, cx + rr, cy + rr), fill=r.choice([(160, 160, 160), (90, 90, 90), (200, 190, 150)]))
    return img


def add_frame(r, img):
    """Dealer plate frame (chrome/black) with small text — common, and a classic distractor."""
    W, H = img.size
    t = int(H * r.uniform(0.06, 0.16))
    col = r.choice([(20, 20, 20), (180, 180, 185), (120, 120, 125), (40, 40, 45)])
    out = Image.new("RGB", (W + 2 * t, H + 2 * t + (t if r.random() < 0.5 else 0)), col)
    out.paste(img, (t, t))
    if r.random() < 0.6:
        txtcol = (230, 230, 230) if sum(col) < 300 else (30, 30, 30)
        draw_text_in(out, r.choice(DEALERS), r.choice(TXT_FONTS), t * 3, H + t, W - 4 * t, out.height - H - t, txtcol)
    return out


def background(r, w, h):
    kind = r.random()
    if kind < 0.75:
        c = np.array(r.choice([(20, 20, 25), (200, 200, 205), (240, 240, 240), (120, 20, 20), (30, 50, 90), (90, 90, 95), (160, 150, 130)]), np.float32)
        g = np.linspace(r.uniform(0.6, 1.0), r.uniform(0.6, 1.2), h, dtype=np.float32)[:, None, None]
        bg = np.clip(c[None, None, :] * g + np.random.normal(0, 6, (h, w, 3)), 0, 255)
    else:
        bg = np.random.uniform(0, 255, (max(2, h // 16), max(2, w // 16), 3)).astype(np.float32)
        bg = cv2.resize(bg, (w, h), interpolation=cv2.INTER_CUBIC)
        bg = cv2.GaussianBlur(bg, (0, 0), r.uniform(4, 14))
    return np.clip(bg, 0, 255).astype(np.uint8)


def photo_effects(r, plate_np):
    """Lighting on the plate itself: shadow, glare, dirt, colour cast."""
    h, w = plate_np.shape[:2]
    out = plate_np.astype(np.float32)
    if r.random() < 0.35:  # hard shadow
        pts = np.array([[r.uniform(-w, w * 2), -10], [r.uniform(-w, w * 2), -10], [r.uniform(-w, w * 2), h + 10], [r.uniform(-w, w * 2), h + 10]], np.int32)
        mask = np.zeros((h, w), np.float32)
        cv2.fillConvexPoly(mask, cv2.convexHull(pts), 1.0)
        mask = cv2.GaussianBlur(mask, (0, 0), r.uniform(1, 12))
        out *= (1 - mask * r.uniform(0.3, 0.65))[..., None]
    if r.random() < 0.25:  # glare
        cx, cy = r.uniform(0, w), r.uniform(0, h)
        yy, xx = np.mgrid[0:h, 0:w]
        rad = r.uniform(0.1, 0.5) * w
        g = np.exp(-(((xx - cx) ** 2 + (yy - cy) ** 2) / (2 * rad ** 2)))
        out += (g * r.uniform(60, 180))[..., None]
    if r.random() < 0.3:  # dirt / dust
        n = r.randint(20, 300)
        for _ in range(n):
            x, y = r.randint(0, w - 1), r.randint(0, h - 1)
            cv2.circle(out, (x, y), r.randint(1, max(2, h // 40)), (r.uniform(60, 140),) * 3, -1)
        out = cv2.GaussianBlur(out, (3, 3), 0) * 0.5 + out * 0.5
    if r.random() < 0.5:  # colour cast + brightness/contrast
        out = out * np.array([r.uniform(0.8, 1.15) for _ in range(3)], np.float32) * r.uniform(0.55, 1.2) + r.uniform(-40, 30)
    return np.clip(out, 0, 255).astype(np.uint8)


def sample(args):
    idx, seed, out_dir = args
    r = random.Random(seed * 1_000_003 + idx)
    np.random.seed((seed * 7919 + idx) % (2**32))
    negative = r.random() < 0.03
    emirate = r.choices(list(EMIRATE_W), list(EMIRATE_W.values()))[0]
    code = EMIRATES[emirate][2](r)
    if r.random() < 0.04:
        code = ""
    number = rnd_number(r)
    label = "" if negative else code.ljust(2, "_") + number

    plate = plate_image(r, emirate, code or " ", number)
    plate = finish_plate(r, plate, number)
    if r.random() < 0.3:
        plate = add_frame(r, plate)
    plate_np = photo_effects(r, np.array(plate))
    ph, pw = plate_np.shape[:2]

    # Place on a background and warp with a random perspective.
    S = 2.2
    BW, BH = int(pw * S), int(ph * S * 1.6)
    bg = background(r, BW, BH)
    ox, oy = (BW - pw) // 2, (BH - ph) // 2
    src = np.float32([[0, 0], [pw, 0], [pw, ph], [0, ph]])
    rot = math.radians(r.gauss(0, 5) if r.random() < 0.85 else r.uniform(-15, 15))
    yaw = r.uniform(-0.28, 0.28) if r.random() < 0.6 else 0  # side view: one end shorter
    pitch = r.uniform(-0.12, 0.12)
    shear = r.gauss(0, 0.06)
    cx, cy = pw / 2, ph / 2
    dst = []
    for x, y in src:
        x0, y0 = x - cx, y - cy
        x0 += shear * y0
        sy = 1 + yaw * (x0 / cx)
        sx = 1 + pitch * (y0 / cy)
        x1, y1 = x0 * sx, y0 * sy
        xr = x1 * math.cos(rot) - y1 * math.sin(rot)
        yr = x1 * math.sin(rot) + y1 * math.cos(rot)
        dst.append([xr + cx + ox, yr + cy + oy])
    dst = np.float32(dst)
    M = cv2.getPerspectiveTransform(src, dst)
    warped = cv2.warpPerspective(plate_np, M, (BW, BH), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_TRANSPARENT, dst=bg.copy())
    # (BORDER_TRANSPARENT writes over dst only where the plate is.)
    scene = warped

    # The detector's box: bounding rect of the plate, with jitter (sometimes clipping a bit).
    x1, y1 = dst[:, 0].min(), dst[:, 1].min()
    x2, y2 = dst[:, 0].max(), dst[:, 1].max()
    bw, bh = x2 - x1, y2 - y1
    if negative:
        x1, y1 = r.uniform(0, BW * 0.5), r.uniform(0, BH * 0.2)
        x2, y2 = x1 + bw * r.uniform(0.4, 1), y1 + bh * r.uniform(0.4, 1)
    else:
        # Mostly loose; never clips more than a hair (a clipped digit would teach the model to guess).
        x1 += bw * r.uniform(-0.08, 0.01)
        x2 += bw * r.uniform(-0.01, 0.08)
        y1 += bh * r.uniform(-0.14, 0.03)
        y2 += bh * r.uniform(-0.03, 0.14)
    x1, y1 = max(0, int(x1)), max(0, int(y1))
    x2, y2 = min(BW, int(x2)), min(BH, int(y2))
    crop = scene[y1:y2, x1:x2]

    # Resolution: how many pixels the plate really had in the photo.
    # Kept legible to a person: small plates get little extra blur; big ones may get motion blur.
    target_w = int(r.choice([r.uniform(56, 110), r.uniform(100, 220), r.uniform(180, 420)]))
    th = max(8, int(crop.shape[0] * target_w / crop.shape[1]))
    small = cv2.resize(crop, (target_w, th), interpolation=cv2.INTER_AREA)
    if target_w < 100:
        if r.random() < 0.3:
            small = cv2.GaussianBlur(small, (0, 0), r.uniform(0.3, 0.7))
    elif r.random() < 0.3:
        k = r.choice([3, 3, 5]) if target_w < 200 else r.choice([3, 5, 5])
        kern = np.zeros((k, k), np.float32)
        if r.random() < 0.5:
            kern[k // 2, :] = 1
        else:
            kern[:, k // 2] = 1
        small = cv2.filter2D(small, -1, kern / k)
    elif r.random() < 0.4:
        small = cv2.GaussianBlur(small, (0, 0), r.uniform(0.4, 1.0 if target_w < 200 else 1.6))
    if r.random() < 0.6:
        small = np.clip(small.astype(np.float32) + np.random.normal(0, r.uniform(2, 10), small.shape), 0, 255).astype(np.uint8)
    q = r.randint(30 if target_w < 100 else 20, 95)
    ok, enc = cv2.imencode(".jpg", small, [cv2.IMWRITE_JPEG_QUALITY, q])
    small = cv2.imdecode(enc, cv2.IMREAD_COLOR)
    if r.random() < 0.1:
        small = cv2.cvtColor(cv2.cvtColor(small, cv2.COLOR_RGB2GRAY), cv2.COLOR_GRAY2RGB)
    final = cv2.resize(small, (128, 64), interpolation=cv2.INTER_LINEAR)
    name = f"s{seed}_{idx:06d}.png"
    cv2.imwrite(os.path.join(out_dir, "img", name), cv2.cvtColor(final, cv2.COLOR_RGB2BGR))
    return f"img/{name}", label, emirate if not negative else "Unknown"


def main():
    out_dir, count = sys.argv[1], int(sys.argv[2])
    seed = int(sys.argv[3]) if len(sys.argv) > 3 else 1
    os.makedirs(os.path.join(out_dir, "img"), exist_ok=True)
    # Labels are written as samples finish, so a stopped run still leaves a usable set.
    with Pool(max(1, (os.cpu_count() or 4) - 4)) as p, open(os.path.join(out_dir, "labels.csv"), "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["image_path", "plate_text", "plate_region"])
        for n, row in enumerate(p.imap_unordered(sample, [(i, seed, out_dir) for i in range(count)], chunksize=32), 1):
            w.writerow(row)
            if n % 2000 == 0:
                f.flush()
                print(f"{n}/{count}", flush=True)
    print(f"wrote {count} samples to {out_dir}")


if __name__ == "__main__":
    main()
