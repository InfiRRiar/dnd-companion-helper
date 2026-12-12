import unittest

from main import parse_creature, parse_skills, parse_speeds


SPHINX_HTML = """
<html><body>
  <h2>Сфинкс любознательности [Sphinx of Wonder]</h2>
  <ul>
    <li>Крошечный Небожитель, Принципиально Добрый</li>
    <li>Класс Защиты 13 Инициатива +3 (13)</li>
    <li>Хиты 24 (7к4 + 7)</li>
    <li>Скорость 20 футов, полёта 40 футов</li>
    <li>мод спас бросок СИЛ 6 -2 -2 ЛОВ 17 +3 +3 ТЕЛ 13 +1 +1 ИНТ 15 +2 +2 МДР 12 +1 +1 ХАР 11 +0 +0</li>
    <li>Навыки Религия +4, Скрытность +5, Тайная магия +4</li>
    <li>Сопротивления урону некротический, психический, излучение</li>
    <li>Чувства тёмное зрение 60 футов, пассивное Восприятие 11</li>
    <li>Языки Небесный, Общий</li>
    <li>Опасность 1 (200 ОО; БМ +2)</li>
  </ul>
</body></html>
"""

# Reduced, reconstructed markup based on the visible dnd.su stat block.
# This is deliberately not labelled as a downloaded HTML snapshot.
SUCCUBUS_2014_HTML = """
<html><body>
<nav><h2>Навигация [Navigation]</h2></nav>
<h2>Суккуб / Инкуб [Succubus / Incubus]<span>MM14</span></h2>
<ul>
<li>Среднее<sup>?</sup> Исчадие (Перевёртыш), нейтрально-злое</li>
<li>Класс Доспеха 15 (природный доспех)</li>
<li>Хиты 66 (12 к 8 + 12)</li>
<li>Скорость 30 футов, летая 60 футов</li>
<li><div>Сил 8 (-1)</div><div>Лов 17 (+3)</div><div>Тел 13 (+1)</div>
<div>Инт 15 (+2)</div><div>Мдр 12 (+1)</div><div>Хар 20 (+5)</div></li>
<li>Навыки Восприятие +5, Обман +9, Проницательность +5, Скрытность +7, Убеждение +9</li>
<li>Сопротивление урону огонь, холод, электричество, яд; дробящий, колющий, рубящий от немагических атак</li>
<li>Чувства тёмное зрение<sup>?</sup> 60 футов, пассивное Восприятие 15</li>
<li>Языки Общий, Бездны, Инфернальный, Телепатия 60 фт.</li>
<li>Опасность 4 (1100 опыта)</li>
<li>Бонус мастерства +2</li>
<li>Местность обитания город</li>
</ul>
</body></html>
"""


def section(creature, kind, title=None):
    return next(s for s in creature["sections"] if s["kind"] == kind and (title is None or s["title"] == title))


class ParserImportRegressionTest(unittest.TestCase):
    def test_succubus_2014_all_stat_block_fields(self):
        creature = parse_creature(SUCCUBUS_2014_HTML, "https://dnd.su/bestiary/299-succubus-incubus/")
        self.assertEqual(creature["name"], "Суккуб / Инкуб")
        self.assertEqual(creature["subtitle"], "Succubus / Incubus")
        self.assertEqual(creature["summary"], "Среднее Исчадие (Перевёртыш), нейтрально-злое")
        stats = section(creature, "stats")
        self.assertEqual(stats["items"], [
            {"label": label, "score": score, "mod": mod, "save": mod}
            for label, score, mod in [("СИЛ", 8, -1), ("ЛОВ", 17, 3), ("ТЕЛ", 13, 1),
                                      ("ИНТ", 15, 2), ("МДР", 12, 1), ("ХАР", 20, 5)]
        ])
        self.assertEqual(stats["skills"], [{"label": label, "bonus": bonus} for label, bonus in
            [("Восприятие", 5), ("Обман", 9), ("Проницательность", 5), ("Скрытность", 7), ("Убеждение", 9)]])
        self.assertEqual([(m["label"], m["value"]) for m in creature["metrics"]], [("Класс Доспеха", "15"), ("Хиты", "66")])
        self.assertEqual(creature["speeds"], {"walk": {"value": 30, "note": ""}, "fly": {"value": 60, "note": ""}})
        self.assertEqual(creature["perception"], {"value": 15})
        self.assertEqual(creature["perceptionBonus"], 5)
        self.assertEqual(creature["defenses"], {"damageImmunities": [], "conditionImmunities": [], "vulnerabilities": [],
            "resistances": ["огонь", "холод", "электричество", "яд", "дробящий, колющий, рубящий от немагических атак"]})
        self.assertEqual(section(creature, "info")["items"], [
            {"label": "Источник", "value": "MM14"},
            {"label": "Класс Доспеха", "value": "15 (природный доспех)"},
            {"label": "Хиты", "value": "66 (12к8 + 12)"},
            {"label": "Чувства", "value": "тёмное зрение 60 футов"},
            {"label": "Языки", "value": "Общий, Бездны, Инфернальный, Телепатия 60 фт."},
            {"label": "Опасность", "value": "4 (1100 опыта)"},
            {"label": "Бонус мастерства", "value": "+2"},
            {"label": "Местность обитания", "value": "город"},
        ])

    def test_2024_stats_without_header_and_separate_table_rows(self):
        html = """<h2>Аболет [Aboleth]</h2><ul><li>Большая Аберрация, Принципиальная Злая</li>
        <li>Класс Защиты 17 Инициатива +7 (17)</li><li>Хиты 150 (20к10 + 40)</li>
        <li>Скорость 10 футов, Плавания 40 футов</li></ul>
        <table><tr><th>СИЛ</th><td>21</td><td>+5</td><td>+5</td></tr>
        <tr><th>ЛОВ</th><td>9</td><td>−1</td><td>+3</td></tr>
        <tr><th>ТЕЛ</th><td>15</td><td>+2</td><td>+6</td></tr>
        <tr><th>ИНТ</th><td>18</td><td>+4</td><td>+8</td></tr>
        <tr><th>МДР</th><td>15</td><td>+2</td><td>+6</td></tr>
        <tr><th>ХАР</th><td>18</td><td>+4</td><td>+4</td></tr></table>
        <ul><li>Среда обитания Подземье, Под водой</li><li>Сокровища Реликварные</li></ul>"""
        creature = parse_creature(html, "https://next.dnd.su/bestiary/21155-aboleth/")
        self.assertEqual([(r["score"], r["mod"], r["save"]) for r in section(creature, "stats")["items"]],
                         [(21, 5, 5), (9, -1, 3), (15, 2, 6), (18, 4, 8), (15, 2, 6), (18, 4, 4)])
        self.assertEqual(creature["speeds"]["swim"]["value"], 40)
        self.assertIn({"label": "Среда обитания", "value": "Подземье, Под водой"}, section(creature, "info")["items"])
        self.assertIn({"label": "Сокровища", "value": "Реликварные"}, section(creature, "info")["items"])
        self.assertNotIn("Инициатива", [row["label"] for row in section(creature, "info")["items"]])

    def test_2014_explicit_saves_override_modifiers(self):
        html = SUCCUBUS_2014_HTML.replace("</ul>", "<li>Спасброски Тел +6, Интеллект +8, Мдр +6</li></ul>")
        stats = section(parse_creature(html, ""), "stats")["items"]
        self.assertEqual([r["save"] for r in stats], [-1, 3, 6, 8, 6, 5])

    def test_2014_horizontal_table(self):
        html = """<h2>Существо [Creature]</h2><table><tr>
        <th>Сил</th><th>Лов</th><th>Тел</th><th>Инт</th><th>Мдр</th><th>Хар</th></tr>
        <tr><td>8 (-1)</td><td>17 (+3)</td><td>13 (+1)</td><td>15 (+2)</td><td>12 (+1)</td><td>20 (+5)</td></tr></table>"""
        self.assertEqual([r["score"] for r in section(parse_creature(html, ""), "stats")["items"]], [8, 17, 13, 15, 12, 20])

    def test_2014_speed_forms_and_unknown_speed_are_retained(self):
        speeds, rest = parse_speeds("30 футов, летая 60 футов (парит), плавая 40 футов, лазая 20 футов, телепортация 90 футов")
        self.assertEqual(speeds, {"walk": {"value": 30, "note": ""}, "fly": {"value": 60, "note": "парит"},
                                  "swim": {"value": 40, "note": ""}, "climb": {"value": 20, "note": ""}})
        self.assertEqual(rest, ["телепортация 90 футов"])

    def test_unnumbered_traits_and_continuation_paragraphs(self):
        html = SUCCUBUS_2014_HTML.replace("</body>", """
        <p><strong>Телепатическая связь.</strong> Первый абзац.</p>
        <p>Продолжение. Всё ещё та же особенность.</p>
        <p><span class="monsters__feature-name">Перевёртыш.</span> Другая особенность.</p>
        <h3>Действия</h3><p><strong>Коготь (только в облике исчадия).</strong> <em>Рукопашная атака:</em> +5.</p>
        </body>""")
        creature = parse_creature(html, "")
        traits = section(creature, "cards", "Особенности")["items"]
        self.assertEqual([r["title"] for r in traits], ["Телепатическая связь", "Перевёртыш"])
        self.assertEqual(traits[0]["description"], "Первый абзац.\nПродолжение. Всё ещё та же особенность.")
        claw = section(creature, "cards", "Действия")["items"][0]
        self.assertEqual(claw["title"], "Коготь")
        self.assertEqual(claw["tag"], "только в облике исчадия")
        self.assertIn("*Рукопашная атака:*", claw["description"])

    def test_nested_trait_name_and_multiline_description(self):
        html = """<h2>Тест [Test]</h2><h3>Реакции</h3>
        <p><span class="monsters__feature-name"><strong>Всплеск <span>находчивости</span> (2/день).</strong></span>
        <em>Условие:</em> Проверка.<br>Эффект: +2.</p>"""
        ability = section(parse_creature(html, ""), "cards")["items"][0]
        self.assertEqual(ability["title"], "Всплеск находчивости")
        self.assertEqual(ability["usesMax"], 2)
        self.assertEqual(ability["usesRemaining"], 2)
        self.assertEqual(ability["description"], "*Условие:* Проверка.\nЭффект: +2.")

    def test_lore_tables_and_local_effects_are_retained_and_comments_excluded(self):
        html = SUCCUBUS_2014_HTML.replace("</body>", """
        <h3>Действия</h3><p><strong>Коготь.</strong> Атака.</p>
        <h3>Суккуб / Инкуб</h3><p>Описание существа.</p>
        <h5>Таблица</h5><table><tr><th>к6</th><th>Результат</th></tr>
        <tr><td>1</td><td>Первая строка</td></tr></table>
        <h3>Местные эффекты</h3><p>Введение.</p><ul><li>Первый эффект.</li><li>Второй эффект.</li></ul>
        <h2>Комментарии</h2><p>Навыки Восприятие +99</p><h3>Действия</h3><p><strong>Подделка.</strong> Комментарий.</p>
        </body>""")
        creature = parse_creature(html, "")
        self.assertEqual(section(creature, "info", "Суккуб / Инкуб")["items"], [{"label": "Текст", "value": "Описание существа."}])
        self.assertEqual([r["value"] for r in section(creature, "info", "Таблица")["items"]], ["к6 | Результат", "1 | Первая строка"])
        self.assertEqual([r["value"] for r in section(creature, "info", "Местные эффекты")["items"]], ["Введение.", "Первый эффект.", "Второй эффект."])
        self.assertEqual([r["title"] for r in section(creature, "cards", "Действия")["items"]], ["Коготь"])
        self.assertNotIn("Подделка", str(creature))
        self.assertNotIn("+99", str(creature))

    def test_legendary_intro_list_and_usage_conditions_survive(self):
        html = """<h2>Тест [Test]</h2><h3>Легендарные действия</h3>
        <p>Легендарные действия: 3. Применяются в конце чужого хода.</p>
        <p><strong>Сила (3/день, или 4/день в Логове).</strong> Первый абзац.</p>
        <ul><li>Дополнительное условие.</li></ul>
        <p>Последний абзац. Продолжение.</p>"""
        abilities = section(parse_creature(html, ""), "cards")["items"]
        self.assertEqual(abilities[0]["description"], "Легендарные действия: 3. Применяются в конце чужого хода.")
        self.assertEqual(abilities[1]["title"], "Сила")
        self.assertEqual(abilities[1]["usesMax"], 3)
        self.assertEqual(abilities[1]["tag"], "3/день, или 4/день в Логове")
        self.assertEqual(abilities[1]["description"], "Первый абзац.\nДополнительное условие.\nПоследний абзац. Продолжение.")

    def test_defenses_and_tooltip_markers(self):
        html = """<h2>Тест [Test]</h2><ul><li>Иммунитеты огонь, отравленный<sup>?</sup>, очарованный<sup>?</sup></li>
        <li>Уязвимости к урону холод</li><li>Сопротивления урону кислота</li>
        <li>Иммунитеты к состояниям ослеплённый</li></ul>"""
        self.assertEqual(parse_creature(html, "")["defenses"], {"damageImmunities": ["огонь"],
            "conditionImmunities": ["отравленный", "очарованный", "ослеплённый"], "vulnerabilities": ["холод"], "resistances": ["кислота"]})

    def test_conditional_resistance_stays_with_all_damage_types(self):
        creature = parse_creature("""<h2>Тест [Test]</h2><li>Сопротивление урону огонь;
        дробящий, колющий, рубящий от немагических атак</li>""", "")
        self.assertEqual(creature["defenses"]["resistances"],
                         ["огонь", "дробящий, колющий, рубящий от немагических атак"])

class ParserSkillsTest(unittest.TestCase):
    def test_parse_skills_standard_and_edge_cases(self):
        skills, leftovers = parse_skills("Религия +4, Скрытность +5, Тайная магия +4")
        self.assertEqual(skills, [
            {"label": "Религия", "bonus": 4},
            {"label": "Скрытность", "bonus": 5},
            {"label": "Тайная магия", "bonus": 4},
        ])
        self.assertEqual(leftovers, [])

        skills, leftovers = parse_skills("Атлетика −1; Восприятие +3 (по слуху); прочее")
        self.assertEqual(skills, [
            {"label": "Атлетика", "bonus": -1},
            {"label": "Восприятие", "bonus": 3, "note": "по слуху"},
        ])
        self.assertEqual(leftovers, ["прочее"])

    def test_sphinx_of_wonder_skills_moved_to_stats(self):
        creature = parse_creature(SPHINX_HTML, "https://dnd.su/bestiary/sphinx-of-wonder/")
        stats_section = next(s for s in creature["sections"] if s["kind"] == "stats")
        self.assertEqual(stats_section["title"], "Характеристики")
        self.assertEqual(len(stats_section["items"]), 6)
        self.assertEqual(stats_section["skills"], [
            {"label": "Религия", "bonus": 4},
            {"label": "Скрытность", "bonus": 5},
            {"label": "Тайная магия", "bonus": 4},
        ])
        info_sections = [s for s in creature["sections"] if s["kind"] == "info"]
        info_labels = [row["label"] for s in info_sections for row in s["items"]]
        self.assertNotIn("Навыки", info_labels)

    def test_perception_skill_sets_perception_bonus(self):
        html = """
        <html><body>
          <h2>Сова [Owl]</h2>
          <ul>
            <li>мод спас бросок СИЛ 3 -4 -4 ЛОВ 13 +1 +1 ТЕЛ 8 -1 -1 ИНТ 2 -4 -4 МДР 12 +1 +1 ХАР 7 -2 -2</li>
            <li>Навыки Восприятие +3, Скрытность +3</li>
          </ul>
        </body></html>
        """
        creature = parse_creature(html, "https://dnd.su/bestiary/1-owl/")
        self.assertEqual(creature["perceptionBonus"], 3)
        self.assertEqual(creature["perception"], {"formula": "10 + [PERCEPTION_BONUS]"})
        stats_section = next(s for s in creature["sections"] if s["kind"] == "stats")
        self.assertEqual(stats_section["skills"], [
            {"label": "Восприятие", "bonus": 3},
            {"label": "Скрытность", "bonus": 3},
        ])


if __name__ == "__main__":
    unittest.main()
