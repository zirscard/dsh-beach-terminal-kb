"""生成 Obsidian 社区列表要用的**位图**图标（列表的 icon 字段只收 png/jpg/jpeg/webp，矢量不接受）。

风格沿用插件的「死亡搁浅」配色：深底 + 橙色信号色。
输出 180x180（列表推荐的展示尺寸）。

用法：python3 make_icon_png.py <输出路径>
"""
import sys
from PIL import Image, ImageDraw

SIZE = 180
BG = (13, 17, 23)
SURFACE = (17, 22, 29)
BORDER = (30, 34, 42)
TEXT = (235, 240, 246)
MUTED = (178, 190, 205)
SIGNAL = (255, 90, 31)


def draw():
    img = Image.new("RGB", (SIZE, SIZE), BG)
    d = ImageDraw.Draw(img)

    # 外框
    d.rectangle([6, 6, SIZE - 7, SIZE - 7], outline=BORDER, width=2)

    # 左侧域导航条（知识库的目录树）
    d.rectangle([18, 18, 62, SIZE - 19], fill=SURFACE)
    for i, w in enumerate([32, 24, 30, 20]):
        y = 30 + i * 16
        d.rectangle([26, y, 26 + w, y + 5],
                    fill=SIGNAL if i == 0 else MUTED)

    # 右侧详情面板（正文 + 橙色信号块）
    d.rectangle([72, 18, SIZE - 19, SIZE - 19], fill=SURFACE)
    d.rectangle([84, 32, SIZE - 31, 40], fill=TEXT)          # 标题
    d.rectangle([84, 50, 120, 55], fill=MUTED)                 # 副标题
    for i in range(6):                                          # 正文行
        y = 70 + i * 13
        w = 70 if i % 3 != 1 else 46
        d.rectangle([84, y, 84 + w, y + 4], fill=(58, 67, 83))
    # 橙色信号条（图谱的节点/枢纽）
    d.ellipse([84, 158, 92, 166], fill=SIGNAL)
    d.ellipse([100, 150, 110, 160], fill=SIGNAL)
    d.ellipse([118, 162, 126, 170], fill=SIGNAL)
    d.line([92, 162, 105, 155], fill=SIGNAL, width=2)
    d.line([110, 155, 122, 166], fill=SIGNAL, width=2)

    return img


if __name__ == "__main__":
    out = sys.argv[1] if len(sys.argv) > 1 else "icon.png"
    draw().save(out, "PNG", optimize=True)
    print("已生成", out)
