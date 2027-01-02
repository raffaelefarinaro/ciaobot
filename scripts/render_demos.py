# /// script
# requires-python = ">=3.12"
# dependencies = ["pillow==13.0.0"]
# ///
"""Render the illustrated release clips on macOS with uv and ffmpeg.

Each scene draws at time t in seconds on a fresh 960×540 canvas. Reuse the
shared controls and palette, then register the scene and its poster time below.
Drawing is supersampled at 2× and frames stream directly to the encoder.
"""

import argparse
import shutil
import subprocess
from functools import lru_cache
from math import cos, pi, sin
from pathlib import Path
from tempfile import TemporaryDirectory

from PIL import Image, ImageDraw, ImageFont

OUTPUT = Path(__file__).resolve().parents[1] / "site/assets/demos"
FONT = Path("/System/Library/Fonts/HelveticaNeue.ttc")
FPS = 24
SECONDS = 6
SIZE = (960, 540)
d: ImageDraw.ImageDraw
ink = "#1a1a2e"
paper = "#f4f4fa"
gold = "#fb923c"
violet = "#b49cf0"
faint = "#b4b4c4"
panel = "#1f2240"
edge = "#414674"


def box(x, y, w, h, r, c, b=None, s=2):
    d.rounded_rectangle(
        tuple(round(z * 2) for z in (x, y, x + w, y + h)), round(2 * r), c, b, s * 2
    )


def dot(x, y, r, c):
    box(x - r, y - r, r * 2, r * 2, r, c)


def line(p, c, w=3):
    d.line([(round(x * 2), round(y * 2)) for x, y in p], c, w * 2, joint="curve")


@lru_cache(None)
def font(n, b):
    return ImageFont.truetype(FONT, n * 2, b)


def txt(x, y, t, n=32, c=paper, b=1, a="lm"):
    f = font(n, b)
    d.text((x * 2, y * 2), t, c, font=f, anchor=a)
    return x + f.getlength(t) / 2


def mid(x, y, t, *args):
    txt(x, y, t, *args, "mm")


def mark(x, y, r=24):
    p = [
        (x + r * 0.76 * cos(i * pi / 180), y + r * 0.76 * sin(i * pi / 180))
        for i in range(62, 289, 2)
    ]
    line(p, gold, round(r * 0.29))
    for xx, yy in (p[0], p[-1]):
        dot(xx, yy, r * 0.145, gold)
    dot(x + 0.62 * r, y - 0.69 * r, r * 0.23, gold)
    dot(x + 0.60 * r, y + 0.48 * r, r * 0.15, gold)


def ease(z):
    z = max(0, min(1, z))
    return z * z * (3 - 2 * z)


def mic(x, y):
    box(x - 8, y - 20, 16, 26, 8, None, paper, 4)
    d.arc(((x - 16) * 2, (y - 17) * 2, (x + 16) * 2, (y + 15) * 2), 0, 180, paper, 8)
    line([(x, y + 14), (x, y + 22)], paper, 4)


def wave(x, y, c):
    for i, h in enumerate([12, 28, 44, 24, 12]):
        box(x + 10 * i - 22, y - h / 2, 5, h, 2, c)


def send(x, y):
    dot(x, y, 34, gold)
    tip = (x + 16, y - 16)
    fold = (x, y + 2)
    line([(x - 16, y), tip, (x + 7, y + 16), fold, (x - 16, y)], ink, 4)
    line([fold, tip], ink, 4)


def pulse(x, y, u):
    if 0 <= u < 0.48:
        r = 20 + u * 92
        box(x - r, y - r, 2 * r, 2 * r, r, None, paper, 3)


def pointer(x, y):
    p = [
        (x + a, y + b)
        for a, b in [
            (0, 0),
            (3, 44),
            (14, 33),
            (24, 52),
            (33, 47),
            (23, 29),
            (39, 28),
            (0, 0),
        ]
    ]
    d.polygon([(a * 2, b * 2) for a, b in p], ink)
    line(p, paper, 3)


def laptop(label):
    """Use a desktop frame only when the Mac context matters."""
    box(65, 18, 830, 460, 27, "#10101b", "#9495b2", 3)
    box(79, 33, 802, 431, 16, panel)
    box(421, 30, 118, 18, 8, "#10101b")
    dot(480, 37, 4, edge)
    txt(105, 68, label, 24)
    txt(851, 68, "9:41", 23, faint, 0, "rm")
    line([(80, 95), (880, 95)], edge, 2)
    box(17, 475, 926, 26, 13, "#b9bad3")
    box(398, 475, 164, 10, 5, "#8286a7")


def window(label):
    box(68, 61, 824, 440, 38, "#14152a")
    box(68, 52, 824, 440, 38, panel, edge)
    for i, c in enumerate(["#ff6862", "#ffbf4c", "#61ce85"]):
        dot(117 + i * 29, 100, 9, c)
    mid(480, 100, label, 31, paper, 1)
    line([(69, 145), (891, 145)], edge, 2)


def composer(t, voice):
    box(107, 186, 746, 251, 31, ink, edge)
    active = t >= 1.45
    rec = active and t < 3.9
    if voice or not active:
        txt(143, 253, "Describe a task or ask a question", 36, faint, 0)
    elif rec:
        box(143, 226, 164, 54, 27, edge)
        for i in range(6):
            h = 6 + 22 * sin(i * 0.7 + t * 8) ** 2
            box(161 + 8 * i, 253 - h / 2, 4, h, 2, gold)
        txt(221, 253, f"0:0{int(t - 1.45)}", 29, paper, 1)
    else:
        # Mac dictation inserts one final transcript after Stop.
        x = txt(143, 253, "Find a lunch spot near the lake.", 41, paper, 0)
        line([(x + 3, 231), (x + 3, 275)], gold, 3)
    line([(143, 375), (177, 375)], faint, 4)
    line([(160, 358), (160, 392)], faint, 4)
    if rec:
        line([(626, 362), (652, 388)], faint, 4)
        line([(626, 388), (652, 362)], faint, 4)
        box(694, 358, 34, 34, 6, "#ff8989")
    else:
        mic(711, 375)
    if active:
        send(788, 375)
    else:
        dot(788, 375, 34, gold)
        wave(788, 375, ink)
    if not active or rec:
        x = 788 if voice else 711
        text = "Start voice mode" if voice else "Stop dictation" if rec else "Dictate"
        w = font(29, 1).getlength(text) / 2 + 42
        box(x + 29 - w, 287, w, 51, 14, paper)
        mid(x + 29 - w / 2, 312, text, 29, ink, 1)
        if rec and t < 3.1:
            return
        u = ease((t - (3.1 if rec else 0.35)) / 0.64)
        pointer(x + 8 - 95 * (1 - u), 382 + 62 * (1 - u))
        pulse(x, 375, t - (3.67 if rec else 1.23))
    elif t > 5:
        u = ease((t - 5) / 0.55)
        pointer(796 - 95 * (1 - u), 382 + 62 * (1 - u))
        pulse(788, 375, t - 5.6)


def shortcut(t):
    laptop("Notes")
    y = 225 - 65 * ease((t - 0.94) / 0.59)
    for i, x in enumerate((344, 480, 616)):
        v = ease((t - 0.46 - 0.14 * i) / 0.18) - ease((t - 1.63) / 0.26)
        box(x - 58, y - 55, 116, 116, 23, "#787ba1")
        j = y + v * 9
        box(x - 58, j - 55, 116, 106, 23, gold if v > 0.4 else paper)
        if i == 0:
            line(
                [
                    (x - 32, j - 21),
                    (x - 14, j - 21),
                    (x + 11, j + 18),
                    (x + 32, j + 18),
                ],
                ink,
                6,
            )
            line([(x + 5, j - 21), (x + 31, j - 21)], ink, 6)
        elif i == 1:
            for a in (-1, 1):
                for b in (-1, 1):
                    box(x + a * 20 - 10, j + b * 20 - 12, 20, 20, 10, None, ink, 5)
            box(x - 10, j - 12, 20, 20, 0, None, ink, 5)
            for a in (-1, 1):
                line([(x + a * 10, j - 22), (x + a * 10, j + 18)], ink, 5)
                line([(x - 20, j - 2 + a * 10), (x + 20, j - 2 + a * 10)], ink, 5)
        else:
            mid(x, j - 2, "K", 64, ink, 1)
    if t < 0.95:
        mid(480, 354, "New Chat…", 42, paper, 1)
    else:
        y = 226 + 22 * (1 - ease((t - 0.95) / 0.57))
        box(97, y, 766, 210, 28, ink, edge)
        mark(150, y + 40)
        txt(193, y + 40, "New Chat…", 31, paper)
        msg = "Plan a weekend in Lisbon."[: int(max(0, t - 2.12) * 14)]
        x = txt(
            130,
            y + 99,
            msg or "Describe a task or ask a question",
            38,
            paper if msg else faint,
            0,
        )
        if msg:
            line([(x + 4, y + 79), (x + 4, y + 119)], gold, 3)
        txt(130, y + 163, "Personal", 29, violet)
        mic(712, y + 163)
        if msg:
            send(796, y + 163)
        else:
            dot(796, y + 163, 34, gold)
            wave(796, y + 163, ink)


def widgets(t):
    box(91, 13, 778, 800, 92, "#10101b", "#656888", 4)
    box(110, 32, 740, 770, 76, "#373769")
    box(378, 49, 204, 48, 24, "#10101b")
    txt(182, 76, "9:41", 30)
    for i in range(4):
        box(679 + i * 11, 84 - i * 5, 7, 8 + i * 5, 2, paper)
    box(737, 67, 52, 25, 7, None, paper, 3)
    box(742, 72, 37, 15, 3, paper)
    box(792, 74, 4, 11, 2, paper)
    u = ease((t - 2.56) / 0.45)
    if u < 1:
        box(145, 132, 670, 346, 55, ink)
        mark(204, 185)
        txt(245, 185, "Tasks", 35)
        txt(769, 185, "Studio Mac", 28, faint, 0, "rm")
        txt(187, 248, "In review", 30, faint)
        txt(187, 298, "Approve the cover art", 42)
        dot(757, 298, 10, gold)
        dot(196, 351, 7, gold)
        txt(218, 351, "Summer issue", 29, faint, 0)
        line([(186, 391), (774, 391)], edge, 2)
        txt(187, 433, "2 in progress", 29, faint, 0)
        txt(774, 433, "New task", 30, gold, 1, "rm")
        mid(480, 508, "Ciaobot", 27, paper, 1)
        if t > 1.64:
            r = 26 + 9 * sin((t - 1.64) * 5)
            dot(680, 311, r, paper)
            dot(680, 311, r - 5, "#8784bc")
            pulse(680, 311, t - 2.12)
    if u:
        y = 121 + 420 * (1 - u)
        box(110, y, 740, 530, 39, ink)
        box(428, y + 15, 104, 8, 4, edge)
        mark(176, y + 78)
        txt(218, y + 78, "Tasks", 33)
        txt(765, y + 78, "×", 48, faint, 0)
        line([(150, y + 129), (810, y + 129)], edge, 2)
        txt(161, y + 195, "Approve the cover art", 49)
        box(161, y + 245, 170, 53, 20, "#393361")
        mid(246, y + 271, "In review", 30, violet, 1)
        txt(363, y + 271, "Summer issue", 31, faint, 0)
        txt(161, y + 360, "Check the crop before printing.", 36, paper, 0)


def voice(t):
    window("Voice mode" if t >= 1.45 else "Ciaobot")
    if t < 1.45:
        return composer(t, True)
    think = 3.25 <= t < 3.8
    speak = 3.8 <= t < 5.2
    idle = t >= 5.2
    c = violet if speak else gold
    status = "Listening…"
    if think or speak:
        status = "Speaking…" if speak else "Thinking · Mic paused"
    elif idle:
        status = "Paused"
    txt(128, 213, status, 34, c)
    box(725, 184, 105, 57, 28, "#353859")
    mid(777, 213, "End", 30, paper, 1)
    if speak:
        mid(655, 213, "Skip", 30, paper, 1)
    if not idle:
        for i in range(57):
            h = 8 + (9 if think else 87) * (sin(i * pi / 56) ** 0.8) * (
                0.25 + 0.75 * sin(i * 0.42 + t * 6) ** 2
            ) * (0.63 + 0.37 * cos(i * 0.17 - t * 4) ** 2)
            box(140 + i * 12, 310 - h / 2, 7, h, 3, c)
    if think:
        mid(480, 413, "When is my train?", 43, paper, 1)
    elif speak:
        mid(480, 413, "The train leaves at 10:15.", 43, paper, 1)
    else:
        pressed = 2.95 <= t < 3.25
        box(240, 376, 480, 74, 18, gold if pressed else "#353859")
        hint = "Enter or Space to speak" if idle else "Enter or Space to send"
        mid(480, 413, hint, 32, ink if pressed else paper, 1)


def dictation(t):
    mic(342, 120)
    txt(386, 120, "Dictation", 41)
    composer(t, False)


def second_brain(t):
    # Show the same decision on its way from a chat to a reusable note.
    stages = ["Archived chat", "Your note", "New chat"]
    stage = 0 if t < 1.7 else 1 if t < 3.7 else 2
    for i, label in enumerate(stages):
        x = 190 + i * 290
        if i:
            line([(x - 179, 110), (x - 113, 110)], faint, 3)
            line([(x - 125, 98), (x - 113, 110), (x - 125, 122)], faint, 3)
        mid(x, 110, label, 30, gold if stage == i else paper, 1)
    top = 180 + 22 * (1 - ease((t - [0, 1.7, 3.7][stage]) / 0.3))
    box(90, top, 780, 235, 28, ink, edge)
    if stage == 0:
        txt(140, top + 65, "Summer fair", 31, violet)
        txt(140, top + 145, "Let’s book the garden for June 8.", 39)
    elif stage == 1:
        txt(140, top + 65, "After your review", 31, gold)
        txt(140, top + 132, "Summer fair.md", 40)
        txt(140, top + 188, "June 8 · Garden", 34, faint, 0)
    else:
        txt(140, top + 65, "When and where is the fair?", 38)
        mark(157, top + 155)
        txt(
            205,
            top + 155,
            "June 8, in the garden."[: int(24 * ease((t - 4) / 0.8))],
            40,
            violet,
        )


def shared_brains(t):
    laptop("Ciaobot")
    if t < 3:
        txt(130, 153, "Shared brains", 41)
        box(128, 203, 704, 102, 19, ink, edge)
        txt(161, 255, "Team handbook", 36)
        txt(790, 255, "Folder", 28, faint, 0, "rm")
        box(545, 345, 285, 77, 21, gold)
        mid(687, 383, "Link folder", 32, ink, 1)
        progress = ease((t - 0.6) / 1.3)
        pointer(329 + 378 * progress, 313 + 75 * progress)
        pulse(706, 388, t - 2.1)
    else:
        txt(130, 166, "How many days off do we get?", 38)
        mark(153, 264)
        txt(199, 264, "25 days a year."[: int(16 * ease((t - 3.2) / 0.9))], 41)
        if t >= 4.1:
            txt(130, 358, "Team handbook:Leave.md", 32, violet)


def conversation_import(t):
    mid(480, 78, "Import past conversations", 40, paper, 1)
    for i, name in enumerate(["Claude Code", "Codex", "OpenCode"]):
        y = 190 + 95 * i
        box(62, y - 36, 290, 72, 18, ink, edge)
        mid(207, y, name, 32, paper, 1)
        u = ease((t - 0.7 - i * 0.65) / 1.6)
        line([(352, y), (520, 285)], faint, 3)
        dot(352 + 168 * u, y + (285 - y) * u, 10, gold)
    box(520, 158, 377, 254, 24, panel, edge)
    mid(709, 214, "Review together", 32, violet, 1)
    for i, label in enumerate(["Trip dates", "Packing list", "Hotel options"]):
        if t >= 2.3 + i * 0.65:
            txt(576, 270 + 48 * i, label, 31)


def recent_chats(t):
    chats = [
        ("Poster proofs", "Summer fair"),
        ("Lunch spots", "Lisbon"),
        ("Train times", "Lisbon"),
        ("Guest list", "Summer fair"),
        ("Paint samples", "Kitchen"),
    ]
    opened, selected = 1.25, 3.85
    showing = opened <= t < selected
    switched = t >= selected
    title, project = chats[2] if switched else ("Tile order", "Kitchen")
    window("")
    mid(480, 85, title, 31, paper, 1)
    mid(480, 121, project, 21, faint, 0)
    x = 502 + font(31, 1).getlength(title) / 4
    dy = -4 if showing else 4
    line([(x - 9, 85 - dy), (x, 85 + dy), (x + 9, 85 - dy)], faint, 3)

    question, answer = (
        ("When do we leave?", "The train leaves at 10:15.")
        if switched
        else ("How many tiles?", "You’ll need 84 tiles.")
    )
    box(396, 208, 354, 78, 26, "#353859")
    mid(573, 247, question, 32, paper, 1)
    mark(244, 366)
    txt(288, 366, answer, 34, paper, 0)

    approach = ease((t - 0.25) / 0.85)
    choose = ease((t - 1.85) / 1.1)
    leave = ease((t - selected) / 0.75)
    px = 756 - 220 * approach + 68 * choose + 148 * leave
    py = 325 - 230 * approach + 235 * choose + 87 * leave
    if showing:
        top = 152 - 10 * (1 - ease((t - opened) / 0.18))
        box(204, top, 552, 330, 20, ink, edge)
        txt(232, top + 26, "Recently opened in Studio", 22, faint)
        for i, (name, category) in enumerate(chats):
            y = top + 47 + i * 55
            if y <= py < y + 55:
                box(216, y, 528, 55, 12, "#353859")
            txt(232, y + 15, name, 24)
            txt(232, y + 40, category, 19, faint, 0)
    pulse(536, 95, t - opened)
    pulse(604, 330, t - selected)
    pointer(px, py)


def home_desktop(t):
    box(12, 10, 936, 520, 16, ink, edge)
    for i, c in enumerate(["#ff6862", "#ffbf4c", "#61ce85"]):
        dot(33 + i * 17, 29, 5, c)
    txt(94, 29, "Ciaobot", 16, faint)
    # The wide, two-server title bar uses a segmented switch.
    box(730, 15, 168, 28, 8, "#343750")
    box(733, 18, 81, 22, 6, ink)
    mid(773, 29, "This Mac", 14, paper, 0)
    mid(855, 29, "Mac mini", 14, paper, 0)
    gear = []
    for i in range(8):
        for offset, radius in [(-0.32, 7), (-0.16, 9), (0.16, 9), (0.32, 7)]:
            angle = (i + offset) * pi / 4
            gear.append((922 + radius * cos(angle), 29 + radius * sin(angle)))
    line(gear + gear[:1], faint, 1)
    box(919, 26, 6, 6, 3, None, faint, 1)
    box(14, 48, 180, 480, 13, panel)
    line([(14, 48), (946, 48)], edge, 1)
    mark(38, 73, 15)
    txt(124, 72, "‹    ›", 23, faint)
    box(24, 94, 160, 32, 7, "#423340")
    nav = ("Home", "Automations", "Memory", "Tasks", "Artifacts", "Usage", "Settings")
    for i, label in enumerate(nav):
        txt(39, 110 + 33 * i, label, 17, faint if i else paper, int(i == 0))
    line([(24, 337), (184, 337)], edge, 1)
    txt(34, 359, "Projects", 15, faint)
    txt(163, 359, "+", 20, faint)
    for y, project in [(393, "General"), (425, "Lisbon")]:
        line([(36, y - 2), (41, y + 3), (46, y - 2)], faint, 2)
        txt(57, y, project, 17)
    txt(62, 454, "Train times", 15, faint, 0)
    box(24, 481, 160, 36, 7, ink, edge, 1)
    txt(38, 499, "Personal", 16)

    box(213, 65, 426, 112, 14, panel, edge)
    x = txt(230, 98, "Find a hotel near the river.", 23, paper, 0)
    if t < 0.8:
        line([(x + 4, 85), (x + 4, 111)], gold)
    line([(225, 122), (627, 122)], edge, 1)
    for left, width, label in [(225, 91, "Lisbon"), (323, 191, "GPT-6.3 Astra Fast")]:
        box(left, 134, width, 31, 15, ink, edge, 1)
        mid(left + width / 2 - 7, 149, label, 15, faint, 0)
        right = left + width - 15
        line([(right - 4, 147), (right, 151), (right + 4, 147)], faint, 2)
    dot(610, 149, 19, gold)
    line([(601, 149), (618, 141), (613, 157), (609, 151), (601, 149)], ink, 2)
    line([(609, 151), (618, 141)], ink, 2)
    txt(215, 210, "Needs you · 1", 18, gold)
    txt(215, 242, "December expenses", 18)
    txt(215, 269, "Where should I put the train tickets?", 17, faint, 0)
    for left, width, label in [(215, 81, "Travel"), (305, 154, "Client expenses")]:
        box(left, 290, width, 33, 8, "#2b3056")
        mid(left + width / 2, 306, label, 15, paper, 1)
    txt(215, 361, "Recent chats", 18)
    rule = "#303453"
    line([(215, 379), (635, 379)], rule, 1)
    for i, (title, when, detail) in enumerate(
        [
            ("Lunch spots", "09:30", "Three cafés near the river serve lunch."),
            ("Lisbon itinerary", "Yesterday", "The train from Porto arrives at 14:20."),
        ]
    ):
        y = 402 + i * 62
        txt(227, y, title, 17)
        txt(623, y, when, 15, faint, 0, "rm")
        txt(227, y + 23, detail, 16, faint, 0)
        line([(215, y + 39), (635, y + 39)], rule, 1)


def artifact_home(t):
    home_desktop(t)
    pins = [("Chat", "Train times", "09:20"), ("Task", "Book tickets", "To do")]
    if t >= 3.32:
        pins.append(("Artifact", "Lisbon budget", "Updated 09:15"))
    top = 120 + 59 * len(pins)
    box(657, 65, 273, top + 216 - 65, 13, panel, edge, 1)
    txt(674, 86, "Pinned", 18, faint)
    txt(860, 86, "+ Add", 18, gold if 0.8 <= t < 1.25 else faint)
    for i, (kind, title, meta) in enumerate(pins):
        y = 136 + 59 * i
        line([(672, y - 29), (915, y - 29)], edge, 1)
        if kind == "Chat":
            box(673, y - 8, 19, 13, 3, None, faint)
            line([(676, y + 4), (676, y + 9), (682, y + 4)], faint, 2)
        elif kind == "Task":
            box(673, y - 9, 18, 18, 4, None, faint)
            line([(677, y), (681, y + 4), (687, y - 4)], faint, 2)
        else:
            box(673, y - 9, 19, 18, 1, None, faint)
            line([(674, y - 3), (691, y - 3)], faint, 2)
            line([(680, y - 3), (680, y + 8)], faint, 2)
        for dx in (0, 7, 14):
            dot(896 + dx, y, 1.5, faint)
        txt(705, y - 11, title, 18)
        txt(705, y + 12, meta, 15, faint, 0)

    line([(672, top - 7), (915, top - 7)], edge, 1)
    txt(674, top + 21, "At a glance", 18, faint)
    for i, (label, detail) in enumerate(
        [
            ("Workspace care", "Done today at 09:14"),
            ("Memory Queue", "1 proposal"),
            ("Today", "8 chats · 42 messages"),
        ]
    ):
        y = top + 42 + i * 58
        line([(672, y), (915, y)], edge, 1)
        txt(674, y + 18, label, 17, paper, 0)
        txt(674, y + 40, detail, 15, faint, 0)
    txt(913, top + 176, "Usage", 15, gold, 0, "rm")

    if t < 1.25:
        u = ease((t - 0.27) / 0.73)
        pointer(449 + 435 * u, 119 - 31 * u - 29 * sin(pi * u))
        pulse(884, 88, t - 1.02)
    elif t < 3.32:
        box(0, 0, *SIZE, 0, (0, 0, 0, 115))
        box(205, 85, 550, 370, 22, ink, edge)
        txt(232, 122, "Add to Home", 28)
        line([(700, 112), (720, 132)], faint)
        line([(700, 132), (720, 112)], faint)
        box(230, 154, 500, 52, 11, panel, edge)
        txt(246, 180, "Search items", 24, faint, 0)
        box(230, 219, 65, 44, 10, panel)
        txt(245, 241, "All", 23, gold)
        txt(315, 241, "Artifact", 23)
        txt(435, 241, "Chat", 23)
        txt(527, 241, "Task", 23)
        u = ease((t - 1.6) / 1.05)
        if u > 0.85:
            box(230, 276, 500, 54, 11, panel)
        choices = [
            ("Lisbon budget", "Artifact"),
            ("Lunch spots", "Chat"),
            ("Pack bags", "Task"),
        ]
        for i, (title, kind) in enumerate(choices):
            y = 303 + i * 54
            txt(244, y, "+", 31, gold)
            txt(283, y, title, 26)
            txt(712, y, kind, 21, faint, 0, "rm")
        pointer(884 - 382 * u, 88 + 216 * u + 33 * sin(pi * u))
        pulse(502, 304, t - 3.03)
    else:
        approach = ease((t - 3.36) / 0.65)
        leave = ease((t - 4.84) / 0.8)
        pointer(502 + 352 * approach - 332 * leave, 304 - 46 * approach - 147 * leave)


def artifact_chat(t):
    saved = t >= 3.86
    window("Weekend in Lisbon")
    line([(417, 146), (417, 490)], edge, 2)
    box(108, 182, 280, 94, 21, "#353859")
    txt(128, 210, "Make a budget", 29)
    txt(128, 247, "for two days.", 29)
    mark(125, 325, 20)
    txt(158, 325, "Here’s the plan.", 26, paper, 0)
    txt(109, 376, "Lisbon.html", 27, violet)
    txt(448, 194, "Lisbon" if saved else "Lisbon.html", 28)
    width = 136 if saved else 208
    box(862 - width, 167, width, 54, 16, gold)
    mid(862 - width / 2, 194, "Manage" if saved else "Create artifact", 25, ink, 1)
    box(445, 241, 417, 219, 18, paper)
    txt(470, 279, "Two days", 31, ink)
    txt(835, 279, "€300", 34, ink, 1, "rm")
    for i, (label, value, color) in enumerate(
        [("Hotel", 160, edge), ("Meals", 100, violet), ("Travel", 40, gold)]
    ):
        y = 332 + i * 46
        txt(470, y, label, 25, ink)
        box(568, y - 9, value, 18, 6, color)
        txt(835, y, f"€{value}", 25, ink, 1, "rm")
    if t < 1.55:
        u = ease((t - 0.35) / 0.8)
        pointer(645 + 136 * u, 335 - 131 * u)
        pulse(781, 204, t - 1.27)
    elif not saved:
        box(68, 52, 824, 440, 38, panel, edge)
        box(135, 102, 690, 337, 25, ink, edge, 3)
        txt(171, 149, "Create artifact", 35)
        txt(171, 206, "Save a copy to Home and pin it in this chat.", 29, paper, 0)
        txt(171, 244, "The original file stays unchanged.", 29, paper, 0)
        box(170, 278, 620, 57, 12, panel, violet)
        txt(190, 306, "Lisbon", 28)
        txt(525, 386, "Cancel", 26, faint)
        box(646, 357, 144, 58, 16, gold)
        mid(718, 386, "Create", 27, ink, 1)
        u = ease((t - 2.57) / 0.83)
        pointer(781 - 50 * u, 204 + 192 * u)
        pulse(731, 396, t - 3.54)
    else:
        u = ease((t - 4) / 0.85)
        pointer(731 + 81 * u, 396 - 192 * u)


def mobile_voice(t):
    fluid = t >= 1.35
    phonon = t >= 4.1
    model = "Phonon 31M · English"
    box(68, 10, 396, 520, 48, "#10101b", "#9495b2", 3)
    box(81, 23, 370, 494, 36, panel)
    box(218, 34, 96, 17, 9, "#10101b")
    txt(109, 81, "‹ Settings", 24, violet)
    mid(266, 81, "Voice", 29, paper, 1)
    line([(82, 109), (450, 109)], edge, 2)
    txt(105, 143, "Dictation", 27)
    for i, (label, detail) in enumerate(
        [("Apple Dictation", "Built in"), ("Fluid Speech Pro", "Installed")]
    ):
        y = 194 + 59 * i
        selected = fluid if i else not fluid
        box(101, y - 26, 330, 52, 14, ink, gold if selected else edge)
        dot(121, y, 9, gold if selected else faint)
        dot(121, y, 4 if selected else 7, ink)
        txt(140, y, label, 22, gold if selected else paper)
        txt(417, y, detail, 19, faint, 0, "rm")
    txt(105, 318, "Voice models", 27)
    txt(105, 358, "Model", 22, faint)
    box(101, 378, 330, 53, 14, ink, gold if phonon else edge)
    txt(115, 404, model if phonon else "Apple", 24, gold if phonon else paper)
    line([(391, 400), (400, 409), (409, 400)], faint)
    if phonon:
        txt(106, 462, "Voice", 21, faint)
        txt(427, 462, "Toby · " + model, 19, paper, 1, "rm")
    elif t >= 2.75:
        box(101, 340, 330, 132, 18, paper)
        txt(133, 377, "Apple", 25, ink)
        line([(102, 408), (430, 408)], faint, 2)
        if t >= 3.83:
            box(107, 411, 318, 55, 13, gold)
        txt(133, 439, model, 25, ink)
    box(204, 497, 124, 5, 2, paper)
    pulse(324, 253, t - 1.1)
    pulse(400, 404, t - 2.48)
    pulse(344, 439, t - 3.83)
    mic(534, 164)
    txt(580, 164, "Dictation", 37)
    txt(513, 222, "Fluid Speech Pro" if fluid else "Apple Dictation", 43, gold)
    wave(534, 323, violet)
    txt(580, 323, "Spoken replies", 37)
    txt(513, 381, model if phonon else "Apple", 39, violet)


def hold_to_talk(t):
    held = 1.2 <= t < 3.9
    sent = t >= 3.9
    box(68, 10, 396, 520, 48, "#10101b", "#9495b2", 3)
    box(81, 23, 370, 494, 36, panel)
    box(218, 34, 96, 17, 9, "#10101b")
    txt(109, 85, "Voice mode", 27)
    box(357, 62, 76, 46, 23, "#353859")
    mid(395, 85, "End", 23, paper, 1)
    line([(82, 121), (450, 121)], edge, 2)
    txt(109, 156, "Listening…" if held else "Working…", 27, gold if held else violet)
    if held:
        for i in range(32):
            h = 8 + 70 * (sin(i * pi / 31) ** 0.8) * sin(i * 0.42 + t * 6) ** 2
            box(108 + i * 10, 236 - h / 2, 6, h, 3, gold)
        mid(266, 318, f"0:0{int(t - 1.2)}", 27, paper, 1)
    else:
        for i in range(32):
            h = 6 + 6 * sin(i * 0.42 + t * 4) ** 2
            box(108 + i * 10, 236 - h / 2, 6, h, 3, violet)
    if sent:
        box(105, 292, 322, 52, 16, ink, gold)
        mid(266, 318, "“And book the window seat.”", 22, paper, 1)
    dot(266, 408, 46 if held else 40, gold if held else "#353859")
    mic(266, 406)
    mid(266, 481, "Release to send" if held else "Hold the microphone to talk", 23, faint, 0)
    pulse(266, 408, t - 1.15)
    pulse(266, 408, t - 3.9)
    mic(534, 164)
    txt(580, 164, "Hold to talk", 41)
    title = "Hold and speak" if held else "Release to send" if sent else "Ciaobot is working"
    txt(513, 236, title, 41, gold)
    txt(513, 330, "Your words go out", 33, faint, 0)
    txt(513, 374, "after this reply", 33, faint, 0)


def search(t):
    opened, chosen = 0.95, 4.3
    window("Home" if t < chosen else "Settings")
    if t < opened:
        for i, key in enumerate(("⌘", "K")):
            down = 7 * ease((t - 0.45 - 0.12 * i) / 0.16)
            x = 410 + 140 * i
            box(x - 55, 265, 110, 110, 22, "#787ba1")
            box(x - 55, 256 + down, 110, 100, 22, gold if down > 3 else paper)
            if i:
                mid(x, 307 + down, key, 60, ink, 1)
            else:
                y = 306 + down
                for a in (-1, 1):
                    for b in (-1, 1):
                        box(x + a * 18 - 9, y + b * 18 - 9, 18, 18, 9, None, ink, 5)
                    line([(x + a * 9, y - 18), (x + a * 9, y + 18)], ink, 5)
                    line([(x - 18, y + a * 9), (x + 18, y + a * 9)], ink, 5)
        mid(480, 430, "Search", 40, paper, 1)
        return
    if t >= chosen:
        txt(120, 195, "Appearance & language", 36)
        box(108, 245, 744, 104, 18, "#353859", gold, 3)
        txt(140, 297, "Font size", 33)
        for x, w, label in ((484, 140, "Decrease"), (708, 128, "Increase")):
            box(x, 271, w, 52, 12, ink, edge)
            mid(x + w / 2, 297, label, 25, paper, 1)
        mid(666, 297, "100%", 25, paper, 1)
        txt(140, 405, "Colour theme", 33, faint)
        return
    top = 12 * (1 - ease((t - opened) / 0.25))
    box(128, 160 + top, 704, 318, 22, ink, edge)
    box(152, 178 + top, 656, 58, 14, "#24264a", gold, 3)
    word = "font"[: int(max(0, t - 1.5) * 6)]
    x = txt(176, 207 + top, word or "Search", 31, paper if word else faint, 0)
    if word:
        line([(x + 4, 191 + top), (x + 4, 223 + top)], gold)
    tabs = ("All", "Chats", "Artifacts", "Automations", "Settings", "Memory", "Actions")
    settings = t >= 2.75
    x = 156
    for i, tab in enumerate(tabs):
        on = i == (4 if settings else 0)
        end = txt(x, 261 + top, tab, 21, gold if on else faint)
        if on:
            line([(x, 281 + top), (end, 281 + top)], gold)
        if tab == "Settings":
            tab_x = (x + end) / 2
        x = end + 20
    rows = [("Font size", "Appearance & language"), ("Increase font size", "Keyboard shortcuts")]
    if not word:
        rows = [("Lunch spots", "Chat · Lisbon"), ("Trip budget", "Artifact · Lisbon")]
    elif not settings:
        rows = [("Poster fonts", "Chat · Summer fair"), ("Font size", "Settings")]
    for i, (name, place) in enumerate(rows):
        y = 296 + top + 87 * i
        if settings and i == 0 and t > 3.5:
            box(142, y, 676, 78, 12, "#353859")
        txt(160, y + 25, name, 29)
        txt(160, y + 57, place, 22, faint, 0)
    u = ease((t - 2.0) / 0.65)
    v = ease((t - 3.05) / 0.6)
    pulse(tab_x, 261, t - 2.75)
    pulse(300, 335, t - 3.95)
    pointer(800 + (tab_x - 800) * u + (300 - tab_x) * v, 440 - 175 * u + 65 * v)


def openusage(t):
    shown = t >= 2.35
    window("Home")
    if not shown:
        box(118, 182, 724, 252, 22, ink, edge)
        txt(154, 226, "OpenUsage detected", 36)
        txt(154, 276, "Show session and weekly limits on all", 28, faint, 0)
        txt(154, 311, "devices paired with this workspace.", 28, faint, 0)
        box(154, 350, 238, 58, 14, gold)
        mid(273, 379, "Show on Home", 28, ink, 1)
        box(410, 350, 138, 58, 14, "#353859")
        mid(479, 379, "Not now", 28, paper, 1)
        u = ease((t - 0.7) / 0.9)
        pointer(640 - 360 * u, 455 - 75 * u)
        pulse(273, 379, t - 1.8)
        return
    rise = 14 * (1 - ease((t - 2.35) / 0.35))
    txt(126, 192 + rise, "Usage remaining", 37)
    txt(834, 192 + rise, "Details", 27, faint, 0, "rm")
    line([(126, 226 + rise), (834, 226 + rise)], edge, 2)
    for x, name, session, weekly in ((496, "Claude", 62, 74), (730, "Codex", 88, 75)):
        mid(x, 262 + rise, name, 30, paper, 1)
        for y, value in ((326, session), (410, weekly)):
            part = ease((t - 2.5) / 0.9)
            mid(x, y + rise, f"{round(value * part)}%", 36, paper, 1)
            box(x - 84, y + 27 + rise, 168, 9, 4, "#353859")
            box(x - 84, y + 27 + rise, max(9, 168 * value / 100 * part), 9, 4, violet)
    txt(126, 326 + rise, "Session", 30, faint, 0)
    txt(126, 410 + rise, "Weekly", 30, faint, 0)


SCENES = {
    "openusage": (openusage, 4.6),
    "search": (search, 3.45),
    "hold-to-talk": (hold_to_talk, 2.6),
    "artifact-home": (artifact_home, 5.92),
    "artifact-chat": (artifact_chat, 5.3),
    "mobile-voice": (mobile_voice, 5.3),
    "recent-chats": (recent_chats, 3.25),
    "shortcut": (shortcut, 4.4),
    "dictation": (dictation, 2.8),
    "voice": (voice, 5.0),
    "widgets": (widgets, 1.2),
    "second-brain": (second_brain, 2.8),
    "shared-brains": (shared_brains, 2.0),
    "conversation-import": (conversation_import, 4.2),
}


@lru_cache(None)
def background():
    bg = Image.new("RGB", (240, 135))
    for x in range(240):
        for y in range(135):
            a = max(0, 1 - ((x - 30) ** 2 + (y - 18) ** 2) / 47000) ** 3
            b = max(0, 1 - ((x - 235) ** 2 + (y - 150) ** 2) / 28000) ** 3
            bg.putpixel(
                (x, y),
                (
                    int(35 + 54 * a + 57 * b),
                    int(38 + 29 * a + 19 * b),
                    int(74 + 86 * a + 27 * b),
                ),
            )
    return bg.resize((1920, 1080))


def frame(name, t):
    global d
    im = background().copy()
    # Only the Home picker needs a translucent dialog backdrop.
    d = ImageDraw.Draw(im, "RGBA" if name == "artifact-home" else None)
    scene, _ = SCENES[name]
    scene(t)
    return im.resize(SIZE, Image.Resampling.LANCZOS)


def render(name, output):
    # Keep the previous assets intact if drawing or encoding fails.
    with TemporaryDirectory(dir=output) as tmp:
        movie = Path(tmp) / f"{name}.mp4"
        poster = movie.with_suffix(".jpg")
        _, poster_time = SCENES[name]
        command = [
            "ffmpeg",
            "-loglevel",
            "error",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-s",
            f"{SIZE[0]}x{SIZE[1]}",
            "-r",
            str(FPS),
            "-i",
            "-",
            "-an",
            "-vcodec",
            "libx264",
            "-crf",
            "19",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            str(movie),
        ]
        with subprocess.Popen(command, stdin=subprocess.PIPE) as encoder:
            with encoder.stdin as stream:
                for i in range(SECONDS * FPS):
                    image = frame(name, i / FPS)
                    if i == round(poster_time * FPS):
                        image.save(poster, quality=91, optimize=True)
                    stream.write(image.tobytes())
            if encoder.wait():
                raise subprocess.CalledProcessError(encoder.returncode, command)
        for path in (poster, movie):
            path.replace(output / path.name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "names", nargs="*", help="Scene names (default: all): " + ", ".join(SCENES)
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=OUTPUT,
        help="Output directory (default: site/assets/demos)",
    )
    parser.add_argument(
        "--sheet", type=Path, help="Write a contact sheet instead of encoding"
    )
    args = parser.parse_args()
    names = args.names or list(SCENES)
    unknown = set(names) - SCENES.keys()
    if unknown:
        parser.error("Unknown scenes: " + ", ".join(sorted(unknown)))
    if not FONT.is_file():
        parser.error("Run on a Mac with Helvetica Neue installed.")
    if args.sheet:
        sheet = Image.new("RGB", (1440, 202 * len(names)))
        for row, name in enumerate(names):
            for col, t in enumerate([0.55, 2.3, 3.5, SCENES[name][1]]):
                sheet.paste(frame(name, t).resize((360, 202)), (360 * col, 202 * row))
        sheet.save(args.sheet)
        return
    if not shutil.which("ffmpeg"):
        parser.error("Install ffmpeg with libx264 support first.")
    args.output.mkdir(parents=True, exist_ok=True)
    for name in names:
        print("Rendering", name, flush=True)
        render(name, args.output)


if __name__ == "__main__":
    main()
