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


def main():
    if len(sys.argv) < 3:
        return out({"ok": False, "error": "нет аргументов"})
    in_path, out_dir = sys.argv[1], sys.argv[2]
    mem_mb = sys.argv[3] if len(sys.argv) > 3 else "700"
    long_side = int(sys.argv[4]) if len(sys.argv) > 4 else 2200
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
        return out({"ok": False, "error": f"ошибка отрисовки: {clean(e, 160)}", "text": text})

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
    if n_entities > 600:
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
