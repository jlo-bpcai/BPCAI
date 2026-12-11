#!/usr/bin/env python3
"""DXF -> JPEG-картинки для ИИ (общий вид + увеличенные фрагменты) и текст чертежа.

Использование:  dxf_render.py <in.dxf> <out_dir> [лимит_памяти_МБ] [длинная_сторона_px]
Результат: одна строка JSON в stdout (всегда код выхода 0):
  {"ok": true, "images": [{"file", "label", "width", "height"}], "text": "...", "stats": {...}}
  {"ok": false, "error": "..."}
"""
import json
import os
import sys


def out(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False))
    sys.stdout.flush()


def limit_memory(mb):
    # Защита сервера: тяжёлый чертёж не должен «положить» весь сайт
    try:
        import resource
        b = int(mb) * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_AS, (b, b))
    except Exception:
        pass


def clean(s, n=200):
    return " ".join(str(s).split())[:n]


def collect_text(doc, limit_items=400):
    """Тексты, размеры, атрибуты блоков (в т.ч. штамп из листов компоновки), слои."""
    lines, dims = [], []
    counts = {}
    try:
        layers = [l.dxf.name for l in doc.layers]
    except Exception:
        layers = []
    for layout in doc.layouts:
        name = getattr(layout, "name", "?")
        for e in layout:
            try:
                t = e.dxftype()
            except Exception:
                continue
            counts[t] = counts.get(t, 0) + 1
            try:
                if t == "TEXT":
                    s, p = e.dxf.text, e.dxf.insert
                elif t == "MTEXT":
                    s, p = e.plain_text(), e.dxf.insert
                elif t == "INSERT":
                    for a in getattr(e, "attribs", []):
                        if len(lines) < limit_items and a.dxf.text:
                            lines.append(f"[{name}] {a.dxf.tag}: {clean(a.dxf.text)}")
                    continue
                elif t == "DIMENSION":
                    m = None
                    try:
                        m = e.get_measurement()
                        m = round(float(m), 2)
                    except Exception:
                        pass
                    txt = (e.dxf.text or "").strip()
                    if len(dims) < 200:
                        dims.append(f"[{name}] размер: измерено {m if m is not None else '?'}"
                                    + (f", подпись «{clean(txt, 60)}»" if txt and txt != "<>" else ""))
                    continue
                else:
                    continue
                if len(lines) < limit_items and s and str(s).strip():
                    lines.append(f"[{name}] {clean(s)} @{round(p[0], 1)},{round(p[1], 1)}")
            except Exception:
                continue
    head = [
        "Формат: CAD (DXF), отрисован сервером.",
        f"Слои ({len(layers)}): {', '.join(layers[:60])}",
        "Объекты: " + ", ".join(f"{k}:{v}" for k, v in sorted(counts.items(), key=lambda kv: -kv[1])[:15]),
    ]
    body = []
    if lines:
        body.append("Тексты и атрибуты (лист/пространство, текст @x,y):")
        body += lines
    if dims:
        body.append("Размеры (измеренное значение и подпись):")
        body += dims
    return "\n".join(head + body), counts


def simple_draw(ax, layout, depth=0, budget=None):
    """Запасной рисовальщик: линии, полилинии, окружности, дуги, тексты; блоки раскрываются через virtual_entities().
    Возвращает число нарисованных объектов. Используется только когда основной рисовальщик ezdxf упал."""
    import math
    if budget is None:
        budget = [250000]
    n = 0
    for e in layout:
        if budget[0] <= 0:
            break
        budget[0] -= 1
        try:
            t = e.dxftype()
            if t == "LINE":
                a, b = e.dxf.start, e.dxf.end
                ax.plot([a[0], b[0]], [a[1], b[1]], color="#111", lw=0.6); n += 1
            elif t == "LWPOLYLINE":
                pts = [(p[0], p[1]) for p in e.get_points("xy")]
                if e.closed and pts:
                    pts.append(pts[0])
                if len(pts) > 1:
                    ax.plot([p[0] for p in pts], [p[1] for p in pts], color="#111", lw=0.6); n += 1
            elif t == "POLYLINE":
                pts = [(v.dxf.location[0], v.dxf.location[1]) for v in e.vertices]
                if e.is_closed and pts:
                    pts.append(pts[0])
                if len(pts) > 1:
                    ax.plot([p[0] for p in pts], [p[1] for p in pts], color="#111", lw=0.6); n += 1
            elif t in ("CIRCLE", "ARC"):
                c, r = e.dxf.center, e.dxf.radius
                a0, a1 = (0.0, 360.0) if t == "CIRCLE" else (e.dxf.start_angle, e.dxf.end_angle)
                if a1 <= a0:
                    a1 += 360.0
                k = max(8, int((a1 - a0) / 7.5))
                xs = [c[0] + r * math.cos(math.radians(a0 + (a1 - a0) * i / k)) for i in range(k + 1)]
                ys = [c[1] + r * math.sin(math.radians(a0 + (a1 - a0) * i / k)) for i in range(k + 1)]
                ax.plot(xs, ys, color="#111", lw=0.6); n += 1
            elif t in ("TEXT", "MTEXT"):
                if t == "TEXT":
                    s_, p, h = e.dxf.text, e.dxf.insert, e.dxf.height
                    rot = getattr(e.dxf, "rotation", 0) or 0
                else:
                    s_, p, h = e.plain_text(), e.dxf.insert, getattr(e.dxf, "char_height", 2.5)
                    rot = getattr(e.dxf, "rotation", 0) or 0
                if s_ and str(s_).strip() and h and h > 0:
                    from matplotlib.textpath import TextPath
                    from matplotlib.patches import PathPatch
                    from matplotlib.transforms import Affine2D
                    line = str(s_).replace("\n", " ")[:200]
                    tp = TextPath((0, 0), line, size=float(h))   # текст в единицах чертежа: масштаб всегда верный
                    tr = Affine2D().rotate_deg(float(rot)).translate(p[0], p[1]) + ax.transData
                    ax.add_patch(PathPatch(tp, transform=tr, fc="#111", ec="none"))
                    ax.plot([p[0]], [p[1]], alpha=0)  # чтобы автомасштаб учитывал положение текста
                    n += 1
            elif t == "INSERT" and depth < 4:
                n += simple_draw(ax, list(e.virtual_entities()), depth + 1, budget)
        except Exception:
            continue
    if depth == 0 and n:
        ax.set_aspect("equal", adjustable="datalim")
        ax.autoscale_view()
        ax.axis("off")
    return n


def main():
    if len(sys.argv) < 3:
        return out({"ok": False, "error": "нет аргументов"})
    in_path, out_dir = sys.argv[1], sys.argv[2]
    mem_mb = sys.argv[3] if len(sys.argv) > 3 else "700"
    long_side = int(sys.argv[4]) if len(sys.argv) > 4 else 2200
    lite = len(sys.argv) > 5 and sys.argv[5] == "lite"   # облегчённый режим: без фрагментов, упрощённый рисовальщик при сбое
    limit_memory(mem_mb)

    try:
        import matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
        import ezdxf
        from ezdxf import recover
        from ezdxf.addons.drawing import Frontend, RenderContext
        from ezdxf.addons.drawing.matplotlib import MatplotlibBackend
    except Exception as e:  # нет библиотек
        return out({"ok": False, "error": f"не установлены ezdxf/matplotlib: {e}"})

    cfg = None
    try:  # белый фон — так чертёж читается лучше всего
        from ezdxf.addons.drawing.config import Configuration, BackgroundPolicy
        cfg = Configuration(background_policy=BackgroundPolicy.WHITE)
    except Exception:
        cfg = None

    try:
        try:
            doc = ezdxf.readfile(in_path)
        except Exception:
            doc, _auditor = recover.readfile(in_path)  # повреждённый/нестрогий DXF
    except Exception as e:
        return out({"ok": False, "error": f"не удалось прочитать DXF: {clean(e, 160)}"})

    text, counts = collect_text(doc)
    msp = doc.modelspace()
    n_entities = sum(1 for _ in msp)
    if n_entities == 0:
        return out({"ok": False, "error": "в модели чертежа нет объектов (пустое пространство модели)", "text": text})

    fig = None
    ax = None
    try:
        ctx = RenderContext(doc)
        fig = plt.figure(dpi=100)
        fig.patch.set_facecolor("white")
        ax = fig.add_axes([0, 0, 1, 1])
        backend = MatplotlibBackend(ax)
        frontend = Frontend(ctx, backend, config=cfg) if cfg is not None else Frontend(ctx, backend)
        frontend.draw_layout(msp, finalize=True)
    except MemoryError:
        return out({"ok": False, "error": "чертёж слишком большой для отрисовки (не хватило памяти)", "text": text})
    except Exception as e:
        if not lite:
            return out({"ok": False, "error": f"ошибка отрисовки: {clean(e, 160)}", "text": text})
        # Облегчённый режим: основной рисовальщик не справился, рисуем основные объекты сами
        try:
            plt.close("all")
            fig = plt.figure(dpi=100)
            fig.patch.set_facecolor("white")
            ax = fig.add_axes([0, 0, 1, 1])
            drawn = simple_draw(ax, msp)
            if drawn == 0:
                return out({"ok": False, "error": "не удалось нарисовать ни одного объекта", "text": text})
        except MemoryError:
            return out({"ok": False, "error": "чертёж слишком большой для отрисовки (не хватило памяти)", "text": text})
        except Exception as e2:
            return out({"ok": False, "error": f"ошибка отрисовки: {clean(e, 100)}; упрощённый способ: {clean(e2, 100)}", "text": text})

    x0, x1 = ax.get_xlim()
    y0, y1 = ax.get_ylim()
    dx, dy = (x1 - x0) or 1.0, (y1 - y0) or 1.0
    ratio = max(0.4, min(2.5, dx / dy))
    if ratio >= 1:
        w_in, h_in = long_side / 100.0, long_side / 100.0 / ratio
    else:
        h_in, w_in = long_side / 100.0, long_side / 100.0 * ratio
    fig.set_size_inches(w_in, h_in)

    images = []

    def save(name, label, xl, yl):
        ax.set_xlim(*xl)
        ax.set_ylim(*yl)
        path = os.path.join(out_dir, name)
        fig.savefig(path, format="jpeg", dpi=100, facecolor="white", pil_kwargs={"quality": 85})
        images.append({"file": name, "label": label, "width": int(round(w_in * 100)), "height": int(round(h_in * 100))})

    save("view_0.jpg", "общий вид всего чертежа", (x0, x1), (y0, y1))

    # Крупные чертежи: добавляем 4 увеличенных фрагмента (с небольшим перекрытием), чтобы читались мелкие надписи и размеры
    if n_entities > 600 and not lite:
        ov = 0.06
        names = {(0, 1): "верхняя левая часть", (1, 1): "верхняя правая часть",
                 (0, 0): "нижняя левая часть", (1, 0): "нижняя правая часть"}
        k = 1
        for row in (1, 0):
            for col in (0, 1):
                xl = (x0 + dx * max(0, col * 0.5 - ov), x0 + dx * min(1, (col + 1) * 0.5 + ov))
                yl = (y0 + dy * max(0, row * 0.5 - ov), y0 + dy * min(1, (row + 1) * 0.5 + ov))
                save(f"view_{k}.jpg", f"увеличенный фрагмент: {names[(col, row)]}", xl, yl)
                k += 1

    out({"ok": True, "images": images, "text": text, "stats": {"entities": n_entities, "types": counts}})


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # на всякий случай: сервер всегда получает JSON
        out({"ok": False, "error": f"внутренняя ошибка конвертера: {clean(exc, 160)}"})
