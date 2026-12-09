/* Arithmetic and dice expressions used by both stats and rolls. No eval(). */
globalThis.PetBookFormula = (() => {
  function calculate(expression, variables = {}, roll = false) {
    const source = String(expression ?? '').replace(/\s+/g, '');
    if (!source) throw Error('Введите формулу');
    const tokens = source.match(/\d+[dD]\d+|\d+(?:\.\d+)?|\[[A-Za-z][A-Za-z0-9_]*\]|[A-Za-z]+|[()+*/,-]/g) || [];
    if (tokens.join('') !== source) throw Error('Проверьте формулу');
    const dice = [];
    let at = 0;
    const peek = () => tokens[at];
    const take = value => { if (peek() !== value) throw Error('Проверьте формулу'); at++; };
    function atom() {
      const token = tokens[at++];
      if (token === '+' || token === '-') return (token === '-' ? -1 : 1) * atom();
      if (token === '(') { const result = sum(); take(')'); return result; }
      if (['floor', 'ceil', 'abs', 'min', 'max'].includes(token)) {
        take('(');
        const values = [sum()];
        while (peek() === ',') { at++; values.push(sum()); }
        take(')');
        if (['min', 'max'].includes(token) && values.length < 2) throw Error('Укажите два значения');
        if (!['min', 'max'].includes(token) && values.length !== 1) throw Error('Неверные аргументы функции');
        return Math[token](...values);
      }
      if (/^\d+d\d+$/i.test(token || '')) {
        if (!roll) throw Error('Кубики доступны только в бросках');
        const [count, sides] = token.toLowerCase().split('d').map(Number);
        if (count < 1 || count > 100 || sides < 2 || sides > 1000) throw Error('Допустимо до 100 кубиков и 1000 граней');
        const results = Array.from({length: count}, () => roll === 'validate' ? 1 : Math.floor(Math.random() * sides) + 1);
        dice.push(`${token}: ${results.join(' + ')}`);
        return results.reduce((a, b) => a + b, 0);
      }
      if (/^\[[A-Za-z][A-Za-z0-9_]*\]$/.test(token || '')) {
        const key = token.slice(1, -1).toUpperCase();
        if (!Object.hasOwn(variables, key)) throw Error(`Не задана переменная [${key}]`);
        return Number(variables[key]);
      }
      if (/^\d+(?:\.\d+)?$/.test(token || '')) return Number(token);
      throw Error('Проверьте формулу');
    }
    function product() {
      let value = atom();
      while (peek() === '*' || peek() === '/') {
        const op = tokens[at++], next = atom();
        if (op === '/' && next === 0) throw Error('Деление на ноль');
        value = op === '*' ? value * next : value / next;
      }
      return value;
    }
    function sum() {
      let value = product();
      while (peek() === '+' || peek() === '-') value += (tokens[at++] === '+' ? 1 : -1) * product();
      return value;
    }
    const total = sum();
    if (at !== tokens.length || !Number.isFinite(total)) throw Error('Проверьте формулу');
    return {total, detail: dice.join(' · ')};
  }
  return {calculate};
})();
