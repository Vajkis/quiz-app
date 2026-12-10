// A game's questions with their answers and the host's notes, laid out as
// A4 pages to print or save as a PDF (views/host/game-print.ejs, styles/
// print.scss) — no pictures or music, only what they are. Shared by the
// host (/host/games/:gameId/print, the game in #game-data) and the GitHub
// Pages site (print.html?id=, the game from this browser's storage).
(function (global) {
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  // "Label: value" — the line every answer is written as.
  function line(label, value, className) {
    const p = el('p', `q-line${className ? ` ${className}` : ''}`);
    p.appendChild(el('span', 'q-label', `${label}:`));
    p.appendChild(document.createTextNode(' '));
    p.appendChild(typeof value === 'string' ? el('span', null, value) : value);
    return p;
  }

  // A numbered list of clues or hints, each with its answer if it has one.
  function list(items) {
    const ol = el('ol', 'q-list');
    items.forEach(({ text, answer }) => {
      const li = el('li');
      li.appendChild(el('span', text ? null : 'muted', text || 'nuotrauka'));
      if (answer) {
        li.appendChild(el('span', 'q-arrow', ' → '));
        li.appendChild(el('strong', 'q-answer', answer));
      }
      ol.appendChild(li);
    });
    return ol;
  }

  function answerBlock(q, type) {
    const out = [];
    if (type === 'choice') {
      // Only the correct option (first, in the portable form).
      const correct = (q.options || [])[0] || {};
      out.push(
        line('Atsakymas', el('strong', 'q-answer', correct.text || 'nuotrauka'))
      );
    } else if (type === 'text') {
      const answers = (q.options || []).map((o) => o.text);
      const notes = [];
      if (answers.length > 1 && q.ordered) notes.push('eilės tvarka');
      if (answers.length > 1 && q.pointEach) notes.push('po tašką už kiekvieną');
      const value = el('span');
      value.appendChild(el('strong', 'q-answer', answers.join(', ')));
      if (notes.length) value.appendChild(el('span', 'muted', ` (${notes.join(', ')})`));
      out.push(line(answers.length > 1 ? 'Atsakymai' : 'Atsakymas', value));
    } else if (type === 'yesno') {
      out.push(line('Atsakymas', el('strong', 'q-answer', q.answer === 'yes' ? 'Taip' : 'Ne')));
    } else if (type === 'chain') {
      out.push(list((q.links || []).map((l) => ({ text: l.clue, answer: l.answer }))));
    } else if (type === 'hints') {
      out.push(list((q.hints || []).map((h) => ({ text: h }))));
      out.push(line('Atsakymas', el('strong', 'q-answer', q.answer || '')));
    }
    if (q.bonus) {
      const value = el('span');
      if (q.bonus.question) value.appendChild(el('span', null, `${q.bonus.question} — `));
      value.appendChild(el('strong', 'q-answer', q.bonus.answer));
      out.push(line('Papildomas', value));
    }
    return out;
  }

  function questionBlock(q, number) {
    const type = global.QuizGameShared.questionType(q);
    const item = el('li', 'q');
    item.appendChild(el('span', 'q-num', `${number}.`));
    const body = el('div', 'q-body');

    const head = el('div', 'q-head');
    const fallback = type === 'chain' ? 'Grandinėlė' : type === 'hints' ? 'Užuominos' : 'Be teksto';
    head.appendChild(el('p', `q-text${q.question ? '' : ' muted'}`, q.question || fallback));
    const tags = [];
    if (q.img) tags.push('Nuotrauka');
    if (q.audio) tags.push('Muzika');
    tags.forEach((t) => head.appendChild(el('span', 'q-tag', t)));
    body.appendChild(head);

    answerBlock(q, type).forEach((node) => body.appendChild(node));

    if (q.note) {
      const note = el('div', 'q-note');
      note.appendChild(el('span', 'q-note-label', 'Pastaba'));
      note.appendChild(el('p', null, q.note));
      body.appendChild(note);
    }
    item.appendChild(body);
    return item;
  }

  // Fills the sheet; the game as stored (ids, the correct option by id) or
  // portable (the correct option first) — read as portable either way.
  function render(sheet, stored) {
    const result = global.QuizGameShared.extractGamesFromImport(stored);
    const game = result.games && result.games[0];
    if (!game) return false;
    document.title = `${game.name} - klausimai ir atsakymai`;

    const stages = game.stages || [];
    const questionCount = stages.reduce((n, s) => n + (s.questions || []).length, 0);
    const head = el('header', 'print-head');
    head.appendChild(el('p', 'eyebrow', 'Klausimai ir atsakymai'));
    head.appendChild(el('h1', null, game.name));
    head.appendChild(el('p', 'muted', `${stages.length} etapai · ${questionCount} klausimai`));
    sheet.appendChild(head);

    stages.forEach((stage, i) => {
      const section = el('section', 'stage');
      const title = el('div', 'stage-title');
      title.appendChild(el('span', 'stage-number', `${i + 1} etapas`));
      title.appendChild(el('h2', null, stage.name));
      if (stage.topic) title.appendChild(el('p', 'muted', stage.topic));
      section.appendChild(title);
      const ol = el('ol', 'questions');
      (stage.questions || []).forEach((q, j) => ol.appendChild(questionBlock(q, j + 1)));
      section.appendChild(ol);
      sheet.appendChild(section);
    });
    return true;
  }

  global.QuizGamePrint = { render };
})(window);
