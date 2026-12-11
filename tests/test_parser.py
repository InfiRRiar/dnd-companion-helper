import unittest

from main import parse_creature, parse_skills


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
