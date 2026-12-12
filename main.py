"""Local development server and dnd.su importer for Pet Book."""

from __future__ import annotations

import json
import hmac
import ipaddress
import os
import re
from http.cookies import SimpleCookie
from html.parser import HTMLParser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener
from accounts import Store, AuthError, app_origin, SESSION_TTL, MAX_STATE

ROOT = Path(__file__).parent / "web"
MAX_HTML = 2_000_000
DICE_NOTATION = re.compile(r"(?<!\w)(?:\d+\s*[кКdD]\s*\d+|[кКdD]\d+)(?:\s*[+−-]\s*(?:\d+\s*[кКdD]\s*\d+|[кКdD]\d+|\d+))*(?!\w)")


def normalize_dice_notation(text: str) -> str:
    def compact(match: re.Match[str]) -> str:
        value = re.sub(r"(\d)\s*[кКdD]\s*", r"\1к", match.group())
        return re.sub(r"[кКdD]\s*", "к", value)
    return DICE_NOTATION.sub(compact, text)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, msg, headers, newurl):
        raise ValueError("Сайт перенаправил запрос. Откройте конечную ссылку и повторите импорт")


class PageText(HTMLParser):
    """Keep useful headings and text without depending on the site's CSS classes."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.blocks: list[tuple[str, str]] = []
        self.rich_blocks: list[str] = []
        self.names: dict[int, str] = {}
        self.descriptions: dict[int, str] = {}
        self.buffer: list[str] = []
        self.active_tag: str | None = None
        self.hidden = 0
        self.sup_depth = 0
        self.inline_tags: list[tuple[str, bool, bool]] = []
        self.name_parts: list[str] = []
        self.name_active = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in {"script", "style", "nav", "footer", "noscript"}:
            self.hidden += 1
        if self.hidden:
            return
        if tag in {"h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "tr"}:
            self._flush()
            self.active_tag = tag
        if tag in {"td", "th"} and self.active_tag == "tr" and self.buffer:
            self.buffer.append(" | ")
        if tag == "br":
            self.buffer.append("\ufff3")
        if self.active_tag == "p" and tag in {"span", "strong", "i", "em"}:
            classes = dict(attrs).get("class", "") or ""
            is_name = not self.name_active and ((tag == "span" and ("__feature-name" in classes or "__monster-attack__name" in classes or "__monster-reaction__name" in classes)) or (tag == "strong" and not "".join(self.buffer).strip()))
            is_emphasis = tag in {"i", "em"} or (tag == "span" and ("__monster-attack__roll" in classes or "__monster-attack__piece" in classes))
            self.inline_tags.append((tag, is_emphasis, is_name))
            if is_name:
                self.name_active = True
            if is_emphasis:
                self.buffer.append("\ufff0")
        if tag == "sup":
            self.sup_depth += 1

    def handle_endtag(self, tag: str) -> None:
        if tag in {"script", "style", "nav", "footer", "noscript"}:
            self.hidden = max(0, self.hidden - 1)
            return
        if tag == "sup":
            self.sup_depth = max(0, self.sup_depth - 1)
        if self.active_tag == "p" and tag in {"span", "strong", "i", "em"}:
            for index in range(len(self.inline_tags) - 1, -1, -1):
                inline_tag, is_emphasis, is_name = self.inline_tags[index]
                if inline_tag == tag:
                    del self.inline_tags[index]
                    if is_emphasis:
                        self.buffer.append("\ufff1")
                    if is_name:
                        self.buffer.append("\ufff2")
                    break
            self.name_active = any(entry[2] for entry in self.inline_tags)
        if tag == self.active_tag:
            self._flush()

    def handle_data(self, data: str) -> None:
        if self.sup_depth and data.strip() == "?":
            if self.active_tag == "li" and "".join(self.buffer).strip().startswith("Иммунитет"):
                self.buffer.append("?")
            return
        if not self.hidden and self.active_tag:
            self.buffer.append(data)
            if self.name_active:
                self.name_parts.append(data)

    def _flush(self) -> None:
        raw = " ".join(self.buffer)
        value = re.sub(r"\s+", " ", raw.replace("\ufff0", "").replace("\ufff1", "").replace("\ufff2", "").replace("\ufff3", " ")).strip()
        rich = re.sub(r"\s+", " ", raw)
        rich = re.sub(r"\ufff0\s*", "\ufff0", rich)
        rich = re.sub(r"\s*\ufff1", "\ufff1", rich)
        rich = rich.replace("\ufff0", "\n*").replace("\ufff1", "*").replace("\ufff3", "\n")
        value = normalize_dice_notation(re.sub(r"\s+([,;:.])", r"\1", value))
        rich = re.sub(r" *\n *", "\n", rich)
        rich = normalize_dice_notation(re.sub(r"\s+([,;:.])", r"\1", rich).strip())
        if value and self.active_tag:
            if self.name_parts:
                self.names[len(self.blocks)] = normalize_dice_notation(re.sub(r"\s+", " ", " ".join(self.name_parts)).strip())
                if "\ufff2" in rich:
                    self.descriptions[len(self.blocks)] = rich.split("\ufff2", 1)[1].lstrip(" .\n").strip()
            self.blocks.append((self.active_tag, value))
            self.rich_blocks.append(rich.replace("\ufff2", ""))
        self.buffer = []
        self.active_tag = None
        self.inline_tags = []
        self.name_parts = []
        self.name_active = False


def parse_speeds(value: str) -> tuple[dict, list[str]]:
    speeds: dict[str, dict] = {}
    leftovers: list[str] = []
    names = {"плавая": "swim", "летая": "fly", "лазая": "climb", "копая": "burrow",
             "плавания": "swim", "плавание": "swim", "лазания": "climb", "лазание": "climb",
             "полёта": "fly", "полета": "fly", "полёт": "fly", "полет": "fly",
             "копания": "burrow", "копание": "burrow", "рытья": "burrow", "рытьё": "burrow", "рытье": "burrow",
             "ходьба": "walk", "ходьбы": "walk"}
    for piece in value.split(","):
        piece = piece.strip()
        if not piece:
            continue
        match = re.search(r"(\d+)\s*(?:футов|фута|фут|фт\.?)(?:\b|$)", piece, flags=re.IGNORECASE)
        if not match:
            leftovers.append(piece)
            continue
        prefix = piece[:match.start()].strip().casefold()
        kind = "walk" if not prefix else names.get(prefix)
        if not kind or kind in speeds:
            leftovers.append(piece)
            continue
        note = piece[match.end():].strip(" .;()")
        speeds[kind] = {"value": int(match.group(1)), "note": note}
    return speeds, leftovers


def parse_defense_items(value: str) -> list[str]:
    # A qualifier after a list applies to the whole group, e.g. the three
    # physical damage types "от немагических атак". Keep that group together.
    result = []
    for group in value.split(";"):
        qualified = re.search(r"\b(?:от|кроме|пока|если|только)\b|\(", group, re.IGNORECASE)
        parts = [group] if qualified else group.split(",")
        result.extend(part.strip(" .") for part in parts if part.strip(" .?"))
    return result


def parse_skills(value: str) -> tuple[list[dict], list[str]]:
    skills: list[dict] = []
    leftovers: list[str] = []
    for piece in re.split(r"[,;]", value):
        piece = piece.strip(" .")
        if not piece:
            continue
        match = re.match(r"^(.+?)\s*([+−-]?\d+)(?:\s*\(([^)]+)\))?$", piece)
        if not match:
            leftovers.append(piece)
            continue
        name = match.group(1).strip(" :—–.")
        if not name:
            leftovers.append(piece)
            continue
        bonus = int(match.group(2).replace("−", "-"))
        entry: dict = {"label": name, "bonus": bonus}
        note = (match.group(3) or "").strip()
        if note:
            entry["note"] = note
        skills.append(entry)
    return skills, leftovers


def split_immunities(value: str, label: str = "Иммунитеты") -> tuple[list[str], list[str]]:
    damage, conditions = [], []
    for item in parse_defense_items(value):
        is_condition = "состояни" in label.casefold() or ("к урону" not in label.casefold() and "?" in item)
        clean = item.replace("?", "").strip()
        if clean:
            (conditions if is_condition else damage).append(clean)
    return damage, conditions


def plain_initiative(value: str, bonus: str) -> bool:
    match = re.fullmatch(r"\s*([+-]?\d+)\s*(?:\(\s*(\d+)\s*\))?\s*", value)
    return bool(match and int(match.group(1)) == int(bonus)
                and (match.group(2) is None or int(match.group(2)) == 10 + int(bonus)))


SPELL_SLOT_TERM = r"уровн[яею]?\s+(?:ячейки\s+)?заклинания|уровень\s+(?:ячейки\s+)?заклинания|уровень\s+ячейки"


def parse_ac_metric(label: str, detail: str) -> tuple[dict, int | None]:
    head = detail.split(" (", 1)[0].strip()
    expr = re.sub(rf"\b(?:{SPELL_SLOT_TERM})\b", "[SLOT]", head, flags=re.IGNORECASE)
    expr = re.sub(r"\s+", " ", expr).replace("−", "-").strip()
    if "[SLOT]" in expr and re.fullmatch(r"[\d+\-*/()\s\[\]SLOT]+", expr):
        return {"icon": "♜", "label": label, "formula": expr, "value": "", "note": ""}, 1
    return {"icon": "♜", "label": label, "value": head[:24], "note": ""}, None


def parse_hp_metric(label: str, detail: str) -> tuple[dict, int | None]:
    match = re.match(
        r"^\s*(\d+)\s*(?:\([^)]*\))?\s*\+\s*(\d+)\s+за\s+каждый\s+уровень\s+(?:ячейки\s+)?(?:заклинания\s*)?(?:(?:выше|сверх)\s+(\d+)(?:-\w+)?)?",
        detail,
        flags=re.IGNORECASE,
    )
    if match:
        base, per_level = int(match.group(1)), int(match.group(2))
        if match.group(3):
            above = int(match.group(3))
            return {"icon": "♡", "label": label, "formula": f"{base} + {per_level} * max(0, [SLOT] - {above})", "value": "", "note": ""}, above
        return {"icon": "♡", "label": label, "formula": f"{base} + {per_level} * [SLOT]", "value": "", "note": ""}, 1
    return {"icon": "♡", "label": label, "value": detail.split(" (")[0][:24], "note": ""}, None


def parse_ability_rolls(description: str) -> tuple[list[dict], bool]:
    rolls: list[dict] = []
    uses_slot = False
    if re.search(r"ваш\s+модификатор\s+(?:броска\s+)?атаки\s+заклинанием", description, flags=re.IGNORECASE):
        rolls.append({"label": "На попадание", "formula": "1d20 + [CHAR]"})
    dmg_pattern = re.compile(
        rf"(\d+\s*[кКdD]\s*\d+(?:\s*[+−-]\s*\d+)*)\s*\+\s*(?:(половина|половину)\s+({SPELL_SLOT_TERM})|({SPELL_SLOT_TERM}))",
        flags=re.IGNORECASE,
    )
    for match in dmg_pattern.finditer(description):
        dice_part = re.sub(r"\s*([+−-])\s*", lambda m: " - " if m.group(1) in "−-" else " + ", match.group(1).strip())
        dice_part = re.sub(r"\s*[кКdD]\s*", "d", dice_part)
        slot_part = "floor([SLOT] / 2)" if match.group(2) else "[SLOT]"
        rolls.append({"label": "На урон", "formula": f"{dice_part} + {slot_part}"})
        uses_slot = True
    return rolls, uses_slot


STAT_KEYS = ("СИЛ", "ЛОВ", "ТЕЛ", "ИНТ", "МДР", "ХАР")
STAT_NAMES = ("Сила", "Ловкость", "Телосложение", "Интеллект", "Мудрость", "Харизма")


def parse_stats(blocks: list[tuple[str, str]]) -> list[dict]:
    """Accept 2014 score (modifier) and 2024 score/modifier/save layouts."""
    text = " ".join(value for _, value in blocks).replace("|", " ")
    text = text.translate(str.maketrans({"−": "-", "–": "-"}))
    pattern = r"\b(СИЛ|ЛОВ|ТЕЛ|ИНТ|МДР|ХАР)\s+(\d+)\s*(?:\(\s*([+-]?\d+)\s*\)|([+-]?\d+)\s+([+-]?\d+))"
    found = {}
    for match in re.finditer(pattern, text, flags=re.IGNORECASE):
        key, score, old_mod, mod, save = match.groups()
        key = key.upper()
        found.setdefault(key, {"label": key, "score": int(score), "mod": int(old_mod if old_mod is not None else mod),
                               "save": int(old_mod if old_mod is not None else save)})
    # Some 2014 tables put all six headers in one row and all six values in the next.
    if re.search(r"СИЛ\s+ЛОВ\s+ТЕЛ\s+ИНТ\s+МДР\s+ХАР", text, re.IGNORECASE):
        values = re.search(r"ХАР\s+((?:\d+\s*\([+-]?\d+\)\s*){6})", text, re.IGNORECASE)
        if values:
            for key, (score, mod) in zip(STAT_KEYS, re.findall(r"(\d+)\s*\(([+-]?\d+)\)", values.group(1))):
                found[key] = {"label": key, "score": int(score), "mod": int(mod), "save": int(mod)}
    for _, value in blocks:
        if value.startswith("Спасброски"):
            for index, key in enumerate(STAT_KEYS):
                save = re.search(rf"\b(?:{key}|{STAT_NAMES[index]})\s*([+−–-]?\d+)", value, re.IGNORECASE)
                if key in found and save:
                    found[key]["save"] = int(save.group(1).translate(str.maketrans({"−": "-", "–": "-"})))
    return [found[key] for key in STAT_KEYS if key in found]


def parse_creature(html: str, source_url: str) -> dict:
    parser = PageText()
    parser.feed(html)
    parser._flush()
    blocks = parser.blocks
    title_index = next((i for i, (tag, value) in enumerate(blocks) if tag in {"h1", "h2"} and "[" in value and "]" in value), 0)
    title = blocks[title_index][1] if blocks and "[" in blocks[title_index][1] else None
    if not title:
        title = next((value for tag, value in blocks if tag == "h2" and value not in {"DnD.su", "Бестиарий"}), "Существо")
    title = re.sub(r"\s*/\s*Бестиарий.*$", "", title).strip()
    bracketed = re.findall(r"\[([^]]+)\]", title)
    name = title.split("[", 1)[0].strip()
    subtitle = bracketed[-1] if bracketed else ""
    labels = ("Класс Защиты", "Класс Доспеха", "Хиты", "Скорость", "Инициатива")
    details: list[dict] = []
    source_code = title.rsplit("]", 1)[-1].strip() if "]" in title else ""
    if source_code:
        details.append({"label": "Источник", "value": source_code})
    sections: list[dict] = []
    current: dict | None = None
    summary = ""
    end_index = next((i for i in range(title_index + 1, len(blocks))
                      if blocks[i][0] in {"h1", "h2", "h3"} and blocks[i][1] in {"Комментарии", "Галерея"}), len(blocks))
    stat_end = next((i for i in range(title_index + 1, end_index)
                     if blocks[i][0] in {"h2", "h3", "h4"}), end_index)
    stats = parse_stats(blocks[title_index:stat_end])
    metrics: list[dict] = []
    slot_levels: list[int] = []
    card_titles = {"Особенности", "Действия", "Бонусные действия", "Реакции", "Легендарные действия", "Мифические действия", "Действия логова"}
    extra_labels = ("Спасброски", "Бонус мастерства", "Среда обитания", "Местность обитания", "Сокровища", "Снаряжение", "Источник")
    for index in range(title_index, end_index):
        tag, value = blocks[index]
        if index == title_index or value in {"Бестиарий", "DnD.su"}:
            continue
        if tag in {"h2", "h3", "h4"} and value in card_titles:
            current = {"id": "", "title": value, "kind": "cards", "items": []}
            sections.append(current)
            continue
        if tag in {"h1", "h2", "h3", "h4", "h5", "h6"}:
            if summary:
                current = {"id": "", "title": value, "kind": "info", "items": []}
                sections.append(current)
            continue
        # 2014 traits precede Actions without a separate heading.
        if current is None and summary and tag == "p" and (index in parser.names or ". " in value):
            current = {"id": "", "title": "Особенности", "kind": "cards", "items": []}
            sections.append(current)
        if current and current["kind"] == "info":
            if tag in {"p", "li", "tr"}:
                current["items"].append({"label": "Строка таблицы" if tag == "tr" else "Текст", "value": parser.rich_blocks[index]})
            continue
        if current and tag == "p":
            heading = parser.names.get(index, "")
            if heading and value.startswith(heading):
                description = parser.descriptions.get(index, parser.rich_blocks[index][len(heading):].lstrip(" .").strip())
                separator = True
            else:
                # Unnamed paragraphs (including sentences with periods) continue a named trait.
                next_heading = next((i for i in range(index + 1, end_index) if blocks[i][0] in {"h1", "h2", "h3", "h4", "h5", "h6"}), end_index)
                named_section = any(i in parser.names for i in range(index + 1, next_heading)
                                    if blocks[i][0] == "p") or any(item.get("_named") for item in current["items"])
                heading, separator, description = ("", "", value) if named_section else value.partition(". ")
            if separator:
                tag_match = re.search(r"\((только [^)]+)\)", heading, flags=re.IGNORECASE)
                usage_match = re.search(r"\((\d+)\s*/\s*день[^)]*\)", heading, flags=re.IGNORECASE)
                title_text = re.sub(r"\s*\((?:только [^)]+|\d+\s*/\s*день[^)]*)\)", "", heading, flags=re.IGNORECASE).strip(" .")
                tags = [match for match in (tag_match.group(1) if tag_match else "", usage_match.group(0)[1:-1] if usage_match else "") if match]
                ability = {"id": "", "title": title_text, "description": description.strip(), "tag": " · ".join(tags), "rolls": []}
                ability["_named"] = index in parser.names
                if usage_match:
                    ability["usesMax"] = int(usage_match.group(1))
                    ability["usesRemaining"] = ability["usesMax"]
                current["items"].append(ability)
            elif current["items"]:
                current["items"][-1]["description"] += "\n" + parser.rich_blocks[index]
            else:
                current["items"].append({"id": "", "title": current["title"], "description": parser.rich_blocks[index], "tag": "", "rolls": []})
            continue
        if current and tag in {"li", "tr"}:
            if current["items"]:
                current["items"][-1]["description"] += "\n" + parser.rich_blocks[index]
            continue
        if tag == "li" and not summary and re.match(r"^(Крошечн\w*|Маленьк\w*|Средн\w*|Больш\w*|Огромн\w*|Громадн\w*|Рой)\b", value):
            summary = value.replace(" ? ", " ")
        if tag in {"li", "p", "tr"}:
            for label in labels + extra_labels + ("Навыки", "Иммунитеты к состояниям", "Иммунитеты к состоянию", "Иммунитеты к урону", "Иммунитет к состояниям", "Иммунитет к состоянию", "Иммунитет к урону", "Иммунитеты", "Иммунитет", "Уязвимости к урону", "Уязвимость к урону", "Уязвимости", "Уязвимость", "Чувства", "Языки", "Опасность", "Сопротивления урону", "Сопротивление к урону", "Сопротивление урону"):
                if value.startswith(label) and len(value) > len(label):
                    detail = value[len(label):].strip(" :—–")
                    if label == "Класс Защиты" and " Инициатива " in detail:
                        detail, initiative = detail.split(" Инициатива ", 1)
                        details.append({"label": "Инициатива", "value": initiative})
                        bonus = re.match(r"[+-]?\d+", initiative)
                        if bonus:
                            metrics.append({"icon": "ϟ", "label": "Инициатива", "value": bonus.group(), "note": ""})
                    details.append({"label": label, "value": detail})
                    if label in {"Класс Защиты", "Класс Доспеха"}:
                        metric, min_slot = parse_ac_metric(label, detail)
                        metrics.append(metric)
                        if min_slot is not None:
                            slot_levels.append(min_slot)
                    elif label == "Хиты":
                        metric, min_slot = parse_hp_metric(label, detail)
                        metrics.append(metric)
                        if min_slot is not None:
                            slot_levels.append(min_slot)
                    elif label == "Инициатива":
                        bonus = re.match(r"[+-]?\d+", detail)
                        if bonus:
                            metrics.append({"icon": "ϟ", "label": label, "value": bonus.group(), "note": ""})
                    break
    metric_values = {(metric["label"].casefold(), metric.get("value", "").strip()) for metric in metrics}
    initiative_bonus = next((metric["value"] for metric in metrics if metric["label"] == "Инициатива"), None)
    details = [row for row in details if (row["label"].casefold(), row["value"].strip()) not in metric_values
               and not (row["label"] == "Инициатива" and initiative_bonus is not None
                        and plain_initiative(row["value"], initiative_bonus))]
    perception: dict | None = None
    perception_bonus: int | None = None
    speeds: dict = {}
    skills: list[dict] = []
    defenses = {"damageImmunities": [], "conditionImmunities": [], "resistances": [], "vulnerabilities": []}
    remaining_details: list[dict] = []
    for row in details:
        label, value = row["label"], row["value"]
        if label == "Скорость":
            found, leftovers = parse_speeds(value)
            speeds.update(found)
            if leftovers:
                remaining_details.append({"label": "Прочая скорость", "value": ", ".join(leftovers)})
        elif label == "Чувства":
            match = re.search(r"пассивное\s+Восприятие\s*(\d+)", value, flags=re.IGNORECASE)
            if match:
                perception = {"value": int(match.group(1))}
                value = (value[:match.start()].rstrip(" ,;") + value[match.end():]).strip(" ,;")
            if value:
                remaining_details.append({"label": label, "value": value})
        elif label.startswith("Иммунитет"):
            damage, conditions = split_immunities(value, label)
            defenses["damageImmunities"].extend(damage)
            defenses["conditionImmunities"].extend(conditions)
        elif label.startswith("Сопротивлен"):
            defenses["resistances"].extend(item.replace("?", "").strip() for item in parse_defense_items(value))
        elif label.startswith("Уязвимост"):
            defenses["vulnerabilities"].extend(item.replace("?", "").strip() for item in parse_defense_items(value))
        elif label == "Навыки":
            found_skills, leftovers = parse_skills(value)
            skills.extend(found_skills)
            for skill in found_skills:
                if skill["label"].casefold() == "восприятие":
                    perception_bonus = skill["bonus"]
            if perception_bonus is None:
                skill_match = re.search(r"Восприятие\s*([+−-]\d+)", value, flags=re.IGNORECASE)
                if skill_match:
                    perception_bonus = int(skill_match.group(1).replace("−", "-"))
            if leftovers:
                remaining_details.append({"label": label, "value": ", ".join(leftovers)})
        else:
            remaining_details.append(row)
    details = remaining_details
    if perception is None:
        perception = {"formula": "10 + [PERCEPTION_BONUS]" if perception_bonus is not None else "10 + [F_WIS]"}
    if stats or skills:
        stats_section: dict = {"id": "", "title": "Характеристики", "kind": "stats", "items": stats}
        if skills:
            stats_section["skills"] = skills
        sections.insert(0, stats_section)
    if details:
        sections.insert(0, {"id": "", "title": "Сведения", "kind": "info", "items": details})
    if not sections:
        snippet = " ".join(value for tag, value in blocks if tag == "p")[:1200]
        sections = [{"id": "", "title": "Описание", "kind": "info", "items": [{"label": "Текст", "value": snippet}]}]
    for sec in sections:
        if sec.get("kind") == "cards":
            for item in sec.get("items", []):
                item.pop("_named", None)
                rolls, uses_slot = parse_ability_rolls(item.get("description", ""))
                if rolls:
                    item["rolls"] = rolls
                if uses_slot:
                    slot_levels.append(1)
    variables = {"SLOT": max(slot_levels)} if slot_levels else {}
    return {"name": name, "subtitle": subtitle, "summary": summary, "source": source_url,
            "type": "Существо", "sections": sections, "variables": variables, "metrics": metrics,
            "perception": perception, "perceptionBonus": perception_bonus,
            "speeds": speeds, "defenses": defenses}


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def log_request(self, code='-', size='-'):
        # Keep query strings and credentials out of access logs.
        self.log_message('%s %s %s', self.command, urlparse(self.path).path, str(code))

    def end_headers(self):
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'same-origin')
        if urlparse(self.path).path.startswith(('/api/', '/auth/')):
            self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def _cookie(self, name):
        cookies = SimpleCookie()
        try:
            cookies.load(self.headers.get('Cookie', ''))
            return cookies[name].value if name in cookies else ''
        except Exception:
            return ''

    def _set_cookie(self, name, value, age):
        secure = '; Secure' if (app_origin() or '').startswith('https://') else ''
        self.send_header('Set-Cookie', f'{name}={value}; Path=/; HttpOnly; SameSite=Lax; Max-Age={age}{secure}')

    def _session(self):
        return self.server.store.session(self._cookie('pet_session'))

    def _same_origin(self):
        if self.headers.get('Sec-Fetch-Site') == 'cross-site':
            return False
        expected = app_origin()
        if os.environ.get('APP_ORIGIN', '').strip() and not expected:
            return False
        origin = self.headers.get('Origin')
        if origin:
            expected = expected or 'http://' + self.headers.get('Host', '')
            return origin == expected
        return True

    def _authorize_write(self):
        session = self._session()
        if not session:
            self._json(401, {'error': 'Войдите в аккаунт заново'})
            return None
        if not self._same_origin() or not hmac.compare_digest(self.headers.get('X-CSRF-Token', '').encode(), session['csrf'].encode()):
            self._json(403, {'error': 'Запрос не прошёл проверку безопасности'})
            return None
        return session

    def _session_data(self, session, guest_csrf=None):
        user = {key: session[key] for key in ('id', 'name', 'username')} if session else None
        if user:
            user['avatarUrl'] = session['avatar_url']
        return {'user': user, 'csrf': session['csrf'] if session else guest_csrf, 'loginAvailable': True}

    def _client_ip(self):
        address = self.client_address[0]
        if os.environ.get('TRUST_PROXY') == '1':
            forwarded = self.headers.get('X-Forwarded-For', '').split(',')[-1].strip()
            try:
                address = str(ipaddress.ip_address(forwarded))
            except ValueError:
                pass
        return address

    def do_GET(self):
        path = urlparse(self.path).path
        if path == '/api/session':
            session = self._session()
            if session:
                self._json(200, self._session_data(session))
            else:
                token = self._cookie('pet_login')
                if not re.fullmatch(r'[A-Za-z0-9_-]{43}', token):
                    import secrets
                    token = secrets.token_urlsafe(32)
                self._json(200, self._session_data(None, token), cookies=[('pet_login', token, 3600)])
        elif path == '/api/state':
            session = self._session()
            if not session:
                self._json(401, {'error': 'Требуется вход'})
            else:
                self._json(200, self.server.store.read(session['id']))
        elif path.startswith(('/api/', '/auth/')):
            self._json(404, {'error': 'Не найдено'})
        else:
            super().do_GET()

    def _authenticate(self):
        session = self._session()
        if self.path == '/api/account/credentials' and not session:
            return self._json(401, {'error': 'Требуется вход'})
        expected = session['csrf'] if session else self._cookie('pet_login')
        supplied = self.headers.get('X-CSRF-Token', '')
        if not expected or not self._same_origin() or not hmac.compare_digest(supplied.encode(), expected.encode()):
            return self._json(403, {'error': 'Обновите форму входа и повторите попытку'})
        try:
            if self.headers.get_content_type() != 'application/json':
                raise AuthError('Нужен JSON-запрос')
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= 4096:
                raise AuthError('Некорректный размер запроса')
            data = json.loads(self.rfile.read(length))
            if not isinstance(data, dict):
                raise AuthError('Некорректный запрос')
            action = self.path.rsplit('/', 1)[-1]
            self.server.store.reserve_attempt(action + ':ip:' + self._client_ip(), 60 if action == 'login' else 30, 900 if action == 'login' else 3600)
            if action == 'credentials':
                if session['username']:
                    raise AuthError('Для аккаунта уже задан логин и пароль', 409)
                self.server.store.set_credentials(session['id'], data.get('username'), data.get('password'))
                return self._json(200, self._session_data(self._session()))
            if action == 'register':
                token = self.server.store.register(data.get('username'), data.get('password'))
            else:
                token = self.server.store.authenticate(data.get('username'), data.get('password'))
            if session:
                self.server.store.logout(self._cookie('pet_session'))
            self._json(201 if action == 'register' else 200, self._session_data(self.server.store.session(token)), cookies=[('pet_session', token, SESSION_TTL), ('pet_login', '', 0)])
        except AuthError as error:
            self._json(error.status, {'error': str(error)}, headers={'Retry-After': str(error.retry_after)} if error.retry_after else None)
        except (ValueError, KeyError, TypeError, RecursionError):
            self._json(400, {'error': 'Некорректные данные формы'})

    def do_PUT(self):
        if self.path != '/api/state':
            return self._json(404, {'error': 'Не найдено'})
        session = self._authorize_write()
        if not session:
            return
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= MAX_STATE:
                return self._json(413, {'error': 'Размер данных превышает 5 МБ'})
            data = json.loads(self.rfile.read(length))
            revision = data['revision']
            if type(revision) is not int or revision < 0:
                raise ValueError('Некорректная версия данных')
            if not self.server.store.write(session['id'], data['state'], revision):
                return self._json(409, {'error': 'Данные изменились на другом устройстве. Экспортируйте свои правки и загрузите актуальную версию.'})
            self._json(200, {'revision': revision + 1})
        except (ValueError, KeyError, TypeError, RecursionError):
            self._json(400, {'error': 'Некорректные данные коллекций или профиля'})

    def do_POST(self) -> None:
        if self.path in {'/api/login', '/api/register', '/api/account/credentials'}:
            return self._authenticate()
        if self.path == '/api/logout':
            if not self._authorize_write():
                return
            self.server.store.logout(self._cookie('pet_session'))
            self._json(200, {}, cookies=[('pet_session', '', 0)])
            return
        if self.path != "/api/import":
            self.send_error(404)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length < 4096:
                raise ValueError("Некорректный запрос")
            url = json.loads(self.rfile.read(length))["url"].strip()
            parsed = urlparse(url)
            if parsed.scheme != "https" or parsed.hostname not in {"dnd.su", "www.dnd.su", "next.dnd.su", "5e14.dnd.su"} or not parsed.path.startswith("/bestiary/"):
                raise ValueError("Нужна HTTPS-ссылка на страницу бестиария dnd.su")
            url = parsed._replace(path=parsed.path.rstrip("/") + "/", query="", fragment="").geturl()
            request = Request(url, headers={"User-Agent": "Mozilla/5.0 PetBook/0.1"})
            with build_opener(NoRedirect).open(request, timeout=12) as response:
                html = response.read(MAX_HTML + 1)
                if len(html) > MAX_HTML:
                    raise ValueError("Страница слишком большая")
                charset = response.headers.get_content_charset() or "utf-8"
            self._json(200, parse_creature(html.decode(charset, errors="replace"), url))
        except (ValueError, KeyError, TypeError, HTTPError, URLError, TimeoutError) as exc:
            self._json(400, {"error": str(exc)})

    def _json(self, status: int, data: dict, cookies=None, headers=None) -> None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        for cookie in cookies or []:
            self._set_cookie(*cookie)
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)


def main() -> None:
    import argparse
    cli = argparse.ArgumentParser(description="Pet Book local server")
    cli.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"))
    cli.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8000")))
    args = cli.parse_args()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.store = Store(os.environ.get('DATABASE_PATH', str(Path(__file__).parent / 'data' / 'pet-book.sqlite3')))
    print(f"Pet Book: http://{args.host}:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.server_close()


if __name__ == "__main__":
    main()
