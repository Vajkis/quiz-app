// Shared editor-form DOM logic: builds/reads the stage & question cards.
// Used by the server-backed editor (game-editor.js, wired to /api/games).
// A copy of this file lives at docs/js/game-editor-core.js for the static
// GitHub Pages editor (wired to localStorage instead) — they share the
// exact same markup/CSS, so the same builder works for both. Keep the two
// in sync by hand; the static copy only differs in defaultResolveAudioSrc,
// since it has no server to stream local file paths through.
(function (global) {
  // An inline SVG icon (icons.js, loaded before this file).
  const icon = (name) => global.QuizIcons.icon(name);

  // A question's audio field can be a full URL or (on the server-backed
  // editor only) a raw local file path streamed via /api/local-audio — the
  // static site has no server, so it only ever resolves http(s) URLs.
  // Override via QuizGameEditorCore.resolveAudioSrc = fn before use if a
  // page needs different behavior (see docs/js/editor.js).
  function defaultResolveAudioSrc(value) {
    if (!value) return '';
    if (/^https?:\/\//i.test(value)) return value;
    if (value.startsWith('/')) return value;
    return `/api/local-audio?path=${encodeURIComponent(value)}`;
  }

  function moveUp(el) {
    const prev = el.previousElementSibling;
    if (prev) el.parentElement.insertBefore(el, prev);
  }

  function moveDown(el) {
    const next = el.nextElementSibling;
    if (next) el.parentElement.insertBefore(next, el);
  }

  // Adds a "choose a file" button next to a picture/audio field (kind is
  // 'image' or 'audio'). Where the page can open the computer's own file
  // dialog (QuizGameEditorCore.pickLocalFile — the main app's editor, on the
  // server's computer), the field gets the file's real path. Otherwise the
  // browser's picker is used — it never reveals a path — and the file is
  // uploaded (QuizGameEditorCore.uploadFile), the field getting its address.
  // The static GitHub Pages editor has neither, so it gets no button.
  function attachFilePicker(input, kind) {
    const pickLocalFile = global.QuizGameEditorCore.pickLocalFile;
    const uploadFile = global.QuizGameEditorCore.uploadFile;
    if (typeof pickLocalFile !== 'function' && typeof uploadFile !== 'function')
      return;
    // Videos too: Windows lists some sound files (.m4a) as video, and a
    // video's sound is what's played.
    const accept = kind === 'audio' ? 'audio/*,video/*' : 'image/*';

    const field = document.createElement('div');
    field.className = 'file-url-field';
    input.parentNode.insertBefore(field, input);
    field.appendChild(input);

    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = accept;
    picker.className = 'file-input-hidden';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pick-file-btn';
    btn.title = 'Pasirinkti failą iš kompiuterio';
    btn.setAttribute('aria-label', 'Pasirinkti failą iš kompiuterio');
    // Line icon (folder with an up arrow) in currentColor, matching the
    // editor's other icon buttons; swapped for a spinner while uploading.
    btn.innerHTML = `<svg class="pick-file-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4l2 2h9A1.5 1.5 0 0 1 21 9.5v8A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5z" />
      <path d="M12 16.5v-5M9.5 14 12 11.5 14.5 14" />
    </svg><span class="pick-file-spinner" aria-hidden="true"></span>`;
    field.append(btn, picker);

    async function fill(getValue) {
      btn.disabled = true;
      btn.classList.add('is-uploading');
      try {
        const value = await getValue();
        if (!value) return; // dialog cancelled
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (err) {
        alert(err.message || 'Nepavyko pasirinkti failo');
      } finally {
        btn.disabled = false;
        btn.classList.remove('is-uploading');
      }
    }

    btn.addEventListener('click', () => {
      if (typeof pickLocalFile === 'function') fill(() => pickLocalFile(kind));
      else picker.click();
    });
    picker.addEventListener('change', () => {
      const file = picker.files[0];
      picker.value = '';
      if (file) fill(() => uploadFile(file));
    });
  }

  // A ✕ in the top right corner of a picture's thumbnail (shown when it's
  // pointed at; always on touch screens) that empties its field — the
  // thumbnail goes, and the text field, if it gave way to it, comes back.
  // A file it was uploaded as is deleted once the game is saved without it.
  function attachThumbRemove(thumb, input) {
    const frame = document.createElement('span');
    frame.className = 'img-thumb-frame';
    thumb.before(frame);
    frame.appendChild(thumb);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'remove-img-btn';
    btn.title = 'Pašalinti nuotrauką';
    btn.setAttribute('aria-label', 'Pašalinti nuotrauką');
    btn.innerHTML = icon('close');
    frame.appendChild(btn);
    btn.addEventListener('click', () => {
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }

  // A picture or music link that doesn't open — most often a web page's
  // address instead of the file's, or a site that won't share it: its
  // preview (hideEl) goes, the field is marked red and a note under it says
  // why, until it's changed to one that opens. mediaEl is the thumbnail
  // <img> or the <audio>.
  function watchMediaLoad(mediaEl, input, hideEl, kind) {
    const note = document.createElement('p');
    note.className = 'media-load-error';
    note.hidden = true;
    note.textContent =
      kind === 'audio'
        ? 'Nepavyko atidaryti garso įrašo. Nuoroda turi vesti tiesiai į failą (pvz. .mp3), o ne į puslapį.'
        : 'Nepavyko atidaryti nuotraukos. Nuoroda turi vesti tiesiai į paveikslėlį (pvz. .jpg, .png), o ne į puslapį.';
    (input.closest('.file-url-field') || input).after(note);
    const show = (broken) => {
      note.hidden = !broken;
      input.classList.toggle('has-load-error', broken);
    };
    mediaEl.addEventListener('error', () => {
      if (!input.value.trim()) return;
      show(true);
      hideEl.hidden = true;
      // So a thumbnail shown again for the same link (see thumbShown)
      // stays hidden.
      mediaEl.dataset.brokenSrc = mediaEl.getAttribute('src') || '';
    });
    mediaEl.addEventListener(kind === 'audio' ? 'loadedmetadata' : 'load', () => show(false));
    input.addEventListener('input', () => {
      if (!input.value.trim()) show(false);
    });
  }

  // Whether a thumbnail (or the music's player) shows for src: not for
  // none, nor for a link that already failed to open (see watchMediaLoad).
  function thumbShown(thumb, src) {
    return !!src && src !== thumb.dataset.brokenSrc;
  }

  // The preview follows a link as it's typed or pasted, not only once the
  // field is left (its change event).
  function followTyping(input, sync) {
    let timer = null;
    input.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(sync, 400);
    });
  }

  // The editor's text fields (textarea.grow-input, rows="1"): one line of
  // text, like an <input>, but growing onto more lines as it wraps instead
  // of scrolling sideways out of sight — as the players' answer fields do.
  // Enter adds no line, and a line break pasted in becomes a space. Picture
  // and music fields stay <input>s: a file name or a link cut off is fine.
  // Fitted again whenever a field's width changes, which also covers it
  // being added, shown (another question type, a stage opened) or the
  // window resized.
  function fitGrowInput(box) {
    if (!box.isConnected || !box.getClientRects().length) return;
    box.style.height = 'auto';
    box.style.height = box.scrollHeight + box.offsetHeight - box.clientHeight + 'px';
  }

  const growObserver =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver((entries) => {
          entries.forEach((entry) => {
            const width = entry.contentRect.width;
            // Its own height being set reports again — only a new width counts.
            if (entry.target.growWidth === width) return;
            entry.target.growWidth = width;
            fitGrowInput(entry.target);
          });
        })
      : null;

  function growInputs(root) {
    root.querySelectorAll('textarea.grow-input').forEach((box) => {
      if (box.growing) return;
      box.growing = true;
      box.addEventListener('input', () => {
        if (/[\r\n]/.test(box.value)) {
          const caret = box.selectionStart;
          box.value = box.value.replace(/\r\n?|\n/g, ' ');
          box.setSelectionRange(caret, caret);
        }
        fitGrowInput(box);
      });
      box.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') e.preventDefault();
      });
      if (growObserver) growObserver.observe(box);
      else requestAnimationFrame(() => fitGrowInput(box));
    });
  }

  function createOptionRow(option) {
    const row = document.createElement('div');
    row.className = 'option-row';
    row.innerHTML = `
      <div class="option-row-main">
        <span class="option-answer">
          <span class="correct-answer-badge" title="Teisingas atsakymas"><span class="check-icon"></span></span>
          <textarea class="option-text-input grow-input" rows="1" placeholder="Atsakymo variantas"></textarea>
          <span class="option-img-thumb-wrap" hidden><img class="option-img-thumb" alt="Nuotrauka"></span>
        </span>
        <button type="button" class="remove-option-btn" title="Pašalinti variantą">${icon('close')}</button>
      </div>
      <input type="text" class="option-img-input" placeholder="Nuotraukos URL (nebūtina)">
    `;
    row.querySelector('.option-text-input').value =
      (option && option.text) || '';
    row.querySelector('.option-img-input').value = (option && option.img) || '';
    // Sent back on save so the server keeps it (see normalizeGamePayload);
    // the GitHub Pages editor strips ids before storing or exporting.
    if (option && option.id) row.dataset.optionId = option.id;
    attachFilePicker(row.querySelector('.option-img-input'), 'image');
    row
      .querySelector('.remove-option-btn')
      .addEventListener('click', () => row.remove());

    // A picture option is shown (on the view screen, in the answers) by its
    // letter, so it needs no text: once it has a picture, the text field
    // gives way to a thumbnail of it — much like the music field only shows
    // its clip controls once there's a track.
    const textInput = row.querySelector('.option-text-input');
    const imgInput = row.querySelector('.option-img-input');
    const thumbWrap = row.querySelector('.option-img-thumb-wrap');
    const thumb = row.querySelector('.option-img-thumb');
    attachThumbRemove(thumb, imgInput);
    watchMediaLoad(thumb, imgInput, thumbWrap, 'image');
    row.syncOptionImage = () => {
      const src = imgInput.value.trim()
        ? global.QuizGameEditorCore.resolveAudioSrc(imgInput.value.trim())
        : '';
      const showThumb = !!src;
      textInput.hidden = showThumb;
      thumbWrap.hidden = !thumbShown(thumb, src);
      if (showThumb && thumb.getAttribute('src') !== src) thumb.src = src;
    };
    imgInput.addEventListener('change', row.syncOptionImage);
    followTyping(imgInput, row.syncOptionImage);
    growInputs(row);
    return row;
  }

  function createQuestionCard(question) {
    const resolveAudioSrc = global.QuizGameEditorCore.resolveAudioSrc;
    const card = document.createElement('div');
    card.className = 'question-card';
    card.innerHTML = `
      <div class="question-header">
        <select class="question-type-select" title="Klausimo tipas">
          <option value="choice">Pasirenkami variantai</option>
          <option value="text">Įvedamas atsakymas</option>
          <option value="yesno">Taip arba Ne</option>
          <option value="chain">Grandinėlė</option>
          <option value="hints">Užuominos</option>
        </select>
        <button type="button" class="add-note-btn move-btn" title="Pastaba (tik užrašams)" aria-label="Pastaba (tik užrašams)">${icon('note')}</button>
        <button type="button" class="preview-question-btn move-btn" title="Peržiūrėti klausimą">${icon('play')}</button>
        <button type="button" class="move-question-up-btn move-btn" title="Kelti aukštyn"><span class="chevron-icon chevron-icon--up"></span></button>
        <button type="button" class="move-question-down-btn move-btn" title="Kelti žemyn"><span class="chevron-icon"></span></button>
        <button type="button" class="remove-question-btn" title="Pašalinti klausimą">${icon('close')}</button>
      </div>
      <div class="note-fields" hidden>
        <div class="note-header">
          <span class="note-title">${icon('note')} Pastaba – tik užrašams, žaidime nerodoma</span>
          <button type="button" class="remove-note-btn" title="Pašalinti pastabą" aria-label="Pašalinti pastabą">${icon('close')}</button>
        </div>
        <textarea class="note-input grow-input" rows="1" placeholder="Pvz. iš kur klausimas, ką paaiškinti parodžius atsakymą"></textarea>
      </div>
      <textarea class="question-text-input grow-input" rows="1" placeholder="Klausimo tekstas"></textarea>
      <label class="timer-field question-timer">
        ${icon('timer')} <span class="question-timer-label">Laikmatis</span>
        <input type="number" min="1" step="1" class="question-timer-input" placeholder="–">
        s (nebūtina)
      </label>
      <input type="text" class="question-img-input" placeholder="Klausimo nuotraukos URL (nebūtina)">
      <label class="img-hidden-toggle" hidden>
        <input type="checkbox" class="question-img-first-input">
        Pirma rodoma tik nuotrauka, paskui – klausimas (nuotrauka tada paslepiama)
      </label>
      <label class="timer-field img-first-timer" hidden title="Pasibaigus laikui nuotrauka paslepiama ir parodomas klausimas – jei vedėjas įjungė automatinį perėjimą">
        ${icon('timer')} Nuotrauka pasislėps po
        <input type="number" min="1" step="1" class="img-first-timer-input" placeholder="–">
        s (nebūtina)
      </label>
      <label class="img-hidden-toggle" hidden>
        <input type="checkbox" class="question-img-hidden-input">
        Paslėpta – ekrane rodoma tik paspaudus „Per visą ekraną“
      </label>
      <div class="question-img-thumb-wrap" hidden><img class="option-img-thumb" alt="Nuotrauka"></div>
      <div class="question-audio-fields">
        <input type="text" class="question-audio-input" placeholder="Klausimo muzikos/garso URL (nebūtina)">
        <div class="audio-clip-controls" hidden>
          <div class="audio-clip-player-row">
            <audio class="question-audio-preview" controls></audio>
            <button type="button" class="remove-audio-btn" title="Pašalinti garso įrašą" aria-label="Pašalinti garso įrašą">${icon('close')}</button>
          </div>
          <div class="audio-clip-times">
            <div class="audio-clip-field-group">
              <input type="number" min="0" step="1" class="audio-start-input" placeholder="Nuo">
              <button type="button" class="set-audio-start-btn" title="Nuo dabartinės vietos"><span class="clip-btn-long">Nuo dabartinės</span><span class="clip-btn-short">Dabartinė</span></button>
            </div>
            <div class="audio-clip-field-group">
              <input type="number" min="0" step="1" class="audio-end-input" placeholder="Iki">
              <button type="button" class="set-audio-end-btn" title="Iki dabartinės vietos"><span class="clip-btn-long">Iki dabartinės</span><span class="clip-btn-short">Dabartinė</span></button>
            </div>
            <button type="button" class="play-from-start-btn secondary-btn">${icon('play')} Groti pažymėtą dalį</button>
          </div>
        </div>
      </div>
      <p class="correct-answer-hint"></p>
      <div class="options-section">
        <div class="options-container"></div>
        <button type="button" class="add-option-btn secondary-btn">${icon('plus')} Variantas</button>
      </div>
      <div class="text-answers-section">
        <div class="text-answers-container"></div>
        <button type="button" class="add-text-answer-btn secondary-btn">${icon('plus')} Atsakymas</button>
        <label class="ordered-answers-toggle">
          <input type="checkbox" class="ordered-answers-input">
          Atsakymų tvarka turi sutapti
        </label>
        <label class="point-each-toggle">
          <input type="checkbox" class="point-each-input">
          Po 1 tašką už kiekvieną teisingą atsakymą
        </label>
      </div>
      <div class="yesno-section">
        <button type="button" class="yesno-btn" data-answer="yes">Taip</button>
        <button type="button" class="yesno-btn" data-answer="no">Ne</button>
      </div>
      <div class="chain-section">
        <div class="chain-links-container"></div>
        <button type="button" class="add-chain-link-btn secondary-btn">${icon('plus')} Užuomina</button>
      </div>
      <div class="hints-section">
        <div class="hints-container"></div>
        <button type="button" class="add-hint-btn secondary-btn">${icon('plus')} Užuomina</button>
        <textarea class="hints-answer-input grow-input" rows="1" placeholder="Teisingas atsakymas"></textarea>
      </div>
      <div class="bonus-section">
        <button type="button" class="add-bonus-btn secondary-btn">${icon('plus')} Papildomas klausimas</button>
        <div class="bonus-fields">
          <div class="bonus-header">
            <span class="bonus-title">Papildomas klausimas: +1 taškas, tik jei pagrindinis teisingas</span>
            <button type="button" class="remove-bonus-btn" title="Pašalinti papildomą atsakymą">${icon('close')}</button>
          </div>
          <textarea class="bonus-question-input grow-input" rows="1" placeholder="Papildomas klausimas, pvz. Atlikėjas (nebūtina)"></textarea>
          <textarea class="bonus-answer-input grow-input" rows="1" placeholder="Teisingas papildomas atsakymas"></textarea>
        </div>
      </div>
    `;
    card.querySelector('.question-text-input').value =
      (question && question.question) || '';
    if (question && question.id) card.dataset.questionId = question.id;
    const imgInput = card.querySelector('.question-img-input');
    imgInput.value = (question && question.img) || '';
    attachFilePicker(imgInput, 'image');

    // A small preview of the question's picture under its field, the same
    // thumbnail a picture option gets (see createOptionRow).
    const imgThumbWrap = card.querySelector('.question-img-thumb-wrap');
    const imgThumb = imgThumbWrap.querySelector('img');
    attachThumbRemove(imgThumb, imgInput);
    watchMediaLoad(imgThumb, imgInput, imgThumbWrap, 'image');
    // With a picture: whether it's kept off the view screen with the
    // question, until the host puts it up full screen (e.g. to show what
    // the answer looks like while going through the answers). A hints
    // question's always is — ticked, with both choices locked, by
    // syncImgHidden, and it stays so on a switch to another type, as it was
    // last seen. Or, instead, shown first on its own before the question
    // (and hidden after) — one or the other, so ticking one unticks the
    // other.
    const [imgFirstToggle, imgHiddenToggle] = card.querySelectorAll('.img-hidden-toggle');
    const imgHiddenInput = card.querySelector('.question-img-hidden-input');
    const imgFirstInput = card.querySelector('.question-img-first-input');
    let imgFirstChoice = !!(question && question.imgFirst);
    let imgHiddenChoice = !!(question && question.imgHidden) && !imgFirstChoice;
    imgHiddenInput.addEventListener('change', () => {
      imgHiddenChoice = imgHiddenInput.checked;
      if (imgHiddenChoice) imgFirstChoice = false;
      syncImgHidden();
    });
    imgFirstInput.addEventListener('change', () => {
      imgFirstChoice = imgFirstInput.checked;
      if (imgFirstChoice) imgHiddenChoice = false;
      syncImgHidden();
    });
    function syncImgHidden() {
      const hints = typeSelect.value === 'hints';
      if (hints) {
        imgHiddenChoice = true;
        imgFirstChoice = false;
      }
      imgHiddenInput.disabled = hints;
      imgFirstInput.disabled = hints;
      imgHiddenInput.checked = imgHiddenChoice;
      imgFirstInput.checked = imgFirstChoice;
      syncImgFirstTimer();
    }
    // A picture shown first can hide itself after a while — its seconds
    // field only with that ticked (and a picture to show).
    const imgFirstTimer = card.querySelector('.img-first-timer');
    card.querySelector('.img-first-timer-input').value =
      (question && question.imgFirstTimer) || '';
    function syncImgFirstTimer() {
      imgFirstTimer.hidden = !(imgFirstInput.checked && imgInput.value.trim());
    }
    function syncQuestionImage() {
      const url = imgInput.value.trim();
      const src = url ? resolveAudioSrc(url) : '';
      imgThumbWrap.hidden = !thumbShown(imgThumb, src);
      imgHiddenToggle.hidden = !url;
      imgFirstToggle.hidden = !url;
      syncImgFirstTimer();
      if (src && imgThumb.getAttribute('src') !== src) imgThumb.src = src;
    }
    syncQuestionImage();
    imgInput.addEventListener('change', syncQuestionImage);
    followTyping(imgInput, syncQuestionImage);
    card
      .querySelector('.remove-question-btn')
      .addEventListener('click', () => card.remove());
    card
      .querySelector('.move-question-up-btn')
      .addEventListener('click', () => moveUp(card));
    card
      .querySelector('.move-question-down-btn')
      .addEventListener('click', () => moveDown(card));

    const audioInput = card.querySelector('.question-audio-input');
    const audioClipControls = card.querySelector('.audio-clip-controls');
    const audioPreview = card.querySelector('.question-audio-preview');
    const audioStartInput = card.querySelector('.audio-start-input');
    const audioEndInput = card.querySelector('.audio-end-input');

    audioInput.value = (question && question.audio) || '';
    attachFilePicker(audioInput, 'audio');
    audioStartInput.value =
      question && question.audioStart != null ? question.audioStart : '';
    audioEndInput.value =
      question && question.audioEnd != null ? question.audioEnd : '';

    function syncAudioPreview() {
      const url = audioInput.value.trim();
      const src = url ? resolveAudioSrc(url) : '';
      audioClipControls.hidden = !thumbShown(audioPreview, src);
      // Only a new link: setting the same one again would stop it playing.
      if (src && audioPreview.getAttribute('src') !== src) audioPreview.src = src;
    }
    watchMediaLoad(audioPreview, audioInput, audioClipControls, 'audio');
    syncAudioPreview();
    audioInput.addEventListener('change', syncAudioPreview);
    followTyping(audioInput, syncAudioPreview);

    // ✕ next to the track: the question has no music any more, and its
    // "nuo / iki" go with it. An uploaded file is deleted once the game is
    // saved without it, as a removed picture's is (see attachThumbRemove).
    card.querySelector('.remove-audio-btn').addEventListener('click', () => {
      audioPreview.pause();
      audioInput.value = '';
      audioStartInput.value = '';
      audioEndInput.value = '';
      [audioStartInput, audioEndInput, audioInput].forEach((input) => {
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
    });

    // The marked part on the preview's bar (audio-player.js reads data-start
    // and data-end, as on the host's room page), kept with the fields.
    function syncClipMarks() {
      audioPreview.dataset.start = audioStartInput.value.trim();
      audioPreview.dataset.end = audioEndInput.value.trim();
    }
    syncClipMarks();
    [audioStartInput, audioEndInput].forEach((input) =>
      input.addEventListener('input', syncClipMarks)
    );

    card.querySelector('.set-audio-start-btn').addEventListener('click', () => {
      audioStartInput.value = Math.floor(audioPreview.currentTime);
      syncClipMarks();
    });
    card.querySelector('.set-audio-end-btn').addEventListener('click', () => {
      audioEndInput.value = Math.floor(audioPreview.currentTime);
      syncClipMarks();
    });

    // Preview the clip exactly as it'll play in-game: jump to "nuo" (empty =
    // 0, the very start) and auto-stop at "iki" (empty = let it run to the
    // recording's natural end). Mirrors host.js's clip-mode logic.
    let clipModeActive = false;
    let clipEndReached = false; // only auto-pause once per pass, so a manual
    // resume via the native controls afterwards isn't immediately re-paused

    audioPreview.addEventListener('timeupdate', () => {
      if (!clipModeActive) return;
      const end = audioEndInput.value.trim()
        ? Number(audioEndInput.value)
        : null;
      if (end == null) return;
      if (audioPreview.currentTime < end) {
        clipEndReached = false;
        return;
      }
      if (clipEndReached) return;
      clipEndReached = true;
      audioPreview.pause();
      audioPreview.currentTime = end;
    });

    card.querySelector('.play-from-start-btn').addEventListener('click', () => {
      clipModeActive = true;
      clipEndReached = false;
      audioPreview.currentTime = audioStartInput.value.trim()
        ? Number(audioStartInput.value)
        : 0;
      audioPreview.play();
    });

    const optionsContainer = card.querySelector('.options-container');
    let rawOptions =
      question && question.options && question.options.length
        ? question.options.slice()
        : [];
    if (question && question.answer) {
      const correctIdx = rawOptions.findIndex((o) => o.id === question.answer);
      if (correctIdx > 0) {
        const [correct] = rawOptions.splice(correctIdx, 1);
        rawOptions.unshift(correct);
      }
    }
    // A typed-answer question's answers (one, or several to list) have
    // their own fields; a choice question's options are option rows.
    const textAnswersContainer = card.querySelector('.text-answers-container');
    const orderedInput = card.querySelector('.ordered-answers-input');
    const isTextQuestion =
      global.QuizGameShared.questionType(question || {}) === 'text';
    rawOptions.forEach((o) => {
      if (isTextQuestion)
        textAnswersContainer.appendChild(createTextAnswerRow(o.text, o.id));
      else
        optionsContainer.appendChild(
          createOptionRow({ id: o.id, text: o.text, img: o.img })
        );
    });
    orderedInput.checked = !!(question && question.ordered);
    // Or a point for each right answer, instead of one for all of them.
    card.querySelector('.point-each-input').checked = !!(
      question && question.pointEach
    );
    card.querySelector('.add-text-answer-btn').addEventListener('click', () => {
      textAnswersContainer.appendChild(createTextAnswerRow(''));
    });

    card.querySelector('.add-option-btn').addEventListener('click', () => {
      optionsContainer.appendChild(createOptionRow({}));
    });

    // Yes/no: the host picks the right one of the two fixed answers.
    const yesNoButtons = card.querySelectorAll('.yesno-btn');
    function setYesNo(answer) {
      if (answer) card.dataset.yesNo = answer;
      else delete card.dataset.yesNo;
      yesNoButtons.forEach((b) =>
        b.classList.toggle('active', b.dataset.answer === answer)
      );
    }
    setYesNo(question && question.type === 'yesno' ? question.answer : '');
    yesNoButtons.forEach((b) =>
      b.addEventListener('click', () => setYesNo(b.dataset.answer))
    );

    // Chain: clues, each with its own answer, kept in the order shown.
    const chainContainer = card.querySelector('.chain-links-container');
    ((question && question.links) || []).forEach((link) =>
      chainContainer.appendChild(createChainLinkRow(link))
    );
    card.querySelector('.add-chain-link-btn').addEventListener('click', () => {
      chainContainer.appendChild(createChainLinkRow({}));
    });

    // Hints: shown one at a time, in the order here, then one answer.
    const hintsContainer = card.querySelector('.hints-container');
    ((question && question.hints) || []).forEach((hint, i) =>
      hintsContainer.appendChild(
        createHintRow(hint, question.hintImgs && question.hintImgs[i])
      )
    );
    card.querySelector('.add-hint-btn').addEventListener('click', () => {
      hintsContainer.appendChild(createHintRow(''));
    });
    card.querySelector('.hints-answer-input').value =
      question && question.type === 'hints' ? question.answer || '' : '';

    // The question's own timer: when it's out, on to the next question (or
    // the stage's answers after the last one) — a hints question's runs for
    // each hint, the next one shown when it's out. Only if the host let it
    // move on by itself, though; otherwise it's just gone.
    const questionTimerLabel = card.querySelector('.question-timer-label');
    card.querySelector('.question-timer-input').value =
      (question && question.timer) || '';

    // Extra answer: hidden behind its "+" button until added.
    const bonusFields = card.querySelector('.bonus-fields');
    const addBonusBtn = card.querySelector('.add-bonus-btn');
    const bonusQuestionInput = card.querySelector('.bonus-question-input');
    const bonusAnswerInput = card.querySelector('.bonus-answer-input');
    function showBonus(show) {
      bonusFields.hidden = !show;
      addBonusBtn.hidden = show;
    }
    if (question && question.bonus) {
      bonusQuestionInput.value = question.bonus.question || '';
      bonusAnswerInput.value = question.bonus.answer || '';
    }
    showBonus(!!(question && question.bonus));
    addBonusBtn.addEventListener('click', () => {
      showBonus(true);
      bonusQuestionInput.focus();
    });
    card.querySelector('.remove-bonus-btn').addEventListener('click', () => {
      bonusQuestionInput.value = '';
      bonusAnswerInput.value = '';
      showBonus(false);
    });

    // The host's own note, under the header: hidden until added with the
    // header's note button, which stays marked while there is one. Grows
    // with its text, like the other text fields (growInputs).
    const noteFields = card.querySelector('.note-fields');
    const noteInput = card.querySelector('.note-input');
    const addNoteBtn = card.querySelector('.add-note-btn');
    function showNote(show) {
      noteFields.hidden = !show;
      addNoteBtn.classList.toggle('is-active', show);
      addNoteBtn.setAttribute('aria-pressed', String(show));
    }
    noteInput.value = (question && question.note) || '';
    showNote(!!noteInput.value);
    addNoteBtn.addEventListener('click', () => {
      showNote(true);
      noteInput.focus();
    });
    card.querySelector('.remove-note-btn').addEventListener('click', () => {
      noteInput.value = '';
      showNote(false);
    });

    // The type picks which answer fields show. Switching never throws
    // anything away — each type keeps its own fields, hidden — so switching
    // back restores them. A typed-answer question switched to for the first
    // time starts from the choice question's correct option.
    const typeSelect = card.querySelector('.question-type-select');
    const questionTextInput = card.querySelector('.question-text-input');
    const hint = card.querySelector('.correct-answer-hint');
    const HINTS = {
      choice: '[check] Pirmas variantas = teisingas atsakymas',
      text: '[edit] Žaidėjai įves atsakymą patys — įrašyk teisingą atsakymą. Jei reikia ką nors išvardinti, pridėk kelis atsakymus — taškas skiriamas, tik jei teisingi visi (arba po tašką už kiekvieną, jei tai pažymėta).',
      yesno: '[check] Pažymėk teisingą atsakymą',
      chain:
        '[edit] Kiekviena užuomina turi savo atsakymą, kuris nuo ankstesnio skiriasi viena raide — žaidėjai juos įrašys eilės tvarka. Taškas skiriamas, tik jei teisingi visi. Vietoj užuominos teksto gali būti nuotrauka.',
      hints:
        '[edit] Užuominos rodomos po vieną. Užrakinus atsakymą po pirmos užuominos gaunama tiek taškų, kiek yra užuominų, po kiekvienos kitos — vienu mažiau; neužrakintas teisingas atsakymas — 1 taškas. Vietoj užuominos teksto gali būti nuotrauka.'
    };
    typeSelect.value = global.QuizGameShared.questionType(question || {});
    function syncQuestionType() {
      const type = typeSelect.value;
      const minRows = type === 'choice' ? 2 : 0;
      while (optionsContainer.querySelectorAll('.option-row').length < minRows)
        optionsContainer.appendChild(createOptionRow({}));
      if (type === 'text' && !textAnswersContainer.children.length) {
        const firstOption = optionsContainer.querySelector('.option-text-input');
        textAnswersContainer.appendChild(
          createTextAnswerRow(firstOption ? firstOption.value.trim() : '')
        );
      }
      while (type === 'chain' && chainContainer.children.length < 2)
        chainContainer.appendChild(createChainLinkRow({}));
      while (type === 'hints' && hintsContainer.children.length < 2)
        hintsContainer.appendChild(createHintRow(''));

      card.querySelector('.options-section').hidden = !minRows;
      card.querySelector('.text-answers-section').hidden = type !== 'text';
      // The order, and a point for each, only matter with more than one
      // answer.
      const oneAnswer = textAnswersContainer.children.length < 2;
      card.querySelector('.ordered-answers-toggle').hidden = oneAnswer;
      card.querySelector('.point-each-toggle').hidden = oneAnswer;
      card.querySelector('.yesno-section').hidden = type !== 'yesno';
      card.querySelector('.chain-section').hidden = type !== 'chain';
      card.querySelector('.hints-section').hidden = type !== 'hints';
      // A hints question has no music, and its picture is always hidden:
      // what's on screen with it are its hints.
      card.querySelector('.question-audio-fields').hidden = type === 'hints';
      syncImgHidden();
      questionTimerLabel.textContent =
        type === 'hints' ? 'Laikmatis kiekvienai užuominai' : 'Laikmatis klausimui';
      questionTimerLabel.parentElement.title =
        type === 'hints'
          ? 'Pasibaigus laikui parodoma kita užuomina, po paskutinės – kitas klausimas arba etapo atsakymai – jei vedėjas įjungė automatinį perėjimą'
          : 'Pasibaigus laikui parodomas kitas klausimas arba, po paskutinio, etapo atsakymai – jei vedėjas įjungė automatinį perėjimą';
      // "[check] text": the icon, then the text.
      const [, hintIcon, hintText] = HINTS[type].match(/^\[([\w-]+)\] (.*)$/);
      hint.innerHTML = `${icon(hintIcon)} `;
      hint.append(hintText);
      questionTextInput.placeholder =
        type === 'chain'
          ? 'Grandinėlės pavadinimas (nebūtina)'
          : type === 'hints'
            ? 'Klausimo tekstas (nebūtina)'
            : 'Klausimo tekstas (nebūtina, jei yra nuotrauka ar garsas)';
      optionsContainer
        .querySelectorAll('.option-row')
        .forEach((row) => row.syncOptionImage());
    }
    syncQuestionType();
    typeSelect.addEventListener('change', syncQuestionType);
    new MutationObserver(syncQuestionType).observe(optionsContainer, {
      childList: true
    });
    new MutationObserver(syncQuestionType).observe(textAnswersContainer, {
      childList: true
    });

    growInputs(card);
    return card;
  }

  function createChainLinkRow(link) {
    const row = document.createElement('div');
    row.className = 'chain-link-row';
    row.innerHTML = `
      <span class="chain-link-number"></span>
      <div class="chain-link-fields">
        <div class="chain-link-main">
          <textarea class="chain-clue-input grow-input" rows="1" placeholder="Užuomina"></textarea>
          <span class="chain-clue-thumb-wrap" hidden><img class="option-img-thumb" alt="Nuotrauka"></span>
          <button type="button" class="remove-chain-link-btn" title="Pašalinti užuominą">${icon('close')}</button>
        </div>
        <input type="text" class="chain-clue-img-input" placeholder="Užuominos nuotraukos URL (nebūtina)">
        <textarea class="chain-answer-input grow-input" rows="1" placeholder="Atsakymas"></textarea>
      </div>
    `;
    const clueInput = row.querySelector('.chain-clue-input');
    const imgInput = row.querySelector('.chain-clue-img-input');
    clueInput.value = (link && link.clue) || '';
    imgInput.value = (link && link.img) || '';
    row.querySelector('.chain-answer-input').value =
      (link && link.answer) || '';
    attachFilePicker(imgInput, 'image');
    row
      .querySelector('.remove-chain-link-btn')
      .addEventListener('click', () => row.remove());

    // A picture clue is shown by its number (1, 2, 3…) on the view screen,
    // so it needs no text: once it has a picture, the clue field gives way to
    // a thumbnail of it, as a picture option's does (see createOptionRow).
    const thumbWrap = row.querySelector('.chain-clue-thumb-wrap');
    const thumb = thumbWrap.querySelector('img');
    attachThumbRemove(thumb, imgInput);
    watchMediaLoad(thumb, imgInput, thumbWrap, 'image');
    function syncClueImage() {
      const url = imgInput.value.trim();
      const src = url ? global.QuizGameEditorCore.resolveAudioSrc(url) : '';
      clueInput.hidden = !!src;
      thumbWrap.hidden = !thumbShown(thumb, src);
      if (src && thumb.getAttribute('src') !== src) thumb.src = src;
    }
    syncClueImage();
    imgInput.addEventListener('change', syncClueImage);
    followTyping(imgInput, syncClueImage);
    growInputs(row);
    return row;
  }

  // One answer of a typed-answer question. The first can't be removed — a
  // question needs at least one.
  function createTextAnswerRow(text, id) {
    const row = document.createElement('div');
    row.className = 'text-answer-row';
    row.innerHTML = `
      <textarea class="answer-text-input grow-input" rows="1" placeholder="Teisingas atsakymas"></textarea>
      <button type="button" class="remove-text-answer-btn" title="Pašalinti atsakymą">${icon('close')}</button>
    `;
    row.querySelector('.answer-text-input').value = text || '';
    if (id) row.dataset.optionId = id;
    row
      .querySelector('.remove-text-answer-btn')
      .addEventListener('click', () => row.remove());
    growInputs(row);
    return row;
  }

  // One hint of a hints question, numbered in the order it's shown: its
  // text, or a picture instead.
  function createHintRow(hint, img) {
    const row = document.createElement('div');
    row.className = 'hint-row';
    row.innerHTML = `
      <span class="hint-number"></span>
      <div class="hint-fields">
        <div class="hint-main">
          <textarea class="hint-input grow-input" rows="1" placeholder="Užuomina"></textarea>
          <span class="hint-thumb-wrap" hidden><img class="option-img-thumb" alt="Nuotrauka"></span>
          <button type="button" class="remove-hint-btn" title="Pašalinti užuominą">${icon('close')}</button>
        </div>
        <input type="text" class="hint-img-input" placeholder="Užuominos nuotraukos URL (nebūtina)">
      </div>
    `;
    const hintInput = row.querySelector('.hint-input');
    const imgInput = row.querySelector('.hint-img-input');
    hintInput.value = hint || '';
    imgInput.value = img || '';
    attachFilePicker(imgInput, 'image');
    row
      .querySelector('.remove-hint-btn')
      .addEventListener('click', () => row.remove());

    // A picture hint is shown by its number on the view screen, so it needs
    // no text: once it has a picture, the hint field gives way to a
    // thumbnail of it, as a picture clue's does (see createChainLinkRow).
    const thumbWrap = row.querySelector('.hint-thumb-wrap');
    const thumb = thumbWrap.querySelector('img');
    attachThumbRemove(thumb, imgInput);
    watchMediaLoad(thumb, imgInput, thumbWrap, 'image');
    function syncHintImage() {
      const url = imgInput.value.trim();
      const src = url ? global.QuizGameEditorCore.resolveAudioSrc(url) : '';
      hintInput.hidden = !!src;
      thumbWrap.hidden = !thumbShown(thumb, src);
      if (src && thumb.getAttribute('src') !== src) thumb.src = src;
    }
    syncHintImage();
    imgInput.addEventListener('change', syncHintImage);
    followTyping(imgInput, syncHintImage);
    growInputs(row);
    return row;
  }

  // A card's collapse chevron (.toggle-stage-btn): slides its body
  // (.stage-body) shut and open again. Used by the stages and the rules.
  // onOpen runs after the chevron opens it. Returns { set(collapsed,
  // animate) } for shutting it from elsewhere — at once with animate false.
  function attachCollapse(toggleBtn, body, startCollapsed, onOpen) {
    let collapsed = startCollapsed;
    toggleBtn.classList.toggle('collapsed', collapsed);
    if (collapsed) body.style.maxHeight = '0px';

    function set(value, animate = true) {
      if (value === collapsed) return;
      collapsed = value;
      toggleBtn.classList.toggle('collapsed', collapsed);

      if (!animate) {
        body.style.transition = 'none';
        body.style.maxHeight = collapsed ? '0px' : 'none';
        void body.offsetHeight; // apply it before the transition is back
        body.style.transition = '';
      } else if (collapsed) {
        body.style.maxHeight = body.scrollHeight + 'px';
        requestAnimationFrame(() => {
          body.style.maxHeight = '0px';
        });
      } else {
        body.style.maxHeight = body.scrollHeight + 'px';
        body.addEventListener('transitionend', function onDone(e) {
          if (e.propertyName !== 'max-height') return;
          body.removeEventListener('transitionend', onDone);
          if (!collapsed) body.style.maxHeight = 'none'; // let it grow freely again
        });
      }
    }

    toggleBtn.addEventListener('click', () => {
      set(!collapsed);
      if (!collapsed && onOpen) onOpen();
    });
    return { set };
  }

  // One stage open at a time, and the opened one brought into view — in
  // two steps, so each is smooth: first it opens while the page scrolls up
  // to it (the rest still as they were, so it isn't chasing a moving
  // target); then the others slide shut while the page keeps scrolling
  // with them, holding it where it is on screen (the stages above it
  // shrinking would carry it up).
  function collapseOtherStages(card) {
    const container = card.parentElement;
    if (!container) return;
    const others = Array.from(container.children).filter((other) => other !== card && other.collapse);
    scrollAlong(card, () => {
      others.forEach((other) => other.collapse.set(true));
      glide(card, null, 350);
    });
  }

  // Up to the top (its scroll-margin), over the 0.3s a card takes to open.
  function scrollAlong(el, done) {
    glide(el, parseFloat(getComputedStyle(el).scrollMarginTop) || 0, 300, done);
  }

  // Scrolls the page, frame by frame, so el's top on screen moves from
  // where it is to `to` (null: stays put) over `duration` ms — whatever
  // grows or shrinks around it meanwhile. done, if any, once it's there.
  function glide(el, to, duration, done) {
    const from = el.getBoundingClientRect().top;
    const target = to == null ? from : to;
    const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
    const start = performance.now();
    const step = () => {
      const t = Math.min(1, (performance.now() - start) / duration);
      const wanted = from + (target - from) * ease(t);
      const drift = el.getBoundingClientRect().top - wanted;
      if (drift) window.scrollBy({ top: drift, behavior: 'instant' });
      if (t < 1) requestAnimationFrame(step);
      else if (done) done();
    };
    requestAnimationFrame(step);
  }

  // A stage's card, open — or shut with startCollapsed (a loaded game's
  // stages after the first). Opening it shuts the other stages.
  function createStageCard(stage, startCollapsed = false) {
    const card = document.createElement('div');
    card.className = 'stage-card';
    card.innerHTML = `
      <div class="stage-header">
        <button type="button" class="toggle-stage-btn" title="Suskleisti/išskleisti etapą"><span class="chevron-icon"></span></button>
        <textarea class="stage-name-input grow-input" rows="1" placeholder="Etapo pavadinimas"></textarea>
        <button type="button" class="preview-stage-btn move-btn" title="Peržiūrėti etapą">${icon('play')}</button>
        <button type="button" class="move-stage-up-btn move-btn" title="Kelti aukštyn"><span class="chevron-icon chevron-icon--up"></span></button>
        <button type="button" class="move-stage-down-btn move-btn" title="Kelti žemyn"><span class="chevron-icon"></span></button>
        <button type="button" class="remove-stage-btn" title="Pašalinti etapą">${icon('close')}</button>
      </div>
      <div class="stage-body">
        <div class="stage-extra-fields">
          <textarea class="stage-topic-input grow-input" rows="1" placeholder="Tema (nebūtina)"></textarea>
          <textarea class="stage-description-input" rows="2" placeholder="Aprašymas (nebūtina)"></textarea>
        </div>
        <div class="questions-container"></div>
        <button type="button" class="add-question-btn secondary-btn">${icon('plus')} Klausimas</button>
      </div>
    `;
    card.querySelector('.stage-name-input').value = (stage && stage.name) || '';
    // Optional; shown under the stage's name on its intro slide.
    card.querySelector('.stage-topic-input').value = (stage && stage.topic) || '';
    const descriptionInput = card.querySelector('.stage-description-input');
    descriptionInput.value = (stage && stage.description) || '';
    // Grows with its text instead of scrolling (2 lines at least, from
    // rows="2"); measured again once the card is on the page.
    const fitDescription = () => {
      descriptionInput.style.height = 'auto';
      const border = descriptionInput.offsetHeight - descriptionInput.clientHeight;
      descriptionInput.style.height = descriptionInput.scrollHeight + border + 'px';
    };
    descriptionInput.addEventListener('input', fitDescription);
    requestAnimationFrame(fitDescription);
    // Kept so the stage keeps its id (and its teams' history) across edits;
    // the GitHub Pages editor strips ids before storing or exporting.
    if (stage && stage.id) card.dataset.stageId = stage.id;
    card
      .querySelector('.remove-stage-btn')
      .addEventListener('click', () => card.remove());
    card
      .querySelector('.move-stage-up-btn')
      .addEventListener('click', () => moveUp(card));
    card
      .querySelector('.move-stage-down-btn')
      .addEventListener('click', () => moveDown(card));

    card.collapse = attachCollapse(
      card.querySelector('.toggle-stage-btn'),
      card.querySelector('.stage-body'),
      startCollapsed,
      () => collapseOtherStages(card)
    );

    const questionsContainer = card.querySelector('.questions-container');
    const questions =
      stage && stage.questions && stage.questions.length
        ? stage.questions
        : [{}];
    questions.forEach((q) =>
      questionsContainer.appendChild(createQuestionCard(q))
    );

    card.querySelector('.add-question-btn').addEventListener('click', () => {
      questionsContainer.appendChild(createQuestionCard({}));
    });

    growInputs(card);
    return card;
  }

  function createRuleRow(rule) {
    const row = document.createElement('div');
    row.className = 'rule-row';
    row.innerHTML = `
      <textarea class="rule-input grow-input" rows="1" placeholder="Taisyklė"></textarea>
      <button type="button" class="remove-rule-btn" title="Pašalinti taisyklę">${icon('close')}</button>
    `;
    row.querySelector('.rule-input').value = rule || '';
    row
      .querySelector('.remove-rule-btn')
      .addEventListener('click', () => row.remove());
    growInputs(row);
    return row;
  }

  // The game's rules, above its first stage: a list, one rule per field
  // (shown on their own slide after the game's name), in a card that
  // collapses just like a stage's — and starts collapsed. Created here,
  // right before the stages, so both editors get it without markup of
  // their own.
  // The collapsible rules card itself, filled with `rules`; card.setRules()
  // refills it. Also used on its own by the games list, for the rules every
  // new game starts with (title: "Bendros taisyklės").
  function createRulesCard(rules, title = 'Taisyklės') {
    const card = document.createElement('div');
    card.className = 'stage-card rules-card';
    card.innerHTML = `
      <div class="stage-header rules-header">
        <button type="button" class="toggle-stage-btn" title="Suskleisti/išskleisti taisykles"><span class="chevron-icon"></span></button>
        <span class="rules-title"><span class="rules-title-text"></span> <span class="rules-count"></span></span>
      </div>
      <div class="stage-body">
        <div class="rules-body">
          <div class="rules-container"></div>
          <button type="button" class="add-rule-btn secondary-btn">${icon('plus')} Taisyklė</button>
        </div>
      </div>
    `;
    card.querySelector('.rules-title-text').textContent = title;
    attachCollapse(
      card.querySelector('.toggle-stage-btn'),
      card.querySelector('.stage-body'),
      true
    );
    const container = card.querySelector('.rules-container');
    card.querySelector('.add-rule-btn').addEventListener('click', () => {
      const row = createRuleRow('');
      container.appendChild(row);
      row.querySelector('.rule-input').focus();
    });
    // How many rules there are, so it shows even while collapsed.
    const count = card.querySelector('.rules-count');
    card.syncCount = () => {
      const n = collectRules(card).length;
      count.textContent = n ? `(${n})` : '';
    };
    card.addEventListener('input', card.syncCount);
    new MutationObserver(card.syncCount).observe(container, {
      childList: true
    });
    card.setRules = (list) => {
      container.innerHTML = '';
      (list && list.length ? list : ['']).forEach((rule) =>
        container.appendChild(createRuleRow(rule))
      );
      card.syncCount();
    };
    card.setRules(rules);
    return card;
  }

  // "Bendros taisyklės" on the games list: a rules card put first in `el`,
  // saved as it's edited — save(rules) is the page's own (the server, or
  // this browser's storage) and may return a promise; statusEl says how
  // it went.
  function mountDefaultRules(el, rules, save, statusEl) {
    const card = createRulesCard(rules, 'Bendros taisyklės');
    el.insertBefore(card, el.firstChild);
    let last = JSON.stringify(collectRules(card));
    let timer = null;
    async function flush() {
      clearTimeout(timer);
      timer = null;
      const list = collectRules(card);
      const json = JSON.stringify(list);
      if (json === last) return;
      last = json;
      try {
        await save(list);
        if (statusEl) statusEl.textContent = 'Taisyklės išsaugotos';
      } catch (err) {
        last = null; // try again on the next change
        if (statusEl)
          statusEl.textContent =
            (err && err.message) || 'Nepavyko išsaugoti taisyklių';
      }
    }
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(flush, 600);
    };
    card.addEventListener('input', schedule);
    new MutationObserver(schedule).observe(
      card.querySelector('.rules-container'),
      {
        childList: true
      }
    );
    // Leaving before the delay's up still saves what was typed last.
    global.addEventListener('pagehide', () => {
      if (timer) flush();
    });
    return card;
  }

  // A saved game or a draft being edited doesn't get the shared rules on
  // its own (only a brand-new game does) — this button, next to
  // "+ Taisyklė", puts them in instead of the game's current ones.
  function addDefaultRulesButton(stagesContainer, defaultRules) {
    if (!defaultRules || !defaultRules.length) return;
    const card = stagesContainer.parentNode.querySelector('.rules-card');
    if (!card || card.querySelector('.use-default-rules-btn')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'use-default-rules-btn secondary-btn';
    btn.textContent = 'Naudoti bendras taisykles';
    btn.addEventListener('click', () => {
      const current = collectRules(card);
      if (JSON.stringify(current) === JSON.stringify(defaultRules)) return;
      if (
        current.length &&
        !confirm('Pakeisti šio žaidimo taisykles bendrosiomis?')
      )
        return;
      card.setRules(defaultRules);
    });
    card.querySelector('.add-rule-btn').after(btn);
  }

  function renderRules(stagesContainer, rules) {
    const card = stagesContainer.parentNode.querySelector('.rules-card');
    if (card) card.setRules(rules);
    else
      stagesContainer.parentNode.insertBefore(
        createRulesCard(rules),
        stagesContainer
      );
  }

  function collectRules(card) {
    return Array.from(card.querySelectorAll('.rule-input'))
      .map((input) => input.value.trim())
      .filter(Boolean);
  }

  // The game's background picture: one for the whole game, behind every
  // screen on the big screen (view.js). Its field sits right under the
  // game's name, created here so both editors get it without markup of
  // their own.
  function renderBackground(nameInput, value) {
    let field = nameInput.parentNode.querySelector('.game-background-field');
    if (!field) {
      field = document.createElement('div');
      field.className = 'game-background-field';
      field.innerHTML = `
        <input type="text" class="game-background-input" placeholder="Fono nuotraukos URL visam žaidimui (nebūtina)">
        <div class="question-img-thumb-wrap" hidden><img class="option-img-thumb" alt="Fono nuotrauka"></div>
      `;
      nameInput.after(field);
      const input = field.querySelector('.game-background-input');
      attachFilePicker(input, 'image');
      const thumbWrap = field.querySelector('.question-img-thumb-wrap');
      const thumb = thumbWrap.querySelector('img');
      attachThumbRemove(thumb, input);
      watchMediaLoad(thumb, input, thumbWrap, 'image');
      field.syncThumb = () => {
        const url = input.value.trim();
        const src = url ? global.QuizGameEditorCore.resolveAudioSrc(url) : '';
        thumbWrap.hidden = !thumbShown(thumb, src);
        if (src && thumb.getAttribute('src') !== src) thumb.src = src;
      };
      input.addEventListener('change', field.syncThumb);
      followTyping(input, field.syncThumb);
    }
    field.querySelector('.game-background-input').value = value || '';
    field.syncThumb();
  }

  function renderGame(stagesContainer, nameInput, game) {
    nameInput.value = (game && game.name) || '';
    // A name filled in again (an imported game) is fitted again: its
    // width hasn't changed.
    growInputs(nameInput.parentNode);
    fitGrowInput(nameInput);
    renderBackground(nameInput, game && game.background);
    renderRules(stagesContainer, game && game.rules);
    stagesContainer.innerHTML = '';
    const stages =
      game && game.stages && game.stages.length ? game.stages : [{}];
    stages.forEach((s, i) => stagesContainer.appendChild(createStageCard(s, i > 0)));
  }

  // A new, empty stage at the end (the "+ Etapas" button), open with the
  // others shut.
  function addStage(stagesContainer) {
    const card = createStageCard({});
    stagesContainer.appendChild(card);
    collapseOtherStages(card);
    return card;
  }

  function collectPayload(stagesContainer, nameInput) {
    const rulesCard = stagesContainer.parentNode.querySelector('.rules-card');
    const rules = rulesCard ? collectRules(rulesCard) : [];
    const stages = Array.from(
      stagesContainer.querySelectorAll('.stage-card')
    ).map((stageEl) => {
      const questions = Array.from(
        stageEl.querySelectorAll('.question-card')
      ).map((qEl) => {
        const type = qEl.querySelector('.question-type-select').value;
        const out = {
          id: qEl.dataset.questionId || undefined,
          type,
          question: qEl.querySelector('.question-text-input').value.trim(),
          img: qEl.querySelector('.question-img-input').value.trim(),
          imgHidden: qEl.querySelector('.question-img-hidden-input').checked,
          imgFirst: qEl.querySelector('.question-img-first-input').checked,
          imgFirstTimer: qEl.querySelector('.img-first-timer-input').value.trim(),
          timer: qEl.querySelector('.question-timer-input').value.trim(),
          audio: qEl.querySelector('.question-audio-input').value.trim(),
          audioStart: qEl.querySelector('.audio-start-input').value.trim(),
          audioEnd: qEl.querySelector('.audio-end-input').value.trim()
        };
        if (type === 'choice') {
          // First option row is always the correct answer (see
          // createOptionRow).
          out.options = Array.from(qEl.querySelectorAll('.option-row')).map(
            (oEl) => ({
              id: oEl.dataset.optionId || undefined,
              text: oEl.querySelector('.option-text-input').value.trim(),
              img: oEl.querySelector('.option-img-input').value.trim()
            })
          );
        } else if (type === 'text') {
          // Every answer to type, in order.
          out.options = Array.from(qEl.querySelectorAll('.text-answer-row')).map(
            (row) => ({
              id: row.dataset.optionId || undefined,
              text: row.querySelector('.answer-text-input').value.trim()
            })
          );
          out.ordered = qEl.querySelector('.ordered-answers-input').checked;
          out.pointEach = qEl.querySelector('.point-each-input').checked;
        } else if (type === 'yesno') {
          out.answer = qEl.dataset.yesNo || '';
        } else if (type === 'hints') {
          const hintRows = Array.from(qEl.querySelectorAll('.hint-row'));
          out.hints = hintRows.map((row) => row.querySelector('.hint-input').value.trim());
          out.hintImgs = hintRows.map((row) => row.querySelector('.hint-img-input').value.trim());
          out.answer = qEl.querySelector('.hints-answer-input').value.trim();
        } else {
          out.links = Array.from(qEl.querySelectorAll('.chain-link-row')).map(
            (row) => ({
              clue: row.querySelector('.chain-clue-input').value.trim(),
              img: row.querySelector('.chain-clue-img-input').value.trim(),
              answer: row.querySelector('.chain-answer-input').value.trim()
            })
          );
        }
        if (!qEl.querySelector('.bonus-fields').hidden) {
          out.bonus = {
            question: qEl.querySelector('.bonus-question-input').value.trim(),
            answer: qEl.querySelector('.bonus-answer-input').value.trim()
          };
        }
        if (!qEl.querySelector('.note-fields').hidden) {
          out.note = qEl.querySelector('.note-input').value.trim();
        }
        return out;
      });
      return {
        id: stageEl.dataset.stageId || undefined,
        name: stageEl.querySelector('.stage-name-input').value.trim(),
        topic: stageEl.querySelector('.stage-topic-input').value.trim(),
        description: stageEl
          .querySelector('.stage-description-input')
          .value.trim(),
        questions
      };
    });

    const backgroundInput = nameInput.parentNode.querySelector(
      '.game-background-input'
    );
    const background = backgroundInput ? backgroundInput.value.trim() : '';
    return { name: nameInput.value.trim(), background, rules, stages };
  }

  // An imported file with several games in it (e.g. an "Eksportuoti visus"
  // file): lists them under the editor's buttons, same rows as the games
  // list, and resolves with the one picked — or null on "Atšaukti". A row
  // only selects; nothing is imported until "Patvirtinti", so a mis-tap
  // can't replace the form with the wrong game.
  function chooseImportGame(games, afterEl) {
    const old = document.querySelector('.import-choice');
    if (old) old.cancel();

    return new Promise((resolve) => {
      const box = document.createElement('div');
      box.className = 'import-choice';

      const label = document.createElement('p');
      label.className = 'section-label';
      label.textContent = `Faile rasti ${games.length} žaidimai – pasirink, kurį importuoti:`;
      box.appendChild(label);

      function finish(game) {
        box.remove();
        resolve(game);
      }
      box.cancel = () => finish(null);

      let selected = null;
      const confirmBtn = document.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = 'import-choice-confirm';
      confirmBtn.textContent = 'Patvirtinti';
      confirmBtn.disabled = true;
      confirmBtn.addEventListener('click', () => {
        if (selected) finish(selected);
      });

      games.forEach((game) => {
        const stages = game.stages || [];
        const questionCount = stages.reduce(
          (n, s) => n + ((s && s.questions) || []).length,
          0
        );
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'option';
        btn.textContent = `${game.name || 'Be pavadinimo'} (${stages.length} etapai, ${questionCount} klausimai)`;
        btn.addEventListener('click', () => {
          box
            .querySelectorAll('.option.selected')
            .forEach((b) => b.classList.remove('selected'));
          btn.classList.add('selected');
          selected = game;
          confirmBtn.disabled = false;
        });
        box.appendChild(btn);
      });

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'secondary-btn';
      cancelBtn.textContent = 'Atšaukti';
      cancelBtn.addEventListener('click', () => finish(null));

      const actions = document.createElement('div');
      actions.className = 'import-choice-actions';
      actions.append(cancelBtn, confirmBtn);
      box.appendChild(actions);

      afterEl.after(box);
      box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  }

  // After a save (or export) that failed its checks: the checks stop at the
  // first problem, so each stage is checked again on its own, and every one
  // with a problem is marked (.has-error, the problem in data-error) — the
  // side panel shows those in red. From then on the marks follow each edit,
  // so a fixed stage clears.
  function markStageErrors(stagesContainer, nameInput) {
    const check = () => {
      const { stages } = collectPayload(stagesContainer, nameInput);
      stagesContainer.querySelectorAll('.stage-card').forEach((card, i) => {
        const { error } = global.QuizGameShared.normalizeGamePayload({
          name: '-',
          stages: [stages[i]]
        });
        card.classList.toggle('has-error', !!error);
        if (error) card.dataset.error = error;
        else delete card.dataset.error;
      });
      stagesContainer.dispatchEvent(new Event('stage-errors'));
    };
    check();
    addErrorJump(stagesContainer, nameInput);
    if (stagesContainer.dataset.errorsFollowed) return;
    stagesContainer.dataset.errorsFollowed = 'true';
    ['input', 'change', 'click'].forEach((type) =>
      // After the click's own handler (Taip/Ne, a removed option…) has run.
      stagesContainer.addEventListener(type, () => setTimeout(check))
    );
    new MutationObserver(() => setTimeout(check)).observe(stagesContainer, {
      childList: true
    });
  }

  // Where the checks' first problem is — the one the error message names,
  // as they stop there: the game's name, a stage's name, the question
  // that fails on its own, or else the stage (one with no questions). Null
  // when the checks pass (e.g. a problem only the server finds).
  function findFirstError(stagesContainer, nameInput) {
    const { normalizeGamePayload } = global.QuizGameShared;
    const payload = collectPayload(stagesContainer, nameInput);
    if (!normalizeGamePayload(payload).error) return null;
    if (!payload.name) return nameInput;
    const cards = Array.from(stagesContainer.querySelectorAll('.stage-card'));
    if (!cards.length) return document.getElementById('add-stage-btn');
    for (let i = 0; i < cards.length; i++) {
      const stage = payload.stages[i];
      if (!normalizeGamePayload({ name: '-', stages: [stage] }).error) continue;
      if (!stage.name) return cards[i].querySelector('.stage-name-input');
      const questionCards = cards[i].querySelectorAll('.question-card');
      for (let j = 0; j < stage.questions.length; j++) {
        const alone = { name: '-', stages: [{ name: '-', questions: [stage.questions[j]] }] };
        if (normalizeGamePayload(alone).error) return errorField(questionCards[j], stage.questions[j]);
      }
      return cards[i];
    }
    return null;
  }

  // Within a question that fails its checks, the field the first problem
  // is in — in the order normalizeGamePayload (game-shared.js) checks them:
  // an empty field, or the "+" button when there are too few of something.
  // The card itself if it's none of those.
  function errorField(card, q) {
    const $ = (selector) => card.querySelector(selector);
    const firstEmpty = (rows, field, isEmpty) => {
      const row = Array.from(card.querySelectorAll(rows)).find(isEmpty);
      return row && row.querySelector(field);
    };
    const hasMedia = !!(q.img || q.audio);
    if (!q.question && q.type !== 'chain' && q.type !== 'hints' && !hasMedia)
      return $('.question-text-input');
    let field = null;
    if (q.type === 'choice') {
      field =
        q.options.length < 2
          ? $('.add-option-btn')
          : firstEmpty('.option-row', '.option-text-input', (row) =>
              !row.querySelector('.option-text-input').value.trim() &&
              !row.querySelector('.option-img-input').value.trim());
    } else if (q.type === 'text') {
      field =
        firstEmpty('.text-answer-row', '.answer-text-input', (row) =>
          !row.querySelector('.answer-text-input').value.trim()) ||
        (q.options.length < 1 ? $('.add-text-answer-btn') : null);
    } else if (q.type === 'yesno') {
      if (q.answer !== 'yes' && q.answer !== 'no') field = $('.yesno-section');
    } else if (q.type === 'hints') {
      field =
        q.hints.length < 2
          ? $('.add-hint-btn')
          : firstEmpty('.hint-row', '.hint-input', (row) =>
              !row.querySelector('.hint-input').value.trim() &&
              !row.querySelector('.hint-img-input').value.trim()) ||
            (!q.answer ? $('.hints-answer-input') : null);
    } else if (q.type === 'chain') {
      if (q.links.length < 2) field = $('.add-chain-link-btn');
      else {
        const row = Array.from(card.querySelectorAll('.chain-link-row')).find(
          (r) =>
            (!r.querySelector('.chain-clue-input').value.trim() &&
              !r.querySelector('.chain-clue-img-input').value.trim()) ||
            !r.querySelector('.chain-answer-input').value.trim()
        );
        if (row)
          field =
            !row.querySelector('.chain-clue-input').value.trim() &&
            !row.querySelector('.chain-clue-img-input').value.trim()
              ? row.querySelector('.chain-clue-input')
              : row.querySelector('.chain-answer-input');
      }
    }
    if (field) return field;
    // (A hints question's music field is hidden, and its music dropped.)
    if (q.type !== 'hints' && q.audio && Number(q.audioEnd) > 0 && Number(q.audioEnd) <= (Number(q.audioStart) || 0))
      return $('.audio-end-input');
    if (q.bonus && q.bonus.question && !q.bonus.answer) return $('.bonus-answer-input');
    return card;
  }

  // "Rodyti" after the error message under the editor: opens the stage the
  // problem is in, if it's shut, scrolls to the problem and marks it in red
  // (a field also gets the cursor) — until it's dealt with: typed in, or,
  // for a button or Taip/Ne, clicked. Looked up again on each click, so it
  // goes to whatever is first by then; once there's nothing left, it goes.
  let markedError = null;
  function unmarkError() {
    if (!markedError) return;
    markedError.el.classList.remove('is-error-target');
    markedError.el.removeEventListener('input', unmarkError);
    markedError.el.removeEventListener('click', markedError.onClick);
    markedError = null;
  }
  function markError(el) {
    unmarkError();
    el.classList.add('is-error-target');
    const isField = el.matches('input, textarea, select');
    // A field clears once typed in; clicking into it doesn't count.
    const onClick = isField ? () => {} : () => setTimeout(unmarkError);
    el.addEventListener('input', unmarkError);
    el.addEventListener('click', onClick);
    markedError = { el, onClick };
    if (isField) el.focus({ preventScroll: true });
  }

  function addErrorJump(stagesContainer, nameInput) {
    const errorEl = document.getElementById('editor-error');
    if (!errorEl || !errorEl.textContent.trim()) return;
    if (!findFirstError(stagesContainer, nameInput)) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'error-jump-btn';
    btn.textContent = 'Rodyti';
    btn.addEventListener('click', () => {
      const target = findFirstError(stagesContainer, nameInput);
      if (!target) {
        btn.remove();
        return;
      }
      jumpToError(target);
    });
    errorEl.append(' ', btn);
  }

  function jumpToError(target) {
    const stageCard = target.closest('.stage-card');
    if (stageCard && stageCard !== target && stageCard.collapse) stageCard.collapse.set(false);
    // A third of the way down the screen, so what's around it shows too.
    glide(target, window.innerHeight / 3, 300, () => markError(target));
  }

  // The ▶ of a question, a stage (in their headers) and of the whole game
  // (#preview-game-btn) opens the game preview (preview.js, at previewUrl
  // with ?editor) in a tab of its own — the same one every time, so another
  // ▶ just changes what it shows — with what the form holds, unsaved
  // changes and all, checked as a save would (a problem is shown instead:
  // the field it's in, as "Rodyti" does). Handed over by postMessage: the
  // preview asks for it once loaded. While it's open, every edit is sent
  // again and it stays where it was (see show in preview.js) — until the
  // card it shows is removed, or an edit breaks the checks (the last good
  // one stays up meanwhile).
  const PREVIEW_WINDOW = 'quiz-editor-preview';
  const PREVIEW_MESSAGE = 'quiz-editor-preview';

  function mountPreview(stagesContainer, nameInput, previewUrl) {
    const { normalizeGamePayload } = global.QuizGameShared;
    const editorEl = document.getElementById('game-editor');
    const errorEl = document.getElementById('editor-error');
    const pageUrl = new URL(previewUrl, location.href).href;
    let previewWin = null;
    // What's previewed: a stage's or a question's card, or null for the game.
    let target = null;
    let lastSent = null;

    // { game, scope } for the preview, or { error, field } where the checks fail.
    function build() {
      const payload = collectPayload(stagesContainer, nameInput);
      const stageCards = Array.from(stagesContainer.querySelectorAll('.stage-card'));
      if (!target) {
        const { game, error } = normalizeGamePayload(payload);
        return error
          ? { error, field: findFirstError(stagesContainer, nameInput) }
          : { game, scope: { kind: 'game' } };
      }
      const stageCard = target.closest('.stage-card');
      const s = stageCards.indexOf(stageCard);
      const stage = payload.stages[s];
      // Only what's shown has to pass — not the game's name (nor the
      // stage's, for a question), nor the other stages and questions.
      const base = { name: payload.name || 'Be pavadinimo', background: payload.background };
      const scope = { stageNumber: s + 1, stageCount: stageCards.length };
      const questionCards = Array.from(stageCard.querySelectorAll('.question-card'));
      if (target === stageCard) {
        const { game, error } = normalizeGamePayload({ ...base, stages: [stage] });
        if (!error) return { game, scope: { ...scope, kind: 'stage' } };
        if (!stage.name) return { error, field: stageCard.querySelector('.stage-name-input') };
        const j = stage.questions.findIndex(
          (q) => normalizeGamePayload({ ...base, stages: [{ name: '-', questions: [q] }] }).error
        );
        return { error, field: j >= 0 ? errorField(questionCards[j], stage.questions[j]) : stageCard };
      }
      const j = questionCards.indexOf(target);
      const q = stage.questions[j];
      const { game, error } = normalizeGamePayload({
        ...base,
        stages: [{ ...stage, name: stage.name || '-', questions: [q] }]
      });
      if (error) return { error, field: errorField(target, q) };
      game.stages[0].name = stage.name;
      return { game, scope: { ...scope, kind: 'question', questionNumber: j + 1 } };
    }

    function send(built, keepPlace) {
      lastSent = JSON.stringify({ game: built.game, scope: built.scope });
      previewWin.postMessage({ type: PREVIEW_MESSAGE, game: built.game, scope: built.scope, keepPlace }, location.origin);
    }

    function open(card) {
      errorEl.textContent = '';
      target = card;
      const built = build();
      if (built.error) {
        errorEl.textContent = built.error;
        // The whole game's: its stages marked too, as a save's are.
        if (!card) markStageErrors(stagesContainer, nameInput);
        if (built.field) jumpToError(built.field);
        return;
      }
      // Its tab if it's open already (by name), else a new blank one.
      previewWin = window.open('', PREVIEW_WINDOW);
      if (!previewWin) {
        errorEl.textContent = 'Naršyklė neleido atidaryti peržiūros';
        return;
      }
      let loaded = false;
      try {
        loaded = previewWin.location.href === pageUrl;
      } catch (e) {}
      // Already the preview: it gets the new one now. Otherwise it's loaded,
      // and asks for it once ready.
      if (loaded) send(built, false);
      else previewWin.location.href = pageUrl;
      previewWin.focus();
    }

    window.addEventListener('message', (e) => {
      if (e.origin !== location.origin || !e.data || e.data.type !== 'quiz-editor-preview-ready') return;
      previewWin = e.source;
      const built = build();
      if (!built.error) send(built, false);
      else if (lastSent) previewWin.postMessage({ type: PREVIEW_MESSAGE, ...JSON.parse(lastSent), keepPlace: false }, location.origin);
    });

    let updateTimer = null;
    function update() {
      clearTimeout(updateTimer);
      updateTimer = setTimeout(() => {
        if (!previewWin || previewWin.closed || !lastSent) return;
        if (target && !target.isConnected) return;
        const built = build();
        if (built.error) return;
        if (JSON.stringify({ game: built.game, scope: built.scope }) === lastSent) return;
        send(built, true);
      }, 300);
    }
    // Typing, and everything else that changes the game without an input
    // event: added/removed/moved cards, Taip/Ne buttons, an import.
    ['input', 'change', 'click'].forEach((type) => editorEl.addEventListener(type, update));
    new MutationObserver(update).observe(editorEl, { childList: true, subtree: true });

    stagesContainer.addEventListener('click', (e) => {
      const btn = e.target.closest('.preview-question-btn, .preview-stage-btn');
      if (!btn) return;
      open(btn.closest(btn.classList.contains('preview-stage-btn') ? '.stage-card' : '.question-card'));
    });
    const gameBtn = document.getElementById('preview-game-btn');
    if (gameBtn) gameBtn.addEventListener('click', () => open(null));
  }

  // "← Atgal į žaidimus" (and the side panel's links) asks first
  // when leaving would leave something unsaved: getMessage says what, or
  // returns null when nothing would be.
  function guardBackLink(getMessage) {
    document
      .getElementById('editor-back-link')
      .addEventListener('click', (e) => {
        const message = getMessage();
        if (message && !confirm(message)) e.preventDefault();
      });
    // The side panel's links leave the page too.
    if (global.QuizSidePanel) QuizSidePanel.guardLeave(getMessage);
  }

  // The editor's part of the side panel (side-panel.js), so a long game
  // needn't be scrolled to its top or bottom: its main buttons (each just
  // clicks the real one, which stays where it is) and the stages — clicking
  // one scrolls to it, opening it if collapsed. Both editors share the
  // buttons' ids, so the panel needs nothing else.

  function mountSidePanel(stagesContainer) {
    if (!global.QuizSidePanel) return;
    const sidePanel = QuizSidePanel.mount();
    const { createItem } = sidePanel;
    const editorEl = document.getElementById('game-editor');
    const errorEl = document.getElementById('editor-error');

    // Opens a collapsed card (its chevron) and brings it into view.
    function showCard(card) {
      if (!card) return;
      const toggle = card.querySelector(
        ':scope > .stage-header .toggle-stage-btn'
      );
      // Opening a stage scrolls to it (see collapseOtherStages); the rules
      // card isn't one, and an open card isn't opened — those are scrolled
      // to here.
      const opening = !!toggle && toggle.classList.contains('collapsed');
      if (opening) toggle.click();
      if (!opening || !card.collapse) scrollAlong(card);
    }

    // What a button down at the bottom shows in answer (a save's error, the
    // pick-a-game list of a multi-game import) is scrolled into view when it
    // was pressed from here — for a while after, as some of it is async.
    let followUntil = 0;
    function clickReal(id) {
      followUntil = Date.now() + 15000;
      document.getElementById(id).click();
    }
    new MutationObserver((mutations) => {
      if (Date.now() > followUntil) return;
      for (const m of mutations) {
        const shown =
          m.target === errorEl && errorEl.textContent.trim()
            ? errorEl
            : Array.from(m.addedNodes).find(
                (n) => n.classList && n.classList.contains('import-choice')
              );
        if (shown) {
          shown.scrollIntoView({ behavior: 'smooth', block: 'center' });
          followUntil = 0;
          return;
        }
      }
    }).observe(editorEl, { childList: true, subtree: true });

    sidePanel
      .addSection('Žaidimas')
      .append(
        // First, as its button is at the editor's top.
        // Not clickReal: a problem is scrolled to itself (see mountPreview).
        createItem(icon('play'), 'Peržiūrėti', () => document.getElementById('preview-game-btn').click()),
        createItem(icon('rules'), 'Taisyklės', () =>
          showCard(editorEl.querySelector('.rules-card'))
        ),
        createItem(icon('plus'), 'Naujas etapas', () => {
          clickReal('add-stage-btn');
          showCard(stagesContainer.lastElementChild);
        }),
        createItem(
          icon('save'),
          'Išsaugoti žaidimą',
          () => clickReal('save-game-btn'),
          'side-panel-save'
        ),
        createItem(icon('upload'), 'Importuoti', () => clickReal('import-game-input')),
        createItem(icon('download'), 'Eksportuoti', () => clickReal('export-game-btn'))
      );

    // Rebuilt whenever a stage is added, removed, moved or renamed.
    const stagesEl = sidePanel.addSection('Etapai');
    function renderStages() {
      stagesEl.innerHTML = '';
      Array.from(stagesContainer.children).forEach((card, i) => {
        const name =
          card.querySelector('.stage-name-input').value.trim() ||
          'Be pavadinimo';
        const item = createItem(
          String(i + 1),
          name,
          () => showCard(card),
          'side-panel-stage'
        );
        item.title = `${i + 1}. ${name}`;
        // Marked by a failed save (see markStageErrors).
        if (card.classList.contains('has-error')) {
          item.classList.add('has-error');
          item.title += ` — ${card.dataset.error}`;
        }
        stagesEl.appendChild(item);
      });
    }
    new MutationObserver(renderStages).observe(stagesContainer, {
      childList: true
    });
    stagesContainer.addEventListener('stage-errors', renderStages);
    stagesContainer.addEventListener('input', (e) => {
      if (e.target.classList.contains('stage-name-input')) renderStages();
    });
    renderStages();
  }

  global.QuizGameEditorCore = {
    resolveAudioSrc: defaultResolveAudioSrc,
    // Set by a page that can pick/upload files (see attachFilePicker).
    pickLocalFile: null,
    uploadFile: null,
    moveUp,
    moveDown,
    createOptionRow,
    createQuestionCard,
    createStageCard,
    addStage,
    renderGame,
    collectPayload,
    createRulesCard,
    collectRules,
    mountDefaultRules,
    addDefaultRulesButton,
    chooseImportGame,
    mountSidePanel,
    mountPreview,
    markStageErrors,
    guardBackLink
  };
})(window);
