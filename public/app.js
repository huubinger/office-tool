(() => {
  'use strict';

  // ---------- State ----------
  let people = [];
  let projects = [];
  let tasks = [];
  let calendarEntries = [];
  let activeTimers = [];
  let absences = [];
  let currentWeekStart = getMonday(new Date());
  let calendarViewMode = 'week'; // 'week' | 'day'
  let currentDay = new Date();
  let reportWeekStart = getMonday(new Date());
  let editingTaskId = null;
  let editingPersonId = null;
  let editingTimeEntryId = null;
  let editingTimeEntryTaskId = null;
  let editingTimeEntryNote = null;
  let lifetimeBalances = new Map(); // person_id -> lifetime report response
  let pendingDrop = null; // { taskId } fuer Neuplanung aus dem Pool
  let pendingMove = null; // { entryId, duration } fuer Verschieben eines bestehenden Termins
  let estimateDebounce = null;
  let taskFilters = { search: '', person: '', project: '', status: '', priority: '' };

  const DAY_NAMES = ['Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag', 'Sonntag'];
  const START_HOUR = 0;
  const END_HOUR = 24;
  const MAIN_VIEW_START_HOUR = 9;
  const MAIN_VIEW_END_HOUR = 22;
  const SLOT_MINUTES = 30;
  const SLOT_HEIGHT = 32;
  const SLOTS_PER_DAY = ((END_HOUR - START_HOUR) * 60) / SLOT_MINUTES;
  const WEEK_DAY_WIDTH = 140;
  const DAY_VIEW_WIDTH = 640;

  // ---------- Utilities ----------
  function pad2(n) { return String(n).padStart(2, '0'); }
  function isoDate(d) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
  function getMonday(d) {
    const date = new Date(d);
    const day = date.getDay();
    const diff = (day === 0 ? -6 : 1) - day;
    date.setDate(date.getDate() + diff);
    date.setHours(0, 0, 0, 0);
    return date;
  }
  function addDays(d, n) { const r = new Date(d); r.setDate(r.getDate() + n); return r; }
  function minutesToTime(mins) { return `${pad2(Math.floor(mins / 60))}:${pad2(mins % 60)}`; }
  function timeToMinutes(t) { const [h, m] = t.split(':').map(Number); return h * 60 + m; }
  function slotIndexToTime(idx) { return minutesToTime(START_HOUR * 60 + idx * SLOT_MINUTES); }
  function fmtDateLabel(d) { return d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' }); }
  function fmtDuration(mins) {
    if (mins === null || mins === undefined || isNaN(mins)) return '–';
    const h = Math.floor(mins / 60), m = mins % 60;
    if (h && m) return `${h} Std ${m} Min`;
    if (h) return `${h} Std`;
    return `${m} Min`;
  }
  function fmtDateDE(iso) {
    if (!iso) return '';
    const [y, m, d] = iso.split('-');
    return `${d}.${m}.${y}`;
  }
  async function api(path, options) {
    const res = await fetch(path, {
      headers: { 'Content-Type': 'application/json' },
      ...options,
    });
    if (res.status === 401) {
      window.location.href = '/login.html';
      return new Promise(() => {}); // Weiterlaufen des aktuellen Codepfads verhindern, Redirect uebernimmt
    }
    if (!res.ok) {
      let msg = 'Fehler bei der Anfrage';
      try { msg = (await res.json()).error || msg; } catch (e) {}
      throw new Error(msg);
    }
    if (res.status === 204) return null;
    return res.json();
  }
  function escapeHtml(str) {
    return String(str ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  // ---------- Tabs ----------
  // Reihenfolge fuer die mobile Bottom-Navigation (die ersten 4 freigegebenen, Rest unter "Mehr").
  const MOBILE_TAB_ORDER = ['mytasks', 'tasks', 'timetracking', 'nk_projects', 'nk_sponsors', 'nk_polls', 'nk_contacts', 'calendar', 'yearcalendar', 'events', 'surveys', 'contracts', 'people', 'finder', 'loc_voctails_tour', 'marketing', 'timeline'];
  const MOBILE_LABELS = {
    tasks: 'Aufgaben', mytasks: 'Meine', timeline: 'Zeitleiste', calendar: 'Woche', people: 'Personen', timetracking: 'Zeit',
    yearcalendar: 'Jahr', contracts: 'Verträge', events: 'Events', surveys: 'Umfragen', nk_polls: 'Termine', nk_projects: 'Konzerte', nk_sponsors: 'Sponsoren', nk_contacts: 'Kontakte', finder: 'Finder', marketing: 'Marketing', loc_voctails_tour: 'Tour',
  };
  let activeTab = null;
  // Eigener Einstieg /nk ("NK Konzerte" als App auf dem Home-Bildschirm): nur die NK-Reiter
  const NK_MODE = !!window.NK_MODE;
  const NK_TABS = ['nk_projects', 'nk_sponsors', 'nk_polls', 'nk_contacts'];

  function can(tab) {
    if (NK_MODE && !NK_TABS.includes(tab)) return false;
    // "Meine Aufgaben" ist nur eine andere Ansicht der Aufgaben und haengt an deren Freigabe
    if (tab === 'mytasks' || tab === 'timeline') return can('tasks');
    // Finder: Admins immer, alle anderen nur mit ausdrücklicher Freigabe
    if (tab === 'finder') return !!currentUser.is_admin || (currentUser.tabs || []).includes('finder');
    if (tab === 'marketing') return !!currentUser.is_admin || (currentUser.tabs || []).includes('marketing');
    if (tab === 'loc_voctails_tour') return !!currentUser.is_admin || (currentUser.tabs || []).includes('loc_voctails_tour');
    return !currentUser.tabs || currentUser.tabs.includes(tab);
  }

  function sidebarBtn(tab) { return document.querySelector(`.sidebar .tab-btn[data-tab="${tab}"]`); }

  // ---- Browser-Zurück innerhalb der App ----
  // Ohne eigene Verlaufseinträge sprang „Zurück“ aus der App heraus auf die Login-Seite.
  // Reiter und Detailansichten (Event, Umfrage, NK-Konzert …) legen deshalb Einträge an;
  // „Zurück“ schließt zuerst die offene Detailansicht, dann geht es zum vorigen Reiter.
  let navFromHistory = false;
  const DETAIL_VIEWS = [
    ['events', 'ev-detail-view', 'ev-back'],
    ['surveys', 'sv-detail-view', 'sv-back'],
    ['nk_projects', 'nk-concert-detail-view', 'nk-concert-back'],
    ['nk_sponsors', 'nk-sponsor-detail-view', 'nk-sponsor-back'],
    ['nk_contacts', 'nk-contact-detail-view', 'nk-contact-back'],
    ['nk_polls', 'nk-poll-detail-view', 'nk-poll-back'],
  ];
  function openDetailView() {
    return DETAIL_VIEWS.find(([t, v]) => { const el = document.getElementById(v); return t === activeTab && el && !el.classList.contains('hidden'); });
  }
  function initHistoryNav() {
    history.replaceState({ tab: activeTab }, '');
    DETAIL_VIEWS.forEach(([tab, viewId]) => {
      const el = document.getElementById(viewId);
      if (!el) return;
      let visible = !el.classList.contains('hidden');
      new MutationObserver(() => {
        const now = !el.classList.contains('hidden');
        if (now === visible) return;
        visible = now;
        if (navFromHistory) return;
        const st = history.state || {};
        if (now && st.detail !== viewId) history.pushState({ tab, detail: viewId }, '');
        // Detail über den eigenen Zurück-Knopf geschlossen: Verlaufseintrag mit zurücknehmen
        else if (!now && st.detail === viewId) history.back();
      }).observe(el, { attributes: true, attributeFilter: ['class'] });
    });
    window.addEventListener('popstate', (e) => {
      const st = e.state || {};
      navFromHistory = true;
      try {
        const d = openDetailView();
        if (d && st.detail !== d[1]) {
          const btn = document.getElementById(d[2]);
          if (btn) btn.click();
        }
        if (st.tab && st.tab !== activeTab && can(st.tab)) switchTab(st.tab);
      } finally {
        // MutationObserver laufen als Microtask – erst danach wieder normal mitschreiben
        setTimeout(() => { navFromHistory = false; }, 0);
      }
    });
  }

  function switchTab(tab, opts = {}) {
    if (!document.getElementById('tab-' + tab)) return;
    // Browser-Zurück: jeder Reiterwechsel bekommt einen eigenen Verlaufseintrag
    if (!opts.restore && !navFromHistory && (history.state || {}).tab !== tab) history.pushState({ tab }, '');
    activeTab = tab;
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    const moreBtn = document.getElementById('bottom-nav-more');
    if (moreBtn) moreBtn.classList.toggle('active', !document.querySelector(`#bottom-nav .tab-btn[data-tab="${tab}"]`));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    document.getElementById('tab-' + tab).classList.add('active');
    const src = sidebarBtn(tab);
    document.getElementById('page-title').textContent = src ? (src.dataset.title || src.textContent.trim()) : '';
    const kicker = document.getElementById('page-kicker');
    kicker.textContent = (src && src.dataset.group) || '';
    kicker.classList.toggle('hidden', !(src && src.dataset.group));
    try { sessionStorage.setItem('office_last_tab', tab); } catch (e) { /* egal */ }
    if (!opts.noScroll) window.scrollTo({ top: 0 });
    if (tab === 'calendar') renderCalendar();
    if (tab === 'mytasks') renderMyTasks();
    if (tab === 'timeline') renderTimeline();
    if (tab === 'timetracking') { loadReport(); loadAbsences(); loadWarnings(); loadTimeOff(); }
    if (tab === 'yearcalendar') { renderYearCalendar(); if (!opts.restore) maybeAutoOpenSecondHalf(); }
    if (tab === 'contracts') { loadContractEvents(); }
    if (tab === 'events') { if (!opts.keepEvent) showEvList(); loadEvents(); }
    if (tab === 'surveys') { showSvList(); loadSurveys(); }
    if (tab === 'nk_polls') { showNkPollList(); loadNkPolls(); }
    if (tab === 'nk_projects') { showNkConcertList(); loadNkConcerts(); }
    if (tab === 'nk_sponsors') { showNkSponsorList(); loadNkSponsors(); }
    if (tab === 'nk_contacts') { showNkContactList(); loadNkContacts(); }
    if (tab === 'finder') { loadFinder(); }
    if (tab === 'marketing') { loadMarketing(); }
    if (tab === 'loc_voctails_tour') { loadLocations(); }
  }

  document.querySelectorAll('.sidebar .tab-btn').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Blendet nicht freigegebene Reiter aus und baut die mobile Navigation passend auf.
  function applyTabPermissions() {
    document.querySelectorAll('.sidebar .tab-btn').forEach(btn => btn.classList.toggle('hidden', !can(btn.dataset.tab)));
    const anyNk = NK_TABS.some(can);
    document.getElementById('nk-section-label').classList.toggle('hidden', !anyNk);
    // Hinweis auf die eigene NK-App (nur im normalen Office-Tool) bzw. zurueck zum Office-Tool
    const hasOffice = (currentUser.tabs || []).some(t => !NK_TABS.includes(t));
    document.getElementById('nk-app-link').classList.toggle('hidden', NK_MODE || !anyNk);
    document.getElementById('nk-app-menu-link').classList.toggle('hidden', NK_MODE || !anyNk);
    document.getElementById('office-menu-link').classList.toggle('hidden', !NK_MODE || !hasOffice);
    document.getElementById('kreatief-section-label').classList.toggle('hidden', !can('finder'));
    document.getElementById('marketing-section-label').classList.toggle('hidden', !can('marketing'));
    document.getElementById('loc-section-label').classList.toggle('hidden', !can('loc_voctails_tour'));
    document.getElementById('loc-voctails-label').classList.toggle('hidden', !can('loc_voctails_tour'));
    const anyMain = LEGACY_TABS.some(can);
    document.querySelector('.sidebar-section-label').classList.toggle('hidden', !anyMain);

    const allowed = MOBILE_TAB_ORDER.filter(can);
    const primary = allowed.length > 5 ? allowed.slice(0, 4) : allowed;
    const overflow = allowed.filter(t => !primary.includes(t));
    const nav = document.getElementById('bottom-nav');
    nav.innerHTML = primary.map(t => {
      const icon = sidebarBtn(t).querySelector('svg').outerHTML;
      return `<button class="tab-btn" data-tab="${t}">${icon}<span>${MOBILE_LABELS[t]}</span><span class="nav-badge hidden" data-badge="${t}"></span></button>`;
    }).join('') + (overflow.length ? `
      <button class="more-btn" id="bottom-nav-more" type="button">
        <svg class="tab-icon" viewBox="0 0 20 20" fill="none"><circle cx="5" cy="10" r="1.6" fill="currentColor"/><circle cx="10" cy="10" r="1.6" fill="currentColor"/><circle cx="15" cy="10" r="1.6" fill="currentColor"/></svg>
        <span>Mehr</span><span class="nav-badge hidden" data-badge="more"></span>
      </button>` : '');
    nav.querySelectorAll('.tab-btn').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)));
    const moreBtn = document.getElementById('bottom-nav-more');
    if (moreBtn) moreBtn.addEventListener('click', () => openMoreSheet(allowed));
  }

  const LEGACY_TABS = ['tasks', 'calendar', 'people', 'timetracking', 'yearcalendar', 'contracts', 'events', 'surveys'];

  const moreSheet = document.getElementById('more-sheet-overlay');
  function openMoreSheet(allowed) {
    const list = document.getElementById('more-sheet-list');
    list.innerHTML = allowed.map(t => {
      const src = sidebarBtn(t);
      return `<button type="button" class="more-sheet-item ${t === activeTab ? 'active' : ''}" data-sheet-tab="${t}">
        ${src.querySelector('svg').outerHTML}<span>${escapeHtml(src.dataset.title)}</span>
        ${src.dataset.group ? `<span class="more-sheet-group">${escapeHtml(src.dataset.group)}</span>` : ''}
      </button>`;
    }).join('');
    list.querySelectorAll('[data-sheet-tab]').forEach(b => b.addEventListener('click', () => {
      moreSheet.classList.add('hidden');
      switchTab(b.dataset.sheetTab);
    }));
    moreSheet.classList.remove('hidden');
  }
  moreSheet.addEventListener('click', (e) => { if (e.target === moreSheet) moreSheet.classList.add('hidden'); });

  // Kleine Zaehler an den Reitern (ungelesene Kommentare, offene Umfragen ohne eigene Antwort)
  async function refreshNkBadges() {
    if (!can('nk_polls') && !can('nk_projects')) return;
    let data;
    // Ungelesene Kommentare und noch nicht gesehene Dateien zaehlen beide beim Reiter "Projekte"
    const projectCount = (d) => d.unread_comments + (d.unseen_files || 0);
    try { data = await api('/api/nk/summary'); } catch (e) { return; }
    const set = (key, n) => document.querySelectorAll(`[data-badge="${key}"]`).forEach(el => {
      el.textContent = n > 99 ? '99+' : String(n);
      el.classList.toggle('hidden', !n);
    });
    set('nk_polls', data.open_polls);
    set('nk_projects', projectCount(data));
    const moreBtn = document.getElementById('bottom-nav-more');
    if (moreBtn) {
      const hiddenCount = ['nk_polls', 'nk_projects']
        .filter(t => can(t) && !document.querySelector(`#bottom-nav .tab-btn[data-tab="${t}"]`))
        .reduce((sum, t) => sum + (t === 'nk_polls' ? data.open_polls : projectCount(data)), 0);
      set('more', hiddenCount);
    }
  }

  // ================= PEOPLE =================
  const personForm = document.getElementById('person-form');
  const personNameInput = document.getElementById('person-name');
  const personShortCodeInput = document.getElementById('person-short-code');
  // Kuerzel automatisch aus dem Namen vorschlagen, solange es nicht selbst angepasst wurde
  let shortCodeTouched = false;
  personShortCodeInput.addEventListener('input', () => { shortCodeTouched = true; personShortCodeInput.value = personShortCodeInput.value.toUpperCase(); });
  personNameInput.addEventListener('input', () => {
    if (!shortCodeTouched && !editingPersonId) personShortCodeInput.value = personNameInput.value.trim() ? initials(personNameInput.value) : '';
  });
  const personRoleInput = document.getElementById('person-role');
  const personColorInput = document.getElementById('person-color');
  const personIdInput = document.getElementById('person-id');
  const personWeeklyHoursInput = document.getElementById('person-weekly-hours');
  const personSubmitBtn = document.getElementById('person-submit-btn');
  const personCancelBtn = document.getElementById('person-cancel-btn');
  const personContractTypeInput = document.getElementById('person-contract-type');
  const bfdFieldsBlock = document.getElementById('bfd-fields');
  const personVacationDaysInput = document.getElementById('person-vacation-days');
  const personProbationWeeksInput = document.getElementById('person-probation-weeks');
  const personContractStartInput = document.getElementById('person-contract-start-general');
  const personContractEndInput = document.getElementById('person-contract-end');
  const contractFileInput = document.getElementById('contract-file-input');
  const contractParseHint = document.getElementById('contract-parse-hint');

  personContractTypeInput.addEventListener('change', () => {
    bfdFieldsBlock.classList.toggle('hidden', !personContractTypeInput.value);
  });

  document.getElementById('bfd-defaults-btn').addEventListener('click', async () => {
    try {
      const d = await api('/api/bfd-defaults');
      personWeeklyHoursInput.value = d.weekly_hours;
      personVacationDaysInput.value = d.vacation_days;
      personProbationWeeksInput.value = d.probation_weeks;
    } catch (e) { /* ignorieren */ }
  });

  contractFileInput.addEventListener('change', () => {
    const file = contractFileInput.files[0];
    if (!file) return;
    contractParseHint.classList.remove('hidden');
    contractParseHint.innerHTML = '<span>Vertrag wird gelesen …</span>';
    const reader = new FileReader();
    reader.onload = async () => {
      const base64 = reader.result.split(',')[1];
      try {
        const result = await api('/api/people/parse-contract', { method: 'POST', body: JSON.stringify({ file_base64: base64 }) });
        renderContractParseResult(result);
      } catch (err) {
        contractParseHint.innerHTML = `<span>Fehler beim Lesen der PDF: ${escapeHtml(err.message)}</span>`;
      }
    };
    reader.readAsDataURL(file);
  });

  function renderContractParseResult(result) {
    if (result.likely_scanned || result.found_count === 0) {
      contractParseHint.innerHTML = `<span>${escapeHtml(result.message || 'Es konnten keine Werte automatisch erkannt werden. Bitte manuell eintragen.')}</span>`;
      return;
    }
    const parts = [];
    if (result.weekly_hours) parts.push(`${result.weekly_hours} Std/Woche`);
    if (result.vacation_days) parts.push(`${result.vacation_days} Urlaubstage`);
    if (result.probation_weeks) parts.push(`${result.probation_weeks} Wochen Probezeit`);
    if (result.contract_start && result.contract_end) parts.push(`${fmtDateDE(result.contract_start)} – ${fmtDateDE(result.contract_end)}`);
    if (result.seminar_days_total) parts.push(`${result.seminar_days_total} Seminartage`);
    contractParseHint.innerHTML = `
      <span>Gefunden: ${parts.map(escapeHtml).join(', ')}</span>
      <button type="button" id="contract-apply-btn">Übernehmen</button>
    `;
    document.getElementById('contract-apply-btn').addEventListener('click', () => {
      if (result.weekly_hours) personWeeklyHoursInput.value = result.weekly_hours;
      if (result.vacation_days) personVacationDaysInput.value = result.vacation_days;
      if (result.probation_weeks) personProbationWeeksInput.value = result.probation_weeks;
      if (result.contract_start) personContractStartInput.value = result.contract_start;
      if (result.contract_end) personContractEndInput.value = result.contract_end;
      contractParseHint.classList.add('hidden');
    });
  }

  async function loadPeople() {
    people = await api('/api/people');
    renderPeopleList();
    renderTaskPeopleCheckboxes();
    fillPersonSelects();
  }

  async function loadToolStartDate() {
    try {
      const data = await api('/api/settings/tool-start-date');
      document.getElementById('tool-start-date-input').value = data.tool_start_date;
    } catch (e) { /* ignorieren */ }
  }
  document.getElementById('tool-start-date-save').addEventListener('click', async () => {
    const val = document.getElementById('tool-start-date-input').value;
    if (!val) return;
    await api('/api/settings/tool-start-date', { method: 'PUT', body: JSON.stringify({ tool_start_date: val }) });
    await loadReport();
  });

  function renderPeopleList() {
    const container = document.getElementById('people-list');
    if (!people.length) {
      container.innerHTML = '<p class="empty-state">Noch keine Personen angelegt.</p>';
      return;
    }
    container.innerHTML = '';
    people.forEach(p => {
      const row = document.createElement('div');
      row.className = 'person-row';
      const weeklyHours = p.weekly_target_minutes ? (p.weekly_target_minutes / 60).toFixed(1).replace(/\.0$/, '') : null;
      const contractMeta = p.contract_type
        ? ` · ${escapeHtml(p.contract_type)}${p.vacation_days_total ? ` (${p.vacation_days_total} Urlaubstage)` : ''}`
        : '';
      row.innerHTML = `
        <div class="person-row-main">
          <span class="task-avatar person-avatar" style="background:${p.color}">${escapeHtml(personShort(p))}</span>
          <div>
            <div><strong>${escapeHtml(p.name)}</strong>${p.active ? '' : ' <span class="status-badge">inaktiv</span>'}${p.contract_type ? ` <span class="status-badge">${escapeHtml(p.contract_type)}</span>` : ''}</div>
            <div class="task-meta">${escapeHtml(p.role || '')}${weeklyHours ? ' · Soll ' + weeklyHours + ' Std/Woche' : ''}${contractMeta}</div>
          </div>
        </div>
        <div class="row-actions">
          <button class="ghost" data-edit="${p.id}">Bearbeiten</button>
          <button class="danger" data-delete="${p.id}">Löschen</button>
        </div>
      `;
      container.appendChild(row);
    });
    container.querySelectorAll('[data-edit]').forEach(b => b.addEventListener('click', () => startEditPerson(+b.dataset.edit)));
    container.querySelectorAll('[data-delete]').forEach(b => b.addEventListener('click', () => deletePerson(+b.dataset.delete)));
  }

  function startEditPerson(id) {
    const p = people.find(x => x.id === id);
    if (!p) return;
    editingPersonId = id;
    personIdInput.value = id;
    personNameInput.value = p.name;
    personShortCodeInput.value = p.short_code || '';
    shortCodeTouched = true;
    personRoleInput.value = p.role || '';
    personColorInput.value = p.color || '#4f46e5';
    personWeeklyHoursInput.value = p.weekly_target_minutes ? p.weekly_target_minutes / 60 : '';
    personContractTypeInput.value = p.contract_type || '';
    personVacationDaysInput.value = p.vacation_days_total || '';
    personProbationWeeksInput.value = p.probation_weeks || '';
    personContractStartInput.value = p.contract_start || '';
    personContractEndInput.value = p.contract_end || '';
    bfdFieldsBlock.classList.toggle('hidden', !p.contract_type);
    contractParseHint.classList.add('hidden');
    personSubmitBtn.textContent = 'Änderungen speichern';
    personCancelBtn.classList.remove('hidden');
  }

  function resetPersonForm() {
    editingPersonId = null;
    personForm.reset();
    shortCodeTouched = false;
    personColorInput.value = '#4f46e5';
    personSubmitBtn.textContent = 'Person anlegen';
    personCancelBtn.classList.add('hidden');
    bfdFieldsBlock.classList.add('hidden');
    contractParseHint.classList.add('hidden');
  }
  personCancelBtn.addEventListener('click', resetPersonForm);

  personForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      name: personNameInput.value.trim(),
      short_code: personShortCodeInput.value.trim(),
      role: personRoleInput.value.trim(),
      color: personColorInput.value,
      weekly_target_minutes: personWeeklyHoursInput.value ? Math.round(+personWeeklyHoursInput.value * 60) : null,
      contract_type: personContractTypeInput.value || null,
      vacation_days_total: personVacationDaysInput.value ? +personVacationDaysInput.value : null,
      probation_weeks: personProbationWeeksInput.value ? +personProbationWeeksInput.value : null,
      contract_start: personContractStartInput.value || null,
      contract_end: personContractEndInput.value || null,
    };
    if (!payload.name) return;
    if (editingPersonId) {
      await api(`/api/people/${editingPersonId}`, { method: 'PUT', body: JSON.stringify(payload) });
    } else {
      await api('/api/people', { method: 'POST', body: JSON.stringify(payload) });
    }
    resetPersonForm();
    await loadPeople();
    await loadAccount(); // Kuerzel/Name im Konto-Button aktualisieren
  });

  async function deletePerson(id) {
    if (!confirm('Person wirklich löschen? Zugeordnete Aufgaben und Termine dieser Person werden ebenfalls entfernt.')) return;
    await api(`/api/people/${id}`, { method: 'DELETE' });
    await loadPeople();
    await loadTasks();
    await loadCalendar();
  }

  function fillPersonSelects() {
    const activePeople = people.filter(p => p.active);
    const optionsHtml = activePeople.map(p => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('');

    // In der Zeiterfassung steht die eingeloggte Person immer zuerst in den Auswahlfeldern,
    // damit man sie nicht erst in einer langen Liste suchen muss.
    const meFirst = currentUser.person_id
      ? [...activePeople].sort((a, b) => (a.id === currentUser.person_id ? -1 : b.id === currentUser.person_id ? 1 : 0))
      : activePeople;
    const timeTrackingOptionsHtml = meFirst.map(p => `<option value="${p.id}">${escapeHtml(personLabel(p))}${p.id === currentUser.person_id ? ' (ich)' : ''}</option>`).join('');

    document.getElementById('time-person').innerHTML = timeTrackingOptionsHtml;
    document.getElementById('absence-person').innerHTML = timeTrackingOptionsHtml;
    document.getElementById('timeoff-person').innerHTML = timeTrackingOptionsHtml;
    document.getElementById('time-filter-person').innerHTML = '<option value="">Alle</option>' + timeTrackingOptionsHtml;
    if (currentUser.person_id) {
      ['time-person', 'absence-person', 'timeoff-person'].forEach(id => { document.getElementById(id).value = String(currentUser.person_id); });
    }
    renderTimeMeChip();
    document.getElementById('task-filter-person').innerHTML = '<option value="">Alle Personen</option>' + optionsHtml;
    document.getElementById('qa-person').innerHTML = '<option value="">Zuständig</option>' + optionsHtml;
  }

  // Zeigt in der Zeiterfassung, fuer wen gerade eingetragen wird - standardmaessig die
  // eingeloggte Person (Verknuepfung Konto <-> Person in der Benutzerverwaltung).
  function renderTimeMeChip() {
    const chip = document.getElementById('time-me-chip');
    const me = people.find(p => p.id === currentUser.person_id);
    if (!me) {
      chip.innerHTML = currentUser.is_admin
        ? '<span class="me-chip-text">Dein Konto ist noch mit keiner Person verknüpft – unter <strong>Konto → Benutzer &amp; Freigaben</strong> zuordnen, dann bist du hier automatisch vorausgewählt.</span>'
        : '';
      chip.classList.toggle('hidden', !currentUser.is_admin);
      chip.classList.add('me-chip-warn');
      return;
    }
    chip.classList.remove('hidden', 'me-chip-warn');
    const selectedId = +document.getElementById('time-person').value;
    const selected = people.find(p => p.id === selectedId) || me;
    const isMe = selected.id === me.id;
    chip.innerHTML = `
      <span class="task-avatar" style="background:${selected.color}">${escapeHtml(personShort(selected))}</span>
      <span class="me-chip-text">Erfasst für <strong>${escapeHtml(selected.name)}</strong>${isMe ? ' <span class="me-tag">das bist du</span>' : ''}</span>
      ${!isMe ? '<button type="button" class="ghost" id="time-me-reset">Zurück zu mir</button>' : ''}
    `;
    const resetBtn = document.getElementById('time-me-reset');
    if (resetBtn) resetBtn.addEventListener('click', () => {
      document.getElementById('time-person').value = String(me.id);
      renderTimeMeChip();
    });
  }
  document.getElementById('time-person').addEventListener('change', renderTimeMeChip);

  // ================= PROJEKTE =================
  async function loadProjects() {
    projects = await api('/api/projects');
    renderProjectList();
    fillProjectSelects();
  }

  const searchablePickers = new Map();

  // Verwandelt ein Textfeld + verstecktes Feld in ein durchsuchbares Projekt-Dropdown: Tippen
  // filtert die Projektliste live, Auswahl per Klick schreibt die Projekt-ID ins versteckte
  // Feld - der ganze bestehende Code, der z.B. document.getElementById('task-project').value
  // liest, funktioniert dadurch unveraendert weiter.
  function initSearchableProjectPicker(inputId, hiddenId, initialValue, opts) {
    const input = document.getElementById(inputId);
    const hidden = document.getElementById(hiddenId);
    if (!input || !hidden) return;
    const emptyLabel = (opts && opts.emptyLabel) || '— kein Projekt —';
    const allowEmpty = !(opts && opts.allowEmpty === false);
    searchablePickers.set(inputId, { input, hidden, emptyLabel, allowEmpty });

    let dropdown = input.nextElementSibling;
    if (!dropdown || !dropdown.classList.contains('searchable-dropdown')) {
      dropdown = document.createElement('div');
      dropdown.className = 'searchable-dropdown hidden';
      input.after(dropdown);
    }

    function renderOptions(filterText) {
      const ft = filterText.trim().toLowerCase();
      const filtered = projects.filter(p => p.name.toLowerCase().includes(ft));
      let html = '';
      if (allowEmpty && emptyLabel.toLowerCase().includes(ft)) {
        html += `<div class="searchable-option" data-value="">${escapeHtml(emptyLabel)}</div>`;
      }
      html += filtered.map(p => `<div class="searchable-option" data-value="${p.id}"><span class="color-dot" style="background:${p.color}"></span>${escapeHtml(p.name)}</div>`).join('');
      dropdown.innerHTML = html || '<div class="searchable-option-empty">Keine Treffer</div>';
      dropdown.classList.remove('hidden');
      dropdown.querySelectorAll('.searchable-option[data-value]').forEach(opt => {
        opt.addEventListener('mousedown', (e) => {
          e.preventDefault();
          selectValue(opt.dataset.value);
        });
      });
    }

    function selectValue(val) {
      hidden.value = val;
      const p = val ? projects.find(pr => pr.id === +val) : null;
      input.value = p ? p.name : (allowEmpty ? emptyLabel : '');
      dropdown.classList.add('hidden');
      hidden.dispatchEvent(new Event('change', { bubbles: true }));
    }

    input.addEventListener('focus', () => { input.select(); renderOptions(''); });
    input.addEventListener('input', () => renderOptions(input.value === emptyLabel ? '' : input.value));
    input.addEventListener('blur', () => setTimeout(() => dropdown.classList.add('hidden'), 150));

    if (initialValue) {
      const p = projects.find(pr => pr.id === +initialValue);
      hidden.value = String(initialValue);
      input.value = p ? p.name : '';
    } else {
      hidden.value = '';
      input.value = allowEmpty ? '' : '';
    }
  }

  // Alle bereits initialisierten Picker nach dem (Neu-)Laden der Projekte aktualisieren: falls
  // sich ein Projektname geaendert hat oder ein Projekt geloescht wurde, Anzeige nachziehen.
  function refreshSearchableProjectPickers() {
    searchablePickers.forEach(({ input, hidden, emptyLabel, allowEmpty }) => {
      if (hidden.value) {
        const p = projects.find(pr => pr.id === +hidden.value);
        if (p) { input.value = p.name; }
        else { hidden.value = ''; input.value = allowEmpty ? '' : ''; }
      }
    });
  }

  function fillProjectSelects() {
    if (!searchablePickers.has('task-project-search')) {
      initSearchableProjectPicker('task-project-search', 'task-project', '', { emptyLabel: '— keins —' });
      initSearchableProjectPicker('task-filter-project-search', 'task-filter-project', '', { emptyLabel: 'Alle Projekte' });
      initSearchableProjectPicker('qa-project-search', 'qa-project', '', { emptyLabel: 'Projekt auswählen' });
      initSearchableProjectPicker('yc-event-project-search', 'yc-event-project', '', { emptyLabel: '— kein Projekt —' });
    } else {
      refreshSearchableProjectPickers();
    }
  }

  // Setzt sowohl das versteckte Feld als auch das sichtbare Suchfeld eines Projekt-Pickers -
  // fuer Stellen im Code, die den Wert programmatisch setzen (nicht per Klick in der Liste).
  function setSearchableProjectValue(hiddenId, value) {
    const hidden = document.getElementById(hiddenId);
    if (!hidden) return;
    hidden.value = value || '';
    const config = [...searchablePickers.values()].find(c => c.hidden === hidden);
    if (config) {
      const p = value ? projects.find(pr => pr.id === +value) : null;
      config.input.value = p ? p.name : (config.allowEmpty ? '' : '');
    }
  }

  function renderProjectList() {
    const container = document.getElementById('project-list');
    if (!projects.length) {
      container.innerHTML = '<p class="empty-state">Noch keine Projekte angelegt.</p>';
      return;
    }
    container.innerHTML = projects.map(p => `
      <div class="person-row">
        <div class="person-row-main">
          <input type="color" class="project-color-input" data-project-color="${p.id}" value="${p.color}" title="Farbe ändern">
          <strong>${escapeHtml(p.name)}</strong>
        </div>
        <div class="row-actions">
          <button class="danger" data-delete-project="${p.id}">Löschen</button>
        </div>
      </div>
    `).join('');
    container.querySelectorAll('[data-delete-project]').forEach(b => b.addEventListener('click', async () => {
      if (!confirm('Projekt wirklich löschen? Zugeordnete Aufgaben bleiben erhalten, verlieren aber die Projektzuordnung.')) return;
      await api(`/api/projects/${b.dataset.deleteProject}`, { method: 'DELETE' });
      await loadProjects();
      await loadTasks();
    }));
    container.querySelectorAll('[data-project-color]').forEach(input => input.addEventListener('change', async () => {
      await api(`/api/projects/${input.dataset.projectColor}`, { method: 'PUT', body: JSON.stringify({ color: input.value }) });
      await loadProjects();
      await loadTasks();
      if (document.getElementById('tab-calendar').classList.contains('active')) await renderCalendar();
    }));
  }

  document.getElementById('project-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = document.getElementById('project-name').value.trim();
    const color = document.getElementById('project-color').value;
    if (!name) return;
    try {
      await api('/api/projects', { method: 'POST', body: JSON.stringify({ name, color }) });
      document.getElementById('project-form').reset();
      document.getElementById('project-color').value = '#4f46e5';
      await loadProjects();
    } catch (err) {
      alert(err.message);
    }
  });

  document.getElementById('task-project-add-btn').addEventListener('click', async () => {
    const name = prompt('Name des neuen Projekts:');
    if (!name || !name.trim()) return;
    try {
      const project = await api('/api/projects', { method: 'POST', body: JSON.stringify({ name: name.trim() }) });
      await loadProjects();
      setSearchableProjectValue('task-project', project.id);
    } catch (err) {
      alert(err.message);
    }
  });

  // ================= TASKS =================
  const taskForm = document.getElementById('task-form');
  const taskIdInput = document.getElementById('task-id');
  const taskTitleInput = document.getElementById('task-title');
  const taskDescInput = document.getElementById('task-description');
  const taskDurationInput = document.getElementById('task-duration');
  const taskStatusInput = document.getElementById('task-status');
  const taskPriorityInput = document.getElementById('task-priority');
  const taskDueDateInput = document.getElementById('task-due-date');
  const taskDueTimeInput = document.getElementById('task-due-time');
  const taskModalOverlay = document.getElementById('task-modal-overlay');
  let collapsedProjectGroups = new Set();
  let taskSort = 'deadline';

  async function loadTasks() {
    tasks = await api('/api/tasks');
    renderTaskList();
    renderDoneSection();
    renderUrgentSection();
    renderMyTasks();
    if (document.getElementById('tab-timeline').classList.contains('active')) renderTimeline();
    fillTaskSelect();
    if (document.getElementById('tab-calendar').classList.contains('active')) renderCalendar();
  }

  function renderTaskPeopleCheckboxes() {
    const container = document.getElementById('task-people-checkboxes');
    if (!people.length) {
      container.innerHTML = '<span class="task-meta">Erst Personen anlegen.</span>';
      return;
    }
    container.innerHTML = people.filter(p => p.active).map(p => `
      <label>
        <input type="checkbox" value="${p.id}">
        ${escapeHtml(p.name)}
      </label>
    `).join('');
  }

  function statusClass(status) { return status.replace(' ', '-'); }

  function initials(name) {
    const parts = name.trim().split(/\s+/);
    return ((parts[0]?.[0] || '') + (parts[1]?.[0] || '')).toUpperCase();
  }
  // Kuerzel einer Person: hinterlegtes Kuerzel (z.B. "MR"), sonst Initialen
  function personShort(p) { return (p && p.short_code) || initials((p && p.name) || '?'); }
  function personLabel(p) { return p.short_code ? `${p.short_code} · ${p.name}` : p.name; }
  function avatarHtml(d, extraClass = '') {
    return `<span class="user-avatar ${extraClass}" style="background:${d.color}" title="${escapeHtml(d.name)}">${escapeHtml(d.short)}</span>`;
  }

  // ---------- Start/Stopp-Zeiterfassung ----------
  async function loadActiveTimers() {
    activeTimers = await api('/api/time-entries/active');
  }

  function findActiveTimer(taskId, personId) {
    return activeTimers.find(e => e.task_id === taskId && e.person_id === personId);
  }

  async function startTimer(taskId, personId) {
    await api('/api/time-entries/start', { method: 'POST', body: JSON.stringify({ task_id: taskId, person_id: personId }) });
    await refreshAfterTimerChange();
  }

  async function stopTimer(entryId) {
    await api(`/api/time-entries/${entryId}/stop`, { method: 'POST' });
    await refreshAfterTimerChange();
  }

  async function refreshAfterTimerChange() {
    await loadActiveTimers();
    await loadTasks();
    if (document.getElementById('tab-timetracking').classList.contains('active')) {
      await loadTimeEntries();
      await loadReport();
      await loadWarnings();
    }
  }

  function renderTaskTimers(task) {
    if (!task.people.length) {
      return '<div class="task-tracked-total">Erst eine Person zuordnen, um Zeit zu erfassen.</div>';
    }
    const rows = task.people.map(p => {
      const running = findActiveTimer(task.id, p.id);
      if (running) {
        return `
          <div class="timer-row">
            <span class="timer-person"><span class="color-dot" style="background:${p.color}"></span>${escapeHtml(p.name)}</span>
            <span class="timer-elapsed" data-start-iso="${running.date}T${running.start_time}">00:00:00</span>
            <button class="timer-btn stop" data-stop="${running.id}">■ Stopp</button>
          </div>`;
      }
      return `
        <div class="timer-row">
          <span class="timer-person"><span class="color-dot" style="background:${p.color}"></span>${escapeHtml(p.name)}</span>
          <button class="timer-btn start" data-start-task="${task.id}" data-start-person="${p.id}">▶ Start</button>
        </div>`;
    }).join('');
    const trackedLine = task.actual_minutes
      ? `<div class="task-tracked-total">Bisher erfasst: ${fmtDuration(task.actual_minutes)}</div>`
      : '';
    return `${trackedLine}<div class="task-timers">${rows}</div>`;
  }

  function getFilteredTasks() {
    const search = taskFilters.search.trim().toLowerCase();
    return tasks.filter(t => {
      // Erledigte Aufgaben wandern standardmaessig ins eigene "Erledigt"-Feld unten und
      // werden aus der normalen Tabelle ausgeblendet - ausser der Status-Filter wurde
      // gezielt auf "erledigt" gesetzt, dann greift er wie gewohnt.
      if (t.status === 'erledigt' && taskFilters.status !== 'erledigt') return false;
      if (search && !(
        t.title.toLowerCase().includes(search) ||
        (t.description || '').toLowerCase().includes(search) ||
        (t.project && t.project.name.toLowerCase().includes(search)) ||
        t.people.some(p => p.name.toLowerCase().includes(search))
      )) return false;
      if (taskFilters.person && !t.people.some(p => p.id === +taskFilters.person)) return false;
      if (taskFilters.project && (!t.project || t.project.id !== +taskFilters.project)) return false;
      if (taskFilters.status && t.status !== taskFilters.status) return false;
      if (taskFilters.priority && t.priority !== taskFilters.priority) return false;
      return true;
    });
  }

  const PRIORITY_RANK = { hoch: 0, mittel: 1, niedrig: 2 };
  function sortTasks(list) {
    const sorted = [...list];
    sorted.sort((a, b) => {
      if (taskSort === 'deadline') {
        const da = a.due_date || '9999', db = b.due_date || '9999';
        if (da !== db) return da < db ? -1 : 1;
        return (PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]) || a.title.localeCompare(b.title, 'de');
      }
      if (taskSort === 'priority') return PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
      return a.title.localeCompare(b.title, 'de');
    });
    return sorted;
  }

  function priorityDotHtml(priority) {
    return `<span class="task-priority-dot ${priority}"><span class="dot"></span>${escapeHtml(priority.charAt(0).toUpperCase() + priority.slice(1))}</span>`;
  }

  function statusPillHtml(status) {
    const icons = { offen: '○', 'in Arbeit': '★', erledigt: '✓' };
    return `<span class="task-status-pill ${statusClass(status)}">${icons[status] || '○'} ${escapeHtml(status)}</span>`;
  }

  // Tabellenzeile innerhalb einer Projekt-Gruppe: Aufgabe, Zustaendig, Prioritaet, Start,
  // Deadline, Dauer (Minuten), Status. Klick oeffnet das Detail-Formular.
  function taskTableRowHtml(t) {
    const doneClass = t.status === 'erledigt' ? 'task-row-done' : '';
    const assignee = t.people.length
      ? `<div class="task-assignee"><span class="task-avatar" style="background:${t.people[0].color}">${escapeHtml(personShort(t.people[0]))}</span>
          <span>${escapeHtml(t.people[0].name)}${t.people.length > 1 ? ` +${t.people.length - 1}` : ''}</span></div>`
      : '<span class="task-meta">—</span>';
    return `
      <tr class="task-table-row ${doneClass}" data-task-row="${t.id}" style="border-left-color:${t.project ? t.project.color : 'transparent'}">
        <td class="task-done-cell"><input type="checkbox" class="task-done-checkbox" data-done-toggle="${t.id}" ${t.status === 'erledigt' ? 'checked' : ''} title="Als erledigt markieren"></td>
        <td>${escapeHtml(t.title)}</td>
        <td>${assignee}</td>
        <td>${priorityDotHtml(t.priority || 'mittel')}</td>
        <td>${t.due_date ? fmtDateDE(t.due_date) : '–'}</td>
        <td>${fmtDuration(t.estimated_minutes)}</td>
        <td>${statusPillHtml(t.status)}</td>
        <td class="task-actions-cell">${t.status === 'erledigt' ? '' : `<button type="button" class="task-today-btn ${t.due_date === isoDate(new Date()) ? 'on' : ''}" data-today-btn="${t.id}" title="Heute erledigen – in den Tagesplan">☀</button>`}<button type="button" class="task-row-menu-btn" data-task-row="${t.id}">⋯</button></td>
      </tr>
    `;
  }

  // Kompakte Zeile fuer das Dashboard (kein Tabellenkontext dort)
  function compactTaskRowHtml(t) {
    const peopleNames = t.people.length ? t.people.map(p => escapeHtml(p.name)).join(', ') : '—';
    const projectLine = t.project ? `<span class="crc-project" style="color:${t.project.color}">${escapeHtml(t.project.name)}</span>` : '';
    return `
      <div class="task-row-compact" data-task-row="${t.id}">
        <input type="checkbox" class="task-done-checkbox" data-done-toggle="${t.id}" ${t.status === 'erledigt' ? 'checked' : ''} title="Als erledigt markieren">
        <span class="crc-text">
          ${projectLine}
          <span class="crc-title">${escapeHtml(t.title)}</span>
        </span>
        <span class="task-meta">${peopleNames}</span>
      </div>
    `;
  }

  function wireTaskRowClicks(container) {
    container.querySelectorAll('[data-task-row]').forEach(el =>
      el.addEventListener('click', () => startEditTask(+el.dataset.taskRow)));
    container.querySelectorAll('[data-done-toggle]').forEach(cb => {
      cb.addEventListener('click', (e) => e.stopPropagation());
      cb.addEventListener('change', async (e) => {
        e.stopPropagation();
        await toggleTaskDone(+cb.dataset.doneToggle, cb.checked);
      });
    });
    container.querySelectorAll('[data-today-btn]').forEach(b => b.addEventListener('click', async (e) => {
      e.stopPropagation();
      b.disabled = true;
      try { await planTaskToday(+b.dataset.todayBtn); }
      catch (err) { toast('Einplanen fehlgeschlagen'); b.disabled = false; }
    }));
  }

  // Ein Klick auf ☀: Aufgabe ist heute faellig und bekommt in der Wochenplanung die naechste
  // freie Luecke ab jetzt - so steht sie unter "Heute" und rechts im Tagesplan.
  // Geplant wird fuer die eingeloggte Person, falls sie zustaendig ist, sonst fuer alle Zustaendigen.
  // Ohne Zustaendige wird die eingeloggte Person eingetragen.
  async function planTaskToday(id) {
    const t = tasks.find(x => x.id === id);
    if (!t) return;
    const now = new Date();
    const todayIso = isoDate(now);
    const body = { due_date: todayIso };
    if (t.start_date && t.start_date > todayIso) body.start_date = todayIso;
    if (!t.people.length && currentUser.person_id) body.person_ids = [currentUser.person_id];
    const updated = await api(`/api/tasks/${id}`, { method: 'PUT', body: JSON.stringify(body) });

    const people = (updated.people || []).filter(p => !currentUser.person_id || !updated.people.some(q => q.id === currentUser.person_id) || p.id === currentUser.person_id);
    let entries = [];
    try { entries = await api(`/api/calendar?from=${todayIso}&to=${todayIso}`); } catch (e) { /* dann ohne Kollisionspruefung */ }
    const dur = updated.estimated_minutes || 30;
    const nowMin = Math.ceil((now.getHours() * 60 + now.getMinutes()) / SLOT_MINUTES) * SLOT_MINUTES;
    let firstStart = null, already = false;
    for (const person of people) {
      const mine = entries.filter(e => e.person_id === person.id);
      if (mine.some(e => e.task_id === id)) { already = true; continue; }
      const busy = mine.map(e => [timeToMinutes(e.start_time), timeToMinutes(e.end_time)]).sort((a, b) => a[0] - b[0]);
      let start = nowMin;
      for (const [s, e] of busy) {
        if (s < start + dur && e > start) start = Math.ceil(e / SLOT_MINUTES) * SLOT_MINUTES;
      }
      if (start + dur > 24 * 60) start = Math.max(0, Math.min(nowMin, 24 * 60 - dur)); // Tag voll: trotzdem einplanen
      await api('/api/calendar', {
        method: 'POST',
        body: JSON.stringify({ task_id: id, person_id: person.id, date: todayIso, start_time: minutesToTime(start), end_time: minutesToTime(Math.min(start + dur, 24 * 60 - 1)) }),
      });
      if (firstStart === null) firstStart = start;
    }
    toast(firstStart !== null ? `Für heute eingeplant um ${minutesToTime(firstStart)} Uhr`
      : already ? 'Steht schon im heutigen Tagesplan'
      : 'Auf heute gesetzt');
    await loadTasks();
  }

  // Aufgaben in andere Bereiche ziehen (Maus: einfach ziehen, Handy: lange antippen und ziehen).
  // Eigene Umsetzung statt HTML5-Drag&Drop, weil das auf Touch-Geraeten nicht funktioniert.
  // items: Selektor der ziehbaren Elemente (mit data-task-row), zones: Selektor der Ablageflaechen
  // (mit data-drop-zone); onDrop(taskId, zoneKey) wird nur bei Wechsel des Bereichs aufgerufen.
  function enableTaskDrag(container, { items, zones, onDrop }) {
    container.querySelectorAll(items).forEach(item => {
      const begin = (startX, startY, isTouch) => {
        const fromZone = item.closest('[data-drop-zone]');
        const rect = item.getBoundingClientRect();
        const ghost = document.createElement('div');
        ghost.className = 'task-drag-ghost';
        ghost.textContent = (item.querySelector('.focus-title, td:nth-child(2)') || item).textContent.trim();
        ghost.style.width = Math.min(rect.width, 360) + 'px';
        document.body.appendChild(ghost);
        document.body.classList.add('task-dragging');
        item.classList.add('drag-source');
        if (isTouch && navigator.vibrate) navigator.vibrate(15);
        const fromKey = fromZone ? fromZone.dataset.dropZone : null;
        let current = null; // Schluessel des Bereichs unter dem Zeiger
        // Ein Bereich kann aus mehreren Elementen bestehen (z.B. alle Tabellenzeilen einer Projekt-Gruppe)
        const highlight = (key, on) => document.querySelectorAll(zones).forEach(z => {
          if (z.dataset.dropZone === key) z.classList.toggle('drop-hover', on);
        });
        const move = (x, y) => {
          ghost.style.transform = `translate(${x + 12}px, ${y + 12}px)`;
          const under = document.elementFromPoint(x, y);
          const zone = under && under.closest(zones);
          const key = zone ? zone.dataset.dropZone : null;
          if (key !== current) {
            if (current) highlight(current, false);
            current = key;
            if (current && current !== fromKey) highlight(current, true);
          }
        };
        move(startX, startY);
        const end = async (cancelled) => {
          ghost.remove();
          document.body.classList.remove('task-dragging');
          item.classList.remove('drag-source');
          if (current) highlight(current, false);
          // Den Klick nach dem Loslassen schlucken, damit nicht das Formular aufgeht
          const swallow = (e) => { e.stopPropagation(); e.preventDefault(); };
          window.addEventListener('click', swallow, true);
          setTimeout(() => window.removeEventListener('click', swallow, true), 0);
          if (!cancelled && current && current !== fromKey) {
            try { await onDrop(+item.dataset.taskRow, current); }
            catch (err) { toast('Verschieben fehlgeschlagen'); }
          }
        };
        return { move, end };
      };

      item.addEventListener('mousedown', (e) => {
        if (e.button !== 0 || e.target.closest('input, button, a')) return;
        const sx = e.clientX, sy = e.clientY;
        let drag = null;
        const onMove = (ev) => {
          if (!drag && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 6) return;
          if (!drag) drag = begin(ev.clientX, ev.clientY, false);
          ev.preventDefault();
          drag.move(ev.clientX, ev.clientY);
        };
        const onUp = () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          if (drag) drag.end(false);
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      });

      item.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1 || e.target.closest('input, button, a')) return;
        const t0 = e.touches[0];
        let lx = t0.clientX, ly = t0.clientY;
        let drag = null;
        const timer = setTimeout(() => { drag = begin(lx, ly, true); }, 400);
        const onMove = (ev) => {
          const t = ev.touches[0];
          lx = t.clientX; ly = t.clientY;
          if (!drag) {
            // Vor dem langen Antippen bewegt = normales Scrollen
            if (Math.hypot(lx - t0.clientX, ly - t0.clientY) > 8) cleanup();
            return;
          }
          ev.preventDefault();
          drag.move(lx, ly);
        };
        const cleanup = (cancelled = true) => {
          clearTimeout(timer);
          item.removeEventListener('touchmove', onMove);
          item.removeEventListener('touchend', onEnd);
          item.removeEventListener('touchcancel', onCancel);
          if (drag) drag.end(cancelled);
          drag = null;
        };
        const onEnd = (ev) => { if (drag) ev.preventDefault(); cleanup(false); };
        const onCancel = () => cleanup(true);
        item.addEventListener('touchmove', onMove, { passive: false });
        item.addEventListener('touchend', onEnd);
        item.addEventListener('touchcancel', onCancel);
      }, { passive: true });
      item.addEventListener('contextmenu', (e) => { if (document.body.classList.contains('task-dragging')) e.preventDefault(); });
    });
  }

  async function toggleTaskDone(id, done) {
    await api(`/api/tasks/${id}`, { method: 'PUT', body: JSON.stringify({ status: done ? 'erledigt' : 'offen' }) });
    await loadTasks();
  }

  // Gruppiert die gefilterten Aufgaben nach Projekt und rendert je Gruppe eine farbige
  // Kopfzeile (mit Anzahl + Ein-/Ausklappen) gefolgt von den Aufgaben-Zeilen.
  function renderTaskList() {
    const container = document.getElementById('task-list');
    const filtered = getFilteredTasks();
    if (!tasks.length) {
      container.innerHTML = '<tr><td colspan="8" class="empty-state">Noch keine Aufgaben angelegt.</td></tr>';
      return;
    }
    if (!filtered.length) {
      container.innerHTML = '<tr><td colspan="8" class="empty-state">Keine Aufgaben passen zu den Filtern.</td></tr>';
      return;
    }

    const groups = new Map(); // key: project id or 'none' -> { project, tasks }
    filtered.forEach(t => {
      const key = t.project ? t.project.id : 'none';
      if (!groups.has(key)) groups.set(key, { project: t.project || null, tasks: [] });
      groups.get(key).tasks.push(t);
    });

    const orderedKeys = [
      ...projects.map(p => p.id).filter(id => groups.has(id)),
      ...(groups.has('none') ? ['none'] : []),
    ];

    container.innerHTML = orderedKeys.map(key => {
      const group = groups.get(key);
      const collapsed = collapsedProjectGroups.has(key);
      const color = group.project ? group.project.color : '#5b6472';
      const name = group.project ? group.project.name : 'Ohne Projekt';
      const rows = collapsed ? '' : sortTasks(group.tasks).map(taskTableRowHtml).join('')
        .replaceAll('<tr class="task-table-row', `<tr data-drop-zone="${key}" class="task-table-row`);
      return `
        <tbody data-group="${key}">
          <tr class="task-group-header ${collapsed ? 'collapsed' : ''}" data-group-toggle="${key}" data-drop-zone="${key}" style="background:${color}33">
            <td colspan="8">
              <div class="tgh-inner">
                <span>${escapeHtml(name)}</span>
                <span class="task-group-count">${group.tasks.length} Aufgabe${group.tasks.length === 1 ? '' : 'n'}</span>
                <span class="task-group-chevron">▾</span>
              </div>
            </td>
          </tr>
          ${rows}
        </tbody>
      `;
    }).join('');

    container.querySelectorAll('[data-group-toggle]').forEach(el => el.addEventListener('click', () => {
      const key = el.dataset.groupToggle;
      if (collapsedProjectGroups.has(key)) collapsedProjectGroups.delete(key);
      else collapsedProjectGroups.add(key);
      renderTaskList();
    }));
    wireTaskRowClicks(container);
    // In eine andere Projekt-Gruppe ziehen = Projekt wechseln, auf "Erledigt" ziehen = erledigt
    enableTaskDrag(container, {
      items: 'tr.task-table-row',
      zones: '#task-list [data-drop-zone], #done-tasks-card[data-drop-zone]',
      onDrop: async (id, zone) => {
        if (zone === 'done') {
          await api(`/api/tasks/${id}`, { method: 'PUT', body: JSON.stringify({ status: 'erledigt' }) });
          toast('Als erledigt markiert');
        } else {
          const body = zone === 'none' ? { clear_project: true } : { project_id: +zone };
          await api(`/api/tasks/${id}`, { method: 'PUT', body: JSON.stringify(body) });
          const p = projects.find(p => p.id === +zone);
          toast(p ? `Verschoben nach „${p.name}“` : 'Projekt entfernt');
        }
        await loadTasks();
      },
    });
  }

  // Eigenes, standardmaessig eingeklapptes Feld fuer erledigte Aufgaben - unabhaengig
  // vom Status-Filter oben, der weiterhin normal funktioniert.
  function renderDoneSection() {
    const done = tasks.filter(t => t.status === 'erledigt');
    const card = document.getElementById('done-tasks-card');
    card.classList.toggle('hidden', done.length === 0);
    document.getElementById('done-tasks-count').textContent = `Erledigt (${done.length})`;
    const container = document.getElementById('done-task-list');
    container.innerHTML = sortTasks(done).map(taskTableRowHtml).join('');
    wireTaskRowClicks(container);
  }
  document.getElementById('done-tasks-toggle').addEventListener('click', () => {
    const table = document.getElementById('done-tasks-table');
    const chevron = document.getElementById('done-tasks-chevron');
    const nowHidden = table.classList.toggle('hidden');
    chevron.classList.toggle('collapsed', nowHidden);
  });

  ['task-filter-search', 'task-filter-person', 'task-filter-project', 'task-filter-status', 'task-filter-priority'].forEach(id => {
    const el = document.getElementById(id);
    const handler = () => {
      taskFilters = {
        search: document.getElementById('task-filter-search').value,
        person: document.getElementById('task-filter-person').value,
        project: document.getElementById('task-filter-project').value,
        status: document.getElementById('task-filter-status').value,
        priority: document.getElementById('task-filter-priority').value,
      };
      renderTaskList();
    };
    el.addEventListener('input', handler);
    el.addEventListener('change', handler);
  });
  // Erweiterte Filter stecken hinter dem "Filter"-Knopf; die Zahl zeigt, wie viele aktiv sind.
  const filterCard = document.querySelector('.filter-bar-card');
  function updateFilterCount() {
    const n = ['person', 'project', 'status', 'priority'].filter(k => taskFilters[k]).length + (taskSort !== 'deadline' ? 1 : 0);
    const el = document.getElementById('task-filter-count');
    el.textContent = n;
    el.classList.toggle('hidden', !n);
  }
  document.getElementById('task-filter-toggle').addEventListener('click', (e) => {
    const open = filterCard.classList.toggle('filters-open');
    e.currentTarget.setAttribute('aria-expanded', String(open));
  });
  ['task-filter-person', 'task-filter-project', 'task-filter-status', 'task-filter-priority', 'task-sort'].forEach(id => {
    document.getElementById(id).addEventListener('change', () => setTimeout(updateFilterCount));
  });
  document.getElementById('task-sort').addEventListener('change', (e) => {
    taskSort = e.target.value;
    renderTaskList();
  });

  function tickElapsedDisplays() {
    document.querySelectorAll('.timer-elapsed').forEach(el => {
      const start = new Date(el.dataset.startIso);
      if (isNaN(start.getTime())) return;
      const diffSec = Math.max(0, Math.floor((Date.now() - start.getTime()) / 1000));
      const h = String(Math.floor(diffSec / 3600)).padStart(2, '0');
      const m = String(Math.floor((diffSec % 3600) / 60)).padStart(2, '0');
      const s = String(diffSec % 60).padStart(2, '0');
      el.textContent = `${h}:${m}:${s}`;
    });
  }
  setInterval(tickElapsedDisplays, 1000);

  function renderTaskTimersInForm(task) {
    const box = document.getElementById('task-timers-in-form');
    if (!task) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    box.classList.remove('hidden');
    box.innerHTML = `<label>Zeiterfassung</label>${renderTaskTimers(task)}`;
    box.querySelectorAll('[data-start-task]').forEach(b => b.addEventListener('click', async () => {
      await startTimer(+b.dataset.startTask, +b.dataset.startPerson);
      const fresh = tasks.find(x => x.id === task.id);
      if (fresh) renderTaskTimersInForm(fresh);
    }));
    box.querySelectorAll('[data-stop]').forEach(b => b.addEventListener('click', async () => {
      await stopTimer(+b.dataset.stop);
      const fresh = tasks.find(x => x.id === task.id);
      if (fresh) renderTaskTimersInForm(fresh);
    }));
    tickElapsedDisplays();
  }

  // Das Detail-Formular (Modal) dient ausschliesslich zum Bearbeiten einer bestehenden
  // Aufgabe. Neue Aufgaben werden ueber die Schnellanlage-Leiste oben angelegt.
  function startEditTask(id) {
    const t = tasks.find(x => x.id === id);
    if (!t) return;
    editingTaskId = id;
    taskIdInput.value = id;
    taskTitleInput.value = t.title;
    taskDescInput.value = t.description || '';
    taskDurationInput.value = t.estimated_minutes || '';
    taskStatusInput.value = t.status;
    taskPriorityInput.value = t.priority || 'mittel';
    taskDueDateInput.value = t.due_date || '';
    taskDueTimeInput.value = t.due_time || '';
    document.getElementById('task-start-date').value = t.start_date || '';
    setSearchableProjectValue('task-project', t.project ? t.project.id : '');
    document.querySelectorAll('#task-people-checkboxes input').forEach(cb => {
      cb.checked = t.people.some(p => p.id === +cb.value);
    });
    document.getElementById('task-form-heading').textContent = 'Aufgabe bearbeiten';
    document.getElementById('task-delete-series-btn').classList.toggle('hidden', !t.recurrence_group);
    document.getElementById('task-delete-series-btn').dataset.group = t.recurrence_group || '';
    renderTaskTimersInForm(t);
    hideEstimateHint();
    taskModalOverlay.classList.remove('hidden');
  }

  function closeTaskModal() {
    editingTaskId = null;
    taskModalOverlay.classList.add('hidden');
    taskForm.reset();
    setSearchableProjectValue('task-project', '');
    document.getElementById('task-delete-series-btn').classList.add('hidden');
  }
  document.getElementById('task-cancel-btn').addEventListener('click', closeTaskModal);
  taskModalOverlay.addEventListener('click', (e) => { if (e.target === taskModalOverlay) closeTaskModal(); });
  document.getElementById('task-delete-btn').addEventListener('click', async () => {
    if (editingTaskId) await deleteTask(editingTaskId);
  });
  document.getElementById('task-delete-series-btn').addEventListener('click', async (e) => {
    const group = e.target.dataset.group;
    if (!group) return;
    if (!confirm('Die gesamte Wiederholungsserie löschen? Das entfernt alle Aufgaben dieser Reihe.')) return;
    await api(`/api/tasks/series/${group}`, { method: 'DELETE' });
    closeTaskModal();
    await loadTasks();
  });

  // ---------- Dauer-Schätzung anhand früherer, ähnlicher Aufgaben ----------
  const estimateHint = document.getElementById('task-estimate-hint');

  function hideEstimateHint() {
    estimateHint.classList.add('hidden');
    estimateHint.innerHTML = '';
  }

  async function fetchEstimate(title) {
    const params = new URLSearchParams({ title });
    if (editingTaskId) params.set('exclude_id', editingTaskId);
    try {
      return await api('/api/tasks/estimate?' + params.toString());
    } catch (e) {
      return { suggested_minutes: null };
    }
  }

  taskTitleInput.addEventListener('input', () => {
    clearTimeout(estimateDebounce);
    const title = taskTitleInput.value.trim();
    if (title.length < 3) { hideEstimateHint(); return; }
    estimateDebounce = setTimeout(async () => {
      const result = await fetchEstimate(title);
      if (!result.suggested_minutes) { hideEstimateHint(); return; }
      const exampleText = result.examples[0] ? ` (z. B. „${escapeHtml(result.examples[0].title)}“: ${fmtDuration(result.examples[0].minutes)})` : '';
      estimateHint.innerHTML = `
        <span>Ähnliche Aufgaben brauchten im Schnitt ${fmtDuration(result.suggested_minutes)}
        · basierend auf ${result.based_on_count} früheren Aufgabe(n)${exampleText}</span>
        <button type="button" id="estimate-apply-btn">Übernehmen</button>
      `;
      estimateHint.classList.remove('hidden');
      document.getElementById('estimate-apply-btn').addEventListener('click', () => {
        taskDurationInput.value = result.suggested_minutes;
        hideEstimateHint();
      });
    }, 350);
  });

  taskForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!editingTaskId) return;
    const person_ids = Array.from(document.querySelectorAll('#task-people-checkboxes input:checked')).map(cb => +cb.value);
    const dueDate = taskDueDateInput.value || null;
    const dueTime = taskDueTimeInput.value || null;
    const projectVal = document.getElementById('task-project').value;
    const payload = {
      title: taskTitleInput.value.trim(),
      description: taskDescInput.value.trim(),
      estimated_minutes: taskDurationInput.value ? +taskDurationInput.value : null,
      status: taskStatusInput.value,
      priority: taskPriorityInput.value,
      due_date: dueDate,
      due_time: dueDate ? dueTime : null,
      clear_due_date: !dueDate,
      start_date: document.getElementById('task-start-date').value || null,
      clear_start_date: !document.getElementById('task-start-date').value,
      project_id: projectVal ? +projectVal : null,
      clear_project: !projectVal,
      person_ids,
    };
    if (!payload.title) return;

    const task = await api(`/api/tasks/${editingTaskId}`, { method: 'PUT', body: JSON.stringify(payload) });

    if (task && dueDate && dueTime) {
      await autoScheduleTask(task, dueDate, dueTime);
    }

    closeTaskModal();
    await loadTasks();
    if (document.getElementById('tab-calendar').classList.contains('active')) await renderCalendar();
  });

  // Schnellanlage-Leiste oben auf der Aufgaben-Seite: legt direkt eine neue Aufgabe an
  // (Projekt, Titel, eine zustaendige Person, Prioritaet, Start, Deadline, Dauer in Minuten).
  // Weitere Details (Beschreibung, mehrere Personen, Uhrzeit, Status) lassen sich danach
  // per Klick auf die Aufgabe im Detail-Formular ergaenzen.
  document.getElementById('qa-recurrence').addEventListener('change', (e) => {
    document.getElementById('qa-recurrence-until').classList.toggle('hidden', e.target.value === 'keine');
  });

  document.getElementById('task-quickadd-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = document.getElementById('qa-title').value.trim();
    if (!title) return;
    const projectVal = document.getElementById('qa-project').value;
    const personVal = document.getElementById('qa-person').value;
    const dueDate = document.getElementById('qa-due-date').value || null;
    const recurrenceType = document.getElementById('qa-recurrence').value;
    const recurrenceUntil = document.getElementById('qa-recurrence-until').value;
    const payload = {
      title,
      project_id: projectVal ? +projectVal : null,
      person_ids: personVal ? [+personVal] : [],
      priority: document.getElementById('qa-priority').value,
      due_date: dueDate,
      estimated_minutes: document.getElementById('qa-duration').value ? +document.getElementById('qa-duration').value : 60,
    };
    if (recurrenceType !== 'keine' && recurrenceUntil) {
      if (!dueDate) { alert('Für eine Wiederholung wird ein Datum als Ausgangspunkt benötigt.'); return; }
      payload.recurrence = { type: recurrenceType, until: recurrenceUntil };
    }
    await api('/api/tasks', { method: 'POST', body: JSON.stringify(payload) });
    document.getElementById('task-quickadd-form').reset();
    setSearchableProjectValue('qa-project', '');
    document.getElementById('qa-priority').value = 'mittel';
    document.getElementById('qa-recurrence-until').classList.add('hidden');
    await loadTasks();
    if (document.getElementById('tab-calendar').classList.contains('active')) await renderCalendar();
  });

  // Legt fuer jede zugeordnete Person einen Kalendertermin an (Datum+Uhrzeit der Aufgabe),
  // Legt fuer jede zugeordnete Person einen Kalendertermin an (Datum+Uhrzeit der Aufgabe),
  // sofern noch keiner existiert. Zeigt bei Bedarf einen Nachtdienst-Hinweis fuer BFD-Personen
  // (rein informativ, blockiert die Anlage nicht).
  async function autoScheduleTask(task, dueDate, dueTime) {
    if (!task.people.length) return;
    const startMin = timeToMinutes(dueTime);
    const endMin = startMin + (task.estimated_minutes || 30);
    const endTime = minutesToTime(endMin);

    let existingOnDate = [];
    try {
      existingOnDate = await api(`/api/calendar?from=${dueDate}&to=${dueDate}`);
    } catch (e) { /* Kalenderabfrage optional - im Zweifel einfach anlegen */ }

    const warnings = [];

    for (const person of task.people) {
      const alreadyExists = existingOnDate.some(ce => ce.task_id === task.id && ce.person_id === person.id);
      if (alreadyExists) continue;
      try {
        await api('/api/calendar', {
          method: 'POST',
          body: JSON.stringify({ task_id: task.id, person_id: person.id, date: dueDate, start_time: dueTime, end_time: endTime }),
        });
      } catch (err) { continue; }

      if (person.contract_type === 'BFD') {
        const nightOverlap = !(endMin <= 1380 && startMin >= 360); // 23:00-06:00
        if (nightOverlap) {
          warnings.push(`${person.name}: Termin überschneidet sich mit der Nachtzeit (23:00–06:00) — bei BFD (pauschal < 26 Jahre) nur in Ausnahmefällen zulässig.`);
        }
      }
    }

    if (warnings.length) alert('Hinweis:\n\n' + warnings.join('\n'));
  }

  async function deleteTask(id) {
    if (!confirm('Aufgabe wirklich löschen? Geplante Kalendertermine dazu werden ebenfalls entfernt.')) return;
    await api(`/api/tasks/${id}`, { method: 'DELETE' });
    closeTaskModal();
    await loadTasks();
    await loadCalendar();
  }

  async function markTaskDone(id) {
    await api(`/api/tasks/${id}`, { method: 'PUT', body: JSON.stringify({ status: 'erledigt' }) });
    await loadTasks();
  }

  function fillTaskSelect() {
    // Feld "Bezug zu Aufgabe" bei der Zeiterfassung wurde entfernt - keine Befuellung mehr noetig.
  }

  // ================= CALENDAR =================
  function visibleDays() {
    if (calendarViewMode === 'day') return [currentDay];
    const days = [];
    for (let i = 0; i < 7; i++) days.push(addDays(currentWeekStart, i));
    return days;
  }
  function dayWidth() {
    if (calendarViewMode === 'day') return DAY_VIEW_WIDTH;
    // Woche soll komplett ohne horizontales Scrollen passen: Breite dynamisch aus dem
    // verfuegbaren Platz berechnen statt eine feste Breite je Tag zu nutzen.
    const container = document.querySelector('.calendar-main-full');
    if (!container) return WEEK_DAY_WIDTH;
    const available = container.clientWidth - 32 /* Innenabstand links+rechts */ - 56 /* Uhrzeit-Spalte */;
    return Math.max(60, Math.floor(available / 7));
  }

  async function loadCalendar() {
    const days = visibleDays();
    const from = isoDate(days[0]);
    const to = isoDate(days[days.length - 1]);
    calendarEntries = await api(`/api/calendar?from=${from}&to=${to}`);
    document.getElementById('ical-export-link').href = `/api/calendar/export.ics?from=${from}&to=${to}`;
  }

  const PRIORITY_RANK_URGENCY = { hoch: 0, mittel: 1, niedrig: 2 };
  // Sortiert Aufgaben nach Dringlichkeit (ueberfaellig zuerst, dann nahende Faelligkeit, dann
  // Prioritaet) - gemeinsam genutzt vom "Dringend"-Bereich und der Aufgaben-Verteilung rund
  // um den Kalender in der Wochenplanung.
  function sortByUrgency(list) {
    const todayIso = isoDate(new Date());
    return [...list].sort((a, b) => {
      const aOverdue = !!a.due_date && a.due_date < todayIso;
      const bOverdue = !!b.due_date && b.due_date < todayIso;
      if (aOverdue !== bOverdue) return aOverdue ? -1 : 1;
      if (a.due_date && b.due_date && a.due_date !== b.due_date) return a.due_date < b.due_date ? -1 : 1;
      if (a.due_date && !b.due_date) return -1;
      if (!a.due_date && b.due_date) return 1;
      return PRIORITY_RANK_URGENCY[a.priority] - PRIORITY_RANK_URGENCY[b.priority];
    });
  }

  function magnetTaskCardHtml(t) {
    const peopleNames = t.people.map(p => p.name).join(', ') || '—';
    const projectHtml = t.project ? `<span class="mc-project" style="color:${t.project.color}">${escapeHtml(t.project.name)}</span>` : '';
    return `
      <div class="magnet-card" draggable="true" data-task-id="${t.id}">
        ${projectHtml}
        <span class="mc-title">${escapeHtml(t.title)}</span>
        <span class="mc-person">${escapeHtml(peopleNames)}</span>
      </div>
    `;
  }

  // Links neben dem Kalender: dringende Aufgaben (gleiches Kriterium wie der "Dringend"-Bereich
  // bei den Aufgaben), rechts: alle uebrigen offenen Aufgaben. Beide Spalten scrollen unabhaengig
  // und sind genauso hoch wie der Kalender in der Mitte.
  // Verbindet die automatische Dringlichkeits-Sortierung mit manuell per Drag&Drop gesetzten
  // Positionen (manual_rank): Aufgaben ohne manual_rank bleiben an ihrer automatischen Position,
  // manuell einsortierte Aufgaben behalten ihren fest gesetzten Platz dazwischen.
  function mergeManualOrder(autoSortedTasks) {
    const withKeys = autoSortedTasks.map((t, i) => ({
      task: t,
      key: (t.manual_rank !== null && t.manual_rank !== undefined) ? t.manual_rank : i * 1000,
    }));
    withKeys.sort((a, b) => a.key - b.key);
    return withKeys;
  }

  let currentUrgentMerged = [];

  function renderTaskPool() {
    // Aufgaben, die in der aktuell sichtbaren Woche bereits einen Kalendertermin haben, sind
    // schon eingeplant und verschwinden aus den beiden Listen - sonst stehen sie doppelt da.
    const scheduledTaskIds = new Set(calendarEntries.map(e => e.task_id));
    const openTasks = tasks.filter(t => t.status !== 'erledigt' && !scheduledTaskIds.has(t.id));
    const soonIso = isoDate(new Date(Date.now() + 7 * 24 * 60 * 60 * 1000));
    const urgentAuto = sortByUrgency(openTasks.filter(t => t.priority === 'hoch' || (t.due_date && t.due_date <= soonIso)));
    const urgentMerged = mergeManualOrder(urgentAuto);
    currentUrgentMerged = urgentMerged;
    const urgent = urgentMerged.map(x => x.task);
    const urgentIds = new Set(urgent.map(t => t.id));
    const other = openTasks.filter(t => !urgentIds.has(t.id));

    document.getElementById('pool-urgent-count').textContent = `(${urgent.length})`;
    document.getElementById('pool-other-count').textContent = `(${other.length})`;

    const urgentZone = document.getElementById('pool-zone-urgent');
    const otherZone = document.getElementById('pool-zone-other');
    urgentZone.innerHTML = urgent.length ? urgent.map(magnetTaskCardHtml).join('') : '<p class="empty-state">Keine dringenden Aufgaben.</p>';
    otherZone.innerHTML = other.length ? other.map(magnetTaskCardHtml).join('') : '<p class="empty-state">Keine weiteren Aufgaben.</p>';

    document.querySelectorAll('.magnet-card').forEach(card => {
      card.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('application/json', JSON.stringify({ type: 'schedule', taskId: +card.dataset.taskId }));
        e.dataTransfer.effectAllowed = 'copy';
      });
      // Tippen (Touch-Alternative zum Ziehen): Aufgabe auswaehlen, dann Zielort antippen.
      // Ist bereits ein VERSCHIEBEN-Vorgang aktiv, zaehlt ein Tipp auf irgendeine Karte hier
      // als "in diese Liste verschieben" (= Termin entfernen), nicht als neue Auswahl.
      card.addEventListener('click', async (e) => {
        const taskId = +card.dataset.taskId;
        if (tapSelectedPayload && tapSelectedPayload.type === 'move') {
          e.stopPropagation();
          await applyTapUnschedule();
          return;
        }
        if (tapSelectedPayload && tapSelectedPayload.type === 'schedule' && tapSelectedPayload.taskId === taskId) {
          clearTapSelection();
          return;
        }
        const task = tasks.find(t => t.id === taskId);
        startTapSelection({ type: 'schedule', taskId }, task ? task.title : 'Aufgabe');
      });
    });
  }

  // Manuelles Umsortieren innerhalb "Dringend" per Drag&Drop: beim Ablegen wird anhand der
  // Maus-Position die Einfuegestelle bestimmt und eine manual_rank zwischen den Nachbar-Werten
  // gesetzt (Bruch-Indexierung) - die automatische Sortierung bleibt fuer alle anderen bestehen.
  // Wird nur EINMAL eingerichtet (nicht bei jedem renderTaskPool), liest aber immer den
  // aktuellen Stand ueber currentUrgentMerged.
  // Entfernt einen Kalendertermin bzw. das Faelligkeitsdatum eines Ganztaegig-Chips, wenn er auf
  // eine der beiden Aufgaben-Spalten (Dringend/Weitere Aufgaben) gezogen wird. Gibt true zurueck,
  // wenn das Payload so behandelt wurde (und die Aufrufer-Funktion sich um renderTaskPool() kuemmern muss).
  async function unscheduleFromDropPayload(payload) {
    if (payload.type === 'move') {
      const entry = calendarEntries.find(en => en.id === payload.entryId);
      if (!entry) return false;
      const group = calendarEntries.filter(e2 =>
        e2.task_id === entry.task_id && e2.date === entry.date &&
        e2.start_time === entry.start_time && e2.end_time === entry.end_time
      );
      await Promise.all(group.map(e2 => api(`/api/calendar/${e2.id}`, { method: 'DELETE' })));
      await loadCalendar();
      renderAllDayRow();
      renderCalendarEntries();
      renderCalendarMobileList();
      return true;
    }
    if (payload.type === 'schedule' && payload.source === 'allday') {
      await api(`/api/tasks/${payload.taskId}`, { method: 'PUT', body: JSON.stringify({ clear_due_date: true }) });
      await loadTasks();
      renderAllDayRow();
      return true;
    }
    return false;
  }

  function setupUrgentReorder() {
    const zone = document.getElementById('pool-zone-urgent');
    if (!zone) return;

    zone.addEventListener('dragover', (e) => e.preventDefault());

    zone.addEventListener('drop', async (e) => {
      e.preventDefault();
      let payload;
      try { payload = JSON.parse(e.dataTransfer.getData('application/json')); } catch (err) { return; }
      if (!payload) return;

      if (payload.type === 'move' || (payload.type === 'schedule' && payload.source === 'allday')) {
        // Auf "Dringend" abgelegt: Termin/Faelligkeitsdatum entfernen UND Prioritaet auf "hoch"
        // setzen, damit die Aufgabe tatsaechlich dort landet statt automatisch bei "Weitere
        // Aufgaben" zu verschwinden (Dringend-Zugehoerigkeit richtet sich nach Prioritaet/Termin).
        const taskId = payload.type === 'move'
          ? (calendarEntries.find(en => en.id === payload.entryId) || {}).task_id
          : payload.taskId;
        const unscheduled = await unscheduleFromDropPayload(payload);
        if (unscheduled && taskId) {
          await api(`/api/tasks/${taskId}`, { method: 'PUT', body: JSON.stringify({ priority: 'hoch' }) });
          await loadTasks();
        }
        if (unscheduled) { renderTaskPool(); return; }
      }
      if (payload.type !== 'schedule') return;

      const draggedId = payload.taskId;
      const isAlreadyInUrgent = currentUrgentMerged.some(x => x.task.id === draggedId);
      if (!isAlreadyInUrgent) return; // von ausserhalb (z.B. Weitere Aufgaben) -> kein Reorder hier

      const cards = [...zone.querySelectorAll('.magnet-card')];
      let insertIndex = cards.length;
      for (let i = 0; i < cards.length; i++) {
        const rect = cards[i].getBoundingClientRect();
        if (e.clientY < rect.top + rect.height / 2) { insertIndex = i; break; }
      }
      const draggedCurrentIndex = currentUrgentMerged.findIndex(x => x.task.id === draggedId);
      const remaining = currentUrgentMerged.filter(x => x.task.id !== draggedId);
      let adjIndex = insertIndex;
      if (draggedCurrentIndex !== -1 && draggedCurrentIndex < insertIndex) adjIndex -= 1;
      const before = remaining[adjIndex - 1];
      const after = remaining[adjIndex];
      let newRank;
      if (!before && !after) newRank = 0;
      else if (!before) newRank = after.key - 1000;
      else if (!after) newRank = before.key + 1000;
      else newRank = (before.key + after.key) / 2;

      await api(`/api/tasks/${draggedId}`, { method: 'PUT', body: JSON.stringify({ manual_rank: newRank }) });
      const task = tasks.find(t => t.id === draggedId);
      if (task) task.manual_rank = newRank;
      renderTaskPool();
    });

    // Tippen (Touch-Alternative): ein per "Verschieben" ausgewaehlter Termin landet hier als
    // dringende Aufgabe (gleiche Wirkung wie das Ablegen per Drag&Drop oben).
    zone.addEventListener('click', async (e) => {
      if (e.target !== zone) return; // Klicks auf Karten haben ihren eigenen Handler
      if (!tapSelectedPayload || tapSelectedPayload.type !== 'move') return;
      const payload = tapSelectedPayload;
      const taskId = (calendarEntries.find(en => en.id === payload.entryId) || {}).task_id;
      clearTapSelection();
      const unscheduled = await unscheduleFromDropPayload(payload);
      if (unscheduled && taskId) {
        await api(`/api/tasks/${taskId}`, { method: 'PUT', body: JSON.stringify({ priority: 'hoch' }) });
        await loadTasks();
      }
      if (unscheduled) renderTaskPool();
    });
  }

  // Erlaubt, einen Termin aus dem Zeitraster oder einen Ganztaegig-Chip auf "Weitere Aufgaben"
  // zu ziehen: entfernt den hinterlegten Termin (bzw. das Faelligkeitsdatum), die Aufgabe wird
  // wieder unverplant und taucht in der Aufgaben-Uebersicht auf.
  function setupPoolOtherDropTarget() {
    const zone = document.getElementById('pool-zone-other');
    if (!zone) return;
    zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('drag-over'); });
    zone.addEventListener('dragleave', () => zone.classList.remove('drag-over'));
    zone.addEventListener('drop', async (e) => {
      e.preventDefault();
      zone.classList.remove('drag-over');
      let payload;
      try { payload = JSON.parse(e.dataTransfer.getData('application/json')); } catch (err) { return; }
      if (!payload) return;
      if (await unscheduleFromDropPayload(payload)) renderTaskPool();
    });
    // Tippen auf leere Flaeche der Zone (nicht auf eine Karte, die hat ihren eigenen Handler).
    zone.addEventListener('click', async () => {
      if (tapSelectedPayload && tapSelectedPayload.type === 'move') await applyTapUnschedule();
    });
  }

  function renderCalendarGrid() {
    const days = visibleDays();
    const dw = dayWidth();

    // Kopfzeile mit Wochentagen ausserhalb des scrollbaren Bereichs, damit sie beim
    // Scrollen im Zeitraster (z.B. zur 9-Uhr-Hauptansicht) sichtbar bleibt.
    const header = document.getElementById('calendar-header-row');
    header.innerHTML = '';
    header.style.gridTemplateColumns = `56px repeat(${days.length}, ${dw}px)`;
    header.style.width = (56 + days.length * dw) + 'px';
    const corner = document.createElement('div');
    corner.className = 'cal-head';
    header.appendChild(corner);
    days.forEach(d => {
      const head = document.createElement('div');
      head.className = 'cal-head';
      head.innerHTML = `${DAY_NAMES[d.getDay() === 0 ? 6 : d.getDay() - 1]}<div class="cal-head-date">${fmtDateLabel(d)}</div>`;
      header.appendChild(head);
    });

    const grid = document.getElementById('calendar-grid');
    grid.innerHTML = '';
    grid.style.gridTemplateColumns = `56px repeat(${days.length}, ${dw}px)`;
    grid.style.width = (56 + days.length * dw) + 'px';

    for (let s = 0; s < SLOTS_PER_DAY; s++) {
      const isHour = (s % (60 / SLOT_MINUTES)) === 0;
      const label = document.createElement('div');
      label.className = 'cal-time-label';
      label.textContent = isHour ? slotIndexToTime(s) : '';
      grid.appendChild(label);

      days.forEach(d => {
        const cell = document.createElement('div');
        cell.className = 'cal-cell' + (isHour ? ' hour-mark' : '');
        cell.style.width = dw + 'px';
        cell.dataset.date = isoDate(d);
        cell.dataset.slot = s;
        attachDropHandlers(cell);
        grid.appendChild(cell);
      });
    }

    const days0 = days[0], daysN = days[days.length - 1];
    document.getElementById('week-label').textContent = calendarViewMode === 'day'
      ? `${DAY_NAMES[days0.getDay() === 0 ? 6 : days0.getDay() - 1]}, ${fmtDateLabel(days0)}`
      : `${fmtDateLabel(days0)} – ${fmtDateLabel(daysN)}`;
  }

  // Aufgaben mit Fälligkeitsdatum an diesem Tag, die (noch) keinen Kalendertermin an diesem Tag haben
  function allDayTasksForDate(dateIso) {
    return tasks.filter(t =>
      t.due_date === dateIso &&
      t.status !== 'erledigt' &&
      !calendarEntries.some(ce => ce.task_id === t.id && ce.date === dateIso)
    );
  }

  function renderAllDayRow() {
    const row = document.getElementById('calendar-allday-grid');
    const days = visibleDays();
    const dw = dayWidth();
    row.style.gridTemplateColumns = `56px repeat(${days.length}, ${dw}px)`;
    row.style.width = (56 + days.length * dw) + 'px';
    row.innerHTML = '';

    const label = document.createElement('div');
    label.className = 'cal-allday-label';
    label.textContent = 'Ganztägig';
    row.appendChild(label);

    days.forEach(d => {
      const dateIso = isoDate(d);
      const cell = document.createElement('div');
      cell.className = 'cal-allday-cell';
      cell.style.width = dw + 'px';
      allDayTasksForDate(dateIso).forEach(t => {
        const chip = document.createElement('div');
        chip.className = 'cal-allday-chip';
        chip.textContent = t.title;
        chip.style.background = (t.people[0] && t.people[0].color) || '#8a8d90';
        chip.title = t.title + ' — auf eine Uhrzeit ziehen, um sie dort einzuplanen';
        chip.draggable = true;
        chip.addEventListener('click', () => startEditTask(t.id));
        chip.addEventListener('dragstart', (e) => {
          e.dataTransfer.setData('application/json', JSON.stringify({ type: 'schedule', taskId: t.id, source: 'allday' }));
          e.dataTransfer.effectAllowed = 'copy';
        });
        cell.appendChild(chip);
      });

      // Erlaubt, einen bereits verplanten Termin aus dem Zeitraster wieder zurueck in die
      // Ganztaegig-Zeile zu ziehen: entfernt die konkrete Uhrzeit, Aufgabe erscheint danach
      // ganztaegig an dem Tag, auf den gezogen wurde.
      cell.addEventListener('dragover', (e) => { e.preventDefault(); cell.classList.add('drag-over'); });
      cell.addEventListener('dragleave', () => cell.classList.remove('drag-over'));
      cell.addEventListener('drop', async (e) => {
        e.preventDefault();
        cell.classList.remove('drag-over');
        let payload;
        try { payload = JSON.parse(e.dataTransfer.getData('application/json')); } catch (err) { return; }
        if (!payload || payload.type !== 'move') return;
        const entry = calendarEntries.find(en => en.id === payload.entryId);
        if (!entry) return;
        await api(`/api/calendar/${entry.id}`, { method: 'DELETE' });
        await api(`/api/tasks/${entry.task_id}`, { method: 'PUT', body: JSON.stringify({ due_date: dateIso, due_time: null }) });
        await loadTasks();
        await loadCalendar();
        renderAllDayRow();
        renderCalendarEntries();
        renderCalendarMobileList();
      });

      row.appendChild(cell);
    });
  }

  // ---------- Tippen-statt-Ziehen: Touch-Alternative zum Drag & Drop ----------
  // Auf Touch-Geraeten funktioniert natives HTML5-Drag&Drop nicht. Als Alternative: Aufgabe/
  // Termin antippen zum Auswaehlen, dann den Zielort antippen (Zeitzelle oder Dringend/Weitere
  // Aufgaben). Nutzt dieselbe Payload-Form wie beim Ziehen, damit die Zielort-Logik geteilt wird.
  let tapSelectedPayload = null;
  const tapBanner = document.getElementById('tap-schedule-banner');

  function startTapSelection(payload, label) {
    tapSelectedPayload = payload;
    document.getElementById('tap-schedule-banner-text').textContent = `${label} ausgewählt — jetzt eine Uhrzeit im Kalender oder "Dringend"/"Weitere Aufgaben" antippen.`;
    tapBanner.classList.remove('hidden');
  }
  function clearTapSelection() {
    tapSelectedPayload = null;
    tapBanner.classList.add('hidden');
  }
  document.getElementById('tap-schedule-cancel').addEventListener('click', clearTapSelection);

  async function applyTapTarget(dateIso, slotIndex) {
    const payload = tapSelectedPayload;
    if (!payload) return false;
    clearTapSelection();
    if (payload.type === 'schedule') {
      openScheduleModal(payload.taskId, dateIso, slotIndex);
    } else if (payload.type === 'move') {
      const entry = calendarEntries.find(en => en.id === payload.entryId);
      if (!entry) return true;
      const durationMin = timeToMinutes(entry.end_time) - timeToMinutes(entry.start_time);
      const newStart = slotIndexToTime(slotIndex);
      const newEnd = minutesToTime(timeToMinutes(newStart) + durationMin);
      await api(`/api/calendar/${entry.id}`, {
        method: 'PUT',
        body: JSON.stringify({ date: dateIso, start_time: newStart, end_time: newEnd }),
      });
      await loadCalendar();
      renderCalendarEntries();
      renderCalendarMobileList();
    }
    return true;
  }

  // Variante fuer die mobile Listenansicht (kein Zeitraster, nur Tage): bei "schedule" oeffnet
  // sich das Einplanungs-Fenster mit dem angetippten Tag (Uhrzeit dort waehlen); bei "move"
  // bleibt die bisherige Uhrzeit erhalten, nur der Tag aendert sich.
  async function applyTapTargetDate(dateIso) {
    const payload = tapSelectedPayload;
    if (!payload) return false;
    clearTapSelection();
    if (payload.type === 'schedule') {
      const defaultSlot = Math.round(((9 - START_HOUR) * 60) / SLOT_MINUTES); // 09:00 als Vorschlag
      openScheduleModal(payload.taskId, dateIso, defaultSlot);
    } else if (payload.type === 'move') {
      const entry = calendarEntries.find(en => en.id === payload.entryId);
      if (!entry) return true;
      await api(`/api/calendar/${entry.id}`, { method: 'PUT', body: JSON.stringify({ date: dateIso }) });
      await loadCalendar();
      renderCalendarEntries();
      renderCalendarMobileList();
    }
    return true;
  }

  async function applyTapUnschedule() {
    const payload = tapSelectedPayload;
    if (!payload) return false;
    clearTapSelection();
    if (await unscheduleFromDropPayload(payload)) renderTaskPool();
    return true;
  }

  function attachDropHandlers(cell) {
    cell.addEventListener('dragover', (e) => { e.preventDefault(); cell.classList.add('drag-over'); });
    cell.addEventListener('dragleave', () => cell.classList.remove('drag-over'));
    cell.addEventListener('drop', async (e) => {
      e.preventDefault();
      cell.classList.remove('drag-over');
      await handleCalendarDrop(e, cell.dataset.date, +cell.dataset.slot);
    });
    // Klick: wenn gerade eine Aufgabe/ein Termin per Antippen ausgewaehlt ist, hierher
    // einplanen/verschieben - sonst wie gehabt eine neue Aufgabe an dieser Zeitzelle anlegen.
    cell.addEventListener('click', async () => {
      if (tapSelectedPayload) { await applyTapTarget(cell.dataset.date, +cell.dataset.slot); return; }
      openQuickCreateModal(cell.dataset.date, +cell.dataset.slot);
    });
  }

  // Gemeinsame Drop-Logik, sowohl von leeren Zeitzellen als auch von bereits belegten
  // Terminen aus aufrufbar - damit sich auch bei einer Zeitüberschneidung noch ein
  // weiterer Termin (z.B. fuer eine andere Person) daneben anlegen laesst.
  async function handleCalendarDrop(e, dateIso, slotIndex) {
    let payload;
    try { payload = JSON.parse(e.dataTransfer.getData('application/json')); } catch (err) { return; }
    if (!payload) return;

    if (payload.type === 'schedule') {
      openScheduleModal(payload.taskId, dateIso, slotIndex);
    } else if (payload.type === 'move') {
      const entry = calendarEntries.find(en => en.id === payload.entryId);
      if (!entry) return;
      // Immer die exakte Maus-Y-Position auswerten (statt der Zellen-Slot-Nummer) und dabei
      // den Greif-Versatz abziehen, damit der Termin exakt dort einrastet, wo sein Anfang
      // tatsaechlich abgelegt wurde - unabhaengig davon, wo innerhalb des Termins gegriffen wurde.
      const grabOffsetSlots = Math.round((payload.grabOffsetY || 0) / SLOT_HEIGHT);
      const preciseSlot = Math.max(0, Math.min(SLOTS_PER_DAY - 1, slotFromOverlayY(e.clientY) - grabOffsetSlots));
      const durationMin = timeToMinutes(entry.end_time) - timeToMinutes(entry.start_time);
      const newStart = slotIndexToTime(preciseSlot);
      const newEnd = minutesToTime(timeToMinutes(newStart) + durationMin);
      await api(`/api/calendar/${entry.id}`, {
        method: 'PUT',
        body: JSON.stringify({ date: dateIso, start_time: newStart, end_time: newEnd }),
      });
      await loadCalendar();
      renderCalendarEntries();
    }
  }

  // Rechnet aus einer Maus-Y-Position innerhalb der Termin-Ebene den zugehoerigen Zeit-Slot aus -
  // wird gebraucht, damit ein Drop direkt auf einem bestehenden Termin (statt auf freier Flaeche)
  // trotzdem funktioniert und nicht vom bereits liegenden Termin blockiert wird.
  function slotFromOverlayY(clientY) {
    const overlay = document.getElementById('calendar-entries-overlay');
    const rect = overlay.getBoundingClientRect();
    const relY = clientY - rect.top;
    return Math.max(0, Math.min(SLOTS_PER_DAY - 1, Math.floor(relY / SLOT_HEIGHT)));
  }

  // Weist ueberlappenden Terminen an einem Tag Spalten zu (wie bei Google Kalender),
  // damit mehrere Termine zur gleichen Zeit nebeneinander statt uebereinander liegen -
  // wichtig, wenn mehrere Personen zeitgleich an unterschiedlichen Aufgaben arbeiten.
  function layoutOverlappingEntries(dayEntries) {
    const sorted = [...dayEntries].sort((a, b) => timeToMinutes(a.start_time) - timeToMinutes(b.start_time));
    let group = [];
    let groupEnd = -1;
    const groups = [];

    sorted.forEach(entry => {
      const start = timeToMinutes(entry.start_time);
      const end = timeToMinutes(entry.end_time);
      if (group.length && start >= groupEnd) {
        groups.push(group);
        group = [];
        groupEnd = -1;
      }
      group.push(entry);
      groupEnd = Math.max(groupEnd, end);
    });
    if (group.length) groups.push(group);

    const positioned = [];
    groups.forEach(g => {
      const columnEnds = []; // letztes Ende je Spalte
      g.forEach(entry => {
        const start = timeToMinutes(entry.start_time);
        const end = timeToMinutes(entry.end_time);
        let col = columnEnds.findIndex(colEnd => colEnd <= start);
        if (col === -1) { col = columnEnds.length; columnEnds.push(end); }
        else columnEnds[col] = end;
        positioned.push({ entry, col });
      });
      positioned.filter(p => g.includes(p.entry)).forEach(p => { p.groupColumns = columnEnds.length; });
    });
    return positioned;
  }

  // Fasst Termine zusammen, die zur selben Aufgabe, demselben Tag und derselben Uhrzeit
  // gehoeren (mehrere Personen am selben Termin) - werden als EIN mehrfarbiger Balken
  // dargestellt statt sich die Spaltenbreite mit schmalen Einzel-Terminen zu teilen.
  function groupSameSlotEntries(dayEntries) {
    const groups = new Map();
    dayEntries.forEach(e => {
      const key = `${e.task_id}|${e.start_time}|${e.end_time}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(e);
    });
    return [...groups.values()];
  }

  function renderCalendarEntries() {
    const overlay = document.getElementById('calendar-entries-overlay');
    overlay.innerHTML = '';
    overlay.style.height = (SLOTS_PER_DAY * SLOT_HEIGHT) + 'px';
    const days = visibleDays();
    const dw = dayWidth();
    overlay.style.width = (days.length * dw) + 'px';

    const dayIso = days.map(isoDate);

    dayIso.forEach((iso, dayIdx) => {
      const dayEntries = calendarEntries.filter(e => e.date === iso);
      const slotGroups = groupSameSlotEntries(dayEntries);
      // layoutOverlappingEntries arbeitet mit dem jeweils ersten Eintrag jeder Gruppe als
      // Stellvertreter fuer Start-/Endzeit, damit sich mehrpersonige Termine wie ein Block
      // verhalten statt in mehrere schmale Spalten aufgeteilt zu werden.
      const representatives = slotGroups.map(g => g[0]);
      const positioned = layoutOverlappingEntries(representatives);
      const groupByRepId = new Map(slotGroups.map(g => [g[0].id, g]));

      positioned.forEach(({ entry, col, groupColumns }) => {
        const group = groupByRepId.get(entry.id);
        const startMin = timeToMinutes(entry.start_time) - START_HOUR * 60;
        const endMin = timeToMinutes(entry.end_time) - START_HOUR * 60;
        if (endMin <= 0 || startMin >= SLOTS_PER_DAY * SLOT_MINUTES) return;
        const top = Math.max(0, (startMin / SLOT_MINUTES) * SLOT_HEIGHT);
        const height = Math.max(SLOT_HEIGHT - 2, ((endMin - startMin) / SLOT_MINUTES) * SLOT_HEIGHT - 2);
        const colWidth = dw / groupColumns;

        const el = document.createElement('div');
        const anyDone = group.some(e => e.task_status === 'erledigt');
        el.className = 'cal-entry' + (anyDone ? ' done' : '');
        el.draggable = true;
        el.dataset.entryId = entry.id;
        el.style.top = top + 'px';
        el.style.height = height + 'px';
        el.style.left = (dayIdx * dw + col * colWidth + 2) + 'px';
        el.style.width = (colWidth - 4) + 'px';

        const colors = group.slice(0, 3).map(e => e.person_color || '#4f46e5');
        if (colors.length === 1) {
          el.style.background = colors[0];
        } else {
          const stripe = 100 / colors.length;
          const stops = colors.map((c, i) => `${c} ${i * stripe}%, ${c} ${(i + 1) * stripe}%`).join(', ');
          el.style.background = `linear-gradient(to right, ${stops})`;
        }

        const peopleNames = group.map(e => e.person_name).join(', ');
        const timeLabel = `${entry.start_time.slice(0, 5)}–${entry.end_time.slice(0, 5)} · ${peopleNames}`;
        const titleWithProject = entry.project_name ? `${entry.project_name}: ${entry.task_title}` : entry.task_title;
        el.dataset.tooltip = `${titleWithProject}\n${timeLabel}`;
        const anyDoneForCheckbox = group.some(e => e.task_status === 'erledigt');
        el.innerHTML = `
          <div class="ce-content">
            <label class="ce-done-check" title="Als erledigt markieren">
              <input type="checkbox" class="ce-done-checkbox" ${anyDoneForCheckbox ? 'checked' : ''}>
            </label>
            <div class="ce-title">${entry.project_name ? `<span class="cal-entry-project">${escapeHtml(entry.project_name)}:</span> ` : ''}${escapeHtml(entry.task_title)}</div>
            <div class="ce-time">${escapeHtml(timeLabel)}</div>
          </div>
          <div class="ce-resize-handle" data-resize="${entry.id}"></div>
        `;

        const doneCheckbox = el.querySelector('.ce-done-checkbox');
        doneCheckbox.addEventListener('click', (ev) => ev.stopPropagation());
        doneCheckbox.addEventListener('change', async (ev) => {
          ev.stopPropagation();
          await toggleTaskDone(entry.task_id, doneCheckbox.checked);
        });

        let suppressClick = false;

        el.addEventListener('dragstart', (e) => {
          // Position innerhalb des Termins merken, an der er gegriffen wurde - sonst landet
          // er beim Ablegen leicht verschoben (Versatz zwischen Mausposition und Terminanfang).
          const grabOffsetY = e.clientY - el.getBoundingClientRect().top;
          e.dataTransfer.setData('application/json', JSON.stringify({ type: 'move', entryId: entry.id, grabOffsetY }));
          e.dataTransfer.effectAllowed = 'move';
          el.classList.add('dragging-source');
        });
        el.addEventListener('dragend', () => el.classList.remove('dragging-source'));

        // Drop direkt auf einem bestehenden Termin muss trotzdem funktionieren, damit sich
        // ein weiterer Termin zur gleichen Zeit daneben anlegen laesst (nicht blockiert sein).
        el.addEventListener('dragover', (e) => { e.preventDefault(); el.classList.add('drag-over'); });
        el.addEventListener('dragleave', () => el.classList.remove('drag-over'));
        el.addEventListener('drop', async (e) => {
          e.preventDefault();
          e.stopPropagation();
          el.classList.remove('drag-over');
          await handleCalendarDrop(e, iso, slotFromOverlayY(e.clientY));
        });

        el.addEventListener('click', (e) => {
          e.stopPropagation();
          if (suppressClick) { suppressClick = false; return; }
          openEntryMenu(group);
        });

        const handle = el.querySelector('.ce-resize-handle');
        handle.addEventListener('mousedown', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          suppressClick = true;
          el.draggable = false;
          el.classList.add('resizing');
          const startY = ev.clientY;
          const startHeight = el.offsetHeight;

          function onMouseMove(mv) {
            const deltaSlots = Math.round((mv.clientY - startY) / SLOT_HEIGHT);
            const newHeight = Math.max(SLOT_HEIGHT - 2, startHeight + deltaSlots * SLOT_HEIGHT);
            el.style.height = newHeight + 'px';
          }
          async function onMouseUp() {
            document.removeEventListener('mousemove', onMouseMove);
            document.removeEventListener('mouseup', onMouseUp);
            el.classList.remove('resizing');
            el.draggable = true;
            const finalHeight = el.offsetHeight;
            const slotsSpan = Math.max(1, Math.round((finalHeight + 2) / SLOT_HEIGHT));
            const newEndMin = timeToMinutes(entry.start_time) + slotsSpan * SLOT_MINUTES;
            const newEnd = minutesToTime(newEndMin);
            if (newEnd !== entry.end_time) {
              // Bei mehrpersonigen Terminen alle zugehoerigen Eintraege gemeinsam verlaengern/kuerzen.
              await Promise.all(group.map(e => api(`/api/calendar/${e.id}`, { method: 'PUT', body: JSON.stringify({ end_time: newEnd }) })));
              await loadCalendar();
            }
            renderCalendarEntries();
          }
          document.addEventListener('mousemove', onMouseMove);
          document.addEventListener('mouseup', onMouseUp);
        });

        overlay.appendChild(el);
      });
    });
  }

  async function renderCalendar() {
    renderCalendarGrid();
    await loadCalendar();
    renderTaskPool();
    renderAllDayRow();
    renderCalendarEntries();
    renderCalendarMobileList();
    scrollCalendarToMainView();
  }

  // Zeigt beim Oeffnen/Neuladen standardmaessig 9-20 Uhr an (Hauptzeitfenster), Rest per
  // Scrollen erreichbar - vermeidet, dass man immer erst zur relevanten Zeit scrollen muss.
  function scrollCalendarToMainView() {
    const wrap = document.querySelector('.calendar-grid-wrap');
    if (!wrap) return;
    const offsetMinutes = (MAIN_VIEW_START_HOUR - START_HOUR) * 60;
    wrap.scrollTop = (offsetMinutes / SLOT_MINUTES) * SLOT_HEIGHT;
  }

  const DE_WEEKDAY_LONG = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];

  // Einfache chronologische Tagesliste fuer die mobile Ansicht (statt Raster-Kalender,
  // der auf schmalen Bildschirmen abgeschnitten wird). Nutzt dieselben Daten wie das Raster.
  function renderCalendarMobileList() {
    const container = document.getElementById('calendar-mobile-list');
    const days = visibleDays();
    const dayIso = days.map(isoDate);

    const html = dayIso.map(iso => {
      const dayEntries = calendarEntries
        .filter(e => e.date === iso)
        .sort((a, b) => timeToMinutes(a.start_time) - timeToMinutes(b.start_time));
      const d = new Date(iso);
      const heading = `${DE_WEEKDAY_LONG[d.getDay()]}, ${fmtDateDE(iso)}`;
      const rows = dayEntries.length
        ? dayEntries.map(e => `
            <div class="cml-entry ${e.task_status === 'erledigt' ? 'done' : ''}" data-cml-entry="${e.id}">
              <span class="cml-entry-color" style="background:${e.person_color || '#4f46e5'}"></span>
              <span class="cml-entry-time">${e.start_time.slice(0, 5)}–${e.end_time.slice(0, 5)}</span>
              <span class="cml-entry-body">
                <span class="cml-entry-title">${e.project_name ? `<span class="cml-project-tag" style="color:${e.project_color}">${escapeHtml(e.project_name)}:</span> ` : ''}${escapeHtml(e.task_title)}</span>
                <span class="cml-entry-person">${escapeHtml(e.person_name)}</span>
              </span>
            </div>
          `).join('')
        : '<p class="empty-state">Keine Termine.</p>';
      return `<div class="cml-day"><div class="cml-day-heading" data-cml-day-target="${iso}">${heading}</div>${rows}</div>`;
    }).join('');

    container.innerHTML = html;
    container.querySelectorAll('[data-cml-day-target]').forEach(el => {
      el.addEventListener('click', async () => {
        if (!tapSelectedPayload) return;
        await applyTapTargetDate(el.dataset.cmlDayTarget);
      });
    });
    container.querySelectorAll('[data-cml-entry]').forEach(el => {
      const entry = calendarEntries.find(e => e.id === +el.dataset.cmlEntry);
      if (entry) el.addEventListener('click', () => {
        const group = calendarEntries.filter(e =>
          e.task_id === entry.task_id && e.date === entry.date &&
          e.start_time === entry.start_time && e.end_time === entry.end_time
        );
        openEntryMenu(group);
      });
    });
  }

  document.getElementById('week-prev').addEventListener('click', async () => {
    if (calendarViewMode === 'day') currentDay = addDays(currentDay, -1);
    else currentWeekStart = addDays(currentWeekStart, -7);
    await renderCalendar();
  });
  document.getElementById('week-next').addEventListener('click', async () => {
    if (calendarViewMode === 'day') currentDay = addDays(currentDay, 1);
    else currentWeekStart = addDays(currentWeekStart, 7);
    await renderCalendar();
  });
  document.getElementById('view-week-btn').addEventListener('click', async () => {
    calendarViewMode = 'week';
    document.getElementById('view-week-btn').classList.add('active');
    document.getElementById('view-day-btn').classList.remove('active');
    await renderCalendar();
  });
  document.getElementById('view-day-btn').addEventListener('click', async () => {
    calendarViewMode = 'day';
    currentDay = new Date();
    document.getElementById('view-day-btn').classList.add('active');
    document.getElementById('view-week-btn').classList.remove('active');
    await renderCalendar();
  });

  // ---------- Schedule modal (Neuplanung aus Pool) ----------
  const modalOverlay = document.getElementById('modal-overlay');
  const modalBody = document.getElementById('modal-body');
  const modalConfirm = document.getElementById('modal-confirm');
  const modalCancel = document.getElementById('modal-cancel');

  function openScheduleModal(taskId, date, slotIndex) {
    const task = tasks.find(t => t.id === taskId);
    if (!task) return;
    const startTime = slotIndexToTime(slotIndex);
    const endMinutes = timeToMinutes(startTime) + (task.estimated_minutes || 30);
    const endTime = minutesToTime(endMinutes);

    const peopleOptions = (task.people.length ? task.people : people.filter(p => p.active))
      .map(p => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('');
    modalBody.innerHTML = `
      <label>Aufgabe<br><strong>${escapeHtml(task.title)}</strong></label>
      <label>Datum <input type="date" id="modal-date" value="${date}"></label>
      <label>Enddatum (optional, für mehrtägige Termine) <input type="date" id="modal-end-date" value="${date}"></label>
      <label>Start <input type="time" id="modal-start" value="${startTime}"></label>
      <label>Ende <input type="time" id="modal-end" value="${endTime}"></label>
      <label>Person
        <select id="modal-person">${peopleOptions || '<option value="">— keine Person angelegt —</option>'}</select>
      </label>
      <label>Projekt
        <div class="searchable-select-wrap"><input type="text" id="modal-project-search" placeholder="Projekt suchen..." autocomplete="off"><input type="hidden" id="modal-project"></div>
      </label>
      <p class="hint">Bei mehrtägigen Terminen gilt dieselbe Uhrzeit an jedem Tag im Zeitraum.</p>
    `;
    initSearchableProjectPicker('modal-project-search', 'modal-project', task.project ? task.project.id : '');
    pendingDrop = { taskId };
    modalOverlay.classList.remove('hidden');
  }

  function closeModal() {
    modalOverlay.classList.add('hidden');
    pendingDrop = null;
  }
  modalCancel.addEventListener('click', closeModal);
  modalOverlay.addEventListener('click', (e) => { if (e.target === modalOverlay) closeModal(); });

  modalConfirm.addEventListener('click', async () => {
    if (!pendingDrop) return;
    const date = document.getElementById('modal-date').value;
    const endDateField = document.getElementById('modal-end-date');
    const end_date = endDateField ? endDateField.value : null;
    const start_time = document.getElementById('modal-start').value;
    const end_time = document.getElementById('modal-end').value;
    const person_id = +document.getElementById('modal-person').value;
    if (!date || !start_time || !end_time || !person_id) {
      alert('Bitte Datum, Uhrzeit und Person angeben.');
      return;
    }
    if (end_date && end_date < date) {
      alert('Das Enddatum darf nicht vor dem Startdatum liegen.');
      return;
    }
    await api('/api/calendar', {
      method: 'POST',
      body: JSON.stringify({ task_id: pendingDrop.taskId, person_id, date, start_time, end_time, end_date: end_date || null }),
    });

    // Projekt an der Aufgabe aktualisieren, falls im Einplanungs-Fenster geaendert
    const projectVal = document.getElementById('modal-project').value;
    const task = tasks.find(t => t.id === pendingDrop.taskId);
    const currentProjectId = task && task.project ? task.project.id : null;
    const newProjectId = projectVal ? +projectVal : null;
    if (newProjectId !== currentProjectId) {
      await api(`/api/tasks/${pendingDrop.taskId}`, {
        method: 'PUT',
        body: JSON.stringify({ project_id: newProjectId, clear_project: !newProjectId }),
      });
    }

    closeModal();
    await loadTasks();
    await loadCalendar();
    renderAllDayRow();
    renderCalendarEntries();
    renderCalendarMobileList();
  });

  // ---------- Termin-Menü (Klick auf bestehenden Kalendereintrag) ----------
  const entryMenuOverlay = document.getElementById('entry-menu-overlay');
  let pendingEntryGroup = null;

  function renderEntryMenuPeopleList() {
    const container = document.getElementById('entry-menu-people-list');
    const activePeople = people.filter(p => p.active);
    container.innerHTML = pendingEntryGroup.map(e => {
      const options = activePeople.map(p => `<option value="${p.id}" ${p.id === e.person_id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('');
      return `
        <div class="yc-day-event-row" data-people-row="${e.id}">
          <span class="color-dot" style="background:${e.person_color}"></span>
          <select class="entry-menu-person-select" data-entry-id="${e.id}" style="flex:1">${options}</select>
          <button type="button" class="danger" data-remove-person-entry="${e.id}" title="Person von diesem Termin entfernen">✕</button>
        </div>
      `;
    }).join('');

    container.querySelectorAll('.entry-menu-person-select').forEach(sel => sel.addEventListener('change', async () => {
      const entryId = +sel.dataset.entryId;
      await api(`/api/calendar/${entryId}`, { method: 'PUT', body: JSON.stringify({ person_id: +sel.value }) });
      await loadCalendar();
      renderCalendarEntries();
      renderCalendarMobileList();
      const entry = calendarEntries.find(e => e.id === entryId);
      if (entry) {
        pendingEntryGroup = pendingEntryGroup.map(e => e.id === entryId ? entry : e);
        renderEntryMenuPeopleList();
        fillEntryMenuAddPersonSelect();
      }
    }));
    container.querySelectorAll('[data-remove-person-entry]').forEach(b => b.addEventListener('click', async () => {
      if (pendingEntryGroup.length <= 1) { alert('Die letzte Person kann hier nicht entfernt werden - nutze stattdessen "Aus Kalender entfernen".'); return; }
      const entryId = +b.dataset.removePersonEntry;
      await api(`/api/calendar/${entryId}`, { method: 'DELETE' });
      pendingEntryGroup = pendingEntryGroup.filter(e => e.id !== entryId);
      await loadCalendar();
      renderCalendarEntries();
      renderCalendarMobileList();
      renderEntryMenuPeopleList();
      fillEntryMenuAddPersonSelect();
    }));
  }

  function fillEntryMenuAddPersonSelect() {
    const sel = document.getElementById('entry-menu-add-person');
    const assignedIds = new Set(pendingEntryGroup.map(e => e.person_id));
    const available = people.filter(p => p.active && !assignedIds.has(p.id));
    sel.innerHTML = '<option value="">— Person wählen —</option>' +
      available.map(p => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('');
  }

  function openEntryMenu(group) {
    pendingEntryGroup = group;
    const first = group[0];
    const titlePrefix = first.project_name ? `${first.project_name}: ` : '';
    document.getElementById('entry-menu-title').textContent = `${titlePrefix}${first.task_title} · ${first.start_time.slice(0, 5)}–${first.end_time.slice(0, 5)}`;
    document.getElementById('entry-menu-remove-series').classList.toggle('hidden', !group.some(e => e.series_id));
    renderEntryMenuPeopleList();
    fillEntryMenuAddPersonSelect();
    entryMenuOverlay.classList.remove('hidden');
  }
  function closeEntryMenu() {
    entryMenuOverlay.classList.add('hidden');
    pendingEntryGroup = null;
  }
  document.getElementById('entry-menu-cancel').addEventListener('click', closeEntryMenu);
  entryMenuOverlay.addEventListener('click', (e) => { if (e.target === entryMenuOverlay) closeEntryMenu(); });

  document.getElementById('entry-menu-add-person-btn').addEventListener('click', async () => {
    const sel = document.getElementById('entry-menu-add-person');
    const newPersonId = +sel.value;
    if (!newPersonId) return;
    const first = pendingEntryGroup[0];
    const task = tasks.find(t => t.id === first.task_id);
    if (task) {
      const mergedIds = [...new Set([...task.people.map(p => p.id), newPersonId])];
      await api(`/api/tasks/${first.task_id}`, { method: 'PUT', body: JSON.stringify({ person_ids: mergedIds }) });
    }
    const newEntry = await api('/api/calendar', {
      method: 'POST',
      body: JSON.stringify({
        task_id: first.task_id, person_id: newPersonId,
        date: first.date, start_time: first.start_time, end_time: first.end_time,
      }),
    });
    await loadTasks();
    await loadCalendar();
    renderAllDayRow();
    renderCalendarEntries();
    renderCalendarMobileList();
    pendingEntryGroup = [...pendingEntryGroup, newEntry];
    renderEntryMenuPeopleList();
    fillEntryMenuAddPersonSelect();
  });

  document.getElementById('entry-menu-move').addEventListener('click', () => {
    if (!pendingEntryGroup) return;
    const entry = pendingEntryGroup[0];
    closeEntryMenu();
    startTapSelection({ type: 'move', entryId: entry.id }, `${entry.task_title} (${entry.start_time.slice(0, 5)}–${entry.end_time.slice(0, 5)})`);
  });
  document.getElementById('entry-menu-edit-task').addEventListener('click', () => {
    if (!pendingEntryGroup) return;
    const taskId = pendingEntryGroup[0].task_id;
    closeEntryMenu();
    startEditTask(taskId);
  });
  document.getElementById('entry-menu-done').addEventListener('click', async () => {
    if (!pendingEntryGroup) return;
    await markTaskDone(pendingEntryGroup[0].task_id);
    closeEntryMenu();
  });
  document.getElementById('entry-menu-remove').addEventListener('click', async () => {
    if (!pendingEntryGroup) return;
    // Entfernt den gesamten Termin (alle zugeordneten Personen), nicht nur eine einzelne.
    await Promise.all(pendingEntryGroup.map(e => api(`/api/calendar/${e.id}`, { method: 'DELETE' })));
    closeEntryMenu();
    await loadCalendar();
    renderCalendarEntries();
    renderCalendarMobileList();
  });
  document.getElementById('entry-menu-remove-series').addEventListener('click', async () => {
    const withSeries = pendingEntryGroup && pendingEntryGroup.find(e => e.series_id);
    if (!withSeries) return;
    if (!confirm('Den gesamten mehrtägigen Termin (alle Tage) entfernen?')) return;
    await api(`/api/calendar/series/${withSeries.series_id}`, { method: 'DELETE' });
    closeEntryMenu();
    await loadCalendar();
    renderCalendarEntries();
    renderCalendarMobileList();
  });

  // ---------- Direkt-Anlage im Kalender (Klick auf leere Zeitzelle) ----------
  const quickcreateOverlay = document.getElementById('quickcreate-overlay');
  const quickcreateBody = document.getElementById('quickcreate-body');
  let pendingQuickCreate = null;

  function openQuickCreateModal(date, slotIndex) {
    const startTime = slotIndexToTime(slotIndex);
    const activePeople = people.filter(p => p.active);
    const peopleOptions = activePeople.map(p => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('');

    quickcreateBody.innerHTML = `
      <label>Titel <input type="text" id="qc-title" placeholder="z.B. Kundentelefonat" autofocus></label>
      <label>Datum <input type="date" id="qc-date" value="${date}"></label>
      <label>Start <input type="time" id="qc-start" value="${startTime}"></label>
      <label>Dauer (Minuten) <input type="number" id="qc-duration" value="30" min="5" step="5"></label>
      <label>Person
        <select id="qc-person">${peopleOptions || '<option value="">— keine Person angelegt —</option>'}</select>
      </label>
    `;
    pendingQuickCreate = { date, slotIndex };
    quickcreateOverlay.classList.remove('hidden');
    setTimeout(() => document.getElementById('qc-title').focus(), 0);
  }

  function closeQuickCreateModal() {
    quickcreateOverlay.classList.add('hidden');
    pendingQuickCreate = null;
  }
  document.getElementById('quickcreate-cancel').addEventListener('click', closeQuickCreateModal);
  quickcreateOverlay.addEventListener('click', (e) => { if (e.target === quickcreateOverlay) closeQuickCreateModal(); });

  document.getElementById('quickcreate-confirm').addEventListener('click', async () => {
    if (!pendingQuickCreate) return;
    const title = document.getElementById('qc-title').value.trim();
    const date = document.getElementById('qc-date').value;
    const start = document.getElementById('qc-start').value;
    const duration = +document.getElementById('qc-duration').value || 30;
    const personId = +document.getElementById('qc-person').value;
    if (!title || !date || !start || !personId) {
      alert('Bitte Titel, Datum, Uhrzeit und Person angeben.');
      return;
    }
    const newTask = await api('/api/tasks', {
      method: 'POST',
      body: JSON.stringify({
        title, estimated_minutes: duration, status: 'offen', priority: 'mittel',
        due_date: date, due_time: start, person_ids: [personId],
      }),
    });
    const endTime = minutesToTime(timeToMinutes(start) + duration);
    await api('/api/calendar', {
      method: 'POST',
      body: JSON.stringify({ task_id: newTask.id, person_id: personId, date, start_time: start, end_time: endTime }),
    });
    closeQuickCreateModal();
    await loadTasks();
    await loadCalendar();
    renderAllDayRow();
    renderCalendarEntries();
  });

  // ================= TIME TRACKING =================
  const timeForm = document.getElementById('time-form');
  const timeSubmitBtn = document.getElementById('time-submit-btn');
  const timeCancelBtn = document.getElementById('time-cancel-btn');

  async function loadTimeEntries() {
    const personId = document.getElementById('time-filter-person').value;
    const from = document.getElementById('time-filter-from').value;
    const to = document.getElementById('time-filter-to').value;
    const params = new URLSearchParams();
    if (personId) params.set('person_id', personId);
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    await loadLifetimeBalances();
    document.getElementById('csv-export-link').href = '/api/time-entries/export.csv?' + params.toString();
  }

  document.getElementById('pdf-export-btn').addEventListener('click', () => {
    const personEl = document.getElementById('time-filter-person');
    const fromEl = document.getElementById('time-filter-from');
    const toEl = document.getElementById('time-filter-to');
    const personId = personEl.value;
    const from = fromEl.value;
    const to = toEl.value;
    if (!personId) { alert('Bitte oben eine konkrete Person auswählen (nicht "Alle").'); return; }
    if (!from && !to) { alert('Bitte oben Von- und Bis-Datum auswählen.'); return; }
    if (!from) { alert('Bitte oben das Von-Datum auswählen.'); fromEl.focus(); return; }
    if (!to) { alert('Bitte oben das Bis-Datum auswählen.'); toEl.focus(); return; }
    if (to < from) { alert('Das Bis-Datum liegt vor dem Von-Datum.'); return; }
    const params = new URLSearchParams({ person_id: personId, from, to });
    window.open('/api/reports/timesheet-pdf?' + params.toString(), '_blank');
  });

  // Kumulierte Ueber-/Unterstunden je Person laden (nur fuer Personen mit Wochensoll)
  async function loadLifetimeBalances() {
    const targets = currentUser.is_admin
      ? people.filter(p => p.weekly_target_minutes)
      : people.filter(p => p.weekly_target_minutes && p.id === currentUser.person_id);
    await Promise.all(targets.map(async p => {
      try {
        const data = await api('/api/reports/lifetime?person_id=' + p.id);
        lifetimeBalances.set(p.id, data);
      } catch (e) { /* ignorieren */ }
    }));
  }

  function lifetimeBalanceBadge(personId) {
    const data = lifetimeBalances.get(personId);
    if (!data || !data.available) return '';
    const cls = data.diff_minutes >= 0 ? 'positive' : 'negative';
    const sign = data.diff_minutes > 0 ? '+' : (data.diff_minutes < 0 ? '-' : '');
    const warn = data.bfd_warning ? ` <span class="lifetime-balance negative">⚠ ${escapeHtml(data.bfd_warning)}</span>` : '';
    return ` <span class="lifetime-balance ${cls}">(gesamt ${sign}${fmtDuration(Math.abs(data.diff_minutes))})</span>${warn}`;
  }

  // Montag der ISO-Woche zu einem Datumsstring
  function mondayOfIso(dateIso) {
    return getMonday(new Date(dateIso));
  }

  function startEditTimeEntry(e) {
    if (e.running) { alert('Eine laufende Zeiterfassung kann hier nicht bearbeitet werden. Bitte zuerst über die Aufgabe stoppen.'); return; }
    editingTimeEntryId = e.id;
    document.getElementById('time-entry-id').value = e.id;
    document.getElementById('time-person').value = e.person_id;
    document.getElementById('time-date').value = e.date;
    document.getElementById('time-start').value = e.start_time ? e.start_time.slice(0, 5) : '';
    document.getElementById('time-end').value = e.end_time ? e.end_time.slice(0, 5) : '';
    document.getElementById('time-break-start').value = e.break_start ? e.break_start.slice(0, 5) : '';
    document.getElementById('time-break-end').value = e.break_end ? e.break_end.slice(0, 5) : '';
    editingTimeEntryTaskId = e.task_id || null;
    editingTimeEntryNote = e.note || null;
    timeSubmitBtn.textContent = 'Änderungen speichern';
    timeCancelBtn.classList.remove('hidden');
    document.getElementById('time-form-heading').textContent = 'Arbeitszeit bearbeiten';
    renderTimeMeChip();
    if (typeof timeForm.scrollIntoView === 'function') timeForm.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function resetTimeForm() {
    editingTimeEntryId = null;
    editingTimeEntryTaskId = null;
    editingTimeEntryNote = null;
    timeForm.reset();
    if (currentUser.person_id && people.some(p => p.id === currentUser.person_id && p.active)) {
      document.getElementById('time-person').value = String(currentUser.person_id);
    }
    document.getElementById('time-date').value = isoDate(new Date());
    timeSubmitBtn.textContent = 'Eintragen';
    timeCancelBtn.classList.add('hidden');
    document.getElementById('time-form-heading').textContent = 'Arbeitszeit eintragen';
    renderTimeMeChip();
  }
  timeCancelBtn.addEventListener('click', resetTimeForm);

  timeForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const personId = +document.getElementById('time-person').value;
    if (!personId) return;
    const payload = {
      person_id: personId,
      date: document.getElementById('time-date').value,
      start_time: document.getElementById('time-start').value || null,
      end_time: document.getElementById('time-end').value || null,
      break_start: document.getElementById('time-break-start').value || null,
      break_end: document.getElementById('time-break-end').value || null,
      task_id: editingTimeEntryTaskId,
      note: editingTimeEntryNote || '',
    };
    if (!payload.date) return;
    if (editingTimeEntryId) {
      payload.clear_task = !payload.task_id;
      payload.clear_break = !payload.break_start && !payload.break_end;
      await api(`/api/time-entries/${editingTimeEntryId}`, { method: 'PUT', body: JSON.stringify(payload) });
    } else {
      await api('/api/time-entries', { method: 'POST', body: JSON.stringify(payload) });
    }
    resetTimeForm();
    await loadTimeEntries();
    await loadWarnings();
  });

  document.getElementById('time-filter-person').addEventListener('change', loadTimeEntries);
  document.getElementById('time-filter-from').addEventListener('change', loadTimeEntries);
  document.getElementById('time-filter-to').addEventListener('change', loadTimeEntries);

  // ---------- Warnungen (Tageshöchstarbeitszeit überschritten) ----------
  async function loadWarnings() {
    const data = await api('/api/warnings');
    const container = document.getElementById('warnings-list');
    document.getElementById('warnings-hint').textContent =
      `Wird protokolliert, wenn die Arbeitszeit einer Person an einem Tag ${fmtDuration(data.daily_max_minutes)} überschreitet.`;
    const warnings = currentUser.is_admin ? data.warnings : data.warnings.filter(w => w.person_id === currentUser.person_id);
    if (!warnings.length) {
      container.innerHTML = '<p class="empty-state">Keine Überschreitungen erfasst.</p>';
      return;
    }
    container.innerHTML = warnings.map(w => `
      <div class="time-row-item">
        <div>
          <div class="tri-main"><strong>${escapeHtml(w.person_name)}</strong> · ${fmtDateDE(w.date)}</div>
          <div class="tri-meta">⚠ ${fmtDuration(w.minutes)} an diesem Tag erfasst</div>
        </div>
      </div>
    `).join('');
  }

  // ================= ABWESENHEITEN =================
  const absenceForm = document.getElementById('absence-form');

  async function loadAbsences() {
    absences = await api('/api/absences');
    renderAbsenceList();
  }

  function renderAbsenceList() {
    const container = document.getElementById('absence-list');
    document.getElementById('absence-list-count').textContent = `Abwesenheiten (${absences.length})`;
    if (!absences.length) {
      container.innerHTML = '<p class="empty-state">Keine Abwesenheiten erfasst.</p>';
      return;
    }
    container.innerHTML = '';
    absences.forEach(a => {
      const row = document.createElement('div');
      row.className = 'time-row-item';
      row.innerHTML = `
        <div>
          <div class="tri-main"><strong>${escapeHtml(a.person_name)}</strong> · ${escapeHtml(a.type)}</div>
          <div class="tri-meta">${fmtDateDE(a.date_from)} – ${fmtDateDE(a.date_to)}${a.minutes_per_day != null ? ' · ' + fmtDuration(a.minutes_per_day) + ' je Tag angerechnet' : ''}${a.note ? ' · ' + escapeHtml(a.note) : ''}</div>
        </div>
        <div class="row-actions">
          <button class="danger" data-delete="${a.id}">Löschen</button>
        </div>
      `;
      container.appendChild(row);
    });
    container.querySelectorAll('[data-delete]').forEach(b => b.addEventListener('click', async () => {
      await api(`/api/absences/${b.dataset.delete}`, { method: 'DELETE' });
      await loadAbsences();
      await loadReport();
    }));
  }
  document.getElementById('absence-list-toggle').addEventListener('click', () => {
    const list = document.getElementById('absence-list');
    const chevron = document.getElementById('absence-list-chevron');
    const nowHidden = list.classList.toggle('hidden');
    chevron.classList.toggle('collapsed', nowHidden);
  });

  absenceForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      person_id: +document.getElementById('absence-person').value,
      date_from: document.getElementById('absence-from').value,
      date_to: document.getElementById('absence-to').value,
      type: document.getElementById('absence-type').value,
      note: document.getElementById('absence-note').value.trim(),
    };
    const stunden = document.getElementById('absence-hours').value;
    if (stunden !== '') payload.minutes_per_day = Math.round(+stunden * 60);
    if (!payload.person_id || !payload.date_from || !payload.date_to) return;
    await api('/api/absences', { method: 'POST', body: JSON.stringify(payload) });
    absenceForm.reset();
    if (currentUser.person_id) document.getElementById('absence-person').value = String(currentUser.person_id);
    await loadAbsences();
    await loadReport();
  });

  // ================= FREIZEITAUSGLEICH =================
  const timeoffForm = document.getElementById('timeoff-form');

  async function loadTimeOff() {
    const entries = await api('/api/time-off');
    const container = document.getElementById('timeoff-list');
    if (!entries.length) {
      container.innerHTML = '<p class="empty-state">Noch kein Freizeitausgleich erfasst.</p>';
      return;
    }
    container.innerHTML = entries.map(t => `
      <div class="time-row-item">
        <div>
          <div class="tri-main"><strong>${escapeHtml(t.person_name)}</strong> · ${fmtDateDE(t.date)}</div>
          <div class="tri-meta">${fmtDuration(t.minutes)}${t.note ? ' · ' + escapeHtml(t.note) : ''}</div>
        </div>
        <div class="row-actions">
          <button class="danger" data-delete-timeoff="${t.id}">Löschen</button>
        </div>
      </div>
    `).join('');
    container.querySelectorAll('[data-delete-timeoff]').forEach(b => b.addEventListener('click', async () => {
      await api(`/api/time-off/${b.dataset.deleteTimeoff}`, { method: 'DELETE' });
      await loadTimeOff();
      await loadReport();
    }));
  }

  timeoffForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      person_id: +document.getElementById('timeoff-person').value,
      date: document.getElementById('timeoff-date').value,
      minutes: Math.round(+document.getElementById('timeoff-hours').value * 60),
      note: document.getElementById('timeoff-note').value.trim(),
    };
    if (!payload.person_id || !payload.date || !payload.minutes) return;
    await api('/api/time-off', { method: 'POST', body: JSON.stringify(payload) });
    timeoffForm.reset();
    if (currentUser.person_id) document.getElementById('timeoff-person').value = String(currentUser.person_id);
    await loadTimeOff();
    await loadReport();
  });

  // ================= WOCHENREPORT =================
  function fmtSaldo(min) {
    const sign = min > 0 ? '+' : (min < 0 ? '−' : '±');
    return sign + fmtDuration(Math.abs(min));
  }

  // Gesamtstand oben: Ueber- und Unterstunden zusammengerechnet - muss noch etwas nachgeholt werden?
  // Die laufende Woche zaehlt erst, wenn sie vorbei ist (sonst stuende montags schon das volle Soll als Minus da):
  // Saldo bis Ende der letzten Woche, die laufende Woche getrennt als „bisher X von Y“.
  async function renderReportSaldo() {
    const el = document.getElementById('report-saldo');
    const personen = currentUser.is_admin
      ? people.filter(p => p.weekly_target_minutes && p.active)
      : people.filter(p => p.weekly_target_minutes && p.id === currentUser.person_id);
    const vorwocheEnde = isoDate(addDays(getMonday(new Date()), -1));
    const [woche, ...salden] = await Promise.all([
      api('/api/reports/week?date=' + isoDate(new Date())).catch(() => null),
      ...personen.map(p => api(`/api/reports/lifetime?person_id=${p.id}&to=${vorwocheEnde}`).catch(() => null)),
    ]);
    el.innerHTML = personen.map((p, i) => {
      const d = salden[i];
      if (!d || !d.available) return '';
      const text = d.diff_minutes < 0 ? `noch ${fmtDuration(-d.diff_minutes)} nachzuholen`
        : d.diff_minutes > 0 ? `${fmtDuration(d.diff_minutes)} mehr gearbeitet – nichts nachzuholen` : 'genau ausgeglichen';
      const jetzt = woche && woche.report.find(r => r.person_id === p.id);
      const bisher = jetzt && jetzt.target_minutes ? `diese Woche bisher ${fmtDuration(jetzt.actual_minutes)} von ${fmtDuration(jetzt.target_minutes)}` : '';
      return `<div class="report-saldo-zeile ${d.diff_minutes < 0 ? 'negative' : 'positive'}">
        <span>${escapeHtml(p.name)} · Saldo gesamt (bis ${fmtDateDE(vorwocheEnde)})</span><strong>${fmtSaldo(d.diff_minutes)}</strong><span>${text}</span>
        ${bisher ? `<span class="leise">· ${bisher}</span>` : ''}
        ${d.bfd_warning ? `<span>⚠ ${escapeHtml(d.bfd_warning)}</span>` : ''}</div>`;
    }).join('');
  }

  const REPORT_WEEKS_PER_PAGE = 8;

  async function loadReport() {
    const weekStarts = [];
    for (let i = REPORT_WEEKS_PER_PAGE - 1; i >= 0; i--) weekStarts.push(addDays(reportWeekStart, -7 * i));
    const results = await Promise.all(weekStarts.map(ws => api('/api/reports/week?date=' + isoDate(ws))));

    document.getElementById('report-week-label').textContent =
      `${fmtDateLabel(new Date(results[0].from))} – ${fmtDateLabel(new Date(results[results.length - 1].to))}`;

    const rows = [];
    [...results].reverse().forEach(data => {
      const report = currentUser.is_admin ? data.report : data.report.filter(r => r.person_id === currentUser.person_id);
      report.forEach(r => rows.push({ ...r, weekFrom: data.from, weekTo: data.to }));
    });

    const container = document.getElementById('report-table');
    renderReportSaldo();
    if (!rows.length) {
      container.innerHTML = '<tr><td colspan="6" class="empty-state">Keine Daten in diesem Zeitraum.</td></tr>';
      return;
    }
    // Ueber- und Unterstunden zaehlen nur in Summe: keine Warnung pro Woche, sondern der laufende Saldo
    const heute = isoDate(new Date());
    container.innerHTML = rows.map(r => {
      const laeuft = r.weekTo >= heute;   // laufende Woche: noch kein Ergebnis
      const diffText = laeuft ? 'läuft noch' : (r.diff_minutes === null ? '–' : fmtSaldo(r.diff_minutes));
      const saldoText = laeuft || r.saldo_minutes == null ? '–' : fmtSaldo(r.saldo_minutes);
      const saldoClass = laeuft || r.saldo_minutes == null ? '' : (r.saldo_minutes >= 0 ? 'diff-positive' : 'diff-negative');
      return `
        <tr class="report-detail-row ${r.bfd_warning && !laeuft ? 'warn' : ''}" data-report-person="${r.person_id}" data-report-week="${r.weekFrom}">
          <td>${fmtDateLabel(new Date(r.weekFrom))} – ${fmtDateLabel(new Date(r.weekTo))}</td>
          <td>${escapeHtml(r.person_name)}</td>
          <td>${r.target_minutes ? fmtDuration(r.target_minutes) : '–'}</td>
          <td>${fmtDuration(r.actual_minutes)}</td>
          <td class="leise">${diffText}</td>
          <td class="${saldoClass}"><strong>${saldoText}</strong>${r.bfd_warning && !laeuft ? ` · ⚠ BFD: ${escapeHtml(r.bfd_warning)}` : ''}</td>
        </tr>
      `;
    }).join('');
    container.querySelectorAll('[data-report-person]').forEach(row => row.addEventListener('click', () =>
      openWeekDetailModal(+row.dataset.reportPerson, row.dataset.reportWeek)));
  }
  document.getElementById('report-week-prev').addEventListener('click', () => { reportWeekStart = addDays(reportWeekStart, -7 * REPORT_WEEKS_PER_PAGE); loadReport(); });
  document.getElementById('report-week-next').addEventListener('click', () => { reportWeekStart = addDays(reportWeekStart, 7 * REPORT_WEEKS_PER_PAGE); loadReport(); });

  const weekDetailModal = document.getElementById('week-detail-modal-overlay');
  async function openWeekDetailModal(personId, weekFromIso) {
    const data = await api(`/api/reports/week-detail?person_id=${personId}&date=${weekFromIso}`);
    document.getElementById('week-detail-modal-title').textContent =
      `${data.person_name} · ${fmtDateLabel(new Date(data.days[0].date))} – ${fmtDateLabel(new Date(data.days[6].date))}`;
    const total = data.days.reduce((sum, d) => sum + d.total_minutes, 0);

    document.getElementById('week-detail-modal-body').innerHTML = `
      <div class="yc-day-modal-list">
        ${data.days.map(d => {
          const dow = new Date(d.date).getDay();
          const dayName = DAY_NAMES[dow === 0 ? 6 : dow - 1];
          const entryRows = d.entries.length
            ? d.entries.map(e => {
                const timeText = e.start_time && e.end_time
                  ? `${e.start_time.slice(0, 5)}–${e.end_time.slice(0, 5)}`
                  : (e.running ? 'läuft noch' : '–');
                const breakText = e.break_start && e.break_end
                  ? ` · Pause ${e.break_start.slice(0, 5)}–${e.break_end.slice(0, 5)}`
                  : (e.break_minutes ? ` · Pause ${e.break_minutes} Min` : '');
                const taskText = e.task_title ? ` · ${escapeHtml(e.task_title)}` : '';
                return `
                  <div class="wd-entry-row">
                    <span>${timeText}${breakText}${taskText} ${e.duration_minutes ? `<strong>(${fmtDuration(e.duration_minutes)})</strong>` : ''}</span>
                    <span class="row-actions">
                      <button type="button" class="ghost" data-wd-edit="${e.id}">Bearbeiten</button>
                      <button type="button" class="danger" data-wd-delete="${e.id}">Löschen</button>
                    </span>
                  </div>
                `;
              }).join('')
            : (d.absences.length ? '' : '<div class="wd-entry-row wd-empty">Keine Einträge</div>');
          // Abwesenheiten (Krank, Urlaub, Seminar …), Wochenend-Zuschlag und Freizeitausgleich je Tag
          const extraRows = [
            ...d.absences.map(a => `<div class="wd-entry-row wd-extra"><span>${escapeHtml(a.type)}${a.note ? ' · ' + escapeHtml(a.note) : ''}</span>
              <strong>${a.minutes ? '+' + fmtDuration(a.minutes) + ' angerechnet' : 'nicht angerechnet'}</strong></div>`),
            d.bonus_minutes ? `<div class="wd-entry-row wd-extra"><span>Zuschlag ${dow === 6 ? 'Samstag' : dow === 0 ? 'Sonntag' : 'Feiertag'}</span><strong>+${fmtDuration(d.bonus_minutes)}</strong></div>` : '',
            d.timeoff_minutes ? `<div class="wd-entry-row wd-extra"><span>Freizeitausgleich genommen</span><strong>−${fmtDuration(d.timeoff_minutes)}</strong></div>` : '',
          ].join('');
          const tagSumme = d.total_minutes + d.absences.reduce((a, x) => a + x.minutes, 0) + d.bonus_minutes - d.timeoff_minutes;
          return `
            <div class="wd-day">
              <div class="wd-day-heading">${dayName}, ${fmtDateDE(d.date)} <strong>${tagSumme ? fmtDuration(tagSumme) : '–'}</strong></div>
              ${entryRows}${extraRows}
            </div>
          `;
        }).join('')}
        ${wochenSumme(data.summary, total, data.days[6].date >= isoDate(new Date()))}
      </div>
    `;

    const allEntries = data.days.flatMap(d => d.entries);
    document.getElementById('week-detail-modal-body').querySelectorAll('[data-wd-edit]').forEach(b => b.addEventListener('click', () => {
      const entry = allEntries.find(e => e.id === +b.dataset.wdEdit);
      if (entry) { weekDetailModal.classList.add('hidden'); startEditTimeEntry(entry); }
    }));
    document.getElementById('week-detail-modal-body').querySelectorAll('[data-wd-delete]').forEach(b => b.addEventListener('click', async () => {
      if (!confirm('Diesen Zeiteintrag wirklich löschen?')) return;
      await api(`/api/time-entries/${b.dataset.wdDelete}`, { method: 'DELETE' });
      await loadWarnings();
      await loadReport();
      await openWeekDetailModal(personId, weekFromIso);
    }));

    weekDetailModal.classList.remove('hidden');
  }
  function wochenSumme(sm, total, laeuft = false) {
    if (!sm) return `<div class="yc-day-event-row" style="border-color:var(--accent)"><span><strong>Summe der Woche</strong></span><strong>${fmtDuration(total)}</strong></div>`;
    const zeile = (label, wert, fett = false) => `<div class="yc-day-event-row"><span>${fett ? `<strong>${label}</strong>` : label}</span>${fett ? `<strong>${wert}</strong>` : `<span>${wert}</span>`}</div>`;
    return `<div class="wd-summe" style="border-top:2px solid var(--accent);margin-top:8px;padding-top:6px">
      ${zeile('Gearbeitet', fmtDuration(sm.worked_minutes))}
      ${sm.absence_minutes ? zeile('Angerechnet (Krank, Urlaub, Seminar …)', '+' + fmtDuration(sm.absence_minutes)) : ''}
      ${sm.bonus_minutes ? zeile('Wochenend-/Feiertagszuschlag', '+' + fmtDuration(sm.bonus_minutes)) : ''}
      ${sm.timeoff_minutes ? zeile('Freizeitausgleich genommen', '−' + fmtDuration(sm.timeoff_minutes)) : ''}
      ${zeile('Ist der Woche', fmtDuration(sm.actual_minutes), true)}
      ${sm.target_minutes ? zeile('Soll der Woche', fmtDuration(sm.target_minutes)) : ''}
      ${sm.diff_minutes != null ? zeile('Woche ±', laeuft ? 'läuft noch' : fmtSaldo(sm.diff_minutes)) : ''}
      ${sm.saldo_minutes != null && !laeuft ? zeile('Saldo gesamt (bis Ende dieser Woche)', fmtSaldo(sm.saldo_minutes), true) : ''}
    </div>`;
  }
  document.getElementById('week-detail-modal-close').addEventListener('click', () => weekDetailModal.classList.add('hidden'));
  weekDetailModal.addEventListener('click', (e) => { if (e.target === weekDetailModal) weekDetailModal.classList.add('hidden'); });

  // ================= DASHBOARD =================
  // Projektuebergreifender "Dringend"-Bereich oben auf der Aufgaben-Seite: offene Aufgaben
  // mit hoher Prioritaet oder einem Termin innerhalb der naechsten 7 Tage, unabhaengig
  // davon, zu welchem Projekt sie gehoeren. Die projekt-gruppierte Tabelle bleibt unveraendert.
  function renderUrgentSection() {
    const soonIso = isoDate(new Date(Date.now() + 7 * 24 * 60 * 60 * 1000));
    const openTasks = tasks.filter(t => t.status !== 'erledigt');
    const urgentUnsorted = openTasks.filter(t => t.priority === 'hoch' || (t.due_date && t.due_date <= soonIso));
    const urgent = sortByUrgency(urgentUnsorted);

    const card = document.getElementById('urgent-card');
    if (!card) return;
    card.classList.toggle('hidden', urgent.length === 0);
    if (!urgent.length) return;
    document.getElementById('urgent-list').innerHTML = urgent.map(compactTaskRowHtml).join('');
    wireTaskRowClicks(document.getElementById('urgent-list'));
  }

  // "Meine Aufgaben" als Fokus-Tag: oben nur, was heute dran ist (ueberfaellig + heute), gross.
  // Demnaechst und Ohne Datum sind eingeklappt, damit nicht zu viel auf einmal zu sehen ist.
  // Rechts der Tagesplan aus der Wochenplanung.
  const focusOpen = { soon: false, later: false, nodate: false };
  let focusScheduledIds = new Set(); // heute in der Wochenplanung eingeplante Aufgaben -> gehoeren zu "Heute"
  let focusScheduledKey = '';
  const WEEKDAYS_LONG = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];
  const MONTHS_LONG = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];

  function focusCardHtml(t, todayIso, big) {
    const overdue = t.due_date && t.due_date < todayIso;
    const others = t.people.filter(p => p.id !== currentUser.person_id);
    const bits = [
      t.project ? `<span class="fc-proj"><span class="color-dot" style="background:${t.project.color}"></span>${escapeHtml(t.project.name)}</span>` : '',
      overdue ? `<span class="fc-late">seit ${fmtDateDE(t.due_date).slice(0, 6)} fällig</span>`
        : (t.due_date && t.due_date !== todayIso ? `<span>${t.lead_days ? 'fällig ' : ''}${relativeDayLabel(t.due_date, todayIso)}</span>` : ''),
      t.due_time ? `<span>${t.due_time.slice(0, 5)} Uhr</span>` : '',
      t.status === 'in Arbeit' ? '<span class="fc-busy">in Arbeit</span>' : '',
      others.length ? `<span>mit ${others.map(p => escapeHtml(p.name.split(' ')[0])).join(', ')}</span>` : '',
    ].filter(Boolean).join('<span class="fc-sep">·</span>');
    return `
      <div class="focus-card ${big ? 'big' : ''} ${t.priority === 'hoch' ? 'prio-hoch' : ''}" data-task-row="${t.id}">
        <input type="checkbox" class="task-done-checkbox focus-check" data-done-toggle="${t.id}" title="Als erledigt markieren">
        <div class="focus-text">
          <div class="focus-title">${escapeHtml(t.title)}</div>
          ${bits ? `<div class="focus-meta">${bits}</div>` : ''}
        </div>
        ${t.estimated_minutes ? `<span class="focus-dur">${fmtDuration(t.estimated_minutes)}</span>` : ''}
      </div>`;
  }

  function relativeDayLabel(iso, todayIso) {
    const diff = Math.round((new Date(iso) - new Date(todayIso)) / 86400000);
    if (diff === 1) return 'morgen';
    if (diff > 1 && diff < 7) return WEEKDAYS_LONG[new Date(iso).getDay()];
    return fmtDateDE(iso).slice(0, 6);
  }

  function renderMyTasks() {
    renderFocusList();
    renderFocusDay(isoDate(new Date()));
  }

  function renderFocusList() {
    const container = document.getElementById('mytasks-list');
    const now = new Date();
    const todayIso = isoDate(now);
    document.getElementById('focus-date').textContent = `${WEEKDAYS_LONG[now.getDay()]} · ${now.getDate()}. ${MONTHS_LONG[now.getMonth()]}`;
    const h = now.getHours();
    const firstName = (currentUser.person_name || currentUser.display_name || '').split(' ')[0];
    const hello = h < 11 ? 'Guten Morgen' : h < 18 ? 'Hallo' : 'Guten Abend';
    document.getElementById('focus-greeting').textContent = firstName ? `${hello}, ${firstName}.` : `${hello}.`;
    const summary = document.getElementById('focus-summary');

    if (!currentUser.person_id) {
      summary.textContent = '';
      container.innerHTML = '<div class="focus-empty">Dein Konto ist noch mit keiner Person verknüpft – unter <strong>Konto → Benutzer verwalten</strong> zuordnen, dann erscheinen hier deine Aufgaben.</div>';
      return;
    }
    const mine = tasks.filter(t => t.status !== 'erledigt' && t.people.some(p => p.id === currentUser.person_id));
    const weekIso = isoDate(addDays(now, 7));
    const byPrio = (a, b) => (PRIORITY_RANK_URGENCY[a.priority] - PRIORITY_RANK_URGENCY[b.priority])
      || (a.due_time || '99') .localeCompare(b.due_time || '99') || a.title.localeCompare(b.title, 'de');
    const overdue = mine.filter(t => t.due_date && t.due_date < todayIso).sort((a, b) => a.due_date.localeCompare(b.due_date) || byPrio(a, b));
    // Aufgaben mit Vorlauf (z. B. Vertrags-Zahlungen: 7 Tage) stehen schon vor dem Faelligkeitstag unter "Heute"
    const leadIso = (t) => t.lead_days && t.due_date ? isoDate(addDays(new Date(t.due_date + 'T00:00:00'), -t.lead_days)) : null;
    const today = mine.filter(t => t.due_date === todayIso
      || (leadIso(t) && leadIso(t) <= todayIso && t.due_date > todayIso)
      || ((t.status === 'in Arbeit' || focusScheduledIds.has(t.id)) && (!t.due_date || t.due_date > todayIso))).sort(byPrio);
    const todayIds = new Set([...overdue, ...today].map(t => t.id));
    const soon = mine.filter(t => !todayIds.has(t.id) && t.due_date && t.due_date <= weekIso).sort((a, b) => a.due_date.localeCompare(b.due_date) || byPrio(a, b));
    const later = mine.filter(t => !todayIds.has(t.id) && t.due_date && t.due_date > weekIso).sort((a, b) => a.due_date.localeCompare(b.due_date) || byPrio(a, b));
    const nodate = mine.filter(t => !todayIds.has(t.id) && !t.due_date).sort(byPrio);

    const nToday = overdue.length + today.length;
    summary.textContent = !mine.length ? ''
      : nToday === 0 ? 'Für heute ist nichts fällig.'
      : `${nToday === 1 ? 'Eine Aufgabe' : nToday + ' Aufgaben'} für heute${overdue.length ? `, davon ${overdue.length} überfällig` : ''}.`;

    if (!mine.length) {
      container.innerHTML = '<div class="focus-empty">Keine offenen Aufgaben – alles erledigt. 🎉</div>';
    } else {
      // Leere Bereiche bleiben im DOM (versteckt), damit sie beim Ziehen als Ziel auftauchen
      const section = (key, label, list, big) => {
        const collapsible = key !== 'today';
        const open = !collapsible || focusOpen[key];
        const cards = key === 'today' && !list.length
          ? '<div class="focus-empty small">Heute ist nichts fällig. Wenn du magst, nimm dir etwas aus „Demnächst“ vor.</div>'
          : (open && list.length ? `<div class="focus-cards">${list.map(t => focusCardHtml(t, todayIso, big)).join('')}</div>` : '');
        return `
          <div class="focus-section ${list.length || key === 'today' ? '' : 'focus-section-empty'}" data-drop-zone="${key}">
            ${collapsible
              ? `<button type="button" class="focus-section-head" data-focus-toggle="${key}" aria-expanded="${open}"><span>${label}</span><span class="focus-count">${list.length}</span><span class="focus-chevron ${open ? 'open' : ''}">▾</span></button>`
              : ''}
            ${cards}
          </div>`;
      };
      container.innerHTML =
        section('today', 'Heute', [...overdue, ...today], true)
        + section('soon', 'Demnächst', soon, false)
        + section('later', 'Später', later, false)
        + section('nodate', 'Ohne Datum', nodate, false);
      container.querySelectorAll('[data-focus-toggle]').forEach(b => b.addEventListener('click', () => {
        focusOpen[b.dataset.focusToggle] = !focusOpen[b.dataset.focusToggle];
        renderFocusList();
      }));
      wireTaskRowClicks(container);
      enableTaskDrag(container, { items: '.focus-card', zones: '#mytasks-list [data-drop-zone]', onDrop: moveFocusTask });
    }
  }

  // Ziehen zwischen den Fokus-Bereichen setzt die Faelligkeit neu:
  // Heute = heute, Demnaechst = morgen, Spaeter = in zwei Wochen, Ohne Datum = Datum weg.
  async function moveFocusTask(id, zone) {
    const t = tasks.find(x => x.id === id);
    if (!t) return;
    const now = new Date();
    const target = { today: now, soon: addDays(now, 1), later: addDays(now, 14) }[zone];
    const body = {};
    if (zone === 'nodate') body.clear_due_date = true;
    else {
      body.due_date = isoDate(target);
      if (t.start_date && t.start_date > body.due_date) body.start_date = body.due_date;
    }
    // "in Arbeit" haelt eine Aufgabe sonst in "Heute" fest
    if (zone !== 'today' && t.status === 'in Arbeit') body.status = 'offen';
    await api(`/api/tasks/${id}`, { method: 'PUT', body: JSON.stringify(body) });
    if (zone !== 'today' && zone !== 'nodate') focusOpen[zone] = true;
    toast(zone === 'nodate' ? 'Fälligkeit entfernt'
      : zone === 'today' ? 'Fällig heute'
      : `Fällig ${zone === 'soon' ? 'morgen' : 'am'} ${fmtDateDE(body.due_date).slice(0, 6)}`);
    await loadTasks();
    if (zone !== 'today' && focusScheduledIds.has(id)) toast('Verschoben – steht aber heute noch im Tagesplan');
  }

  // Tagesplan rechts: heutige Termine der eingeloggten Person aus der Wochenplanung
  async function renderFocusDay(todayIso) {
    const box = document.getElementById('focus-day');
    if (!currentUser.person_id) { box.innerHTML = ''; return; }
    let entries = [];
    try { entries = await api(`/api/calendar?from=${todayIso}&to=${todayIso}`); } catch (e) { /* egal */ }
    entries = entries.filter(e => e.person_id === currentUser.person_id).sort((a, b) => a.start_time.localeCompare(b.start_time));
    focusScheduledIds = new Set(entries.map(e => e.task_id));
    const key = [...focusScheduledIds].sort().join(',');
    if (key !== focusScheduledKey) { focusScheduledKey = key; renderFocusList(); }
    const rows = entries.map(e => `
      <div class="fd-entry ${e.task_status === 'erledigt' ? 'done' : ''}" data-task-row="${e.task_id}" style="--c:${e.project_color || 'var(--accent)'}">
        <span class="fd-time">${e.start_time.slice(0, 5)}–${e.end_time.slice(0, 5)}</span>
        <span class="fd-title">${escapeHtml(e.task_title)}</span>
      </div>`).join('');
    box.innerHTML = `
      <h3 class="fd-head">Tagesplan</h3>
      ${rows || '<p class="fd-empty">Heute ist noch nichts eingeplant. In der <button type="button" class="link-btn" id="fd-to-calendar">Wochenplanung</button> kannst du Aufgaben feste Zeiten geben.</p>'}`;
    box.querySelectorAll('[data-task-row]').forEach(el => el.addEventListener('click', () => startEditTask(+el.dataset.taskRow)));
    const link = document.getElementById('fd-to-calendar');
    if (link) link.addEventListener('click', () => switchTab('calendar'));
  }

  // ================= ZEITLEISTE =================
  // Projekte untereinander, Aufgaben als Balken von Beginn bis Faelligkeit. Balken lassen sich
  // verschieben (ganzer Balken) oder am rechten/linken Ende verlaengern; Konzerte erscheinen als Meilensteine.
  let tlDays = 91;
  let tlStart = addDays(getMonday(new Date()), -7);
  const DAY_MS = 86400000;
  function tlDayIndex(iso) { return Math.round((new Date(iso + 'T00:00:00') - tlStart) / DAY_MS); }

  async function renderTimeline() {
    const box = document.getElementById('timeline');
    document.querySelectorAll('[data-tl-range]').forEach(b => b.classList.toggle('active', +b.dataset.tlRange === tlDays));
    const personSel = document.getElementById('tl-person');
    if (personSel.options.length <= 1) {
      personSel.innerHTML = '<option value="">Alle Personen</option>' + people.filter(p => p.active).map(p => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('');
    }
    const personId = +personSel.value || null;
    const showDone = document.getElementById('tl-show-done').checked;
    const todayIso = isoDate(new Date());
    const endIso = isoDate(addDays(tlStart, tlDays - 1));
    const startIso = isoDate(tlStart);

    const dated = tasks.filter(t => (t.due_date || t.start_date)
      && (showDone || t.status !== 'erledigt')
      && (!personId || t.people.some(p => p.id === personId)));
    const undatedCount = tasks.filter(t => !t.due_date && !t.start_date && t.status !== 'erledigt').length;
    const span = t => {
      const s0 = t.start_date && (!t.due_date || t.start_date <= t.due_date) ? t.start_date : (t.due_date || t.start_date);
      return [s0, t.due_date || t.start_date];
    };
    const visible = dated.filter(t => { const [a, b] = span(t); return b >= startIso && a <= endIso; });

    const groups = new Map();
    visible.forEach(t => {
      const key = t.project ? t.project.id : 0;
      if (!groups.has(key)) groups.set(key, { project: t.project, tasks: [] });
      groups.get(key).tasks.push(t);
    });
    const ordered = [...groups.values()].sort((a, b) => (a.project ? 0 : 1) - (b.project ? 0 : 1) || (a.project ? a.project.name.localeCompare(b.project.name, 'de') : 0));
    ordered.forEach(g => g.tasks.sort((a, b) => span(a)[0].localeCompare(span(b)[0]) || span(a)[1].localeCompare(span(b)[1])));

    let concerts = [];
    if (can('nk_projects')) {
      try { concerts = (await api('/api/nk/concerts')).filter(c => c.date && c.date >= startIso && c.date <= endIso && c.status !== 'Abgesagt'); } catch (e) { /* egal */ }
    }

    const pct = i => (i / tlDays * 100).toFixed(3) + '%';
    // Kopfzeile: bei 6 Monaten Monate, sonst Kalenderwochen
    let head = '';
    if (tlDays > 120) {
      let d = new Date(tlStart.getFullYear(), tlStart.getMonth(), 1);
      while (d <= addDays(tlStart, tlDays)) {
        const from = Math.max(0, tlDayIndex(isoDate(d)));
        const next = new Date(d.getFullYear(), d.getMonth() + 1, 1);
        const to = Math.min(tlDays, tlDayIndex(isoDate(next)));
        if (to > from) head += `<span style="left:${pct(from)};width:${pct(to - from)}"><b>${MONTHS_LONG[d.getMonth()]}</b>${d.getFullYear()}</span>`;
        d = next;
      }
    } else {
      for (let i = 0; i < tlDays; i += 7) {
        const d = addDays(tlStart, i);
        head += `<span style="left:${pct(i)};width:${pct(7)}"><b>KW ${isoWeek(d)}</b>${d.getDate()}.${d.getMonth() + 1}.</span>`;
      }
    }
    const todayIdx = tlDayIndex(todayIso);
    const todayLine = todayIdx >= 0 && todayIdx < tlDays ? `<div class="tl-today" style="left:${pct(todayIdx + 0.5)}"></div>` : '';
    const weekends = [];
    if (tlDays <= 91) for (let i = 0; i < tlDays; i++) { const wd = addDays(tlStart, i).getDay(); if (wd === 6) weekends.push(`<div class="tl-weekend" style="left:${pct(i)};width:${pct(2)}"></div>`); }

    let names = '', lanes = '';
    ordered.forEach(g => {
      const color = g.project ? g.project.color : 'var(--ink-faint)';
      const spans = g.tasks.map(span);
      const gFrom = Math.max(0, tlDayIndex(spans.reduce((m, s) => s[0] < m ? s[0] : m, spans[0][0])));
      const gTo = Math.min(tlDays, tlDayIndex(spans.reduce((m, s) => s[1] > m ? s[1] : m, spans[0][1])) + 1);
      const done = g.tasks.filter(t => t.status === 'erledigt').length;
      names += `<div class="tl-name sec"><span class="color-dot" style="background:${color}"></span><span class="trunc">${escapeHtml(g.project ? g.project.name : 'Ohne Projekt')}</span><span class="tl-n">${g.tasks.length}</span></div>`;
      lanes += `<div class="tl-lane sec"><div class="tl-sum" style="left:${pct(gFrom)};width:${pct(Math.max(gTo - gFrom, 0.5))};background:${color}"></div></div>`;
      g.tasks.forEach(t => {
        const [a, b] = span(t);
        const from = tlDayIndex(a), to = tlDayIndex(b) + 1;
        const cf = Math.max(0, from), ct = Math.min(tlDays, to);
        const late = t.status !== 'erledigt' && t.due_date && t.due_date < todayIso;
        const initialsTxt = t.people.map(p => personShort(p)).join(' ');
        names += `<div class="tl-name" data-task-row="${t.id}"><span class="trunc">${escapeHtml(t.title)}</span></div>`;
        lanes += `<div class="tl-lane"><div class="tl-b ${late ? 'late' : ''} ${t.status === 'erledigt' ? 'done' : ''} ${from < 0 ? 'cut-l' : ''} ${to > tlDays ? 'cut-r' : ''}"
          data-tl-task="${t.id}" data-from="${a}" data-to="${b}" style="left:${pct(cf)};width:${pct(ct - cf)};--c:${color}" title="${escapeHtml(t.title)} · ${fmtDateDE(a)}${a !== b ? ' – ' + fmtDateDE(b) : ''}">
          <span class="tl-h l"></span><span class="tl-bt">${escapeHtml(t.title)}</span>${initialsTxt ? `<span class="tl-who">${escapeHtml(initialsTxt)}</span>` : ''}<span class="tl-h r"></span></div></div>`;
      });
    });
    if (concerts.length) {
      names += `<div class="tl-name sec"><span class="color-dot" style="background:var(--violet)"></span><span class="trunc">Konzerte</span><span class="tl-n">${concerts.length}</span></div>`;
      lanes += `<div class="tl-lane sec">${concerts.map(c => `<div class="tl-ms" style="left:${pct(tlDayIndex(c.date) + 0.5)}" title="${escapeHtml(c.title)} · ${fmtDateDE(c.date)}"></div><span class="tl-ms-l" style="left:calc(${pct(tlDayIndex(c.date) + 0.5)} + 10px)">${escapeHtml(c.title)}</span>`).join('')}</div>`;
    }
    if (!ordered.length && !concerts.length) {
      names = '';
      lanes = '<div class="tl-empty">In diesem Zeitraum gibt es keine Aufgaben mit Datum.</div>';
    }
    box.innerHTML = `
      <div class="tl-names"><div class="tl-head tl-head-label">Projekt / Aufgabe</div>${names}</div>
      <div class="tl-lanes"><div class="tl-head">${head}</div><div class="tl-body">${weekends.join('')}${lanes}${todayLine}</div></div>`;
    document.getElementById('tl-hint').textContent = undatedCount
      ? `${undatedCount} offene ${undatedCount === 1 ? 'Aufgabe hat' : 'Aufgaben haben'} kein Datum und ${undatedCount === 1 ? 'erscheint' : 'erscheinen'} nicht in der Zeitleiste. Balken ziehen verschiebt die Aufgabe, an den Enden ziehen ändert Beginn oder Fälligkeit.`
      : 'Balken ziehen verschiebt die Aufgabe, an den Enden ziehen ändert Beginn oder Fälligkeit.';
    box.querySelectorAll('.tl-name[data-task-row]').forEach(el => el.addEventListener('click', () => startEditTask(+el.dataset.taskRow)));
    box.querySelectorAll('.tl-b').forEach(wireTimelineBar);
  }

  function isoWeek(d) {
    const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    const day = t.getUTCDay() || 7;
    t.setUTCDate(t.getUTCDate() + 4 - day);
    const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
    return Math.ceil(((t - yearStart) / DAY_MS + 1) / 7);
  }

  function wireTimelineBar(bar) {
    bar.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const mode = e.target.classList.contains('l') ? 'start' : e.target.classList.contains('r') ? 'end' : 'move';
      const lanes = document.querySelector('#timeline .tl-body');
      const dayPx = lanes.getBoundingClientRect().width / tlDays;
      const startX = e.clientX;
      const origLeft = bar.offsetLeft, origWidth = bar.offsetWidth;
      let delta = 0, moved = false;
      bar.setPointerCapture(e.pointerId);
      const onMove = (ev) => {
        const dx = ev.clientX - startX;
        if (Math.abs(dx) > 3) moved = true;
        delta = Math.round(dx / dayPx);
        if (mode === 'move') bar.style.left = (origLeft + delta * dayPx) + 'px';
        if (mode === 'end') bar.style.width = Math.max(dayPx, origWidth + delta * dayPx) + 'px';
        if (mode === 'start') { const d = Math.min(delta, Math.round(origWidth / dayPx) - 1); bar.style.left = (origLeft + d * dayPx) + 'px'; bar.style.width = (origWidth - d * dayPx) + 'px'; }
      };
      const onUp = async () => {
        bar.removeEventListener('pointermove', onMove);
        bar.removeEventListener('pointerup', onUp);
        bar.removeEventListener('pointercancel', onUp);
        const id = +bar.dataset.tlTask;
        if (!moved) { startEditTask(id); return; }
        if (!delta) { renderTimeline(); return; }
        const shift = iso => isoDate(addDays(new Date(iso + 'T00:00:00'), delta));
        const from = bar.dataset.from, to = bar.dataset.to;
        let newFrom = from, newTo = to;
        if (mode === 'move') { newFrom = shift(from); newTo = shift(to); }
        if (mode === 'end') { newTo = shift(to); if (newTo < from) newTo = from; }
        if (mode === 'start') { newFrom = shift(from); if (newFrom > to) newFrom = to; }
        const payload = { due_date: newTo };
        if (newFrom !== newTo) payload.start_date = newFrom; else payload.clear_start_date = true;
        try {
          await api(`/api/tasks/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
        } catch (err) { alert(err.message); }
        await loadTasks();
        renderTimeline();
      };
      bar.addEventListener('pointermove', onMove);
      bar.addEventListener('pointerup', onUp);
      bar.addEventListener('pointercancel', onUp);
    });
  }

  document.querySelectorAll('[data-tl-range]').forEach(b => b.addEventListener('click', () => { tlDays = +b.dataset.tlRange; renderTimeline(); }));
  document.getElementById('tl-prev').addEventListener('click', () => { tlStart = addDays(tlStart, -Math.round(tlDays / 3 / 7) * 7 || -7); renderTimeline(); });
  document.getElementById('tl-next').addEventListener('click', () => { tlStart = addDays(tlStart, Math.round(tlDays / 3 / 7) * 7 || 7); renderTimeline(); });
  document.getElementById('tl-today').addEventListener('click', () => { tlStart = addDays(getMonday(new Date()), -7); renderTimeline(); });
  document.getElementById('tl-person').addEventListener('change', renderTimeline);
  document.getElementById('tl-show-done').addEventListener('change', renderTimeline);

  // ================= JAHRESKALENDER =================
  const MONTH_NAMES = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
  let ycYear = new Date().getFullYear();
  let ycHalf = 'h1';
  let ycEvents = [];
  let ycContractEvents = [];
  let ycNkConcerts = [];
  const NK_CONCERT_COLOR = '#8b5cf6';
  const CONTRACT_EVENT_COLOR = '#e11d48';
  let ycExternalEvents = [];
  let ycSchoolHolidays = [];
  let ycPublicHolidays = [];
  let ycExternalCalendars = [];

  // Prueft beim Laden, ob dieses Fenster ueber den "andere Haelfte oeffnen"-Link
  // gestartet wurde, und stellt dann direkt auf den Jahreskalender + die passende Haelfte.
  function initYearCalendarFromUrl() {
    const params = new URLSearchParams(window.location.search);
    if (params.get('yc') === 'h2') {
      ycHalf = 'h2';
      const y = params.get('ycyear');
      if (y) ycYear = +y;
    }
  }

  async function loadYearCalendarData() {
    let allContractEvents;
    [ycEvents, ycExternalEvents, ycSchoolHolidays, ycPublicHolidays, ycExternalCalendars, allContractEvents] = await Promise.all([
      api(`/api/year-events?year=${ycYear}`),
      api(`/api/external-calendar-events?year=${ycYear}`),
      api(`/api/school-holidays?year=${ycYear}`),
      api(`/api/public-holidays?year=${ycYear}`),
      api('/api/external-calendars'),
      api('/api/contract-events'),
    ]);
    ycContractEvents = allContractEvents.filter(e => e.date && e.date.startsWith(String(ycYear)));
    // Konzerte der Neckarsulmer Konzerte (nur fuer Konten mit Zugriff) ebenfalls anzeigen
    ycNkConcerts = [];
    if (can('nk_projects')) {
      try {
        ycNkConcerts = (await api('/api/nk/concerts')).filter(c => c.date && c.date.startsWith(String(ycYear)) && c.status !== 'Abgesagt');
      } catch (e) { /* optional */ }
    }
  }

  // Veranstaltungen aus dem Vertraege-Bereich erscheinen automatisch im Jahreskalender
  // (nur lesend - bearbeitet werden sie weiter im Vertraege-Tab).
  function ycContractEventLabel(e) {
    return `🎪 ${e.time ? e.time.slice(0, 5) + ' ' : ''}${e.title}`;
  }

  // Regenbogenfarben je Monat (rein dekorativ für die Spaltenköpfe, angelehnt an
  // klassische Jahresplaner-Poster) - unabhaengig von den Projektfarben der Termine.
  const MONTH_COLORS = ['#3b82f6', '#0ea5e9', '#14b8a6', '#65c96f', '#a3d939', '#eab308', '#f97316', '#ef4444', '#ec4899', '#d946ef', '#a855f7', '#6366f1'];

  function isSchoolHoliday(dateIso) {
    return ycSchoolHolidays.some(h => dateIso >= h.from && dateIso <= h.to);
  }

  // Baut das Label fuer einen Jahreskalender-Termin inkl. Uhrzeit-Praefix, z.B. "18:00–20:00 Probe"
  function ycEventLabel(e) {
    if (e.start_time && e.end_time) return `${e.start_time.slice(0, 5)}–${e.end_time.slice(0, 5)} ${e.title}`;
    if (e.start_time) return `${e.start_time.slice(0, 5)} ${e.title}`;
    return e.title;
  }

  // Lineares Monats-Spalten-Layout (wie ein Wand-Jahresplaner): jede Spalte ist ein
  // Monat, jede Zeile ein Tag. Termine erscheinen als lesbarer Text direkt in der
  // Zeile (nicht nur als Punkt), damit man auf einen Blick sieht, was ansteht.
  const DOW_SHORT = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];

  function renderMonthColumnHtml(year, monthIndex) {
    const daysInMonth = new Date(year, monthIndex + 1, 0).getDate();
    const todayIso = isoDate(new Date());

    let rows = '';
    for (let d = 1; d <= daysInMonth; d++) {
      const dateIso = `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const dow = new Date(year, monthIndex, d).getDay();
      const isWeekend = dow === 0 || dow === 6;
      const isPublicHoliday = ycPublicHolidays.includes(dateIso);
      const isSchool = isSchoolHoliday(dateIso);
      const dayEvents = ycEvents.filter(e => e.date === dateIso);
      const dayExternal = ycExternalEvents.filter(e => e.date === dateIso);
      const dayContract = ycContractEvents.filter(e => e.date === dateIso);
      const allDayItems = [
        ...ycNkConcerts.filter(c => c.date === dateIso).map(c => ({ title: `🎵 ${c.time ? c.time.slice(0, 5) + ' ' : ''}${c.title}`, color: NK_CONCERT_COLOR })),
        ...dayContract.map(e => ({ title: ycContractEventLabel(e), color: CONTRACT_EVENT_COLOR })),
        ...dayEvents.map(e => ({ title: ycEventLabel(e), color: e.project_color || '#8a8d90' })),
        ...dayExternal.map(e => ({ title: e.title, color: e.calendar_color })),
      ];
      const shown = allDayItems.slice(0, 3);
      const moreCount = allDayItems.length - shown.length;
      const chips = shown.map(it => `<span class="yc-event-chip" style="background:${it.color}" title="${escapeHtml(it.title)}">${escapeHtml(it.title)}</span>`).join('')
        + (moreCount > 0 ? `<span class="yc-event-more">+${moreCount} weitere</span>` : '');

      const classes = ['yc-day-row'];
      if (isWeekend) classes.push('yc-weekend');
      if (isSchool) classes.push('yc-school-holiday');
      if (isPublicHoliday) classes.push('yc-public-holiday');
      if (dateIso === todayIso) classes.push('yc-today');

      rows += `
        <div class="${classes.join(' ')}" data-yc-day="${dateIso}" title="${isPublicHoliday ? 'Feiertag' : ''}${isSchool ? ' Schulferien' : ''}">
          <span class="yc-day-num">${String(d).padStart(2, '0')} <span class="yc-day-dow">${DOW_SHORT[dow]}</span></span>
          <div class="yc-day-events">${chips}</div>
        </div>
      `;
    }

    return `
      <div class="yc-month-col">
        <div class="yc-month-col-header" style="background:${MONTH_COLORS[monthIndex]}">${MONTH_NAMES[monthIndex]}</div>
        ${rows}
      </div>
    `;
  }

  function isMobileViewport() { return window.innerWidth <= 820; }

  let ycMobileMonthsShown = 0;
  const YC_MOBILE_INITIAL_MONTHS = 3;
  const YC_MOBILE_LOAD_MORE = 2;

  async function renderYearCalendar() {
    document.getElementById('yc-year-label').textContent = ycYear;
    document.getElementById('yc-half-label').textContent = ycHalf === 'h1' ? 'Januar – Juni' : 'Juli – Dezember';
    await loadYearCalendarData();

    if (isMobileViewport()) {
      // App-Version: keine Jahreshaelften-Umschaltung, stattdessen alle 12 Monate des Jahres
      // fortlaufend untereinander, anfangs nur ein paar, weitere werden beim Runterscrollen
      // automatisch angehaengt (siehe setupYcInfiniteScroll).
      ycMobileMonthsShown = Math.min(YC_MOBILE_INITIAL_MONTHS, 12);
      renderYcMobileMonths();
    } else {
      const monthsRange = ycHalf === 'h1' ? [0, 1, 2, 3, 4, 5] : [6, 7, 8, 9, 10, 11];
      document.getElementById('yc-months-grid').innerHTML = monthsRange.map(m => renderMonthColumnHtml(ycYear, m)).join('');
      document.querySelectorAll('[data-yc-day]').forEach(el => el.addEventListener('click', () => openYcDayModal(el.dataset.ycDay)));
    }

    renderYcExternalList();
    loadYcShareLink();
  }

  function renderYcMobileMonths() {
    const grid = document.getElementById('yc-months-grid');
    const monthsRange = Array.from({ length: ycMobileMonthsShown }, (_, i) => i);
    grid.innerHTML = monthsRange.map(m => renderMonthColumnHtml(ycYear, m)).join('');
    grid.querySelectorAll('[data-yc-day]').forEach(el => el.addEventListener('click', () => openYcDayModal(el.dataset.ycDay)));
  }

  // Laedt beim Runterscrollen weitere Monate des aktuellen Jahres nach (Endlos-Scroll-Gefuehl),
  // damit man auf dem Handy nicht erst umstaendlich zwischen Jahreshaelften wechseln muss.
  let ycScrollListenerAttached = false;
  function setupYcInfiniteScroll() {
    if (ycScrollListenerAttached) return;
    ycScrollListenerAttached = true;
    window.addEventListener('scroll', () => {
      if (!isMobileViewport()) return;
      if (!document.getElementById('tab-yearcalendar').classList.contains('active')) return;
      if (ycMobileMonthsShown >= 12) return;
      const scrollBottom = window.innerHeight + window.scrollY;
      if (scrollBottom >= document.body.scrollHeight - 400) {
        ycMobileMonthsShown = Math.min(ycMobileMonthsShown + YC_MOBILE_LOAD_MORE, 12);
        renderYcMobileMonths();
      }
    });
  }

  function renderYcExternalList() {
    const container = document.getElementById('yc-external-list');
    if (!ycExternalCalendars.length) {
      container.innerHTML = '<p class="empty-state">Noch keine externen Kalender abonniert.</p>';
      return;
    }
    container.innerHTML = ycExternalCalendars.map(c => `
      <div class="time-row-item">
        <div>
          <div class="tri-main"><span class="color-dot" style="background:${c.color}"></span> <strong>${escapeHtml(c.name)}</strong></div>
          <div class="tri-meta">${c.last_sync_error ? 'Fehler: ' + escapeHtml(c.last_sync_error) : c.last_synced_at ? 'Zuletzt aktualisiert: ' + c.last_synced_at : 'Noch nicht synchronisiert'}</div>
        </div>
        <div class="row-actions">
          <button class="ghost" data-sync-cal="${c.id}">Jetzt aktualisieren</button>
          <button class="danger" data-delete-cal="${c.id}">Löschen</button>
        </div>
      </div>
    `).join('');
    container.querySelectorAll('[data-sync-cal]').forEach(b => b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        await api(`/api/external-calendars/${b.dataset.syncCal}/sync`, { method: 'POST' });
      } catch (err) { /* Fehler steht ohnehin in last_sync_error */ }
      await renderYearCalendar();
    }));
    container.querySelectorAll('[data-delete-cal]').forEach(b => b.addEventListener('click', async () => {
      if (!confirm('Diesen abonnierten Kalender wirklich entfernen?')) return;
      await api(`/api/external-calendars/${b.dataset.deleteCal}`, { method: 'DELETE' });
      await renderYearCalendar();
    }));
  }

  const ycDayModal = document.getElementById('yc-day-modal-overlay');
  let ycSelectedDate = null;

  function openYcDayModal(dateIso) {
    ycSelectedDate = dateIso;
    document.getElementById('yc-day-modal-title').textContent = fmtDateDE(dateIso);
    const dayEvents = ycEvents.filter(e => e.date === dateIso);
    const dayExternal = ycExternalEvents.filter(e => e.date === dateIso);
    const dayContract = ycContractEvents.filter(e => e.date === dateIso);
    const body = document.getElementById('yc-day-modal-body');

    const notes = [];
    if (ycPublicHolidays.includes(dateIso)) notes.push('<div class="hint">Gesetzlicher Feiertag</div>');
    if (isSchoolHoliday(dateIso)) notes.push('<div class="hint">Schulferien (Baden-Württemberg)</div>');

    const rows = [
      ...ycNkConcerts.filter(c => c.date === dateIso).map(c => `
        <div class="yc-day-event-row">
          <span><span class="color-dot" style="background:${NK_CONCERT_COLOR}"></span> 🎵 ${c.time ? c.time.slice(0, 5) + ' ' : ''}${escapeHtml(c.title)} · <span class="task-meta">Neckarsulmer Konzerte</span></span>
          <span class="row-actions"><button type="button" class="ghost" data-open-nk-concert="${c.id}">Öffnen</button></span>
        </div>
      `),
      ...dayContract.map(e => `
        <div class="yc-day-event-row">
          <span><span class="color-dot" style="background:${CONTRACT_EVENT_COLOR}"></span> ${escapeHtml(ycContractEventLabel(e))} · <span class="task-meta">Veranstaltung</span></span>
          <span class="row-actions">
            ${can('contracts') ? `<button type="button" class="ghost" data-open-contract-event="${e.id}">Öffnen</button>` : ''}
          </span>
        </div>
      `),
      ...dayEvents.map(e => `
        <div class="yc-day-event-row">
          <span><span class="color-dot" style="background:${e.project_color || '#8a8d90'}"></span> ${escapeHtml(ycEventLabel(e))}${e.project_name ? ' · ' + escapeHtml(e.project_name) : ''}</span>
          <span class="row-actions">
            <button type="button" class="danger" data-delete-yc-event="${e.id}">Löschen</button>
            ${e.recurrence_group ? `<button type="button" class="danger" data-delete-yc-group="${e.recurrence_group}">Ganze Serie löschen</button>` : ''}
          </span>
        </div>
      `),
      ...dayExternal.map(e => `
        <div class="yc-day-event-row">
          <span><span class="color-dot" style="background:${e.calendar_color}"></span> ${escapeHtml(e.title)} · <span class="task-meta">${escapeHtml(e.calendar_name)}</span></span>
        </div>
      `),
    ];

    body.innerHTML = notes.join('') + `<div class="yc-day-modal-list">${rows.length ? rows.join('') : '<p class="empty-state">Keine Termine an diesem Tag.</p>'}</div>`;

    body.querySelectorAll('[data-open-nk-concert]').forEach(b => b.addEventListener('click', () => {
      closeYcDayModal();
      switchTab('nk_projects');
      openNkConcert(+b.dataset.openNkConcert);
    }));
    body.querySelectorAll('[data-open-contract-event]').forEach(b => b.addEventListener('click', () => {
      closeYcDayModal();
      document.querySelector('[data-tab="contracts"]').click();
      openContractDetail(+b.dataset.openContractEvent);
    }));
    body.querySelectorAll('[data-delete-yc-event]').forEach(b => b.addEventListener('click', async () => {
      if (!confirm('Diesen Termin löschen?')) return;
      await api(`/api/year-events/${b.dataset.deleteYcEvent}`, { method: 'DELETE' });
      await renderYearCalendar();
      openYcDayModal(dateIso);
    }));
    body.querySelectorAll('[data-delete-yc-group]').forEach(b => b.addEventListener('click', async () => {
      if (!confirm('Die komplette Wiederholungsserie löschen? Das entfernt alle Termine dieser Reihe, nicht nur diesen Tag.')) return;
      await api(`/api/year-events/group/${b.dataset.deleteYcGroup}`, { method: 'DELETE' });
      await renderYearCalendar();
      openYcDayModal(dateIso);
    }));

    ycDayModal.classList.remove('hidden');
  }

  function closeYcDayModal() {
    ycDayModal.classList.add('hidden');
    ycSelectedDate = null;
  }
  document.getElementById('yc-day-modal-close').addEventListener('click', closeYcDayModal);
  ycDayModal.addEventListener('click', (e) => { if (e.target === ycDayModal) closeYcDayModal(); });
  document.getElementById('yc-day-modal-add').addEventListener('click', () => {
    if (ycSelectedDate) document.getElementById('yc-event-date').value = ycSelectedDate;
    closeYcDayModal();
    document.getElementById('yc-event-title').focus();
  });

  document.getElementById('yc-event-recurrence').addEventListener('change', (e) => {
    document.getElementById('yc-event-until').classList.toggle('hidden', e.target.value === 'keine');
  });

  document.getElementById('yc-event-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = document.getElementById('yc-event-title').value.trim();
    const date = document.getElementById('yc-event-date').value;
    if (!title || !date) return;
    const projectVal = document.getElementById('yc-event-project').value;
    const recurrenceType = document.getElementById('yc-event-recurrence').value;
    const until = document.getElementById('yc-event-until').value;
    const endDate = document.getElementById('yc-event-end-date').value;
    if (endDate && endDate < date) { alert('Das Enddatum darf nicht vor dem Startdatum liegen.'); return; }
    const payload = {
      title, date, project_id: projectVal ? +projectVal : null,
      start_time: document.getElementById('yc-event-start-time').value || null,
      end_time: document.getElementById('yc-event-end-time').value || null,
    };
    if (endDate && endDate > date) {
      payload.end_date = endDate;
    } else if (recurrenceType !== 'keine' && until) {
      payload.recurrence = { type: recurrenceType, until };
    }
    await api('/api/year-events', { method: 'POST', body: JSON.stringify(payload) });
    document.getElementById('yc-event-form').reset();
    setSearchableProjectValue('yc-event-project', '');
    document.getElementById('yc-event-until').classList.add('hidden');
    await renderYearCalendar();
  });

  document.getElementById('yc-external-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = document.getElementById('yc-ext-name').value.trim();
    const ical_url = document.getElementById('yc-ext-url').value.trim();
    const color = document.getElementById('yc-ext-color').value;
    if (!name || !ical_url) return;
    try {
      await api('/api/external-calendars', { method: 'POST', body: JSON.stringify({ name, ical_url, color }) });
      document.getElementById('yc-external-form').reset();
      document.getElementById('yc-ext-color').value = '#8a8d90';
      await renderYearCalendar();
    } catch (err) {
      alert(err.message);
    }
  });

  document.getElementById('yc-year-prev').addEventListener('click', () => { ycYear--; renderYearCalendar(); });
  document.getElementById('yc-year-next').addEventListener('click', () => { ycYear++; renderYearCalendar(); });

  async function loadYcShareLink() {
    const data = await api('/api/year-calendar/share-info');
    document.getElementById('yc-share-link').value = data.url;
  }
  document.getElementById('yc-share-copy').addEventListener('click', () => {
    const input = document.getElementById('yc-share-link');
    input.select();
    navigator.clipboard?.writeText(input.value).catch(() => {});
  });
  document.getElementById('yc-share-regenerate').addEventListener('click', async () => {
    if (!confirm('Neuen Link erzeugen? Der alte Link funktioniert danach nicht mehr — bereits eingebundene Kalender-Apps müssten neu verknüpft werden.')) return;
    const data = await api('/api/year-calendar/share-info/regenerate', { method: 'POST' });
    document.getElementById('yc-share-link').value = data.url;
  });

  document.getElementById('yc-open-other-half').addEventListener('click', (e) => {
    e.preventDefault();
    const otherHalf = ycHalf === 'h1' ? 'h2' : 'h1';
    window.open(`${window.location.pathname}?yc=${otherHalf}&ycyear=${ycYear}`, '_blank');
  });

  // Vollbild-Umschaltung fuer den gesamten Jahreskalender-Bereich, ueber die Fullscreen-API
  // des Browsers - nuetzlich, um mehr von den Monaten gleichzeitig zu sehen.
  const ycFullscreenBtn = document.getElementById('yc-fullscreen-btn');
  ycFullscreenBtn.addEventListener('click', () => {
    const section = document.getElementById('tab-yearcalendar');
    if (!document.fullscreenElement) {
      section.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.();
    }
  });
  document.addEventListener('fullscreenchange', () => {
    const isFullscreen = document.fullscreenElement === document.getElementById('tab-yearcalendar');
    ycFullscreenBtn.textContent = isFullscreen ? '✕ Vollbild verlassen' : '⛶ Vollbild';
  });

  // Beim allerersten Wechsel in den Jahreskalender (H1-Ansicht, einmal pro Browser-Sitzung)
  // automatisch ein zweites Browser-Tab mit der zweiten Jahreshaelfte oeffnen - gedacht zum
  // Rueberziehen auf einen zweiten Bildschirm fuer den vollen Jahresueberblick.
  function maybeAutoOpenSecondHalf() {
    if (ycHalf !== 'h1') return;
    if (sessionStorage.getItem('yc_second_half_opened')) return;
    sessionStorage.setItem('yc_second_half_opened', '1');
    window.open(`${window.location.pathname}?yc=h2&ycyear=${ycYear}`, '_blank');
  }

  // ================= ACCOUNT / LOGIN =================
  const accountBtn = document.getElementById('account-btn');
  const accountDropdown = document.getElementById('account-dropdown');

  accountBtn.addEventListener('click', () => accountDropdown.classList.toggle('hidden'));
  document.addEventListener('click', (e) => {
    if (!accountBtn.contains(e.target) && !accountDropdown.contains(e.target)) accountDropdown.classList.add('hidden');
  });

  // Darstellung (Hell / Dunkel / System), pro Geraet gespeichert. Gesetzt wird sie schon im
  // <head>, damit nichts aufblitzt - hier nur Umschalten und Markieren der aktiven Wahl.
  function applyTheme(choice) {
    document.documentElement.dataset.theme = choice;
    try { localStorage.setItem('office_theme', choice); } catch (e) { /* egal */ }
    const dark = choice === 'dark' || (choice === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = dark ? '#0d1015' : '#ece5d8';
    document.querySelectorAll('[data-theme-choice]').forEach(b => b.classList.toggle('active', b.dataset.themeChoice === choice));
    document.documentElement.classList.toggle('is-dark', dark);
    document.getElementById('theme-toggle-btn').title = dark ? 'Hell anzeigen' : 'Dunkel anzeigen';
  }
  // Mond/Sonne oben rechts: wechselt direkt zwischen hell und dunkel (auch aus "System" heraus)
  document.getElementById('theme-toggle-btn').addEventListener('click', () => {
    applyTheme(document.documentElement.classList.contains('is-dark') ? 'light' : 'dark');
  });
  document.querySelectorAll('[data-theme-choice]').forEach(b => b.addEventListener('click', () => applyTheme(b.dataset.themeChoice)));
  applyTheme(document.documentElement.dataset.theme || 'light');

  document.getElementById('logout-btn').addEventListener('click', async () => {
    await api('/api/logout', { method: 'POST' });
    window.location.href = '/login.html';
  });

  const passwordModal = document.getElementById('password-modal-overlay');
  const pwError = document.getElementById('pw-error');
  document.getElementById('change-password-btn').addEventListener('click', () => {
    accountDropdown.classList.add('hidden');
    document.getElementById('pw-current').value = '';
    document.getElementById('pw-new').value = '';
    pwError.classList.add('hidden');
    passwordModal.classList.remove('hidden');
  });
  document.getElementById('pw-cancel').addEventListener('click', () => passwordModal.classList.add('hidden'));
  passwordModal.addEventListener('click', (e) => { if (e.target === passwordModal) passwordModal.classList.add('hidden'); });
  document.getElementById('pw-confirm').addEventListener('click', async () => {
    const current_password = document.getElementById('pw-current').value;
    const new_password = document.getElementById('pw-new').value;
    try {
      await api('/api/account/change-password', { method: 'POST', body: JSON.stringify({ current_password, new_password }) });
      passwordModal.classList.add('hidden');
    } catch (err) {
      pwError.textContent = err.message;
      pwError.classList.remove('hidden');
    }
  });

  // ---------- Benutzerverwaltung & Freigaben ----------
  const usersModal = document.getElementById('users-modal-overlay');
  const usersError = document.getElementById('users-error');
  const TAB_LABELS = [
    ['tasks', 'Aufgaben'], ['calendar', 'Wochenplanung'], ['people', 'Personen/Projekte'],
    ['timetracking', 'Zeiterfassung'], ['yearcalendar', 'Jahreskalender'], ['contracts', 'Verträge'], ['events', 'Events'], ['surveys', 'Umfragen'],
    ['nk_projects', 'NK · Events'], ['nk_sponsors', 'NK · Sponsoren'], ['nk_polls', 'NK · Terminfindung'], ['nk_contacts', 'NK · Kontakte'],
    ['finder', 'Kreatief · Finder'], ['loc_voctails_tour', 'Locations · Voctails · Tourplanung'], ['marketing', 'Marketing · Social Media & Grafik'],
  ];
  const TAB_PRESETS = {
    nk: ['nk_projects', 'nk_sponsors', 'nk_polls', 'nk_contacts'],
    office: ['tasks', 'calendar', 'people', 'timetracking', 'yearcalendar', 'contracts', 'events', 'surveys'],
    all: TAB_LABELS.map(t => t[0]),
  };

  function tabChecksHtml(selected, name) {
    return TAB_LABELS.map(([key, label]) => `
      <label class="tab-check ${key.startsWith('nk_') ? 'tab-check-nk' : ''}">
        <input type="checkbox" name="${name}" value="${key}" ${selected.includes(key) ? 'checked' : ''}>
        <span>${escapeHtml(label)}</span>
      </label>`).join('');
  }
  function readTabChecks(container) {
    return [...container.querySelectorAll('input[type="checkbox"][value]:checked')].map(cb => cb.value);
  }
  function personOptionsHtml(selectedId, excludeIds) {
    return '<option value="">— keine —</option>' + people.filter(p => p.active || p.id === selectedId)
      .filter(p => p.id === selectedId || !excludeIds.has(p.id))
      .map(p => `<option value="${p.id}" ${p.id === selectedId ? 'selected' : ''}>${escapeHtml(personLabel(p))}</option>`).join('');
  }

  function showUsersError(msg) {
    usersError.textContent = msg;
    usersError.classList.remove('hidden');
    usersError.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  async function loadUsers() {
    const users = await api('/api/users');
    const linked = new Set(users.filter(u => u.person_id).map(u => u.person_id));
    const container = document.getElementById('users-list');
    container.innerHTML = users.map(u => `
      <div class="user-card" data-user-card="${u.id}">
        <div class="user-card-head">
          ${avatarHtml(u.display)}
          <div class="user-card-title">
            <strong>${escapeHtml(u.display.name)}</strong>
            <span class="task-meta">@${escapeHtml(u.username)}${u.is_me ? ' · du' : ''}</span>
          </div>
          ${u.is_admin ? '<span class="role-pill">Admin</span>' : ''}
        </div>
        <div class="user-card-body">
          <div class="time-row">
            <label>Anzeigename <input type="text" data-field="display_name" value="${escapeHtml(u.display_name || '')}" placeholder="${escapeHtml(u.person_name || u.username)}"></label>
            <label>Verknüpfte Person (Zeiterfassung)
              <select data-field="person_id">${personOptionsHtml(u.person_id, new Set([...linked].filter(id => id !== u.person_id)))}</select>
            </label>
          </div>
          <label class="inline-check"><input type="checkbox" data-field="is_admin" ${u.is_admin ? 'checked' : ''} ${u.is_me ? 'disabled title="Eigene Admin-Rechte können nicht entfernt werden"' : ''}> Admin</label>
          <div class="tab-presets">
            <span class="hint">Freigegebene Reiter:</span>
            <button type="button" class="ghost" data-preset="nk">Nur NK</button>
            <button type="button" class="ghost" data-preset="office">Büro</button>
            <button type="button" class="ghost" data-preset="all">Alles</button>
          </div>
          <div class="tab-check-grid">${tabChecksHtml(u.tabs, 'tabs-' + u.id)}</div>
          <div class="user-card-actions">
            <button type="button" data-save-user="${u.id}">Speichern</button>
            <button type="button" class="ghost" data-reset-user="${u.id}">Passwort setzen</button>
            ${u.is_me ? '' : `<button type="button" class="danger" data-delete-user="${u.id}">Löschen</button>`}
            <span class="save-feedback hidden" data-saved="${u.id}">✓ Gespeichert</span>
          </div>
          <div class="user-reset-row hidden" data-reset-row="${u.id}">
            <input type="password" placeholder="Neues Passwort (mind. 6 Zeichen)" autocomplete="new-password">
            <button type="button" data-reset-save="${u.id}">Passwort speichern</button>
          </div>
        </div>
      </div>
    `).join('');

    container.querySelectorAll('[data-preset]').forEach(b => b.addEventListener('click', () => {
      const card = b.closest('.user-card');
      const preset = TAB_PRESETS[b.dataset.preset];
      card.querySelectorAll('.tab-check-grid input').forEach(cb => { cb.checked = preset.includes(cb.value); });
    }));
    container.querySelectorAll('[data-save-user]').forEach(b => b.addEventListener('click', async () => {
      const card = b.closest('.user-card');
      const id = +b.dataset.saveUser;
      usersError.classList.add('hidden');
      try {
        await api(`/api/users/${id}`, {
          method: 'PUT',
          body: JSON.stringify({
            display_name: card.querySelector('[data-field="display_name"]').value,
            person_id: +card.querySelector('[data-field="person_id"]').value || null,
            is_admin: card.querySelector('[data-field="is_admin"]').checked,
            tabs: readTabChecks(card.querySelector('.tab-check-grid')),
          }),
        });
        await loadUsers();
        const fb = container.querySelector(`[data-saved="${id}"]`);
        if (fb) { fb.classList.remove('hidden'); setTimeout(() => fb.classList.add('hidden'), 2500); }
        if (id === currentUser.id) { await loadAccount(); fillPersonSelects(); }
      } catch (err) { showUsersError(err.message); }
    }));
    container.querySelectorAll('[data-reset-user]').forEach(b => b.addEventListener('click', () => {
      const row = container.querySelector(`[data-reset-row="${b.dataset.resetUser}"]`);
      row.classList.toggle('hidden');
      if (!row.classList.contains('hidden')) row.querySelector('input').focus();
    }));
    container.querySelectorAll('[data-reset-save]').forEach(b => b.addEventListener('click', async () => {
      const row = container.querySelector(`[data-reset-row="${b.dataset.resetSave}"]`);
      const input = row.querySelector('input');
      usersError.classList.add('hidden');
      try {
        await api(`/api/users/${b.dataset.resetSave}/password`, { method: 'PUT', body: JSON.stringify({ new_password: input.value }) });
        input.value = '';
        row.classList.add('hidden');
        alert('Passwort wurde geändert.');
      } catch (err) { showUsersError(err.message); }
    }));
    container.querySelectorAll('[data-delete-user]').forEach(b => b.addEventListener('click', async () => {
      if (!confirm('Dieses Benutzerkonto wirklich löschen? Kommentare bleiben erhalten, Abstimmungen dieses Kontos werden entfernt.')) return;
      try {
        await api(`/api/users/${b.dataset.deleteUser}`, { method: 'DELETE' });
        await loadUsers();
      } catch (err) { showUsersError(err.message); }
    }));
    return users;
  }

  function resetNewUserForm(users) {
    document.getElementById('new-user-username').value = '';
    document.getElementById('new-user-password').value = '';
    document.getElementById('new-user-display').value = '';
    document.getElementById('new-user-admin').checked = false;
    const linked = new Set((users || []).filter(u => u.person_id).map(u => u.person_id));
    document.getElementById('new-user-person').innerHTML = personOptionsHtml(null, linked);
    document.getElementById('new-user-tabs').innerHTML = tabChecksHtml(TAB_PRESETS.office, 'new-user-tabs');
  }

  document.querySelectorAll('[data-new-preset]').forEach(b => b.addEventListener('click', () => {
    const preset = TAB_PRESETS[b.dataset.newPreset];
    document.querySelectorAll('#new-user-tabs input').forEach(cb => { cb.checked = preset.includes(cb.value); });
  }));

  document.getElementById('manage-users-btn').addEventListener('click', async () => {
    accountDropdown.classList.add('hidden');
    usersError.classList.add('hidden');
    document.getElementById('user-new-card').open = false;
    usersModal.classList.remove('hidden');
    const users = await loadUsers();
    resetNewUserForm(users);
  });
  document.getElementById('users-modal-close').addEventListener('click', () => usersModal.classList.add('hidden'));
  usersModal.addEventListener('click', (e) => { if (e.target === usersModal) usersModal.classList.add('hidden'); });
  document.getElementById('users-add-confirm').addEventListener('click', async () => {
    usersError.classList.add('hidden');
    try {
      await api('/api/users', {
        method: 'POST',
        body: JSON.stringify({
          username: document.getElementById('new-user-username').value.trim(),
          password: document.getElementById('new-user-password').value,
          display_name: document.getElementById('new-user-display').value,
          person_id: +document.getElementById('new-user-person').value || null,
          is_admin: document.getElementById('new-user-admin').checked,
          tabs: readTabChecks(document.getElementById('new-user-tabs')),
        }),
      });
      const users = await loadUsers();
      resetNewUserForm(users);
      document.getElementById('user-new-card').open = false;
    } catch (err) { showUsersError(err.message); }
  });

  // ---------- Backup ----------
  document.getElementById('backup-now-btn').addEventListener('click', async (e) => {
    accountDropdown.classList.add('hidden');
    const btn = e.currentTarget;
    const originalText = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Sichert …';
    try {
      const result = await api('/api/backup/run', { method: 'POST' });
      if (result.skipped) {
        alert('Backup übersprungen: ' + result.message + '\n\nDropbox ist noch nicht eingerichtet (siehe README).');
      } else if (result.ok) {
        alert('Backup erfolgreich erstellt.');
      } else {
        alert('Backup fehlgeschlagen: ' + result.message);
      }
    } catch (err) {
      alert('Backup fehlgeschlagen: ' + err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = originalText;
    }
  });

  let currentUser = { id: null, username: null, person_id: null, person_name: null, is_admin: false, tabs: null };

  async function loadAccount() {
    try {
      const me = await api('/api/me');
      currentUser = me;
      const avatar = document.getElementById('account-avatar');
      avatar.textContent = me.short_code;
      avatar.style.background = me.color;
      document.getElementById('account-username').textContent = me.display_name;
      document.getElementById('account-dropdown-head').innerHTML = `
        <strong>${escapeHtml(me.display_name)}</strong>
        <span>@${escapeHtml(me.username)}${me.is_admin ? ' · Admin' : ''}</span>
        ${me.person_name ? `<span>Zeiterfassung als ${escapeHtml(me.person_name)}</span>` : ''}`;
      applyRoleRestrictions();
    } catch (e) { /* Redirect passiert bereits in api() bei 401 */ }
  }

  // Nicht-Admin-Logins (an eine Person gebunden) duerfen in der Zeiterfassung nur die
  // eigene Person sehen/bearbeiten (serverseitig ohnehin erzwungen); hier wird das
  // Frontend passend eingeschraenkt, damit gar nicht erst versucht wird, andere
  // auszuwaehlen. In Aufgaben/Kalender/Dashboard liegt nur der Fokus auf der eigenen
  // Person (voreingestellter Filter), der Rest bleibt einsehbar.
  function applyRoleRestrictions() {
    document.getElementById('manage-users-btn').classList.toggle('hidden', !currentUser.is_admin);
    document.getElementById('backup-now-btn').classList.toggle('hidden', !currentUser.is_admin);
    if (currentUser.is_admin) return;

    ['time-person', 'time-filter-person', 'timeoff-person'].forEach(id => {
      const el = document.getElementById(id);
      if (!el) return;
      el.innerHTML = `<option value="${currentUser.person_id || ''}">${escapeHtml(currentUser.person_name || '— keine Person verknüpft —')}</option>`;
      el.disabled = true;
    });

    // Fokus auf eigene Person im Aufgaben-Filter (bleibt umschaltbar)
    const taskPersonFilter = document.getElementById('task-filter-person');
    if (taskPersonFilter && currentUser.person_id) {
      taskPersonFilter.value = String(currentUser.person_id);
      taskFilters.person = String(currentUser.person_id);
    }
  }

  // ---------- Init ----------
  // ================= VERTRAEGE =================
  let contractEvents = [];
  let currentContractDetail = null;
  let contractEditingItemId = null;

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  async function loadContractEvents() {
    contractEvents = await api('/api/contract-events');
    const open = contractEvents.filter(e => e.status !== 'erledigt');
    const done = contractEvents.filter(e => e.status === 'erledigt');
    document.getElementById('contract-events-list').innerHTML = open.length
      ? open.map(contractEventCardHtml).join('')
      : '<p class="empty-state">Noch keine Veranstaltungen angelegt.</p>';
    document.getElementById('contract-done-card').classList.toggle('hidden', done.length === 0);
    document.getElementById('contract-done-count').textContent = `Erledigte Veranstaltungen (${done.length})`;
    document.getElementById('contract-done-list').innerHTML = done.map(contractEventCardHtml).join('');
    document.querySelectorAll('.contract-event-card').forEach(card => {
      card.addEventListener('click', () => openContractDetail(+card.dataset.eventId));
    });
  }

  function contractEventCardHtml(e) {
    const doneClass = e.status === 'erledigt' ? 'contract-event-card-done' : '';
    const progress = e.items_total ? `${e.items_done}/${e.items_total} Punkte erledigt` : 'Noch keine Punkte';
    return `
      <div class="contract-event-card ${doneClass}" data-event-id="${e.id}">
        <div class="cec-head">
          <span class="cec-date">${fmtDateDE(e.date)}${e.time ? ' · ' + e.time.slice(0, 5) : ''}</span>
          <span class="cec-title">${escapeHtml(e.title)}</span>
        </div>
        ${e.location ? `<div class="cec-meta">${escapeHtml(e.location)}</div>` : ''}
        <div class="cec-progress">${progress}</div>
      </div>
    `;
  }

  document.getElementById('contract-done-toggle').addEventListener('click', () => {
    const list = document.getElementById('contract-done-list');
    const chevron = document.getElementById('contract-done-chevron');
    const nowHidden = list.classList.toggle('hidden');
    chevron.classList.toggle('collapsed', nowHidden);
  });

  // ---- Neue Veranstaltung ----
  const contractNewOverlay = document.getElementById('contract-new-modal-overlay');
  document.getElementById('contract-new-btn').addEventListener('click', () => {
    document.getElementById('contract-new-form').reset();
    contractNewOverlay.classList.remove('hidden');
  });
  document.getElementById('contract-new-cancel').addEventListener('click', () => contractNewOverlay.classList.add('hidden'));
  contractNewOverlay.addEventListener('click', (e) => { if (e.target === contractNewOverlay) contractNewOverlay.classList.add('hidden'); });

  document.getElementById('contract-new-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = document.getElementById('contract-new-submit');
    submitBtn.disabled = true;
    submitBtn.textContent = 'Wird angelegt...';
    try {
      const payload = {
        title: document.getElementById('ce-title').value.trim(),
        date: document.getElementById('ce-date').value,
        time: document.getElementById('ce-time').value || null,
        location: document.getElementById('ce-location').value.trim() || null,
        notes: document.getElementById('ce-notes').value.trim() || null,
      };
      if (!payload.title || !payload.date) return;
      const event = await api('/api/contract-events', { method: 'POST', body: JSON.stringify(payload) });

      const fileFields = [
        { id: 'ce-file-miet', category: 'Mietvertrag' },
        { id: 'ce-file-gastspiel', category: 'Gastspielvertrag' },
        { id: 'ce-file-sonstige', category: 'Sonstiges' },
      ];
      for (const f of fileFields) {
        const input = document.getElementById(f.id);
        if (input.files && input.files[0]) {
          try {
            const base64 = await fileToBase64(input.files[0]);
            await api(`/api/contract-events/${event.id}/files`, {
              method: 'POST',
              body: JSON.stringify({ category: f.category, filename: input.files[0].name, file_base64: base64 }),
            });
          } catch (err) {
            alert(`Upload "${f.category}" fehlgeschlagen: ${err.message}`);
          }
        }
      }
      contractNewOverlay.classList.add('hidden');
      await loadContractEvents();
      await openContractDetail(event.id);
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Anlegen';
    }
  });

  // ---- Detail + Vertraege ----
  const contractDetailOverlay = document.getElementById('contract-detail-overlay');

  async function openContractDetail(eventId) {
    currentContractDetail = await api(`/api/contract-events/${eventId}`);
    renderContractDetail();
    contractDetailOverlay.classList.remove('hidden');
  }

  function renderContractDetail() {
    const e = currentContractDetail;
    document.getElementById('contract-detail-title').innerHTML =
      `<span class="contract-detail-date">${fmtDateDE(e.date)}${e.time ? ' · ' + e.time.slice(0, 5) + ' Uhr' : ''}</span> ${escapeHtml(e.title)}`;
    document.getElementById('contract-detail-meta').innerHTML =
      (e.location ? escapeHtml(e.location) : '') + (e.notes ? `<p class="hint">${escapeHtml(e.notes)}</p>` : '');

    const jpmrBtn = document.getElementById('contract-jpmr-btn');
    jpmrBtn.disabled = !!e.jpmr_termin_id;
    jpmrBtn.textContent = e.jpmr_termin_id ? '✓ Bereits ins JPMR-Tool übernommen' : 'Ins JPMR-Tool übernehmen';

    const filesList = document.getElementById('contract-detail-files-list');
    filesList.innerHTML = e.files.length
      ? e.files.map(f => `
          <div class="contract-file-row">
            <span>${escapeHtml(f.category)}: ${f.dropbox_path ? `<a href="/api/contract-events/${e.id}/files/${f.id}/download" target="_blank" rel="noopener" class="file-name">${escapeHtml(f.filename)}</a>` : escapeHtml(f.filename)}</span>
            <button type="button" class="danger" data-delete-file="${f.id}">Entfernen</button>
          </div>
        `).join('')
      : '<p class="empty-state">Noch keine Verträge hochgeladen.</p>';
    filesList.querySelectorAll('[data-delete-file]').forEach(btn => btn.addEventListener('click', async () => {
      if (!confirm('Diesen Vertrag entfernen?')) return;
      await api(`/api/contract-events/${e.id}/files/${btn.dataset.deleteFile}`, { method: 'DELETE' });
      currentContractDetail = await api(`/api/contract-events/${e.id}`);
      renderContractDetail();
    }));

    renderContractFlowchart(e);
  }

  document.getElementById('contract-jpmr-btn').addEventListener('click', async () => {
    const e = currentContractDetail;
    if (!confirm(`„${e.title}“ am ${fmtDateDE(e.date)} als Termin im JPMR-Tool anlegen?\n\nDas ist eine einmalige Kopie – spätere Änderungen hier werden dort nicht übernommen.`)) return;
    const btn = document.getElementById('contract-jpmr-btn');
    btn.disabled = true;
    try {
      currentContractDetail = await api(`/api/contract-events/${e.id}/jpmr`, { method: 'POST', body: JSON.stringify({}) });
      renderContractDetail();
    } catch (err) {
      btn.disabled = false;
      alert(err.message);
    }
  });

  document.getElementById('contract-detail-close').addEventListener('click', async () => {
    contractDetailOverlay.classList.add('hidden');
    await loadContractEvents();
  });
  contractDetailOverlay.addEventListener('click', async (e) => {
    if (e.target === contractDetailOverlay) { contractDetailOverlay.classList.add('hidden'); await loadContractEvents(); }
  });

  document.getElementById('contract-add-file-btn').addEventListener('click', async () => {
    const input = document.getElementById('contract-add-file-input');
    const category = document.getElementById('contract-add-file-category').value;
    if (!input.files || !input.files[0]) { alert('Bitte eine Datei auswählen.'); return; }
    try {
      const base64 = await fileToBase64(input.files[0]);
      await api(`/api/contract-events/${currentContractDetail.id}/files`, {
        method: 'POST',
        body: JSON.stringify({ category, filename: input.files[0].name, file_base64: base64 }),
      });
      input.value = '';
      currentContractDetail = await api(`/api/contract-events/${currentContractDetail.id}`);
      renderContractDetail();
    } catch (err) {
      alert('Upload fehlgeschlagen: ' + err.message);
    }
  });

  // Frist-Regel und woertliche Vertragspassage, aus der ein Punkt abgeleitet wurde.
  function renderContractSource(rule, quote, file) {
    if (!rule && !quote) return '';
    return `<div class="contract-source">
      ${rule ? `<div class="contract-source-rule">⏱ ${escapeHtml(rule)}</div>` : ''}
      ${quote
        ? `<blockquote class="contract-source-quote">„${escapeHtml(quote)}“</blockquote>${file ? `<div class="contract-source-file">📄 ${escapeHtml(file)}</div>` : ''}`
        : '<div class="contract-source-file">Steht nicht im Vertrag – Standard-Vorschlag</div>'}
    </div>`;
  }

  // ---- Flowchart rendern: chronologische Kette verbundener Kaestchen, Veranstaltung als
  // eigener Knoten an ihrer zeitlichen Position dazwischen einsortiert. ----
  function renderContractFlowchart(event) {
    const container = document.getElementById('contract-flowchart');
    const items = [...event.items].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const nodes = [];
    let eventInserted = false;
    items.forEach(it => {
      if (!eventInserted && it.date >= event.date) {
        nodes.push({ type: 'event' });
        eventInserted = true;
      }
      nodes.push({ type: 'item', item: it });
    });
    if (!eventInserted) nodes.push({ type: 'event' });

    if (!items.length) {
      container.innerHTML = `
        <div class="fc-node fc-node-event">
          <div class="fc-node-date">${fmtDateDE(event.date)}</div>
          <div class="fc-node-title">🎪 ${escapeHtml(event.title)}</div>
        </div>
        <p class="empty-state">Noch keine Punkte im Ablauf — manuell hinzufügen.</p>
      `;
      return;
    }

    container.innerHTML = nodes.map((n, i) => {
      const connector = i > 0 ? '<div class="fc-connector"><div class="fc-connector-line"></div><div class="fc-connector-arrow">▼</div></div>' : '';
      if (n.type === 'event') {
        return `${connector}<div class="fc-node fc-node-event">
          <div class="fc-node-date">${fmtDateDE(event.date)}</div>
          <div class="fc-node-title">🎪 ${escapeHtml(event.title)}</div>
          ${event.location ? `<div class="fc-node-person">${escapeHtml(event.location)}</div>` : ''}
        </div>`;
      }
      const it = n.item;
      const doneClass = it.status === 'erledigt' ? 'fc-node-done' : '';
      return `${connector}<div class="fc-node ${doneClass}" data-item-id="${it.id}">
        <label class="fc-node-check-wrap"><input type="checkbox" class="fc-node-check" data-item-id="${it.id}" ${it.status === 'erledigt' ? 'checked' : ''}></label>
        <div class="fc-node-date">${fmtDateDE(it.date)}</div>
        <div class="fc-node-title">${escapeHtml(it.title)}</div>
        <div class="fc-node-person">${it.person_name ? escapeHtml(it.person_name) : '— niemand zugewiesen'}</div>
        ${it.source_rule ? `<div class="fc-node-source">⏱ ${escapeHtml(it.source_rule)}</div>` : ''}
      </div>`;
    }).join('');

    container.querySelectorAll('.fc-node-check').forEach(cb => {
      cb.addEventListener('click', e => e.stopPropagation());
      cb.addEventListener('change', async () => {
        await api(`/api/contract-events/${event.id}/items/${cb.dataset.itemId}`, {
          method: 'PUT', body: JSON.stringify({ status: cb.checked ? 'erledigt' : 'offen' }),
        });
        currentContractDetail = await api(`/api/contract-events/${event.id}`);
        renderContractDetail();
        await loadTasks();
      });
    });
    container.querySelectorAll('.fc-node[data-item-id]').forEach(node => {
      node.addEventListener('click', () => openContractItemModal(+node.dataset.itemId));
    });
  }

  // ---- Punkt manuell anlegen/bearbeiten ----
  const contractItemOverlay = document.getElementById('contract-item-modal-overlay');
  function fillContractItemPersonSelect() {
    const sel = document.getElementById('ci-person');
    sel.innerHTML = '<option value="">— niemand —</option>' +
      people.filter(p => p.active).map(p => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('');
  }
  document.getElementById('contract-add-item-btn').addEventListener('click', () => {
    contractEditingItemId = null;
    fillContractItemPersonSelect();
    document.getElementById('contract-item-form').reset();
    document.getElementById('ci-date').value = currentContractDetail.date;
    document.getElementById('ci-source').classList.add('hidden');
    document.getElementById('contract-item-modal-heading').textContent = 'Punkt hinzufügen';
    document.getElementById('contract-item-delete').classList.add('hidden');
    contractItemOverlay.classList.remove('hidden');
  });
  function openContractItemModal(itemId) {
    const item = currentContractDetail.items.find(i => i.id === itemId);
    if (!item) return;
    contractEditingItemId = itemId;
    fillContractItemPersonSelect();
    document.getElementById('ci-title').value = item.title;
    document.getElementById('ci-date').value = item.date;
    document.getElementById('ci-person').value = item.person_id || '';
    const sourceEl = document.getElementById('ci-source');
    sourceEl.innerHTML = renderContractSource(item.source_rule, item.source_quote, item.source_file);
    sourceEl.classList.toggle('hidden', !sourceEl.innerHTML);
    document.getElementById('contract-item-modal-heading').textContent = 'Punkt bearbeiten';
    document.getElementById('contract-item-delete').classList.remove('hidden');
    contractItemOverlay.classList.remove('hidden');
  }
  document.getElementById('contract-item-cancel').addEventListener('click', () => contractItemOverlay.classList.add('hidden'));
  document.getElementById('contract-item-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      title: document.getElementById('ci-title').value.trim(),
      date: document.getElementById('ci-date').value,
      person_id: document.getElementById('ci-person').value ? +document.getElementById('ci-person').value : null,
    };
    if (!payload.title || !payload.date) return;
    if (contractEditingItemId) {
      await api(`/api/contract-events/${currentContractDetail.id}/items/${contractEditingItemId}`, { method: 'PUT', body: JSON.stringify(payload) });
    } else {
      await api(`/api/contract-events/${currentContractDetail.id}/items`, { method: 'POST', body: JSON.stringify(payload) });
    }
    contractItemOverlay.classList.add('hidden');
    currentContractDetail = await api(`/api/contract-events/${currentContractDetail.id}`);
    renderContractDetail();
    await loadTasks();
  });
  document.getElementById('contract-item-delete').addEventListener('click', async () => {
    if (!contractEditingItemId || !confirm('Diesen Punkt (und die verknüpfte Aufgabe) löschen?')) return;
    await api(`/api/contract-events/${currentContractDetail.id}/items/${contractEditingItemId}`, { method: 'DELETE' });
    contractItemOverlay.classList.add('hidden');
    currentContractDetail = await api(`/api/contract-events/${currentContractDetail.id}`);
    renderContractDetail();
    await loadTasks();
  });


  // ================= NECKARSULMER KONZERTE =================
  const WD_SHORT = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
  const MONTH_SHORT = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'];
  function isoToDate(iso) { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d); }
  function fmtWeekdayDate(iso, withYear) {
    if (!iso) return '';
    const d = isoToDate(iso);
    return `${WD_SHORT[d.getDay()]}, ${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${withYear ? d.getFullYear() : ''}`;
  }
  function fmtTimeRange(o) {
    if (!o.start_time) return 'ganztägig';
    return o.end_time ? `${o.start_time.slice(0, 5)}–${o.end_time.slice(0, 5)}` : `${o.start_time.slice(0, 5)} Uhr`;
  }
  // SQLite speichert datetime('now') in UTC - fuer die Anzeige in deutsche Zeit umrechnen
  function fmtTimestamp(ts) {
    if (!ts) return '';
    const d = new Date(ts.replace(' ', 'T') + 'Z');
    return d.toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Berlin' });
  }
  function fmtBytes(n) {
    if (!n) return '';
    if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
    return `${(n / 1024 / 1024).toFixed(1).replace('.', ',')} MB`;
  }
  function dateBlockHtml(iso) {
    if (!iso) return '<div class="date-block date-block-empty"><span>Datum</span><strong>offen</strong></div>';
    const d = isoToDate(iso);
    return `<div class="date-block"><span>${MONTH_SHORT[d.getMonth()]}</span><strong>${d.getDate()}</strong><span>${d.getFullYear()}</span></div>`;
  }
  function toast(msg) {
    let el = document.getElementById('toast');
    if (!el) { el = document.createElement('div'); el.id = 'toast'; el.className = 'toast'; document.body.appendChild(el); }
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.remove('show'), 1800);
  }

  // ---------- Terminfindung ----------
  let nkPolls = [];
  let nkPollDetail = null;
  const ANSWER_META = {
    yes: { icon: '✓', label: 'Kann', cls: 'ans-yes' },
    maybe: { icon: '?', label: 'Vielleicht', cls: 'ans-maybe' },
    no: { icon: '✕', label: 'Kann nicht', cls: 'ans-no' },
  };

  function showNkPollList() {
    document.getElementById('nk-polls-list-view').classList.remove('hidden');
    document.getElementById('nk-poll-detail-view').classList.add('hidden');
    nkPollDetail = null;
  }

  async function loadNkPolls() {
    nkPolls = await api('/api/nk/polls');
    const open = nkPolls.filter(p => !p.closed);
    const closed = nkPolls.filter(p => p.closed);
    const list = document.getElementById('nk-polls-list');
    list.innerHTML = open.length ? open.map(nkPollCardHtml).join('') : `
      <div class="empty-card">
        <div class="empty-card-icon">📅</div>
        <strong>Noch keine offene Terminumfrage</strong>
        <span>Lege eine Umfrage mit mehreren Terminvorschlägen an – alle können dann ankreuzen, wann sie Zeit haben.</span>
      </div>`;
    document.getElementById('nk-polls-closed-card').classList.toggle('hidden', !closed.length);
    document.getElementById('nk-polls-closed-count').textContent = `Abgeschlossen (${closed.length})`;
    document.getElementById('nk-polls-closed-list').innerHTML = closed.map(nkPollCardHtml).join('');
    document.querySelectorAll('[data-poll-card]').forEach(c => c.addEventListener('click', () => openNkPoll(+c.dataset.pollCard)));
    refreshNkBadges();
  }

  function nkPollCardHtml(p) {
    const range = p.first_date
      ? (p.first_date === p.last_date ? fmtWeekdayDate(p.first_date, true) : `${fmtWeekdayDate(p.first_date)} – ${fmtWeekdayDate(p.last_date, true)}`)
      : '–';
    let highlight = '';
    if (p.closed && p.final_option) {
      highlight = `<div class="poll-card-best final"><span>Festgelegt</span><strong>${fmtWeekdayDate(p.final_option.date, true)} · ${fmtTimeRange(p.final_option)}</strong></div>`;
    } else if (p.best) {
      highlight = `<div class="poll-card-best"><span>★ Meiste Zusagen</span><strong>${fmtWeekdayDate(p.best.date)} · ${fmtTimeRange(p.best)}</strong><em>✓ ${p.best.yes}${p.best.maybe ? ` · ? ${p.best.maybe}` : ''}</em></div>`;
    }
    const status = p.closed
      ? '<span class="pill pill-muted">Abgeschlossen</span>'
      : (p.i_voted ? '<span class="pill pill-ok">✓ Abgestimmt</span>' : '<span class="pill pill-accent">Deine Antwort fehlt</span>');
    return `
      <button type="button" class="nk-card poll-card ${p.closed ? 'is-closed' : ''}" data-poll-card="${p.id}">
        <div class="nk-card-top">${status}</div>
        <div class="nk-card-title">${escapeHtml(p.title)}</div>
        <div class="nk-card-meta">${range} · ${p.option_count} Termin${p.option_count === 1 ? '' : 'e'} · ${p.voter_count} Antwort${p.voter_count === 1 ? '' : 'en'}</div>
        ${highlight}
      </button>`;
  }

  document.getElementById('nk-polls-closed-toggle').addEventListener('click', () => {
    const list = document.getElementById('nk-polls-closed-list');
    document.getElementById('nk-polls-closed-chevron').classList.toggle('collapsed', list.classList.toggle('hidden'));
  });

  async function openNkPoll(id) {
    nkPollDetail = await api(`/api/nk/polls/${id}`);
    document.getElementById('nk-polls-list-view').classList.add('hidden');
    document.getElementById('nk-poll-detail-view').classList.remove('hidden');
    renderNkPollDetail();
    window.scrollTo({ top: 0 });
  }

  function optionStats(o) {
    return {
      yes: o.votes.filter(v => v.answer === 'yes').length,
      maybe: o.votes.filter(v => v.answer === 'maybe').length,
      no: o.votes.filter(v => v.answer === 'no').length,
    };
  }

  function renderNkPollDetail() {
    const p = nkPollDetail;
    const view = document.getElementById('nk-poll-detail-view');
    const me = currentUser.id;
    const members = [...p.members].sort((a, b) => (a.user_id === me ? -1 : b.user_id === me ? 1 : a.name.localeCompare(b.name, 'de')));
    const answerOf = (o, uid) => (o.votes.find(v => v.user_id === uid) || {}).answer || null;
    const respondedIds = new Set(p.options.flatMap(o => o.votes.map(v => v.user_id)));
    const missing = members.filter(m => !respondedIds.has(m.user_id));
    const maxYes = Math.max(0, ...p.options.map(o => optionStats(o).yes));
    const ranked = [...p.options].map(o => ({ o, st: optionStats(o) }))
      .sort((a, b) => b.st.yes - a.st.yes || b.st.maybe - a.st.maybe || (a.o.date < b.o.date ? -1 : 1));
    const memberCount = Math.max(members.length, 1);
    const locked = !!p.closed;

    const myButtons = (o, big) => ['yes', 'no'].map(a => `
      <button type="button" class="ans-btn ${ANSWER_META[a].cls} ${answerOf(o, me) === a ? 'on' : ''} ${big ? 'big' : ''}"
        data-vote-option="${o.id}" data-vote-answer="${a}" title="${ANSWER_META[a].label}" ${locked ? 'disabled' : ''}>
        ${ANSWER_META[a].icon}${big ? `<span>${ANSWER_META[a].label}</span>` : ''}
      </button>`).join('');

    const colClass = (o) => [
      p.final_option_id === o.id ? 'col-final' : '',
      !p.final_option_id && maxYes > 0 && optionStats(o).yes === maxYes ? 'col-best' : '',
    ].join(' ');

    const matrix = `
      <div class="poll-matrix-wrap">
        <table class="poll-matrix">
          <thead>
            <tr>
              <th class="pm-name-col"></th>
              ${p.options.map(o => {
                const d = isoToDate(o.date);
                return `<th class="${colClass(o)}">
                  <div class="pm-head">
                    <span class="pm-month">${MONTH_SHORT[d.getMonth()]}</span>
                    <span class="pm-day">${d.getDate()}</span>
                    <span class="pm-wd">${WD_SHORT[d.getDay()]}</span>
                    <span class="pm-time">${fmtTimeRange(o)}</span>
                  </div>
                </th>`;
              }).join('')}
            </tr>
          </thead>
          <tbody>
            ${members.map(m => `
              <tr class="${m.user_id === me ? 'pm-me' : ''}">
                <td class="pm-name-col"><div class="pm-person">${avatarHtml(m)}<span>${escapeHtml(m.name)}</span>${m.user_id === me ? '<em>du</em>' : ''}</div></td>
                ${p.options.map(o => {
                  if (m.user_id === me) return `<td class="${colClass(o)} pm-mycell"><div class="ans-group">${myButtons(o, false)}</div></td>`;
                  const a = answerOf(o, m.user_id);
                  return `<td class="${colClass(o)}">${a ? `<span class="ans-mark ${ANSWER_META[a].cls}" title="${ANSWER_META[a].label}">${ANSWER_META[a].icon}</span>` : '<span class="ans-mark ans-none">·</span>'}</td>`;
                }).join('')}
              </tr>`).join('')}
          </tbody>
          <tfoot>
            <tr>
              <td class="pm-name-col">Zusagen</td>
              ${p.options.map(o => {
                const st = optionStats(o);
                return `<td class="${colClass(o)}"><strong class="pm-count">${st.yes}</strong>${st.maybe ? `<span class="pm-maybe">+${st.maybe}?</span>` : ''}${p.final_option_id === o.id ? '<div class="pm-flag">Festgelegt</div>' : (!p.final_option_id && maxYes > 0 && st.yes === maxYes ? '<div class="pm-flag">★ Top</div>' : '')}</td>`;
              }).join('')}
            </tr>
          </tfoot>
        </table>
      </div>`;

    const mobileCards = `
      <div class="poll-option-cards">
        ${p.options.map(o => {
          const st = optionStats(o);
          const yesPeople = members.filter(m => answerOf(o, m.user_id) === 'yes');
          const maybePeople = members.filter(m => answerOf(o, m.user_id) === 'maybe');
          const noPeople = members.filter(m => answerOf(o, m.user_id) === 'no');
          return `
            <div class="poll-option-card ${colClass(o)}">
              <div class="poc-head">
                <div><strong>${fmtWeekdayDate(o.date, true)}</strong><span>${fmtTimeRange(o)}</span></div>
                <div class="poc-score">${p.final_option_id === o.id ? '<span class="pill pill-ok">Festgelegt</span>' : (!p.final_option_id && maxYes > 0 && st.yes === maxYes ? '<span class="pill pill-accent">★ Top</span>' : '')}<strong>✓ ${st.yes}</strong></div>
              </div>
              <div class="score-bar"><span class="sb-yes" style="width:${(st.yes / memberCount) * 100}%"></span><span class="sb-maybe" style="width:${(st.maybe / memberCount) * 100}%"></span></div>
              <div class="poc-people">
                ${yesPeople.map(m => avatarHtml(m, 'sm ring-yes')).join('')}
                ${maybePeople.map(m => avatarHtml(m, 'sm ring-maybe')).join('')}
                ${noPeople.map(m => avatarHtml(m, 'sm faded')).join('')}
              </div>
              <div class="ans-group ans-group-big">${myButtons(o, true)}</div>
            </div>`;
        }).join('')}
      </div>`;

    const ranking = ranked.slice(0, 3).filter(r => r.st.yes + r.st.maybe > 0);

    view.innerHTML = `
      <button type="button" class="back-link" id="nk-poll-back">← Alle Terminumfragen</button>
      <div class="card detail-hero">
        <div class="detail-hero-main">
          <div class="detail-hero-kicker">${locked ? '<span class="pill pill-muted">Abgeschlossen</span>' : '<span class="pill pill-accent">Abstimmung läuft</span>'}</div>
          <h2 class="detail-title">${escapeHtml(p.title)}</h2>
          <div class="detail-meta">
            ${p.location ? `<span>📍 ${escapeHtml(p.location)}</span>` : ''}
            <span>Angelegt von ${escapeHtml(p.created_by_display.name)} · ${fmtTimestamp(p.created_at)}</span>
          </div>
          ${p.description ? `<p class="detail-notes">${escapeHtml(p.description)}</p>` : ''}
        </div>
        ${p.can_manage ? `
          <div class="detail-actions">
            ${locked
              ? '<button type="button" class="ghost" id="nk-poll-reopen">Wieder öffnen</button>'
              : '<button type="button" class="ghost" id="nk-poll-edit">Bearbeiten</button>'}
            <button type="button" class="danger" id="nk-poll-delete">Löschen</button>
          </div>` : ''}
      </div>

      ${locked && p.final_option_id ? (() => {
        const fo = p.options.find(o => o.id === p.final_option_id);
        return fo ? `<div class="final-banner">✓ Festgelegter Termin: <strong>${fmtWeekdayDate(fo.date, true)} · ${fmtTimeRange(fo)}</strong></div>` : '';
      })() : ''}

      <div class="poll-summary-row">
        <div class="card poll-ranking">
          <h3>Meiste Treffer</h3>
          ${ranking.length ? ranking.map((r, i) => `
            <div class="rank-row ${i === 0 ? 'rank-first' : ''}">
              <span class="rank-no">${i + 1}</span>
              <div class="rank-body">
                <div class="rank-label"><strong>${fmtWeekdayDate(r.o.date)}</strong> ${fmtTimeRange(r.o)}</div>
                <div class="score-bar"><span class="sb-yes" style="width:${(r.st.yes / memberCount) * 100}%"></span><span class="sb-maybe" style="width:${(r.st.maybe / memberCount) * 100}%"></span></div>
              </div>
              <span class="rank-score">✓ ${r.st.yes}${r.st.maybe ? ` <em>?${r.st.maybe}</em>` : ''}</span>
            </div>`).join('') : '<p class="empty-state">Noch keine Antworten.</p>'}
        </div>
        <div class="card poll-status-card">
          <h3>Rückmeldungen</h3>
          <div class="big-number">${members.length - missing.length}<span>/ ${members.length}</span></div>
          ${missing.length ? `<div class="hint">Noch offen:</div><div class="avatar-row">${missing.map(m => `${avatarHtml(m, 'sm faded')}`).join('')}</div>
            <div class="task-meta">${missing.map(m => escapeHtml(m.name)).join(', ')}</div>` : '<div class="all-read-ok">✓ Alle haben geantwortet</div>'}
          ${p.can_manage && !locked ? `
            <div class="close-poll-box">
              <label>Termin festlegen
                <select id="nk-poll-final-select">
                  ${ranked.map(r => `<option value="${r.o.id}">${fmtWeekdayDate(r.o.date)} ${fmtTimeRange(r.o)} (✓${r.st.yes})</option>`).join('')}
                </select>
              </label>
              <button type="button" id="nk-poll-close">Festlegen &amp; abschließen</button>
            </div>` : ''}
        </div>
      </div>

      <div class="card poll-answer-card">
        <div class="poll-answer-head">
          <h3>${locked ? 'Ergebnis' : 'Wann kannst du?'}</h3>
          ${locked ? '' : `<div class="legend"><span class="ans-mark ans-yes">✓</span> kann <span class="ans-mark ans-no">✕</span> kann nicht</div>`}
        </div>
        ${locked ? '' : '<p class="hint">Einfach antippen – deine Auswahl wird sofort gespeichert. Nochmal tippen entfernt die Antwort.</p>'}
        ${matrix}
        ${mobileCards}
      </div>
    `;

    document.getElementById('nk-poll-back').addEventListener('click', () => { showNkPollList(); loadNkPolls(); });
    view.querySelectorAll('[data-vote-option]').forEach(b => b.addEventListener('click', async () => {
      const optId = +b.dataset.voteOption;
      const opt = nkPollDetail.options.find(o => o.id === optId);
      const current = answerOf(opt, me);
      const next = current === b.dataset.voteAnswer ? null : b.dataset.voteAnswer;
      try {
        nkPollDetail = await api(`/api/nk/polls/${p.id}/votes`, { method: 'PUT', body: JSON.stringify({ votes: { [optId]: next } }) });
        renderNkPollDetail();
        toast('Antwort gespeichert');
        refreshNkBadges();
      } catch (err) { alert(err.message); }
    }));
    const on = (id, fn) => { const el = document.getElementById(id); if (el) el.addEventListener('click', fn); };
    on('nk-poll-edit', () => openNkPollModal(nkPollDetail));
    on('nk-poll-delete', async () => {
      if (!confirm(`Umfrage „${p.title}“ mit allen Antworten löschen?`)) return;
      await api(`/api/nk/polls/${p.id}`, { method: 'DELETE' });
      showNkPollList();
      await loadNkPolls();
    });
    on('nk-poll-close', async () => {
      const sel = document.getElementById('nk-poll-final-select');
      nkPollDetail = await api(`/api/nk/polls/${p.id}/close`, { method: 'POST', body: JSON.stringify({ final_option_id: +sel.value }) });
      renderNkPollDetail();
    });
    on('nk-poll-reopen', async () => {
      nkPollDetail = await api(`/api/nk/polls/${p.id}/close`, { method: 'POST', body: JSON.stringify({ reopen: true }) });
      renderNkPollDetail();
    });
  }

  // ---- Umfrage anlegen/bearbeiten ----
  const nkPollModal = document.getElementById('nk-poll-modal-overlay');
  let nkPollEditingId = null;

  let nkPollCalMonth = null; // erster angezeigter Monat (Date, 1. des Monats)

  function nkOptionRowHtml(o) {
    return `
      <div class="nk-option-row" data-option-id="${o.id || ''}">
        <input type="date" class="nko-date" value="${o.date || ''}" required>
        <input type="time" class="nko-start" value="${o.start_time ? o.start_time.slice(0, 5) : ''}" title="Beginn">
        <span class="nko-sep">–</span>
        <input type="time" class="nko-end" value="${o.end_time ? o.end_time.slice(0, 5) : ''}" title="Ende (optional)">
        <button type="button" class="icon-btn" data-same-day-option title="Weitere Uhrzeit an diesem Tag">＋</button>
        <button type="button" class="icon-btn" data-remove-option title="Entfernen">✕</button>
      </div>`;
  }
  // Neue Zeile nach Datum einsortieren (Zeilen ohne Datum bleiben am Ende)
  function addNkOptionRow(o, { sorted = false } = {}) {
    const wrap = document.getElementById('nk-poll-options');
    const tpl = document.createElement('div');
    tpl.innerHTML = nkOptionRowHtml(o).trim();
    const row = tpl.firstElementChild;
    const before = sorted && o.date ? [...wrap.children].find(r => {
      const d = r.querySelector('.nko-date').value;
      return !d || d > o.date;
    }) : null;
    wrap.insertBefore(row, before || null);
    row.querySelector('[data-remove-option]').addEventListener('click', () => { row.remove(); renderNkPollCal(); });
    row.querySelector('[data-same-day-option]').addEventListener('click', () => {
      const date = row.querySelector('.nko-date').value;
      const next = addNkOptionRow({ date }, { sorted: true });
      // direkt hinter die letzte Zeile desselben Tages setzen
      const sameDay = [...wrap.children].filter(r => r !== next && r.querySelector('.nko-date').value === date);
      if (sameDay.length) sameDay[sameDay.length - 1].after(next);
      next.querySelector('.nko-start').focus();
      renderNkPollCal();
    });
    return row;
  }

  function nkPollOptionRows() { return [...document.querySelectorAll('#nk-poll-options .nk-option-row')]; }

  function renderNkPollCal() {
    const rows = nkPollOptionRows();
    document.getElementById('nk-poll-options-empty').classList.toggle('hidden', rows.length > 0);
    const byDate = {};
    rows.forEach(r => {
      const d = r.querySelector('.nko-date').value;
      if (!d) return;
      (byDate[d] = byDate[d] || []).push(r.querySelector('.nko-start').value);
    });
    const today = isoDate(new Date());
    const monthCount = window.matchMedia('(max-width: 820px)').matches ? 1 : 2;
    let html = '';
    for (let m = 0; m < monthCount; m++) {
      const first = new Date(nkPollCalMonth.getFullYear(), nkPollCalMonth.getMonth() + m, 1);
      const daysInMonth = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
      const lead = (first.getDay() + 6) % 7; // Montag zuerst
      let cells = '';
      for (let i = 0; i < lead; i++) cells += '<span class="poll-cal-day is-empty"></span>';
      for (let day = 1; day <= daysInMonth; day++) {
        const d = new Date(first.getFullYear(), first.getMonth(), day);
        const iso = isoDate(d);
        const times = byDate[iso];
        const cls = ['poll-cal-day'];
        if (times) cls.push('is-selected');
        if (iso < today) cls.push('is-past');
        if (iso === today) cls.push('is-today');
        if (d.getDay() === 0 || d.getDay() === 6) cls.push('is-weekend');
        const timeLabel = times ? (times.filter(Boolean).length ? times.filter(Boolean).sort().map(t => t.slice(0, 5)).join(' ') : '✓') : '';
        cells += `<button type="button" class="${cls.join(' ')}" data-cal-date="${iso}" title="${times ? 'Klicken zum Entfernen' : 'Klicken zum Hinzufügen'}"${iso < today && !times ? ' disabled' : ''}>
          <span class="poll-cal-num">${day}</span>${timeLabel ? `<span class="poll-cal-times">${timeLabel}</span>` : ''}
        </button>`;
      }
      html += `
        <div class="poll-cal-month">
          <div class="poll-cal-title">${MONTH_NAMES[first.getMonth()]} ${first.getFullYear()}</div>
          <div class="poll-cal-grid">
            ${['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'].map(w => `<span class="poll-cal-wd">${w}</span>`).join('')}
            ${cells}
          </div>
        </div>`;
    }
    document.getElementById('nk-poll-cal-months').innerHTML = html;
  }

  // Klick auf Tag: Tag hinzufügen (mit Standard-Uhrzeit, Uhrzeit-Feld wird fokussiert) bzw. wieder entfernen
  document.getElementById('nk-poll-cal-months').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cal-date]');
    if (!btn || btn.disabled) return;
    const date = btn.dataset.calDate;
    const existing = nkPollOptionRows().filter(r => r.querySelector('.nko-date').value === date);
    if (existing.length) {
      const hasVotes = nkPollEditingId && nkPollDetail && existing.some(r => {
        const o = nkPollDetail.options.find(x => x.id === +r.dataset.optionId);
        return o && o.votes.length;
      });
      if (hasVotes && !confirm('Für diesen Tag gibt es schon Antworten. Tag trotzdem entfernen?')) return;
      existing.forEach(r => r.remove());
    } else {
      const row = addNkOptionRow({
        date,
        start_time: document.getElementById('nk-poll-default-start').value,
        end_time: document.getElementById('nk-poll-default-end').value,
      }, { sorted: true });
      row.classList.add('just-added');
      setTimeout(() => row.classList.remove('just-added'), 1200);
      row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    renderNkPollCal();
  });
  const shiftPollCal = (n) => {
    nkPollCalMonth = new Date(nkPollCalMonth.getFullYear(), nkPollCalMonth.getMonth() + n, 1);
    renderNkPollCal();
  };
  document.getElementById('nk-poll-cal-prev').addEventListener('click', () => shiftPollCal(-1));
  document.getElementById('nk-poll-cal-next').addEventListener('click', () => shiftPollCal(1));
  document.getElementById('nk-poll-cal-today').addEventListener('click', () => {
    const t = new Date();
    nkPollCalMonth = new Date(t.getFullYear(), t.getMonth(), 1);
    renderNkPollCal();
  });
  // Händische Änderungen in den Zeilen im Kalender nachziehen
  ['input', 'change'].forEach(ev => document.getElementById('nk-poll-options').addEventListener(ev, renderNkPollCal));
  function lastOptionValues() {
    const rows = document.querySelectorAll('#nk-poll-options .nk-option-row');
    const last = rows[rows.length - 1];
    if (!last) return {};
    return { date: last.querySelector('.nko-date').value, start_time: last.querySelector('.nko-start').value, end_time: last.querySelector('.nko-end').value };
  }
  document.getElementById('nk-poll-add-option').addEventListener('click', () => {
    const last = lastOptionValues();
    let date = '';
    if (last.date) date = isoDate(addDays(isoToDate(last.date), 1));
    addNkOptionRow({ date, start_time: last.start_time || document.getElementById('nk-poll-default-start').value, end_time: last.end_time }).querySelector('.nko-date').focus();
    renderNkPollCal();
  });
  document.getElementById('nk-poll-add-same-day').addEventListener('click', () => {
    const last = lastOptionValues();
    addNkOptionRow({ date: last.date }).querySelector('.nko-start').focus();
    renderNkPollCal();
  });

  function openNkPollModal(poll) {
    nkPollEditingId = poll ? poll.id : null;
    document.getElementById('nk-poll-modal-heading').textContent = poll ? 'Umfrage bearbeiten' : 'Neue Terminumfrage';
    document.getElementById('nk-poll-submit').textContent = poll ? 'Speichern' : 'Umfrage anlegen';
    document.getElementById('nk-poll-title').value = poll ? poll.title : '';
    document.getElementById('nk-poll-location').value = poll ? (poll.location || '') : '';
    document.getElementById('nk-poll-description').value = poll ? (poll.description || '') : '';
    document.getElementById('nk-poll-options').innerHTML = '';
    if (poll) poll.options.forEach(o => addNkOptionRow(o));
    const startMonth = poll && poll.options.length ? isoToDate(poll.options[0].date) : new Date();
    nkPollCalMonth = new Date(startMonth.getFullYear(), startMonth.getMonth(), 1);
    renderNkPollCal();
    nkPollModal.classList.remove('hidden');
    setTimeout(() => document.getElementById('nk-poll-title').focus(), 0);
  }
  document.getElementById('nk-poll-new-btn').addEventListener('click', () => openNkPollModal(null));
  document.getElementById('nk-poll-cancel').addEventListener('click', () => nkPollModal.classList.add('hidden'));
  nkPollModal.addEventListener('click', (e) => { if (e.target === nkPollModal) nkPollModal.classList.add('hidden'); });

  document.getElementById('nk-poll-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const options = [...document.querySelectorAll('#nk-poll-options .nk-option-row')].map(r => ({
      id: r.dataset.optionId ? +r.dataset.optionId : null,
      date: r.querySelector('.nko-date').value,
      start_time: r.querySelector('.nko-start').value || null,
      end_time: r.querySelector('.nko-end').value || null,
    })).filter(o => o.date);
    if (!options.length) { alert('Bitte mindestens einen Terminvorschlag mit Datum eintragen.'); return; }
    if (nkPollEditingId && nkPollDetail) {
      const removedWithVotes = nkPollDetail.options.filter(o => o.votes.length && !options.some(n => n.id === o.id));
      if (removedWithVotes.length && !confirm(`${removedWithVotes.length} Termin(e) mit bereits abgegebenen Antworten werden entfernt. Fortfahren?`)) return;
    }
    const payload = {
      title: document.getElementById('nk-poll-title').value.trim(),
      location: document.getElementById('nk-poll-location').value.trim() || null,
      description: document.getElementById('nk-poll-description').value.trim() || null,
      options,
    };
    try {
      const detail = nkPollEditingId
        ? await api(`/api/nk/polls/${nkPollEditingId}`, { method: 'PUT', body: JSON.stringify(payload) })
        : await api('/api/nk/polls', { method: 'POST', body: JSON.stringify(payload) });
      nkPollModal.classList.add('hidden');
      await loadNkPolls();
      nkPollDetail = detail;
      document.getElementById('nk-polls-list-view').classList.add('hidden');
      document.getElementById('nk-poll-detail-view').classList.remove('hidden');
      renderNkPollDetail();
    } catch (err) { alert(err.message); }
  });

  // ---------- Projekte (Konzerte) ----------
  let nkConcerts = [];
  let nkConcertDetail = null;
  let nkConcertFolder = 'overview';
  let nkBudgetKind = 'plan';
  // Ungespeicherte Kalkulation/Abrechnung (auch nach Excel-Import), damit ein Neuzeichnen nichts verliert
  let nkBudgetDraft = null; // { concertId, kind, data, visitors, source, imported }
  let nkFinanceYear = '';
  const NK_STATUSES = ['Idee', 'Planung', 'Bestätigt', 'Abgeschlossen', 'Abgesagt'];
  // Ordnerstruktur je Projekt: "<Datum> <Eventname>" -> Verträge / Sonstige Absprachen / Kalkulation / GEMA / 2Dos
  const NK_FOLDERS = {
    overview: { name: 'Übersicht', icon: '🧭' },
    contracts: { name: 'Verträge', icon: '📑', folder: 'Verträge', categories: ['Künstlervertrag', 'Mietvertrag', 'Technik/Rider', 'Sonstiger Vertrag'] },
    agreements: { name: 'Sonstige Absprachen', icon: '💬', folder: 'Sonstige Absprachen', categories: ['Sonstiges', 'Angebot/Rechnung', 'Protokoll/Notiz'] },
    budget: { name: 'Kalkulation', icon: '💶', folder: 'Kalkulation', categories: ['Kalkulation', 'Abrechnung'] },
    gema: { name: 'GEMA', icon: '🎼', folder: 'GEMA', categories: ['GEMA-Liste/Musikfolge', 'GEMA-Anmeldung', 'GEMA-Rechnung'] },
    promo: { name: 'Werbung', icon: '📣', folder: 'Werbung', categories: ['Plakat/Flyer', 'Pressetext', 'Fotos', 'Social Media', 'Sonstige Werbung'] },
    evening: { name: 'Konzertabend', icon: '🎤' },
    todos: { name: '2Dos', icon: '☑️' },
  };
  const BUDGET_KINDS = { plan: 'Kalkulation (Plan)', ist: 'Abrechnung (Ist)' };
  const nkFolderTitle = (c) => `${c.date ? fmtDateDE(c.date) + ' ' : ''}${c.title}`;
  const statusPill = (st) => `<span class="pill status-${(st || 'Planung').toLowerCase().replace(/[^a-zäöü]/g, '')}">${escapeHtml(st || 'Planung')}</span>`;
  const fmtEuro = (n) => (n === null || n === undefined || n === '' || isNaN(n)) ? '–'
    : Number(n).toLocaleString('de-DE', { style: 'currency', currency: 'EUR', minimumFractionDigits: Number.isInteger(+n) ? 0 : 2 });
  const fmtNum = (n) => (n === null || n === undefined) ? '–' : Number(n).toLocaleString('de-DE');
  const resultClass = (n) => (n === null || n === undefined) ? '' : (n >= 0 ? 'amount-pos' : 'amount-neg');
  // "1.234,50" bzw. "1234.5" -> Zahl
  function parseAmount(v) {
    let s = String(v ?? '').replace(/[€\s]/g, '');
    if (!s) return null;
    if (/^-?\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, ''); // 1.200 = Tausenderpunkt
    else if (/,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
    const n = parseFloat(s);
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
  }
  const amountInput = (n) => (n === null || n === undefined) ? '' : (Number.isInteger(n) ? String(n) : n.toFixed(2).replace('.', ','));
  const todayIsoLocal = () => isoDate(new Date());

  function showNkConcertList() {
    document.getElementById('nk-projects-list-view').classList.remove('hidden');
    document.getElementById('nk-concert-detail-view').classList.add('hidden');
    nkConcertDetail = null;
  }

  async function loadNkConcerts() {
    nkConcerts = await api('/api/nk/concerts');
    const archived = (c) => c.status === 'Abgeschlossen' || c.status === 'Abgesagt';
    const active = nkConcerts.filter(c => !archived(c));
    const archive = nkConcerts.filter(archived);
    document.getElementById('nk-concerts-list').innerHTML = active.length ? active.map(nkConcertCardHtml).join('') : `
      <div class="empty-card">
        <div class="empty-card-icon">🎵</div>
        <strong>Noch keine Konzerte angelegt</strong>
        <span>Jedes Konzert bekommt einen Ordner „Datum + Eventname“ mit Verträgen, Absprachen, Kalkulation, GEMA und 2Dos.</span>
      </div>`;
    document.getElementById('nk-concerts-archive-card').classList.toggle('hidden', !archive.length);
    document.getElementById('nk-concerts-archive-count').textContent = `Archiv – abgeschlossen/abgesagt (${archive.length})`;
    document.getElementById('nk-concerts-archive-list').innerHTML = archive.map(nkConcertCardHtml).join('');
    document.querySelectorAll('[data-concert-card]').forEach(el => el.addEventListener('click', () => {
      // Neue Kommentare? Dann direkt im Ordner "Sonstige Absprachen" öffnen
      const concert = nkConcerts.find(x => x.id === +el.dataset.concertCard);
      openNkConcert(+el.dataset.concertCard, concert && concert.unread_count ? 'agreements' : null);
    }));
    renderNkFinance();
    refreshNkBadges();
    setNkView(nkView);
    renderNkTicketBar();
    loadNkHomepageEvents().then(renderNkTicketBar);
  }

  // Leiste oben (wie in Lucy): kommende Events mit verkauft/gesamt, Klick öffnet die Übersicht des Events
  function renderNkTicketBar() {
    const bar = document.getElementById('nk-ticket-bar');
    const d = new Date(), p2 = (n) => String(n).padStart(2, '0');
    const today = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
    // Konzerte aus dem Tool + Konzerte der Reihe, die nur auf der Kreatief-Homepage stehen
    const home = (nkHomepageEvents || []).map(e => ({ ...e, homepage: true, tickets_linked: true,
      tickets_sold: e.sold, tickets_capacity: e.capacity, tickets_available: e.remaining, tickets_revenue: e.revenue, tickets_revenue_exact: e.revenue_exact, tickets_reservix: e.reservix, tickets_contingents: e.contingents }));
    // Nur Events im Vorverkauf (Martin, 29.11.2026: Events ohne VVK raus)
    const list = (nkConcerts || []).filter(c => c.date && c.date >= today && c.status !== 'Abgesagt' && c.status !== 'Abgeschlossen' && c.tickets_linked)
      .concat(home)
      .sort((a, b) => a.date.localeCompare(b.date) || (a.time || '').localeCompare(b.time || ''));
    // Musical (alle Shows zusammen) als erste Kachel (Martin, 29.11.2026)
    const mu = nkMusical;
    // Unten je Kachel: echte Einnahmen laut Kreatief-Backend; ohne Zugang geschätzt (≈ verkauft × Vorverkaufspreis)
    const geldTxt = (v, exact) => (v || exact) && v !== null && v !== undefined ? (exact ? fmtEuro(v) : `≈ ${fmtEuro(Math.round(v))}`) : '';
    const geld = (v, exact) => geldTxt(v, exact) ? `<span class="g">${geldTxt(v, exact)}</span>` : '';
    const geldTip = (v, exact) => geldTxt(v, exact) ? `${geldTxt(v, exact)} ${exact ? 'eingenommen (laut Kreatief-Backend, ohne Gratis-Gutscheine)' : '(verkauft × Vorverkaufspreis)'}` : '';
    bar.classList.toggle('hidden', !list.length && !mu);
    const muTile = mu ? `<a class="nk-bar-home nk-bar-musical" href="${escapeHtml(mu.url)}" target="_blank" rel="noopener"
        title="${escapeHtml(`${mu.title}: ${mu.shows} Shows ${fmtDateDE(mu.from)} – ${fmtDateDE(mu.to)} · ${mu.location || ''} · ${fmtNum(mu.sold)} von ${fmtNum(mu.capacity)} verkauft · ${fmtNum(mu.remaining)} frei${geldTip(mu.revenue, mu.revenue_exact) ? ' · ' + geldTip(mu.revenue, mu.revenue_exact) : ''}`)}">
        <span class="n">🎭 ${escapeHtml(mu.title)}</span><span class="u"><small>${mu.shows} Shows</small><b>${fmtNum(mu.sold)}<small>/${fmtNum(mu.capacity)}</small></b></span>${geld(mu.revenue, mu.revenue_exact)}
        ${mu.sold ? `<i style="width:${Math.min(100, Math.max(1, Math.round(mu.sold / mu.capacity * 100)))}%"></i>` : ''}</a>` : '';
    bar.innerHTML = muTile + list.map(c => {
      const dt = isoToDate(c.date);
      // Name kürzen: Untertitel nach „–“ und „Konzert mit der/dem …“ am Anfang weg (sonst unlesbar lang)
      const name = c.title.split(/ [–-] /)[0].replace(/^Konzert mit (der|dem|den) /i, '');
      const sold = c.tickets_sold, cap = c.tickets_capacity;
      // Zurückgelegte Kontingente (Reservix, Musikschule, Buchhandlung) gesondert unter der Zahl statt in Klammern
      const kontList = Object.entries(c.tickets_contingents || {}).filter(([, z]) => z);
      const kont = kontList.map(([n, z]) => `+ ${fmtNum(z)} ${n}`).join(' · ') || (c.tickets_reservix ? `+ ${fmtNum(c.tickets_reservix)} Reservix` : '');
      const showReserved = c.tickets_reserved && !kontList.length;
      const count = !c.tickets_linked ? '<small>kein VVK</small>'
        : sold !== null && sold !== undefined ? `<b>${fmtNum(sold)}${showReserved ? `<small> (${fmtNum(c.tickets_reserved)})</small>` : ''}${cap ? `<small>/${fmtNum(cap)}</small>` : ''}</b>`
        : `<b>?<small>${c.tickets_available !== null && c.tickets_available !== undefined ? ` · ${fmtNum(c.tickets_available)} frei` : ''}</small></b>`;
      const width = sold && cap ? Math.min(100, Math.round(sold / cap * 100)) : 0;
      const tip = [c.title, c.location, c.tickets_available !== null && c.tickets_available !== undefined ? `${fmtNum(c.tickets_available)} frei` : '',
        showReserved ? `in Klammern zurückgelegt: ${c.tickets_reserved_detail}` : '',
        geldTip(c.tickets_revenue, c.tickets_revenue_exact),
        kont ? `zurückgelegt, nicht verkauft: ${kont}` : '',
        c.homepage ? 'von der Kreatief-Homepage – Klick öffnet die Veranstaltung' : ''].filter(Boolean).join(' · ');
      const inner = `<span class="n">${escapeHtml(name)}</span>
        <span class="u"><small>${WD_SHORT[dt.getDay()]} ${dt.getDate()}.${dt.getMonth() + 1}.</small>${count}</span>${kont ? `<span class="k">${escapeHtml(kont).replace(/ · /g, '<br>')}</span>` : ''}${geld(c.tickets_revenue, c.tickets_revenue_exact)}${width ? `<i style="width:${width}%"></i>` : ''}`;
      if (c.homepage) return `<a class="nk-bar-home" href="${escapeHtml(c.url)}" target="_blank" rel="noopener" title="${escapeHtml(tip)}">${inner}</a>`;
      return `<button type="button" data-ticket-bar="${c.id}" title="${escapeHtml(tip)}">${inner}</button>`;
    }).join('');
    bar.querySelectorAll('[data-ticket-bar]').forEach(b => b.addEventListener('click', async () => {
      if (activeTab !== 'nk_projects') switchTab('nk_projects');
      try { await openNkConcert(+b.dataset.ticketBar, 'overview'); } catch (err) { toast(err.message); }
    }));
  }
  let nkHomepageEvents = [], nkMusical = null;
  async function loadNkHomepageEvents() {
    try { nkHomepageEvents = await api('/api/nk/tickets/homepage'); } catch (e) { /* Homepage nicht erreichbar: alter Stand bleibt */ }
    try { nkMusical = await api('/api/nk/tickets/musical'); } catch (e) { /* alter Stand bleibt */ }
  }
  async function refreshNkTicketBar() {
    if (!can('nk_projects')) return;
    try { nkConcerts = await api('/api/nk/concerts'); } catch (e) { return; }
    await loadNkHomepageEvents();
    renderNkTicketBar();
  }

  // Tickets je Konzert: verkauft und frei (immer sichtbar, solange das Konzert nicht vorbei ist)
  function nkTicketText(sold, available, capacity, reserved) {
    const parts = [];
    if (sold !== null && sold !== undefined) parts.push(`${fmtNum(sold)} verkauft${reserved ? ` (+${fmtNum(reserved)} zurückgelegt)` : ''}`);
    if (available !== null && available !== undefined) parts.push(`${fmtNum(available)} frei`);
    if (!parts.length) return capacity ? `${fmtNum(capacity)} Plätze` : 'keine Zahlen';
    return parts.join(' · ');
  }
  function nkTicketChip(c) {
    const archived = c.status === 'Abgeschlossen' || c.status === 'Abgesagt' || (c.date && c.date < isoDate(new Date()));
    if (!c.tickets_linked) return archived ? '' : '<span class="muted-chip">🎟️ Tickets <em>noch nicht im Vorverkauf</em></span>';
    return `<span>🎟️ Tickets <em>${nkTicketText(c.tickets_sold, c.tickets_available, c.tickets_capacity, c.tickets_reserved)}</em></span>`;
  }

  function nkConcertCardHtml(c) {
    const readState = c.comment_count
      ? (c.unread_count ? `<span class="pill pill-accent">${c.unread_count} neu</span>` : (c.all_read ? '<span class="pill pill-ok">✓ Alle gelesen</span>' : '<span class="pill pill-muted">Nicht alle gelesen</span>'))
      : '';
    const unseen = c.unseen_files ? `<span class="pill pill-new">● ${c.unseen_files} neue Datei${c.unseen_files === 1 ? '' : 'en'}</span>` : '';
    const budgetLine = c.ist_result !== null
      ? `Abrechnung <em class="${resultClass(c.ist_result)}">${fmtEuro(c.ist_result)}</em>`
      : (c.plan_result !== null ? `Plan <em class="${resultClass(c.plan_result)}">${fmtEuro(c.plan_result)}</em>` : '<em>leer</em>');
    return `
      <button type="button" class="nk-card concert-card ${c.unread_count || c.unseen_files ? 'has-unread' : ''}" data-concert-card="${c.id}">
        <div class="folder-glyph" aria-hidden="true">📁</div>
        <div class="concert-card-body">
          <div class="nk-card-top">${statusPill(c.status)}${unseen}${readState}</div>
          <div class="nk-card-title">${c.date ? `<span class="folder-date">${fmtDateDE(c.date)}</span> ` : '<span class="folder-date folder-date-open">Datum offen</span> '}${escapeHtml(c.title)}</div>
          <div class="nk-card-meta">${[c.date ? WD_SHORT[isoToDate(c.date).getDay()] + (c.time ? ' · ' + c.time.slice(0, 5) + ' Uhr' : '') : '', c.location ? '📍 ' + escapeHtml(c.location) : ''].filter(Boolean).join(' · ') || '&nbsp;'}</div>
          <div class="folder-subs">
            <span>📑 Verträge <em>${c.contract_count}</em></span>
            <span>💬 Sonstige Absprachen <em>${c.file_count - c.contract_count - c.gema_file_count + c.comment_count}</em></span>
            <span>💶 Kalkulation ${budgetLine}</span>
            <span>🎼 GEMA <em>${c.gema_registered_at ? '✓ angemeldet' : 'nicht angemeldet'}${c.gema_reported_at ? ' · Musikfolge gemeldet' : ''}</em></span>
            <span class="${c.todo_open ? 'has-open' : ''}">☑️ 2Dos <em>${c.todo_total ? `${c.todo_open} offen` : '0'}</em></span>
            ${c.contract_open ? `<span class="contract-due ${c.contract_next && c.contract_next.due_date && c.contract_next.due_date < todayIsoLocal() ? 'is-overdue' : ''}" title="${escapeHtml(c.contract_next ? c.contract_next.title : '')}">📄 Vertrag <em>${c.contract_open} offen${c.contract_next && c.contract_next.due_date ? ' · nächste ' + fmtDateDE(c.contract_next.due_date) : ''}</em></span>` : ''}
            ${nkTicketChip(c)}
          </div>
          ${c.progress ? `<div class="progress-line" title="${escapeHtml(c.progress.next ? 'Als Nächstes: ' + c.progress.next : 'Alles erledigt')}">
            <div class="progress-bar"><span style="width:${Math.round(c.progress.done / c.progress.total * 100)}%"></span></div>
            <small>${c.progress.done}/${c.progress.total}${c.progress.next ? ' · ' + escapeHtml(c.progress.next) : ' · fertig'}</small>
          </div>` : ''}
        </div>
      </button>`;
  }

  document.getElementById('nk-concerts-archive-toggle').addEventListener('click', () => {
    const list = document.getElementById('nk-concerts-archive-list');
    document.getElementById('nk-concerts-archive-chevron').classList.toggle('collapsed', list.classList.toggle('hidden'));
  });

  // ---- Bilanz vergangener Konzerte (Ergebnis + Besucher, Gesamtsumme unten) ----
  function renderNkFinance() {
    const card = document.getElementById('nk-finance-card');
    const today = todayIsoLocal();
    const past = nkConcerts
      .filter(c => c.status !== 'Abgesagt' && ((c.date && c.date < today) || c.status === 'Abgeschlossen'))
      .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    card.classList.toggle('hidden', !past.length);
    if (!past.length) return;
    const years = [...new Set(past.filter(c => c.date).map(c => c.date.slice(0, 4)))].sort().reverse();
    if (nkFinanceYear && !years.includes(nkFinanceYear)) nkFinanceYear = '';
    const shown = past.filter(c => !nkFinanceYear || (c.date && c.date.startsWith(nkFinanceYear)));
    const settled = shown.filter(c => c.ist_result !== null);
    const sumResult = settled.reduce((s, c) => s + c.ist_result, 0);
    const withVisitors = settled.filter(c => c.ist_visitors !== null);
    const sumVisitors = withVisitors.reduce((s, c) => s + c.ist_visitors, 0);
    card.innerHTML = `
      <div class="section-card-head">
        <h3>📊 Bilanz vergangener Konzerte</h3>
        ${years.length > 1 ? `<select id="nk-finance-year" class="status-select">
          <option value="">Alle Jahre</option>${years.map(y => `<option ${y === nkFinanceYear ? 'selected' : ''}>${y}</option>`).join('')}
        </select>` : ''}
      </div>
      <div class="finance-table" role="table">
        <div class="finance-row finance-head" role="row"><span>Konzert</span><span>Besucher</span><span>Ergebnis</span></div>
        ${shown.map(c => `
          <button type="button" class="finance-row" role="row" data-finance-open="${c.id}">
            <span class="finance-title"><small>${c.date ? fmtDateDE(c.date) : 'ohne Datum'}</small>${escapeHtml(c.title)}</span>
            <span class="finance-num">${c.ist_result !== null ? fmtNum(c.ist_visitors) : '<em class="muted">–</em>'}</span>
            <span class="finance-num">${c.ist_result !== null
              ? `<strong class="${resultClass(c.ist_result)}">${fmtEuro(c.ist_result)}</strong>`
              : '<em class="finance-missing">Abrechnung fehlt</em>'}</span>
          </button>`).join('')}
        <div class="finance-row finance-total" role="row">
          <span>Gesamt${nkFinanceYear ? ' ' + nkFinanceYear : ''}<small>${settled.length} von ${shown.length} Konzert${shown.length === 1 ? '' : 'en'} abgerechnet${withVisitors.length ? ` · Ø ${fmtNum(Math.round(sumVisitors / withVisitors.length))} Besucher` : ''}</small></span>
          <span class="finance-num">${withVisitors.length ? fmtNum(sumVisitors) : '–'}</span>
          <span class="finance-num"><strong class="${settled.length ? resultClass(sumResult) : ''}">${settled.length ? fmtEuro(Math.round(sumResult * 100) / 100) : '–'}</strong></span>
        </div>
      </div>`;
    const sel = document.getElementById('nk-finance-year');
    if (sel) sel.addEventListener('change', () => { nkFinanceYear = sel.value; renderNkFinance(); });
    card.querySelectorAll('[data-finance-open]').forEach(b => b.addEventListener('click', () => {
      nkBudgetKind = 'ist';
      openNkConcert(+b.dataset.financeOpen, 'budget');
    }));
  }

  async function openNkConcert(id, folder) {
    nkConcertDetail = await api(`/api/nk/concerts/${id}`);
    nkConcertFolder = NK_FOLDERS[folder] ? folder : 'overview';
    if (folder === 'budget' && !(nkBudgetKind === 'compare' ? nkConcertDetail.budgets.plan && nkConcertDetail.budgets.ist : nkConcertDetail.budgets[nkBudgetKind])) nkBudgetKind = nkConcertDetail.budgets.ist ? 'ist' : 'plan';
    document.getElementById('nk-projects-list-view').classList.add('hidden');
    document.getElementById('nk-concert-detail-view').classList.remove('hidden');
    renderNkConcertDetail();
    window.scrollTo({ top: 0 });
  }

  function fileIcon(f) {
    const n = (f.filename || '').toLowerCase();
    if (n.endsWith('.pdf')) return '📄';
    if (/\.(png|jpe?g|gif|webp|heic)$/.test(n)) return '🖼️';
    if (/\.(docx?|odt|pages)$/.test(n)) return '📝';
    if (/\.(xlsx?|csv|numbers|ods)$/.test(n)) return '📊';
    return '📎';
  }

  // Arbeitskopie der Kalkulation fuer die aktuelle Ansicht (Entwurf > gespeichert > Vorlage)
  function currentBudget(c) {
    if (nkBudgetDraft && nkBudgetDraft.concertId === c.id && nkBudgetDraft.kind === nkBudgetKind) return nkBudgetDraft;
    const saved = c.budgets[nkBudgetKind];
    const clone = (d) => JSON.parse(JSON.stringify(d));
    return {
      concertId: c.id, kind: nkBudgetKind, saved: !!saved, dirty: false,
      data: saved ? clone(saved.data) : clone(c.budget_template),
      visitors: saved ? saved.visitors : null,
      source: saved ? saved.source : null,
    };
  }
  const sumRows = (rows) => Math.round(rows.reduce((s, r) => s + (r.amount || 0), 0) * 100) / 100;

  function renderNkConcertDetail(opts = {}) {
    const c = nkConcertDetail;
    const view = document.getElementById('nk-concert-detail-view');
    const draft = document.getElementById('nk-comment-input') ? document.getElementById('nk-comment-input').value : '';
    const me = currentUser.id;
    const members = c.members;
    const unreadMine = c.comments.filter(cm => !cm.read_by_me).length;
    const behind = members.filter(m => c.comments.some(cm => !cm.read_by.includes(m.user_id)));
    const filesIn = (key) => c.files.filter(f => f.folder === NK_FOLDERS[key].folder);
    const unseenIn = (key) => NK_FOLDERS[key].folder ? filesIn(key).filter(f => !f.seen_by_me).length : 0;
    const unseenTotal = c.files.filter(f => !f.seen_by_me).length;

    const commentsHtml = c.comments.length ? c.comments.map(cm => {
      const readers = members.filter(m => cm.read_by.includes(m.user_id));
      const notYet = members.filter(m => !cm.read_by.includes(m.user_id));
      const isFile = cm.kind === 'file';
      return `
        <div class="comment ${cm.read_by_me ? '' : 'is-unread'} ${isFile ? 'is-system' : ''}" data-comment="${cm.id}">
          ${avatarHtml(cm.author)}
          <div class="comment-main">
            <div class="comment-head">
              <strong>${escapeHtml(cm.author.name)}</strong>
              <span class="comment-time">${fmtTimestamp(cm.created_at)}</span>
              ${cm.read_by_me ? '' : '<span class="pill pill-accent pill-xs">neu</span>'}
              ${cm.can_delete ? `<button type="button" class="icon-btn comment-del" data-delete-comment="${cm.id}" title="Kommentar löschen">✕</button>` : ''}
            </div>
            <div class="comment-body">${isFile ? '📎 ' : ''}${escapeHtml(cm.body)}</div>
            <div class="comment-foot">
              <div class="read-state" title="${readers.length ? 'Gelesen von: ' + escapeHtml(readers.map(r => r.name).join(', ')) : ''}${notYet.length ? ' · Noch nicht gelesen: ' + escapeHtml(notYet.map(r => r.name).join(', ')) : ''}">
                ${readers.map(m => avatarHtml(m, 'xs')).join('')}${notYet.map(m => avatarHtml(m, 'xs faded')).join('')}
                <span class="read-label">${notYet.length ? `gelesen ${readers.length}/${members.length}` : '✓ alle gelesen'}</span>
              </div>
              ${cm.read_by_me
                ? (cm.user_id !== me ? `<button type="button" class="link-btn" data-unread-comment="${cm.id}">als ungelesen markieren</button>` : '')
                : `<button type="button" class="read-btn" data-read-comment="${cm.id}">✓ Gelesen</button>`}
            </div>
          </div>
        </div>`;
    }).join('') : '<p class="empty-state">Noch keine Kommentare. Schreib den ersten!</p>';

    // Datei mit Gesehen-Status: rot "neu" fuer mich, gruen sobald bestaetigt; Avatare zeigen, wer schon geschaut hat
    const fileRowHtml = (f) => {
      const seen = members.filter(m => f.seen_by.includes(m.user_id));
      const notYet = members.filter(m => !f.seen_by.includes(m.user_id));
      return `
      <div class="file-row ${f.seen_by_me ? 'is-seen' : 'is-unseen'}">
        <span class="file-icon">${fileIcon(f)}</span>
        <div class="file-main">
          <a href="/api/nk/concerts/${c.id}/files/${f.id}/download" target="_blank" rel="noopener" class="file-name" data-preview data-preview-name="${escapeHtml(f.filename)}" data-preview-mime="${escapeHtml(f.mime_type || '')}">${escapeHtml(f.filename)}</a>
          <div class="file-meta">${escapeHtml(f.category || 'Sonstiges')} · ${fmtBytes(f.size_bytes)} · ${escapeHtml(f.uploaded_by.short)} · ${fmtTimestamp(f.uploaded_at)}${f.in_dropbox ? ' · in Dropbox gesichert' : ''}</div>
          <div class="file-seen">
            ${f.seen_by_me
              ? '<span class="seen-badge seen-ok">✓ Gesehen</span>'
              : `<span class="seen-badge seen-new">● Neu</span><button type="button" class="seen-btn" data-file-seen="${f.id}">✓ Gesehen</button>`}
            <span class="read-state" title="${seen.length ? 'Gesehen von: ' + escapeHtml(seen.map(r => r.name).join(', ')) : ''}${notYet.length ? ' · Noch nicht gesehen: ' + escapeHtml(notYet.map(r => r.name).join(', ')) : ''}">
              ${seen.map(m => avatarHtml(m, 'xs')).join('')}${notYet.map(m => avatarHtml(m, 'xs faded')).join('')}
              <span class="read-label">${notYet.length ? `gesehen ${seen.length}/${members.length}` : '✓ alle gesehen'}</span>
            </span>
            ${f.seen_by_me && !f.is_mine ? `<button type="button" class="link-btn" data-file-unseen="${f.id}">wieder als neu markieren</button>` : ''}
          </div>
        </div>
        <a class="icon-btn" href="/api/nk/concerts/${c.id}/files/${f.id}/download?download=1" title="Herunterladen">⤓</a>
        ${f.can_delete ? `<button type="button" class="icon-btn" data-delete-file="${f.id}" title="Entfernen">✕</button>` : ''}
      </div>`;
    };
    const folder = NK_FOLDERS[nkConcertFolder] ? nkConcertFolder : 'overview';

    const filesCardHtml = (key, emptyText, title) => {
      const files = filesIn(key);
      const unseen = files.filter(f => !f.seen_by_me).length;
      return `
      <div class="card concert-files">
        <div class="section-card-head">
          <h3>${title || (key === 'contracts' ? 'Verträge' : 'Dokumente')} <span class="count-chip">${files.length}</span></h3>
          ${unseen ? `<button type="button" class="ghost" data-files-seen-all>✓ Alle ${unseen} als gesehen markieren</button>` : ''}
        </div>
        <div class="file-list">${files.length ? files.map(fileRowHtml).join('') : `<p class="empty-state">${emptyText}</p>`}</div>
        <div class="upload-box">
          <select id="nk-file-category">${NK_FOLDERS[key].categories.map(cat => `<option>${cat}</option>`).join('')}</select>
          <label class="file-drop" id="nk-file-drop">
            <input type="file" id="nk-file-input" multiple>
            <span id="nk-file-drop-text"><strong>Datei auswählen</strong> oder hierher ziehen<br><small>PDF, Word, Bilder, Fotos … max. 18 MB</small></span>
          </label>
          <button type="button" id="nk-file-upload">In „${NK_FOLDERS[key].name}“ hochladen</button>
        </div>
      </div>`;
    };

    const commentsCardHtml = `
      <div class="card concert-comments">
        <div class="section-card-head">
          <h3>Kommentare <span class="count-chip">${c.comments.length}</span></h3>
          ${unreadMine ? `<button type="button" class="ghost" id="nk-read-all">✓ Alle ${unreadMine} als gelesen markieren</button>` : ''}
        </div>
        ${c.comments.length ? (behind.length
          ? `<div class="sync-state sync-behind">Noch nicht alle auf dem gleichen Stand – offen bei: ${behind.map(m => `${avatarHtml(m, 'xs')} ${escapeHtml(m.name)}`).join(', ')}</div>`
          : '<div class="sync-state sync-ok">✓ Alle sind auf dem gleichen Stand</div>') : ''}
        <div class="comment-list">${commentsHtml}</div>
        <form id="nk-comment-form" class="comment-form">
          ${avatarHtml({ name: currentUser.display_name, short: currentUser.short_code, color: currentUser.color })}
          <div class="comment-form-main">
            <textarea id="nk-comment-input" rows="2" placeholder="Absprache / Kommentar schreiben … (⌘/Strg + Enter zum Senden)"></textarea>
            <div class="comment-form-actions"><button type="submit">Kommentieren</button></div>
          </div>
        </form>
      </div>`;

    const todayIso = todayIsoLocal();
    const openTodos = c.todos.filter(t => !t.done);
    const doneTodos = c.todos.filter(t => t.done);
    const todoRowHtml = (t) => `
      <div class="nk-todo ${t.done ? 'is-done' : ''} ${t.source === 'vertrag' ? 'nk-todo-contract' : ''}">
        <input type="checkbox" class="task-done-checkbox" data-todo-toggle="${t.id}" ${t.done ? 'checked' : ''} title="${t.done ? 'Wieder öffnen' : 'Erledigt'}">
        <div class="nk-todo-main">
          <div class="nk-todo-title">${t.source === 'vertrag' ? '<span class="contract-badge" title="Aus dem Vertrag">📄 Vertrag</span> ' : ''}${escapeHtml(t.title)}</div>
          ${t.detail ? `<details class="nk-todo-detail"><summary>Was steht im Vertrag?</summary><div>${escapeHtml(t.detail).replace(/\n/g, '<br>')}</div></details>` : ''}
          <div class="file-meta">
            ${t.assignee ? `${avatarHtml(t.assignee, 'xs')} ${escapeHtml(t.assignee.name)}` : 'Niemand zugeordnet'}
            ${t.due_date ? ` · <span class="${!t.done && t.due_date < todayIso ? 'todo-overdue' : ''}">fällig ${fmtWeekdayDate(t.due_date, true)}</span>` : ''}
            ${t.done && t.done_by_display ? ` · erledigt von ${escapeHtml(t.done_by_display.short)} ${fmtTimestamp(t.done_at)}` : ''}
          </div>
        </div>
        ${t.can_delete ? `<button type="button" class="icon-btn" data-todo-delete="${t.id}" title="2Do löschen">✕</button>` : ''}
      </div>`;
    const todosCardHtml = `
      <div class="card nk-todos-card">
        <div class="section-card-head"><h3>2Dos <span class="count-chip">${openTodos.length} offen</span>${openTodos.some(t => t.source === 'vertrag') ? ` <span class="count-chip contract-chip">📄 ${openTodos.filter(t => t.source === 'vertrag').length} aus Verträgen</span>` : ''}</h3>
          ${c.todos.filter(t => t.template_key).length < c.template_total ? '<button type="button" class="ghost" data-todo-template title="Vertrag, Werbung, GEMA, Helfer, Abrechnung … mit Fristen relativ zum Konzertdatum">+ Standard-2Dos</button>' : ''}</div>
        <form id="nk-todo-form" class="nk-todo-form">
          <input type="text" id="nk-todo-title" placeholder="Neues 2Do, z.B. GEMA anmelden" required>
          <select id="nk-todo-assignee"><option value="">Wer?</option>${members.map(m => `<option value="${m.user_id}">${escapeHtml(m.name)}</option>`).join('')}</select>
          <input type="date" id="nk-todo-due" title="Fällig bis">
          <button type="submit">+ Hinzufügen</button>
        </form>
        <div class="nk-todo-list">${openTodos.length ? openTodos.map(todoRowHtml).join('') : '<p class="empty-state">Keine offenen 2Dos.</p>'}</div>
        ${doneTodos.length ? `
          <details class="nk-todo-done">
            <summary>Erledigt (${doneTodos.length})</summary>
            <div class="nk-todo-list">${doneTodos.map(todoRowHtml).join('')}</div>
          </details>` : ''}
      </div>`;

    const folderCounts = {
      contracts: filesIn('contracts').length,
      agreements: filesIn('agreements').length + c.comments.length,
      budget: c.budgets.ist ? 'Ist' : (c.budgets.plan ? 'Plan' : '–'),
      gema: filesIn('gema').length + c.links.length,
      todos: `${openTodos.length} offen`,
      overview: c.checklist ? `${c.checklist.done}/${c.checklist.total}` : '',
      promo: filesIn('promo').length,
      evening: c.evening ? (c.evening.shifts.reduce((n, sh) => n + sh.open, 0) ? `${c.evening.shifts.reduce((n, sh) => n + sh.open, 0)} frei` : (c.evening.run_items.length || '–')) : '–',
    };
    let folderContent;
    if (folder === 'contracts') folderContent = filesCardHtml('contracts', 'Noch keine Verträge in diesem Ordner.');
    else if (folder === 'agreements') folderContent = `<div class="concert-grid">${commentsCardHtml}${filesCardHtml('agreements', 'Noch keine Dokumente in diesem Ordner.')}</div>`;
    else if (folder === 'budget') folderContent = budgetPanelHtml(c) + filesCardHtml('budget', 'Noch keine Kalkulations-Dateien. Excel-Dateien, die oben ausgelesen werden, landen automatisch hier.', 'Dateien');
    else if (folder === 'gema') folderContent = `<div class="concert-grid gema-grid">${gemaPanelHtml(c)}${filesCardHtml('gema', 'Noch keine GEMA-Listen oder -Unterlagen.', 'GEMA-Listen & Unterlagen')}</div>`;
    else if (folder === 'overview') folderContent = overviewPanelHtml(c);
    else if (folder === 'promo') folderContent = `<div class="concert-grid">${promoPanelHtml(c)}${filesCardHtml('promo', 'Noch keine Plakate, Pressetexte oder Fotos.', 'Werbematerial')}</div>`;
    else if (folder === 'evening') folderContent = eveningPanelHtml(c);
    else folderContent = todosCardHtml;

    view.innerHTML = `
      <nav class="folder-path">
        <button type="button" class="link-btn" id="nk-concert-back">📁 Events</button>
        <span>›</span><span>${escapeHtml(nkFolderTitle(c))}</span>
        <span>›</span><strong>${NK_FOLDERS[folder].name}</strong>
      </nav>
      <div class="card detail-hero concert-hero">
        ${dateBlockHtml(c.date)}
        <div class="detail-hero-main">
          <div class="detail-hero-kicker">
            <select id="nk-concert-status-quick" class="status-select" title="Status ändern">
              ${NK_STATUSES.map(st => `<option ${st === c.status ? 'selected' : ''}>${st}</option>`).join('')}
            </select>
            ${unseenTotal ? `<button type="button" class="pill pill-new pill-btn" data-jump-unseen>● ${unseenTotal} neue Datei${unseenTotal === 1 ? '' : 'en'}</button>` : ''}
          </div>
          <h2 class="detail-title">📁 ${escapeHtml(nkFolderTitle(c))}</h2>
          <div class="detail-meta">
            ${c.date ? `<span>📅 ${fmtWeekdayDate(c.date, true)}${c.time ? ' · ' + c.time.slice(0, 5) + ' Uhr' : ''}</span>` : '<span>📅 Datum noch offen</span>'}
            ${c.location ? `<span>📍 ${escapeHtml(c.location)}</span>` : ''}
            ${c.capacity ? `<span>🪑 ${fmtNum(c.capacity)} Plätze</span>` : ''}
            ${c.date && c.date >= todayIsoLocal() && c.status !== 'Abgesagt' ? `<span class="countdown">${daysUntilLabel(c.date)}</span>` : ''}
          </div>
          ${c.notes ? `<p class="detail-notes">${escapeHtml(c.notes)}</p>` : ''}
        </div>
        <div class="detail-actions">
          <button type="button" class="ghost" id="nk-concert-edit">Bearbeiten</button>
          ${c.can_manage ? '<button type="button" class="danger" id="nk-concert-delete">Löschen</button>' : ''}
        </div>
      </div>

      <div class="folder-tabs" role="tablist">
        ${Object.entries(NK_FOLDERS).map(([key, f]) => `
          <button type="button" role="tab" class="folder-tab ${key === folder ? 'active' : ''}" data-nk-folder="${key}" aria-selected="${key === folder}">
            <span class="folder-tab-icon">${key === folder ? '📂' : '📁'}</span>
            <span class="folder-tab-name">${f.name}</span>
            <span class="count-chip">${folderCounts[key]}</span>
            ${unseenIn(key) ? `<span class="pill pill-new pill-xs">${unseenIn(key)} neu</span>` : ''}
            ${key === 'agreements' && unreadMine ? `<span class="pill pill-accent pill-xs">${unreadMine} ungelesen</span>` : ''}
          </button>`).join('')}
      </div>

      ${folderContent}
    `;

    const commentInput = document.getElementById('nk-comment-input');
    if (commentInput) {
      commentInput.value = draft;
      if (opts.focusComment) commentInput.focus();
    }
    if (opts.scrollToEnd) {
      const list = view.querySelector('.comment-list');
      if (list && list.lastElementChild) list.lastElementChild.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
    view.querySelectorAll('[data-nk-folder]').forEach(b => b.addEventListener('click', () => {
      nkConcertFolder = b.dataset.nkFolder;
      // Nur eine Abrechnung vorhanden? Dann gleich diese zeigen
      if (nkConcertFolder === 'budget' && !c.budgets.plan && c.budgets.ist && !nkBudgetDraft) nkBudgetKind = 'ist';
      renderNkConcertDetail();
    }));
    const jump = view.querySelector('[data-jump-unseen]');
    if (jump) jump.addEventListener('click', () => {
      const key = Object.keys(NK_FOLDERS).find(k => unseenIn(k));
      if (key) { nkConcertFolder = key; renderNkConcertDetail(); }
    });

    const refresh = async (promise, o) => {
      try { nkConcertDetail = await promise; renderNkConcertDetail(o); refreshNkBadges(); } catch (err) { alert(err.message); }
    };
    document.getElementById('nk-concert-back').addEventListener('click', () => { showNkConcertList(); loadNkConcerts(); });
    document.getElementById('nk-concert-edit').addEventListener('click', () => openNkConcertModal(nkConcertDetail));
    const del = document.getElementById('nk-concert-delete');
    if (del) del.addEventListener('click', async () => {
      if (!confirm(`Konzert „${c.title}“ mit allen Kommentaren löschen?\n\nHochgeladene Dateien bleiben als Sicherung auf dem Server bzw. in Dropbox erhalten.`)) return;
      await api(`/api/nk/concerts/${c.id}`, { method: 'DELETE' });
      showNkConcertList();
      await loadNkConcerts();
    });
    document.getElementById('nk-concert-status-quick').addEventListener('change', (e) =>
      refresh(api(`/api/nk/concerts/${c.id}`, { method: 'PUT', body: JSON.stringify({ status: e.target.value }) })));
    const readAll = document.getElementById('nk-read-all');
    if (readAll) readAll.addEventListener('click', () => refresh(api(`/api/nk/concerts/${c.id}/read-all`, { method: 'POST' })));
    view.querySelectorAll('[data-read-comment]').forEach(b => b.addEventListener('click', () =>
      refresh(api(`/api/nk/concerts/${c.id}/comments/${b.dataset.readComment}/read`, { method: 'POST' }))));
    view.querySelectorAll('[data-unread-comment]').forEach(b => b.addEventListener('click', () =>
      refresh(api(`/api/nk/concerts/${c.id}/comments/${b.dataset.unreadComment}/read`, { method: 'POST', body: JSON.stringify({ unread: true }) }))));
    view.querySelectorAll('[data-delete-comment]').forEach(b => b.addEventListener('click', () => {
      if (!confirm('Diesen Kommentar löschen?')) return;
      refresh(api(`/api/nk/concerts/${c.id}/comments/${b.dataset.deleteComment}`, { method: 'DELETE' }));
    }));
    view.querySelectorAll('[data-delete-file]').forEach(b => b.addEventListener('click', () => {
      if (!confirm('Dieses Dokument aus dem Event entfernen?')) return;
      refresh(api(`/api/nk/concerts/${c.id}/files/${b.dataset.deleteFile}`, { method: 'DELETE' }));
    }));
    view.querySelectorAll('[data-file-seen]').forEach(b => b.addEventListener('click', () =>
      refresh(api(`/api/nk/concerts/${c.id}/files/${b.dataset.fileSeen}/seen`, { method: 'POST' }))));
    view.querySelectorAll('[data-file-unseen]').forEach(b => b.addEventListener('click', () =>
      refresh(api(`/api/nk/concerts/${c.id}/files/${b.dataset.fileUnseen}/seen`, { method: 'POST', body: JSON.stringify({ unseen: true }) }))));
    view.querySelectorAll('[data-files-seen-all]').forEach(b => b.addEventListener('click', () =>
      refresh(api(`/api/nk/concerts/${c.id}/files-seen-all`, { method: 'POST' }))));

    const todoForm = document.getElementById('nk-todo-form');
    if (todoForm) todoForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const title = document.getElementById('nk-todo-title').value.trim();
      if (!title) return;
      await refresh(api(`/api/nk/concerts/${c.id}/todos`, { method: 'POST', body: JSON.stringify({
        title,
        assignee_id: document.getElementById('nk-todo-assignee').value || null,
        due_date: document.getElementById('nk-todo-due').value || null,
      }) }));
      const again = document.getElementById('nk-todo-title');
      if (again) again.focus();
    });
    view.querySelectorAll('[data-todo-toggle]').forEach(cb => cb.addEventListener('change', () =>
      refresh(api(`/api/nk/concerts/${c.id}/todos/${cb.dataset.todoToggle}`, { method: 'PUT', body: JSON.stringify({ done: cb.checked }) }))));
    view.querySelectorAll('[data-todo-delete]').forEach(b => b.addEventListener('click', () => {
      if (!confirm('Dieses 2Do löschen?')) return;
      refresh(api(`/api/nk/concerts/${c.id}/todos/${b.dataset.todoDelete}`, { method: 'DELETE' }));
    }));

    const form = document.getElementById('nk-comment-form');
    const submitComment = async () => {
      const body = commentInput.value.trim();
      if (!body) return;
      commentInput.value = '';
      await refresh(api(`/api/nk/concerts/${c.id}/comments`, { method: 'POST', body: JSON.stringify({ body }) }), { scrollToEnd: true });
    };
    if (form) {
      form.addEventListener('submit', (e) => { e.preventDefault(); submitComment(); });
      commentInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submitComment(); } });
    }

    if (folder === 'budget') bindBudgetPanel(c, refresh);
    if (folder === 'gema') bindGemaPanel(c, refresh);
    if (folder === 'overview') bindOverviewPanel(c, refresh);
    if (folder === 'promo') bindPromoPanel(c, refresh);
    if (folder === 'evening') bindEveningPanel(c, refresh);
    if (folder === 'todos') {
      const tpl = view.querySelector('[data-todo-template]');
      if (tpl) tpl.addEventListener('click', async () => {
        try {
          const res = await api(`/api/nk/concerts/${c.id}/todo-template`, { method: 'POST' });
          nkConcertDetail = res.detail;
          renderNkConcertDetail();
          toast(res.added ? `${res.added} Standard-2Dos angelegt` : 'Alle Standard-2Dos sind schon da');
        } catch (err) { alert(err.message); }
      });
    }
    // Dateien in der Vorschau oeffnen statt in einem neuen Tab
    view.querySelectorAll('a.file-name[data-preview]').forEach(a => a.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey) return;
      e.preventDefault();
      openFilePreview({ name: a.dataset.previewName, url: a.getAttribute('href'), mime: a.dataset.previewMime });
    }));

    const fileInput = document.getElementById('nk-file-input');
    if (!fileInput) return;
    const drop = document.getElementById('nk-file-drop');
    const dropText = document.getElementById('nk-file-drop-text');
    const showSelected = () => {
      const files = [...fileInput.files];
      dropText.innerHTML = files.length ? `<strong>${files.map(f => escapeHtml(f.name)).join(', ')}</strong><br><small>bereit zum Hochladen</small>` : '<strong>Datei auswählen</strong> oder hierher ziehen<br><small>PDF, Word, Bilder, Fotos … max. 18 MB</small>';
      drop.classList.toggle('has-file', !!files.length);
    };
    fileInput.addEventListener('change', showSelected);
    ['dragover', 'dragenter'].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('drag-over'); }));
    ['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, () => drop.classList.remove('drag-over')));
    drop.addEventListener('drop', (e) => { e.preventDefault(); fileInput.files = e.dataTransfer.files; showSelected(); });
    document.getElementById('nk-file-upload').addEventListener('click', async (e) => {
      const files = [...fileInput.files];
      if (!files.length) { fileInput.click(); return; }
      const tooBig = files.find(f => f.size > 18 * 1024 * 1024);
      if (tooBig) { alert(`„${tooBig.name}“ ist größer als 18 MB.`); return; }
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = 'Lädt hoch …';
      const category = document.getElementById('nk-file-category').value;
      try {
        for (const f of files) {
          const base64 = await fileToBase64(f);
          const res = await api(`/api/nk/concerts/${c.id}/files`, {
            method: 'POST', body: JSON.stringify({ category, filename: f.name, file_base64: base64, mime_type: f.type || null }),
          });
          nkConcertDetail = res.detail;
        }
        renderNkConcertDetail();
        toast(files.length === 1 ? 'Dokument hochgeladen' : `${files.length} Dokumente hochgeladen`);
      } catch (err) {
        alert('Upload fehlgeschlagen: ' + err.message);
        btn.disabled = false;
        btn.textContent = `In „${NK_FOLDERS[folder].name}“ hochladen`;
      }
    });
  }

  // ---- Kalkulation (Plan) / Abrechnung (Ist) ----
  // Umschalter Kalkulation / Abrechnung / Vergleich (Vergleich nur, wenn beides gespeichert ist)
  function budgetKindToggleHtml(c) {
    const canCompare = !!(c.budgets.plan && c.budgets.ist);
    return `<div class="seg-toggle" role="tablist">
      ${Object.entries(BUDGET_KINDS).map(([k, label]) => `
        <button type="button" class="${k === nkBudgetKind ? 'active' : ''}" data-budget-kind="${k}">${label}${c.budgets[k] ? ' ✓' : ''}</button>`).join('')}
      <button type="button" class="${nkBudgetKind === 'compare' ? 'active' : ''}" data-budget-kind="compare" ${canCompare ? '' : 'disabled title="Erst Kalkulation und Abrechnung speichern"'}>Plan ↔ Ist</button>
    </div>`;
  }

  // ---- Gegenüberstellung Plan / Ist ----
  // Posten werden über die Bezeichnung zugeordnet (Groß-/Kleinschreibung egal); Posten, die nur
  // in einer der beiden Tabellen stehen, erscheinen trotzdem (mit „–“ auf der anderen Seite).
  // Gleiche Bezeichnung mehrfach: n-te Plan-Zeile mit n-ter Ist-Zeile paaren
  function pairByLabel(planRows, istRows, make, fill) {
    const key = (l) => String(l || '').trim().toLowerCase();
    const out = [], lists = new Map();
    planRows.forEach((r, i) => {
      const row = make(r); fill(row, r, 'plan'); out.push(row);
      const k = key(r.label) || `#p${i}`;
      if (!lists.has(k)) lists.set(k, []);
      lists.get(k).push(row);
    });
    istRows.forEach((r, i) => {
      const k = key(r.label) || `#i${i}`;
      const free = lists.get(k) && lists.get(k).shift();
      const row = free || make(r);
      if (!free) out.push(row);
      fill(row, r, 'ist');
    });
    return out;
  }
  function budgetCompareRows(planRows, istRows) {
    const keep = (r) => r.label || (r.amount !== null && r.amount !== undefined);
    return pairByLabel(planRows.filter(keep), istRows.filter(keep),
      (r) => ({ label: r.label, plan: null, ist: null, note: '' }),
      (row, r, side) => { row[side] = r.amount ?? null; if (r.note && (side === 'ist' || !row.note)) row.note = r.note; })
      .filter(r => r.plan !== null || r.ist !== null);
  }
  // good: +1 = mehr ist besser (Einnahmen, Ergebnis), -1 = weniger ist besser (Ausgaben)
  function budgetDiffCells(plan, ist, good) {
    if (plan === null && ist === null) return '<td class="num">–</td><td class="num">–</td>';
    const d = Math.round(((ist || 0) - (plan || 0)) * 100) / 100;
    const cls = d === 0 ? '' : ((d > 0) === (good > 0) ? 'amount-pos' : 'amount-neg');
    const pct = plan ? Math.round(d / Math.abs(plan) * 100) : null;
    return `<td class="num ${cls}">${d === 0 ? '±0' : (d > 0 ? '+' : '−') + fmtEuro(Math.abs(d))}</td>
      <td class="num ${cls}">${!pct ? '' : (d > 0 ? '+' : '−') + Math.abs(pct) + ' %'}</td>`;
  }
  function budgetCompareHtml(c) {
    const P = c.budgets.plan, I = c.budgets.ist;
    const section = (key, title, good) => {
      const rows = budgetCompareRows(P.data[key] || [], I.data[key] || []);
      const sp = sumRows(P.data[key] || []), si = sumRows(I.data[key] || []);
      return `
        <tbody>
          <tr class="cmp-head"><th colspan="5">${title}</th></tr>
          ${rows.map(r => `
            <tr>
              <td>${escapeHtml(r.label || '(ohne Bezeichnung)')}${r.note ? `<small>${escapeHtml(r.note)}</small>` : ''}</td>
              <td class="num">${fmtEuro(r.plan)}</td>
              <td class="num">${fmtEuro(r.ist)}</td>
              ${budgetDiffCells(r.plan, r.ist, good)}
            </tr>`).join('')}
          <tr class="cmp-sum">
            <td>Summe ${title}</td><td class="num">${fmtEuro(sp)}</td><td class="num">${fmtEuro(si)}</td>${budgetDiffCells(sp, si, good)}
          </tr>
        </tbody>`;
    };
    const rp = P.totals.result, ri = I.totals.result;
    const perHead = (t, v) => v ? Math.round(t.result / v * 100) / 100 : null;
    const tiers = budgetCompareTiers(P.data.tickets || [], I.data.tickets || []);
    return `
      <div class="card budget-card">
        <div class="section-card-head">
          ${budgetKindToggleHtml(c)}
          <span class="hint budget-meta">Kalkulation vom ${fmtTimestamp(P.updated_at)} · Abrechnung vom ${fmtTimestamp(I.updated_at)}</span>
        </div>
        <div class="budget-totals cmp-totals">
          <div><span>Einnahmen</span><strong>${fmtEuro(I.totals.income)}</strong><small>Plan ${fmtEuro(P.totals.income)}</small></div>
          <div><span>Ausgaben</span><strong>${fmtEuro(I.totals.expense)}</strong><small>Plan ${fmtEuro(P.totals.expense)}</small></div>
          <div class="budget-result"><span>Ergebnis</span><strong class="${resultClass(ri)}">${fmtEuro(ri)}</strong><small>Plan ${fmtEuro(rp)} · ${(() => { const d = Math.round((ri - rp) * 100) / 100; return d === 0 ? 'wie geplant' : `<b class="${d > 0 ? 'amount-pos' : 'amount-neg'}">${d > 0 ? 'besser' : 'schlechter'} um ${fmtEuro(Math.abs(d))}</b>`; })()}</small></div>
          ${(P.visitors || I.visitors) ? `<div><span>Besucher</span><strong>${fmtNum(I.visitors)}</strong><small>Plan ${fmtNum(P.visitors)}</small></div>` : ''}
        </div>
        <div class="table-scroll">
          <table class="budget-compare">
            <thead><tr><th>Posten</th><th class="num">Plan</th><th class="num">Ist</th><th class="num">Abweichung</th><th class="num">%</th></tr></thead>
            ${section('income', 'Einnahmen', 1)}
            ${section('expense', 'Ausgaben', -1)}
            <tbody>
              <tr class="cmp-result"><td>Ergebnis</td><td class="num ${resultClass(rp)}">${fmtEuro(rp)}</td><td class="num ${resultClass(ri)}">${fmtEuro(ri)}</td>${budgetDiffCells(rp, ri, 1)}</tr>
              ${(P.visitors || I.visitors) ? `
                <tr><td>Besucher</td><td class="num">${fmtNum(P.visitors)}</td><td class="num">${fmtNum(I.visitors)}</td>
                  <td class="num">${P.visitors && I.visitors ? ((I.visitors - P.visitors) > 0 ? '+' : (I.visitors - P.visitors) < 0 ? '−' : '±') + fmtNum(Math.abs(I.visitors - P.visitors)) : ''}</td>
                  <td class="num">${P.visitors && I.visitors && I.visitors !== P.visitors ? ((I.visitors > P.visitors) ? '+' : '−') + Math.abs(Math.round((I.visitors - P.visitors) / P.visitors * 100)) + ' %' : ''}</td></tr>
                <tr><td>Ergebnis pro Besucher</td><td class="num">${fmtEuro(perHead(P.totals, P.visitors))}</td><td class="num">${fmtEuro(perHead(I.totals, I.visitors))}</td>
                  ${perHead(P.totals, P.visitors) !== null && perHead(I.totals, I.visitors) !== null ? budgetDiffCells(perHead(P.totals, P.visitors), perHead(I.totals, I.visitors), 1) : '<td></td><td></td>'}</tr>` : ''}
            </tbody>
          </table>
        </div>
        ${tiers.length ? `
          <div class="table-scroll">
            <table class="budget-compare">
              <thead><tr><th>🎟️ Preisstufe</th><th class="num">Plan</th><th class="num">verkauft</th><th class="num">Abweichung</th><th class="num">%</th></tr></thead>
              <tbody>${tiers.map(t => `
                <tr><td>${escapeHtml(t.label || '(ohne Bezeichnung)')}<small>${t.priceText}</small></td>
                  <td class="num">${fmtNum(t.plan)}</td><td class="num">${fmtNum(t.ist)}</td>
                  <td class="num">${t.plan !== null && t.ist !== null ? (t.ist - t.plan > 0 ? '+' : t.ist - t.plan < 0 ? '−' : '±') + fmtNum(Math.abs(t.ist - t.plan)) : ''}</td>
                  <td class="num">${t.plan && t.ist !== null && t.ist !== t.plan ? (t.ist > t.plan ? '+' : '−') + Math.abs(Math.round((t.ist - t.plan) / t.plan * 100)) + ' %' : ''}</td></tr>`).join('')}
              </tbody>
            </table>
          </div>` : ''}
        <p class="hint">Grün = besser als geplant (mehr Einnahmen, weniger Ausgaben), Rot = schlechter. Posten werden über ihre Bezeichnung zugeordnet – zum Ändern in „Kalkulation“ oder „Abrechnung“ wechseln.</p>
      </div>`;
  }
  function budgetCompareTiers(planT, istT) {
    const out = pairByLabel(planT, istT,
      (t) => ({ label: t.label, plan: null, ist: null, pricePlan: null, priceIst: null }),
      (row, t, side) => { row[side] = t.count ?? null; row[side === 'plan' ? 'pricePlan' : 'priceIst'] = t.price ?? null; });
    return out.filter(r => r.plan !== null || r.ist !== null).map(r => ({
      ...r,
      priceText: r.pricePlan !== null && r.priceIst !== null && r.pricePlan !== r.priceIst
        ? `Preis Plan ${fmtEuro(r.pricePlan)}, Ist ${fmtEuro(r.priceIst)}` : (r.priceIst ?? r.pricePlan) !== null ? fmtEuro(r.priceIst ?? r.pricePlan) : '',
    }));
  }

  function budgetPanelHtml(c) {
    if (nkBudgetKind === 'compare') {
      if (c.budgets.plan && c.budgets.ist) return budgetCompareHtml(c);
      nkBudgetKind = c.budgets.ist ? 'ist' : 'plan';
    }
    const b = currentBudget(c);
    const plan = c.budgets.plan;
    const isIst = nkBudgetKind === 'ist';
    const planAmount = (section, label) => {
      if (!isIst || !plan) return null;
      const row = plan.data[section].find(r => r.label.trim().toLowerCase() === label.trim().toLowerCase());
      return row ? row.amount : null;
    };
    const rowsHtml = (section) => b.data[section].map((r, i) => {
      const p = planAmount(section, r.label);
      return `
      <div class="budget-row" data-budget-row="${section}:${i}">
        <input type="text" class="budget-label" data-field="label" value="${escapeHtml(r.label)}" placeholder="Posten">
        <div class="budget-amount-wrap">
          <input type="text" class="budget-amount" data-field="amount" inputmode="decimal" value="${escapeHtml(amountInput(r.amount))}" placeholder="0">
          <span class="budget-euro">€</span>
        </div>
        <input type="text" class="budget-note" data-field="note" value="${escapeHtml(r.note || '')}" placeholder="Notiz, z.B. 150 × 18 €">
        <button type="button" class="icon-btn" data-budget-remove="${section}:${i}" title="Zeile entfernen">✕</button>
        ${p !== null ? `<span class="budget-plan-hint">Plan: ${fmtEuro(p)}</span>` : ''}
      </div>`;
    }).join('');
    const sponsorSum = c.sponsorships.filter(s => s.status !== 'abgelehnt').reduce((s, x) => s + (x.amount || 0), 0);
    const sponsorRow = b.data.income.find(r => /sponsor/i.test(r.label));
    const imported = b.imported;
    const otherKind = isIst ? 'plan' : 'ist';
    return `
      <div class="card budget-card">
        <div class="section-card-head">
          ${budgetKindToggleHtml(c)}
          <span class="hint budget-meta">${b.dirty ? '<strong class="budget-dirty">● Nicht gespeichert</strong>' : (c.budgets[nkBudgetKind]
            ? `Gespeichert ${fmtTimestamp(c.budgets[nkBudgetKind].updated_at)}${c.budgets[nkBudgetKind].updated_by ? ' von ' + escapeHtml(c.budgets[nkBudgetKind].updated_by.short) : ''}${b.source ? ' · ' + escapeHtml(b.source) : ''}`
            : 'Noch nicht angelegt – Vorlage ausfüllen oder Excel einlesen')}</span>
        </div>

        ${imported ? `
          <div class="notice-box budget-import-note">
            <strong>Aus Excel übernommen – bitte prüfen und speichern.</strong>
            ${imported.warnings.map(w => `<div class="budget-warn">⚠️ ${escapeHtml(w)}</div>`).join('')}
            ${imported.remarks ? `<div>💡 ${escapeHtml(imported.remarks)}</div>` : ''}
            ${imported.kind_guess && imported.kind_guess !== nkBudgetKind ? `<div>Die KI hält die Datei eher für eine ${imported.kind_guess === 'ist' ? 'Abrechnung' : 'Kalkulation'}. <button type="button" class="link-btn" data-budget-move>Nach „${BUDGET_KINDS[imported.kind_guess]}“ verschieben</button></div>` : ''}
          </div>` : ''}

        ${isIst && !c.budgets.ist && !b.dirty && plan ? `<div class="notice-box">Noch keine Abrechnung. <button type="button" class="link-btn" data-budget-copy-plan>Posten aus der Kalkulation übernehmen</button> und die tatsächlichen Beträge eintragen.</div>` : ''}

        <div class="budget-grid">
          <div class="budget-section">
            <h4>Einnahmen <span class="amount-pos" id="budget-sum-income">${fmtEuro(sumRows(b.data.income))}</span></h4>
            <div class="budget-rows">${rowsHtml('income')}</div>
            <button type="button" class="ghost budget-add" data-budget-add="income">+ Einnahme</button>
            ${sponsorSum ? `<div class="budget-sponsor-hint">🤝 Sponsoren für dieses Konzert (Reiter Sponsoren): <strong>${fmtEuro(sponsorSum)}</strong>
              <small>${c.sponsorships.filter(s => s.status !== 'abgelehnt').map(s => `${escapeHtml(s.sponsor_name)} ${fmtEuro(s.amount)} (${escapeHtml(s.status)})`).join(', ')}</small>
              ${!sponsorRow || sponsorRow.amount !== Math.round(sponsorSum * 100) / 100 ? '<button type="button" class="link-btn" data-budget-sponsors>In die Zeile „Sponsoren“ übernehmen</button>' : ''}</div>` : ''}
          </div>
          <div class="budget-section">
            <h4>Ausgaben <span class="amount-neg" id="budget-sum-expense">${fmtEuro(sumRows(b.data.expense))}</span></h4>
            <div class="budget-rows">${rowsHtml('expense')}</div>
            <button type="button" class="ghost budget-add" data-budget-add="expense">+ Ausgabe</button>
          </div>
        </div>

        <div class="budget-tickets">
          <h4>🎟️ Ticketpreise &amp; Kostendeckung</h4>
          <div class="ticket-tier-head"><span>Preisstufe</span><span>Preis</span><span>${isIst ? 'verkauft' : 'geplant'}</span><span></span></div>
          ${(b.data.tickets || []).map((t, i) => `
            <div class="ticket-tier" data-tier="${i}">
              <input type="text" data-tier-field="label" value="${escapeHtml(t.label)}" placeholder="z.B. Vorverkauf">
              <div class="budget-amount-wrap"><input type="text" class="budget-amount" data-tier-field="price" inputmode="decimal" value="${escapeHtml(amountInput(t.price))}" placeholder="0"><span class="budget-euro">€</span></div>
              <input type="number" min="0" data-tier-field="count" value="${t.count ?? ''}" inputmode="numeric" placeholder="Anzahl">
              <button type="button" class="icon-btn" data-tier-remove="${i}" title="Preisstufe entfernen">✕</button>
            </div>`).join('')}
          <button type="button" class="ghost budget-add" data-tier-add>+ Preisstufe</button>
          <div id="budget-breakeven" class="budget-breakeven"></div>
        </div>

        <div class="budget-summary">
          <label class="budget-visitors">Besucher ${isIst ? '(tatsächlich)' : '(erwartet)'}
            <input type="number" min="0" step="1" id="budget-visitors" value="${b.visitors ?? ''}" inputmode="numeric">
          </label>
          <div class="budget-totals" id="budget-totals"></div>
        </div>

        <div class="budget-actions">
          <button type="button" id="budget-save">${isIst ? 'Abrechnung speichern' : 'Kalkulation speichern'}</button>
          ${b.dirty ? '<button type="button" class="secondary" id="budget-discard">Änderungen verwerfen</button>' : ''}
          ${c.budgets[nkBudgetKind] ? `<button type="button" class="ghost danger-text" id="budget-delete">${isIst ? 'Abrechnung' : 'Kalkulation'} löschen</button>` : ''}
          <select id="budget-copy-from" class="budget-copy-from" title="Posten und Beträge aus einem anderen Konzert als Vorlage übernehmen">
            <option value="">📋 Aus anderem Konzert übernehmen …</option>
          </select>
        </div>
        ${isIst && c.tickets && (c.tickets.sold || (c.evening && c.evening.guest_total)) ? `<p class="hint budget-visitor-hint">🎟️ ${fmtNum(c.tickets.sold)} verkaufte Tickets${c.evening && c.evening.guest_total ? ` + ${fmtNum(c.evening.guest_total)} Freikarten` : ''} = ${fmtNum(c.tickets.sold + ((c.evening && c.evening.guest_total) || 0))}
          <button type="button" class="link-btn" data-budget-visitors="${c.tickets.sold + ((c.evening && c.evening.guest_total) || 0)}">als Besucherzahl übernehmen</button></p>` : ''}

        <div class="budget-import">
          <div>
            <strong>📊 Excel einlesen</strong>
            <span class="hint">Claude liest die Tabelle aus und überträgt sie in diese Vorlage. Die Summen rechnet das Tool selbst; Abweichungen zur Tabelle werden angezeigt. Die Datei wird im Ordner „Kalkulation“ abgelegt.</span>
          </div>
          ${c.ai_available ? `
            <label class="file-drop file-drop-compact">
              <input type="file" id="budget-import-file" accept=".xlsx,.xlsm,.xls,.ods,.csv">
              <span id="budget-import-text"><strong>Excel-Datei auswählen</strong> → wird als ${isIst ? 'Abrechnung' : 'Kalkulation'} eingelesen</span>
            </label>` : '<p class="hint">Die KI ist auf dem Server noch nicht eingerichtet (ANTHROPIC_API_KEY fehlt).</p>'}
        </div>
      </div>`;
  }

  function bindBudgetPanel(c, refresh) {
    const view = document.getElementById('nk-concert-detail-view');
    if (nkBudgetKind === 'compare') {
      view.querySelectorAll('[data-budget-kind]').forEach(btn => btn.addEventListener('click', () => {
        nkBudgetDraft = null;
        nkBudgetKind = btn.dataset.budgetKind;
        renderNkConcertDetail();
      }));
      return;
    }
    const b = currentBudget(c);
    const markDirty = () => {
      if (!b.dirty) {
        b.dirty = true;
        nkBudgetDraft = b;
        const meta = view.querySelector('.budget-meta');
        if (meta) meta.innerHTML = '<strong class="budget-dirty">● Nicht gespeichert</strong>';
      }
    };
    const updateTotals = () => {
      const inc = sumRows(b.data.income);
      const exp = sumRows(b.data.expense);
      const res = Math.round((inc - exp) * 100) / 100;
      document.getElementById('budget-sum-income').textContent = fmtEuro(inc);
      document.getElementById('budget-sum-expense').textContent = fmtEuro(exp);
      const v = b.visitors;
      const plan = nkBudgetKind === 'ist' && c.budgets.plan ? c.budgets.plan.totals : null;
      document.getElementById('budget-totals').innerHTML = `
        <div><span>Einnahmen</span><strong>${fmtEuro(inc)}</strong>${plan ? `<small>Plan ${fmtEuro(plan.income)}</small>` : ''}</div>
        <div><span>Ausgaben</span><strong>${fmtEuro(exp)}</strong>${plan ? `<small>Plan ${fmtEuro(plan.expense)}</small>` : ''}</div>
        <div class="budget-result"><span>Ergebnis</span><strong class="${resultClass(res)}">${fmtEuro(res)}</strong>${plan ? `<small>Plan ${fmtEuro(plan.result)}</small>` : ''}</div>
        ${v ? `<div><span>pro Besucher</span><strong class="${resultClass(res)}">${fmtEuro(Math.round(res / v * 100) / 100)}</strong><small>Kosten ${fmtEuro(Math.round(exp / v * 100) / 100)}</small></div>` : ''}`;
      const be = breakEven(b.data);
      const cap = c.capacity;
      const sold = c.tickets && c.tickets.sold_known ? c.tickets.sold : null;
      document.getElementById('budget-breakeven').innerHTML = be ? `
        ${be.revenue ? `<div>Ticketeinnahmen laut Preisstufen: <strong>${fmtEuro(be.revenue)}</strong> (${fmtNum(be.planned)} Tickets)</div>` : ''}
        <div class="${be.tickets === 0 ? 'amount-pos' : ''}">${be.tickets === 0 ? '✓ Ausgaben sind schon ohne Ticketeinnahmen gedeckt'
          : `Kostendeckung ab <strong>${fmtNum(be.tickets)} Tickets</strong> (Ø ${fmtEuro(be.avg)}, fehlender Betrag ${fmtEuro(be.need)})${cap ? ` = <strong>${pct(be.tickets, cap)} %</strong> von ${fmtNum(cap)} Plätzen${be.tickets > cap ? ' – <span class="amount-neg">mehr als Plätze vorhanden!</span>' : ''}` : ''}`}</div>
        ${sold !== null && be.tickets ? `<div>Verkauft bisher: <strong>${fmtNum(sold)}</strong> – ${sold >= be.tickets ? '<span class="amount-pos">✓ Kostendeckung erreicht</span>' : `noch <strong>${fmtNum(be.tickets - sold)}</strong> bis zur Kostendeckung`}</div>` : ''}`
        : '<span class="hint">Preise eintragen, dann rechnet das Tool aus, ab wie vielen Tickets die Kosten gedeckt sind.</span>';
    };
    updateTotals();

    view.querySelectorAll('[data-budget-row]').forEach(rowEl => {
      const [section, idx] = rowEl.dataset.budgetRow.split(':');
      rowEl.querySelectorAll('input[data-field]').forEach(inp => inp.addEventListener('input', () => {
        const row = b.data[section][+idx];
        row[inp.dataset.field] = inp.dataset.field === 'amount' ? parseAmount(inp.value) : inp.value;
        markDirty();
        updateTotals();
      }));
    });
    // Betrag beim Verlassen schoen formatieren
    view.querySelectorAll('.budget-amount').forEach(inp => inp.addEventListener('blur', () => {
      const n = parseAmount(inp.value);
      inp.value = amountInput(n);
    }));
    const rerender = () => { nkBudgetDraft = b; renderNkConcertDetail(); };
    view.querySelectorAll('[data-budget-remove]').forEach(btn => btn.addEventListener('click', () => {
      const [section, idx] = btn.dataset.budgetRemove.split(':');
      b.data[section].splice(+idx, 1);
      b.dirty = true;
      rerender();
    }));
    view.querySelectorAll('[data-budget-add]').forEach(btn => btn.addEventListener('click', () => {
      b.data[btn.dataset.budgetAdd].push({ label: '', amount: null, note: '' });
      b.dirty = true;
      rerender();
      const rows = view.querySelectorAll(`[data-budget-row^="${btn.dataset.budgetAdd}:"] .budget-label`);
      if (rows.length) rows[rows.length - 1].focus();
    }));
    view.querySelectorAll('[data-budget-kind]').forEach(btn => btn.addEventListener('click', () => {
      if (b.dirty && btn.dataset.budgetKind !== nkBudgetKind && !confirm('Ungespeicherte Änderungen verwerfen?')) return;
      if (btn.dataset.budgetKind !== nkBudgetKind) nkBudgetDraft = null;
      nkBudgetKind = btn.dataset.budgetKind;
      renderNkConcertDetail();
    }));
    if (!b.data.tickets) b.data.tickets = [];
    view.querySelectorAll('[data-tier]').forEach(row => row.querySelectorAll('[data-tier-field]').forEach(inp => inp.addEventListener('input', () => {
      const t = b.data.tickets[+row.dataset.tier];
      const f = inp.dataset.tierField;
      t[f] = f === 'price' ? parseAmount(inp.value) : f === 'count' ? (inp.value === '' ? null : Math.max(0, Math.round(+inp.value))) : inp.value;
      markDirty();
      updateTotals();
    })));
    view.querySelectorAll('[data-tier-remove]').forEach(btn => btn.addEventListener('click', () => {
      b.data.tickets.splice(+btn.dataset.tierRemove, 1);
      b.dirty = true;
      rerender();
    }));
    const tierAdd = view.querySelector('[data-tier-add]');
    if (tierAdd) tierAdd.addEventListener('click', () => {
      b.data.tickets.push({ label: '', price: null, count: null });
      b.dirty = true;
      rerender();
    });
    const takeVisitors = view.querySelector('[data-budget-visitors]');
    if (takeVisitors) takeVisitors.addEventListener('click', () => {
      b.visitors = +takeVisitors.dataset.budgetVisitors;
      b.dirty = true;
      rerender();
    });
    // Vorlage aus einem anderen Konzert: Liste erst beim Aufklappen laden
    const copyFrom = document.getElementById('budget-copy-from');
    let sourcesLoaded = false;
    const loadSources = async () => {
      if (sourcesLoaded) return;
      sourcesLoaded = true;
      try {
        const list = (await api('/api/nk/budget-sources')).filter(x => x.concert_id !== c.id);
        copyFrom.innerHTML = '<option value="">📋 Aus anderem Konzert übernehmen …</option>' + (list.length ? list.map(x =>
          `<option value="${x.concert_id}:${x.kind}">${x.date ? fmtDateDE(x.date) + ' ' : ''}${escapeHtml(x.title)} – ${x.kind === 'ist' ? 'Abrechnung' : 'Kalkulation'} (${fmtEuro(x.totals.result)})</option>`).join('')
          : '<option value="" disabled>Noch keine anderen Kalkulationen vorhanden</option>');
      } catch (err) { sourcesLoaded = false; }
    };
    ['focus', 'mousedown', 'touchstart'].forEach(ev => copyFrom.addEventListener(ev, loadSources, { passive: true }));
    copyFrom.addEventListener('change', async () => {
      if (!copyFrom.value) return;
      const [cid, kind] = copyFrom.value.split(':');
      if (!confirm('Alle Posten und Beträge dieser Ansicht durch die Vorlage ersetzen? (Erst beim Speichern endgültig.)')) { copyFrom.value = ''; return; }
      try {
        const src = await api(`/api/nk/concerts/${cid}/budget/${kind}`);
        b.data = JSON.parse(JSON.stringify(src.data));
        if (!b.data.tickets || !b.data.tickets.length) b.data.tickets = JSON.parse(JSON.stringify(c.budget_template.tickets || []));
        b.source = `Vorlage: ${copyFrom.options[copyFrom.selectedIndex].text}`;
        b.dirty = true;
        rerender();
        toast('Vorlage übernommen – bitte anpassen und speichern');
      } catch (err) { alert(err.message); }
    });
    const visitors = document.getElementById('budget-visitors');
    visitors.addEventListener('input', () => {
      b.visitors = visitors.value === '' ? null : Math.max(0, Math.round(+visitors.value));
      markDirty();
      updateTotals();
    });
    const copyPlan = view.querySelector('[data-budget-copy-plan]');
    if (copyPlan) copyPlan.addEventListener('click', () => {
      b.data = JSON.parse(JSON.stringify(c.budgets.plan.data));
      b.visitors = c.budgets.plan.visitors;
      b.dirty = true;
      rerender();
    });
    const moveBtn = view.querySelector('[data-budget-move]');
    if (moveBtn) moveBtn.addEventListener('click', () => {
      if (c.budgets[b.imported.kind_guess] && !confirm(`Die vorhandene ${BUDGET_KINDS[b.imported.kind_guess]} wird beim Speichern ersetzt. Fortfahren?`)) return;
      b.kind = b.imported.kind_guess;
      nkBudgetKind = b.kind;
      rerender();
    });
    const sponsorBtn = view.querySelector('[data-budget-sponsors]');
    if (sponsorBtn) sponsorBtn.addEventListener('click', () => {
      const sum = Math.round(c.sponsorships.filter(s => s.status !== 'abgelehnt').reduce((s, x) => s + (x.amount || 0), 0) * 100) / 100;
      let row = b.data.income.find(r => /sponsor/i.test(r.label));
      if (!row) { row = { label: 'Sponsoren', amount: null, note: '' }; b.data.income.push(row); }
      row.amount = sum;
      row.note = row.note || c.sponsorships.filter(s => s.status !== 'abgelehnt').map(s => s.sponsor_name).join(', ');
      b.dirty = true;
      rerender();
    });
    document.getElementById('budget-save').addEventListener('click', async (e) => {
      e.currentTarget.disabled = true;
      try {
        nkConcertDetail = await api(`/api/nk/concerts/${c.id}/budget/${nkBudgetKind}`, {
          method: 'PUT', body: JSON.stringify({ data: b.data, visitors: b.visitors, source: b.source || null }),
        });
        nkBudgetDraft = null;
        renderNkConcertDetail();
        toast(nkBudgetKind === 'ist' ? 'Abrechnung gespeichert' : 'Kalkulation gespeichert');
      } catch (err) { alert(err.message); e.currentTarget.disabled = false; }
    });
    const discard = document.getElementById('budget-discard');
    if (discard) discard.addEventListener('click', () => { nkBudgetDraft = null; renderNkConcertDetail(); });
    const delBtn = document.getElementById('budget-delete');
    if (delBtn) delBtn.addEventListener('click', () => {
      if (!confirm(`${BUDGET_KINDS[nkBudgetKind]} wirklich löschen?`)) return;
      nkBudgetDraft = null;
      refresh(api(`/api/nk/concerts/${c.id}/budget/${nkBudgetKind}`, { method: 'DELETE' }));
    });
    const importInput = document.getElementById('budget-import-file');
    if (importInput) importInput.addEventListener('change', async () => {
      const f = importInput.files[0];
      if (!f) return;
      if (f.size > 18 * 1024 * 1024) { alert('Die Datei ist größer als 18 MB.'); return; }
      if (b.dirty && !confirm('Die ungespeicherten Änderungen werden durch die Excel-Daten ersetzt. Fortfahren?')) { importInput.value = ''; return; }
      const label = document.getElementById('budget-import-text');
      label.innerHTML = `<span class="finder-spinner"></span> <strong>Claude liest „${escapeHtml(f.name)}“ …</strong> das dauert etwa eine halbe Minute`;
      importInput.disabled = true;
      try {
        const res = await api(`/api/nk/concerts/${c.id}/budget-import`, {
          method: 'POST', body: JSON.stringify({ filename: f.name, file_base64: await fileToBase64(f), mime_type: f.type || null, kind: nkBudgetKind }),
        });
        nkConcertDetail = res.detail;
        nkBudgetDraft = {
          concertId: c.id, kind: nkBudgetKind, dirty: true, data: res.data,
          visitors: res.visitors !== null ? res.visitors : b.visitors, source: res.source,
          imported: { warnings: res.warnings, remarks: res.remarks, kind_guess: res.kind_guess },
        };
        renderNkConcertDetail();
        toast('Excel ausgelesen – bitte prüfen und speichern');
      } catch (err) {
        alert('Excel konnte nicht ausgelesen werden: ' + err.message);
        renderNkConcertDetail();
      }
    });
  }

  // ---- GEMA: Status, Links, Listen ----
  function gemaPanelHtml(c) {
    const g = c.gema;
    const gemaCost = ['ist', 'plan'].map(k => c.budgets[k] && c.budgets[k].data.expense.find(r => /gema/i.test(r.label) && r.amount !== null))
      .map((row, i) => row ? `${i === 0 ? 'Abrechnung' : 'Kalkulation'}: <strong>${fmtEuro(row.amount)}</strong>` : '').filter(Boolean);
    const step = (key, label, at, by) => `
      <label class="gema-step ${at ? 'is-done' : ''}">
        <input type="checkbox" data-gema="${key}" ${at ? 'checked' : ''}>
        <span><strong>${label}</strong><small>${at ? `✓ ${by ? escapeHtml(by.name) + ', ' : ''}${fmtTimestamp(at)}` : 'noch offen'}</small></span>
      </label>`;
    return `
      <div class="card gema-card">
        <div class="section-card-head"><h3>🎼 GEMA-Status</h3></div>
        <div class="gema-steps">
          ${step('registered', 'Veranstaltung bei der GEMA angemeldet', g.registered_at, g.registered_by)}
          ${step('reported', 'Musikfolge gemeldet', g.reported_at, g.reported_by)}
        </div>
        ${gemaCost.length ? `<p class="hint">GEMA-Kosten laut ${gemaCost.join(' · ')}</p>` : ''}
        <div class="section-card-head gema-links-head"><h3>🔗 Links <span class="count-chip">${c.links.length}</span></h3></div>
        <div class="link-list">
          ${c.links.length ? c.links.map(l => `
            <div class="link-row">
              <a href="${escapeHtml(l.url)}" target="_blank" rel="noopener noreferrer"><strong>${escapeHtml(l.title)}</strong><small>${escapeHtml(l.url)}</small></a>
              ${l.can_delete ? `<button type="button" class="icon-btn" data-link-delete="${l.id}" title="Link entfernen">✕</button>` : ''}
            </div>`).join('') : '<p class="empty-state">Noch keine Links – z.B. zur Anmeldung im GEMA-Portal oder zur Musikfolge.</p>'}
        </div>
        <form id="nk-link-form" class="link-form">
          <input type="text" id="nk-link-title" placeholder="Bezeichnung, z.B. GEMA-Anmeldung">
          <input type="text" id="nk-link-url" placeholder="https://…" required inputmode="url">
          <button type="submit">+ Link</button>
        </form>
        ${c.links.some(l => /gema\.de/i.test(l.url)) ? '' : '<button type="button" class="link-btn" data-link-quick>+ gema.de als Link hinzufügen</button>'}
      </div>`;
  }

  function bindGemaPanel(c, refresh) {
    const view = document.getElementById('nk-concert-detail-view');
    view.querySelectorAll('[data-gema]').forEach(cb => cb.addEventListener('change', () =>
      refresh(api(`/api/nk/concerts/${c.id}/gema`, { method: 'PUT', body: JSON.stringify({ [cb.dataset.gema]: cb.checked }) }))));
    view.querySelectorAll('[data-link-delete]').forEach(b => b.addEventListener('click', () => {
      if (!confirm('Diesen Link entfernen?')) return;
      refresh(api(`/api/nk/concerts/${c.id}/links/${b.dataset.linkDelete}`, { method: 'DELETE' }));
    }));
    document.getElementById('nk-link-form').addEventListener('submit', (e) => {
      e.preventDefault();
      refresh(api(`/api/nk/concerts/${c.id}/links`, { method: 'POST', body: JSON.stringify({
        title: document.getElementById('nk-link-title').value.trim(),
        url: document.getElementById('nk-link-url').value.trim(),
      }) }));
    });
    const quick = view.querySelector('[data-link-quick]');
    if (quick) quick.addEventListener('click', () =>
      refresh(api(`/api/nk/concerts/${c.id}/links`, { method: 'POST', body: JSON.stringify({ title: 'GEMA', url: 'https://www.gema.de' }) })));
  }

  // ================= NK: Übersicht, Jahresplanung, Auswertung, Suche =================
  let nkView = 'overview';
  try { nkView = localStorage.getItem('nk_view') || 'overview'; } catch (e) { /* egal */ }
  let nkStats = null;
  let nkPlanYear = String(new Date().getFullYear());
  let nkStatsYear = '';
  const NK_VIEWS = ['overview', 'program', 'list', 'year', 'stats'];

  function daysUntilLabel(iso) {
    const d = Math.round((isoToDate(iso) - isoToDate(todayIsoLocal())) / 86400000);
    if (d === 0) return 'heute';
    if (d === 1) return 'morgen';
    if (d > 1) return `in ${d} Tagen`;
    if (d === -1) return 'gestern';
    return `vor ${-d} Tagen`;
  }
  const pct = (a, b) => (a !== null && a !== undefined && b ? Math.min(100, Math.round(a / b * 100)) : 0);

  function setNkView(v) {
    nkView = NK_VIEWS.includes(v) ? v : 'overview';
    try { localStorage.setItem('nk_view', nkView); } catch (e) { /* egal */ }
    document.querySelectorAll('[data-nk-view]').forEach(b => b.classList.toggle('active', b.dataset.nkView === nkView));
    NK_VIEWS.forEach(k => document.getElementById('nk-view-' + k).classList.toggle('hidden', k !== nkView));
    if (nkView === 'overview') loadNkDashboard();
    if (nkView === 'program') loadNkProgram();
    if (nkView === 'year') loadNkStats().then(renderNkYear);
    if (nkView === 'stats') loadNkStats().then(renderNkStats);
  }
  document.querySelectorAll('[data-nk-view]').forEach(b => b.addEventListener('click', () => setNkView(b.dataset.nkView)));

  async function loadNkStats() {
    try { nkStats = await api('/api/nk/stats'); } catch (err) { toast(err.message); }
    return nkStats;
  }

  // ---- Startseite ----
  async function loadNkDashboard() {
    const box = document.getElementById('nk-view-overview');
    let d;
    try { d = await api('/api/nk/dashboard'); } catch (err) { box.innerHTML = `<p class="empty-state">${escapeHtml(err.message)}</p>`; return; }
    const todoRow = (t) => `
      <div class="dash-todo ${t.overdue ? 'is-overdue' : ''}">
        <input type="checkbox" class="task-done-checkbox" data-dash-todo="${t.id}" data-concert="${t.concert_id}" title="Erledigt">
        <button type="button" class="dash-todo-main" data-open-concert="${t.concert_id}" data-folder="todos">
          <strong>${escapeHtml(t.title)}</strong>
          <small>${escapeHtml(t.concert_title)}${t.due_date ? ` · <span class="${t.overdue ? 'todo-overdue' : ''}">fällig ${fmtWeekdayDate(t.due_date, true)}</span>` : ''}</small>
        </button>
      </div>`;
    const concertCard = (c) => `
      <button type="button" class="card dash-concert" data-open-concert="${c.id}" data-folder="overview">
        ${dateBlockHtml(c.date)}
        <div class="dash-concert-main">
          <div class="nk-card-top">${statusPill(c.status)}<span class="pill pill-accent">${daysUntilLabel(c.date)}</span></div>
          <div class="nk-card-title">${escapeHtml(c.title)}</div>
          <div class="nk-card-meta">${[WD_SHORT[isoToDate(c.date).getDay()] + (c.time ? ' · ' + c.time.slice(0, 5) + ' Uhr' : ''), c.location ? '📍 ' + escapeHtml(c.location) : ''].filter(Boolean).join(' · ')}</div>
          <div class="progress-line">
            <div class="progress-bar"><span style="width:${pct(c.progress.done, c.progress.total)}%"></span></div>
            <small>${c.progress.done}/${c.progress.total} Schritte${c.progress.next ? ' · als Nächstes: ' + escapeHtml(c.progress.next) : ''}</small>
          </div>
          ${c.tickets ? `<div class="progress-line tickets-line">
            <div class="progress-bar progress-tickets"><span style="width:${pct(c.tickets.sold, c.tickets.capacity)}%"></span></div>
            <small>🎟️ ${nkTicketText(c.tickets.sold, c.tickets.available, c.tickets.capacity, c.tickets.reserved)}${c.tickets.capacity && c.tickets.sold !== null ? ` von ${fmtNum(c.tickets.capacity)} (${pct(c.tickets.sold, c.tickets.capacity)} %)` : ''}</small>
          </div>` : '<small class="dash-concert-todos">🎟️ noch nicht im Vorverkauf</small>'}
          ${c.todo_open ? `<small class="dash-concert-todos">☑️ ${c.todo_open} offene 2Dos</small>` : ''}
        </div>
      </button>`;
    const deadlineRow = (x) => `
      <button type="button" class="dash-deadline ${x.overdue ? 'is-overdue' : ''} dl-${x.type}" data-open-concert="${x.concert_id}" data-folder="${x.folder || 'overview'}">
        <span class="dash-deadline-date">${x.overdue ? 'überfällig' : fmtWeekdayDate(x.date)}</span>
        <span>${escapeHtml(x.title)}${x.assignee ? ` <small>· ${escapeHtml(x.assignee)}</small>` : ''}</span>
      </button>`;
    const pushOk = 'serviceWorker' in navigator && 'PushManager' in window;
    box.innerHTML = `
      <div class="dash-grid">
        <div class="dash-main">
          ${d.next_concerts.length ? d.next_concerts.map(concertCard).join('') : `
            <div class="empty-card"><div class="empty-card-icon">🎵</div><strong>Kein Konzert in Sicht</strong><span>Lege oben ein neues Konzert an.</span></div>`}
          <div class="card">
            <div class="section-card-head"><h3>☑️ Meine 2Dos <span class="count-chip">${d.my_todos.length}</span></h3></div>
            <div class="dash-list">${d.my_todos.length ? d.my_todos.map(todoRow).join('') : '<p class="empty-state">Dir ist gerade nichts zugewiesen. 🎉</p>'}</div>
            ${d.due_todos.length ? `<h4 class="dash-subhead">Ohne Zuständigkeit · bald fällig</h4><div class="dash-list">${d.due_todos.map(todoRow).join('')}</div>` : ''}
          </div>
        </div>
        <div class="dash-side">
          ${d.news.length ? `<div class="card dash-news">
            <div class="section-card-head"><h3>🔴 Neu für dich</h3></div>
            ${d.news.map(n => `<button type="button" class="dash-deadline" data-open-concert="${n.concert_id}" data-folder="${n.comments ? 'agreements' : ''}">
              <span>${escapeHtml(n.concert_title)}</span>
              <small>${[n.files ? `${n.files} Datei${n.files === 1 ? '' : 'en'}` : '', n.comments ? `${n.comments} Kommentar${n.comments === 1 ? '' : 'e'}` : ''].filter(Boolean).join(' · ')}</small>
            </button>`).join('')}
          </div>` : ''}
          ${d.polls.length ? `<div class="card">
            <div class="section-card-head"><h3>🗳️ Bitte abstimmen</h3></div>
            ${d.polls.map(p => `<button type="button" class="dash-deadline" data-open-poll="${p.id}"><span>${escapeHtml(p.title)}</span></button>`).join('')}
          </div>` : ''}
          <div class="card">
            <div class="section-card-head"><h3>⏰ Fristen · 4 Wochen</h3></div>
            ${d.deadlines.length ? d.deadlines.map(deadlineRow).join('') : '<p class="empty-state">Keine Fristen in den nächsten vier Wochen.</p>'}
          </div>
          ${d.my_shifts.length ? `<div class="card">
            <div class="section-card-head"><h3>🙋 Meine Dienste</h3></div>
            ${d.my_shifts.map(s => `<button type="button" class="dash-deadline" data-open-concert="${s.concert_id}" data-folder="evening">
              <span class="dash-deadline-date">${fmtWeekdayDate(s.concert_date)}</span>
              <span>${escapeHtml(s.role)}${s.start_time ? ` ${s.start_time}${s.end_time ? '–' + s.end_time : ''}` : ''} <small>· ${escapeHtml(s.concert_title)}</small></span>
            </button>`).join('')}
          </div>` : ''}
          ${d.sponsor_renewals.length ? `<div class="card">
            <div class="section-card-head"><h3>🤝 Sponsoren für ${new Date().getFullYear()} anfragen</h3></div>
            ${d.sponsor_renewals.map(sp => `<button type="button" class="dash-deadline" data-open-sponsor="${sp.id}"><span>${escapeHtml(sp.name)}</span><small>${new Date().getFullYear() - 1}: ${fmtEuro(sp.last_amount)}</small></button>`).join('')}
          </div>` : ''}
          <div class="card dash-quick">
            <button type="button" class="ghost" data-dash-notify>📅 Kalender abonnieren${pushOk ? ' · 📲 Mitteilungen' : ''}</button>
          </div>
        </div>
      </div>`;
    box.querySelectorAll('[data-open-concert]').forEach(b => b.addEventListener('click', () => openNkConcert(+b.dataset.openConcert, b.dataset.folder || null)));
    box.querySelectorAll('[data-open-poll]').forEach(b => b.addEventListener('click', () => { switchTab('nk_polls'); openNkPoll(+b.dataset.openPoll); }));
    box.querySelectorAll('[data-open-sponsor]').forEach(b => b.addEventListener('click', async () => {
      switchTab('nk_sponsors');
      nkSponsorDetailId = +b.dataset.openSponsor;
      await loadNkSponsors();
    }));
    box.querySelectorAll('[data-dash-todo]').forEach(cb => cb.addEventListener('change', async () => {
      try {
        await api(`/api/nk/concerts/${cb.dataset.concert}/todos/${cb.dataset.dashTodo}`, { method: 'PUT', body: JSON.stringify({ done: cb.checked }) });
        toast('2Do erledigt');
        loadNkDashboard();
      } catch (err) { alert(err.message); }
    }));
    const quick = box.querySelector('[data-dash-notify]');
    if (quick) quick.addEventListener('click', () => document.getElementById('notify-settings-btn').click());
  }

  // ---- Programm: Arbeitsübersicht aller Events als bearbeitbare Tabelle ----
  let nkProgram = null;
  async function loadNkProgram() {
    try { nkProgram = await api('/api/nk/program'); } catch (err) { toast(err.message); return; }
    renderNkProgram();
  }
  function renderNkProgram() {
    const box = document.getElementById('nk-view-program');
    if (!nkProgram) { box.innerHTML = ''; return; }
    const { rows, notes, statuses, contract_states: cs } = nkProgram;
    const opt = (list, v, empty) => (empty ? `<option value="">${empty}</option>` : '') +
      list.map(x => `<option ${x === v ? 'selected' : ''}>${escapeHtml(x)}</option>`).join('');
    const wd = (iso) => (iso ? WD_SHORT[isoToDate(iso).getDay()] : '');
    const rowHtml = (r) => `
      <tr class="prog-row prog-${(r.status || 'Planung').toLowerCase().replace(/[^a-zäöü]/g, '')}" data-prog-row="${r.id}">
        <td data-label="Datum" class="prog-when">
          <span class="prog-date"><small class="prog-wd">${wd(r.date)}</small><input type="date" data-f="date" value="${r.date || ''}"></span>
          <label class="prog-kv"><span>Beginn</span><input type="time" data-f="time" value="${(r.time || '').slice(0, 5)}"></label>
          <label class="prog-kv"><span>Einlass</span><input type="time" data-f="doors" value="${(r.doors || '').slice(0, 5)}"></label>
        </td>
        <td data-label="Veranstaltung" class="prog-title-cell">
          <input type="text" data-f="title" value="${escapeHtml(r.title)}" title="${escapeHtml(r.title)}">
          <input type="text" data-f="location" list="prog-locations" placeholder="Ort" value="${escapeHtml(r.location || '')}" class="prog-sub">
          <label class="prog-kv"><span>Zuständig</span><input type="text" data-f="owner" list="prog-owners" value="${escapeHtml(r.owner || '')}"></label>
        </td>
        <td data-label="Stand" class="prog-state">
          <select data-f="status" class="status-select">${opt(statuses, r.status)}</select>
          <label class="prog-kv"><span>Künstler</span><select data-f="artist_contract" class="prog-contract cs-${(r.artist_contract || '').replace(/[^a-zäöü]/g, '')}">${opt(cs, r.artist_contract, '–')}</select></label>
          <label class="prog-kv"><span>Saal</span><select data-f="venue_contract" class="prog-contract cs-${(r.venue_contract || '').replace(/[^a-zäöü]/g, '')}">${opt(cs, r.venue_contract, '–')}</select></label>
        </td>
        <td data-label="Preise"><textarea data-f="prices" rows="1" placeholder="VVK / AK">${escapeHtml(r.prices || '')}</textarea></td>
        <td data-label="Offene Punkte" class="prog-open"><textarea data-f="open_points" rows="1" placeholder="—">${escapeHtml(r.open_points || '')}</textarea></td>
        <td class="prog-actions"><button type="button" class="icon-btn" data-prog-open="${r.id}" title="Konzert-Ordner öffnen (Verträge, 2Dos, Kalkulation …)">↗</button></td>
      </tr>`;
    const groups = [];
    const active = rows.filter(r => r.status !== 'Abgesagt');
    [...new Set(active.filter(r => r.date).map(r => r.date.slice(0, 4)))].forEach(y =>
      groups.push({ title: y, rows: active.filter(r => r.date && r.date.startsWith(y)) }));
    const undated = active.filter(r => !r.date);
    if (undated.length) groups.push({ title: 'Ohne festes Datum · Ideen', rows: undated });
    const cancelled = rows.filter(r => r.status === 'Abgesagt');
    if (cancelled.length) groups.push({ title: 'Abgesagt', rows: cancelled, muted: true });
    const owners = [...new Set(rows.flatMap(r => (r.owner || '').split(/,\s*/)).filter(Boolean).concat(['Franz', 'Markus', 'Martin']))];
    const locations = [...new Set(rows.map(r => r.location).filter(Boolean).concat(['Städtische Musikschule Neckarsulm', 'Kultursaal Ballei']))];
    const updated = notes.updated_at ? `zuletzt geändert ${fmtDateDE(notes.updated_at.slice(0, 10))}${notes.updated_by ? ' · ' + escapeHtml(notes.updated_by) : ''}` : '';
    box.innerHTML = `
      <p class="section-intro">Alle Events der Reihe auf einen Blick – jede Zelle direkt bearbeiten, gespeichert wird beim Verlassen des Feldes. ↗ öffnet den Konzert-Ordner mit Verträgen, 2Dos und Kalkulation.</p>
      <datalist id="prog-owners">${owners.map(o => `<option value="${escapeHtml(o)}">`).join('')}</datalist>
      <datalist id="prog-locations">${locations.map(o => `<option value="${escapeHtml(o)}">`).join('')}</datalist>
      <div class="card prog-card">
        <div class="prog-scroll">
          <table class="prog-table">
            <thead><tr><th>Datum · Zeit</th><th>Veranstaltung · Ort · Zuständig</th><th>Status · Verträge</th><th>Preise</th><th>Offene Punkte</th><th></th></tr></thead>
            ${groups.map(g => `<tbody class="${g.muted ? 'prog-muted' : ''}">
              <tr class="prog-group"><th colspan="6">${escapeHtml(g.title)} <span class="count-chip">${g.rows.length}</span></th></tr>
              ${g.rows.map(rowHtml).join('')}
            </tbody>`).join('')}
          </table>
        </div>
        <button type="button" class="ghost prog-add" id="prog-add">+ Event hinzufügen</button>
      </div>
      <div class="card">
        <div class="section-card-head"><h3>📝 Notizen zur Reihe</h3><small class="task-meta" id="prog-notes-meta">${updated}</small></div>
        <textarea id="prog-notes" class="prog-notes" rows="14" placeholder="Termine, Absprachen, Tickets, Werbung …">${escapeHtml(notes.text || '')}</textarea>
      </div>`;
    const grow = (ta) => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 2 + 'px'; };
    box.querySelectorAll('.prog-table textarea, #prog-notes').forEach(ta => { grow(ta); ta.addEventListener('input', () => grow(ta)); });
    // Datum erst beim Verlassen speichern (Chrome meldet beim Tippen jeden Zwischenstand als change).
    // Kein Neuzeichnen während der Bearbeitung – neue Sortierung/Gruppen beim nächsten Laden.
    box.querySelectorAll('[data-prog-row] [data-f]').forEach(el => el.addEventListener(el.dataset.f === 'date' ? 'blur' : 'change', async () => {
      const tr = el.closest('[data-prog-row]');
      const id = +tr.dataset.progRow;
      const before = nkProgram.rows.find(r => r.id === id);
      if (el.dataset.f === 'date' && before && (before.date || '') === el.value) return;
      try {
        const row = await api(`/api/nk/program/${id}`, { method: 'PUT', body: JSON.stringify({ field: el.dataset.f, value: el.value }) });
        const i = nkProgram.rows.findIndex(r => r.id === id);
        if (i >= 0) nkProgram.rows[i] = row;
        if (el.dataset.f === 'date') { el.value = row.date || ''; tr.querySelector('.prog-wd').textContent = wd(row.date); }
        if (el.dataset.f === 'status') tr.className = `prog-row prog-${row.status.toLowerCase().replace(/[^a-zäöü]/g, '')}`;
        if (el.classList.contains('prog-contract')) el.className = `prog-contract cs-${(row[el.dataset.f] || '').replace(/[^a-zäöü]/g, '')}`;
        if ((el.dataset.f === 'time' || el.dataset.f === 'doors') && !row[el.dataset.f]) el.value = '';
        tr.classList.add('prog-saved');
        setTimeout(() => tr.classList.remove('prog-saved'), 900);
      } catch (err) {
        toast(err.message);
        if (before && el.dataset.f !== 'title' && !['prices', 'open_points', 'owner', 'location'].includes(el.dataset.f)) el.value = (before[el.dataset.f] || '').slice(0, el.type === 'time' ? 5 : undefined);
      }
    }));
    box.querySelectorAll('[data-prog-open]').forEach(b => b.addEventListener('click', () => openNkConcert(+b.dataset.progOpen, 'overview')));
    document.getElementById('prog-add').addEventListener('click', async () => {
      try {
        const row = await api('/api/nk/program', { method: 'POST', body: JSON.stringify({ title: 'Neues Event' }) });
        nkProgram.rows.push(row);
        renderNkProgram();
        const input = box.querySelector(`[data-prog-row="${row.id}"] [data-f="title"]`);
        if (input) { input.focus(); input.select(); }
      } catch (err) { toast(err.message); }
    });
    const notesEl = document.getElementById('prog-notes');
    notesEl.addEventListener('change', async () => {
      try {
        nkProgram.notes = await api('/api/nk/program-notes', { method: 'PUT', body: JSON.stringify({ text: notesEl.value, base_updated_at: nkProgram.notes.updated_at }) });
        document.getElementById('prog-notes-meta').textContent = `gespeichert · ${nkProgram.notes.updated_by || ''}`;
      } catch (err) { toast(err.message); }
    });
  }

  // ---- Jahresplanung ----
  const MONTH_LONG = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
  function renderNkYear() {
    const box = document.getElementById('nk-view-year');
    if (!nkStats) { box.innerHTML = ''; return; }
    const thisYear = new Date().getFullYear();
    const years = [...new Set([...nkStats.concerts.filter(c => c.date).map(c => +c.date.slice(0, 4)), thisYear, thisYear + 1])].sort();
    const year = nkPlanYear;
    const list = nkStats.concerts.filter(c => c.date && c.date.startsWith(year));
    const active = list.filter(c => c.status !== 'Abgesagt');
    const sum = (arr, f) => Math.round(arr.reduce((s, c) => s + (f(c) || 0), 0) * 100) / 100;
    const planned = active.filter(c => c.plan);
    const settled = active.filter(c => c.ist);
    const gap = sum(planned.filter(c => c.plan.totals.result < 0), c => -c.plan.totals.result);
    const sp = nkStats.sponsor_years.filter(x => String(x.year) === year && x.status !== 'abgelehnt');
    const spTotal = Math.round(sp.reduce((s, x) => s + (x.amount || 0), 0) * 100) / 100;
    const spPaid = Math.round(sp.filter(x => x.status === 'bezahlt').reduce((s, x) => s + (x.amount || 0), 0) * 100) / 100;
    box.innerHTML = `
      <div class="year-toolbar">
        <button type="button" class="icon-btn" data-year-step="-1" title="Vorjahr">‹</button>
        <select id="nk-plan-year" class="status-select">${years.map(y => `<option ${String(y) === year ? 'selected' : ''}>${y}</option>`).join('')}</select>
        <button type="button" class="icon-btn" data-year-step="1" title="Folgejahr">›</button>
      </div>
      <div class="sponsor-stats year-stats">
        <div><span>Konzerte</span><strong>${active.length}</strong><small>${active.filter(c => c.status === 'Bestätigt' || c.status === 'Abgeschlossen').length} bestätigt</small></div>
        <div><span>Ergebnis laut Kalkulation</span><strong class="${resultClass(planned.length ? sum(planned, c => c.plan.totals.result) : null)}">${planned.length ? fmtEuro(sum(planned, c => c.plan.totals.result)) : '–'}</strong><small>${planned.length} von ${active.length} kalkuliert</small></div>
        <div><span>Ergebnis laut Abrechnung</span><strong class="${resultClass(settled.length ? sum(settled, c => c.ist.totals.result) : null)}">${settled.length ? fmtEuro(sum(settled, c => c.ist.totals.result)) : '–'}</strong><small>${settled.length} abgerechnet</small></div>
        <div><span>Finanzierungslücke (Plan)</span><strong class="${gap ? 'amount-neg' : ''}">${fmtEuro(gap)}</strong><small>Summe der geplanten Fehlbeträge</small></div>
        <div><span>Sponsoring ${year}</span><strong>${fmtEuro(spTotal)}</strong><small>davon bezahlt ${fmtEuro(spPaid)}</small></div>
      </div>
      <div class="year-months">
        ${MONTH_LONG.map((m, i) => {
          const inMonth = list.filter(c => +c.date.slice(5, 7) === i + 1);
          return `<div class="year-month ${inMonth.length ? '' : 'is-free'}">
            <div class="year-month-name">${m}</div>
            ${inMonth.length ? inMonth.map(c => `
              <button type="button" class="year-chip status-${(c.status || 'Planung').toLowerCase().replace(/[^a-zäöü]/g, '')}" data-open-concert="${c.id}">
                <span>${+c.date.slice(8, 10)}.</span> ${escapeHtml(c.title)}
                ${c.plan ? `<small class="${resultClass(c.plan.totals.result)}">${fmtEuro(c.plan.totals.result)}</small>` : ''}
              </button>`).join('') : '<span class="year-free">frei</span>'}
          </div>`;
        }).join('')}
      </div>
      ${active.length ? `<div class="card">
        <div class="section-card-head"><h3>💶 Saison-Budget ${year}</h3></div>
        <div class="finance-table year-table">
          <div class="finance-row finance-head"><span>Konzert</span><span>Plan</span><span>Ist</span></div>
          ${active.map(c => `<button type="button" class="finance-row" data-open-concert="${c.id}" data-folder="budget">
            <span class="finance-title"><small>${fmtDateDE(c.date)} · ${escapeHtml(c.status)}</small>${escapeHtml(c.title)}</span>
            <span class="finance-num">${c.plan ? `<strong class="${resultClass(c.plan.totals.result)}">${fmtEuro(c.plan.totals.result)}</strong>` : '<em class="finance-missing">fehlt</em>'}</span>
            <span class="finance-num">${c.ist ? `<strong class="${resultClass(c.ist.totals.result)}">${fmtEuro(c.ist.totals.result)}</strong>` : '–'}</span>
          </button>`).join('')}
        </div>
      </div>` : ''}`;
    document.getElementById('nk-plan-year').addEventListener('change', (e) => { nkPlanYear = e.target.value; renderNkYear(); });
    box.querySelectorAll('[data-year-step]').forEach(b => b.addEventListener('click', () => { nkPlanYear = String(+nkPlanYear + +b.dataset.yearStep); renderNkYear(); }));
    box.querySelectorAll('[data-open-concert]').forEach(b => b.addEventListener('click', () => openNkConcert(+b.dataset.openConcert, b.dataset.folder || null)));
  }

  // ---- Auswertung ----
  // Einfaches Balkendiagramm als SVG (positive Werte nach oben, negative nach unten)
  function barChartSvg(items, format) {
    if (!items.length) return '';
    const max = Math.max(1, ...items.map(i => Math.abs(i.value || 0)));
    const hasNeg = items.some(i => i.value < 0);
    const w = 100 / items.length;
    const H = 120, zero = hasNeg ? H / 2 : H;
    const scale = (hasNeg ? H / 2 - 14 : H - 18) / max;
    return `<svg class="bar-chart" viewBox="0 0 100 ${H + 18}" preserveAspectRatio="none" role="img">
      <line x1="0" x2="100" y1="${zero}" y2="${zero}" class="bar-axis" vector-effect="non-scaling-stroke"/>
      ${items.map((it, i) => {
        const v = it.value || 0;
        const h = Math.abs(v) * scale;
        const y = v >= 0 ? zero - h : zero;
        const bw = Math.min(w * 0.64, 16);
        return `<rect x="${i * w + (w - bw) / 2}" width="${bw}" y="${y}" height="${Math.max(h, v ? 0.8 : 0)}" class="${v < 0 ? 'bar-neg' : 'bar-pos'}"><title>${escapeHtml(it.label)}: ${escapeHtml(format(v))}</title></rect>`;
      }).join('')}
    </svg>
    <div class="bar-labels">${items.map(it => `<span title="${escapeHtml(it.label)}">${escapeHtml(it.short || it.label)}<br><b>${escapeHtml(format(it.value))}</b></span>`).join('')}</div>`;
  }

  function renderNkStats() {
    const box = document.getElementById('nk-view-stats');
    if (!nkStats) { box.innerHTML = ''; return; }
    const all = nkStats.concerts.filter(c => c.status !== 'Abgesagt' && c.date);
    const years = [...new Set(all.map(c => c.date.slice(0, 4)))].sort().reverse();
    if (nkStatsYear && !years.includes(nkStatsYear)) nkStatsYear = '';
    const shown = all.filter(c => !nkStatsYear || c.date.startsWith(nkStatsYear));
    const settled = shown.filter(c => c.metrics.result !== null);
    const sumV = settled.reduce((s, c) => s + (c.metrics.visitors || 0), 0);
    const sumR = Math.round(settled.reduce((s, c) => s + c.metrics.result, 0) * 100) / 100;
    const withUtil = settled.filter(c => c.metrics.utilization !== null);
    const avgUtil = withUtil.length ? Math.round(withUtil.reduce((s, c) => s + c.metrics.utilization, 0) / withUtil.length) : null;
    // Diagramme: alle Jahre -> je Jahr, ein Jahr -> je Konzert
    let chartItems;
    if (!nkStatsYear) {
      chartItems = [...new Set(settled.map(c => c.date.slice(0, 4)))].sort().map(y => {
        const inY = settled.filter(c => c.date.startsWith(y));
        return { label: y, short: y, visitors: inY.reduce((s, c) => s + (c.metrics.visitors || 0), 0), result: Math.round(inY.reduce((s, c) => s + c.metrics.result, 0)) };
      });
    } else {
      chartItems = settled.map(c => ({ label: c.title, short: fmtDateDE(c.date).slice(0, 6), visitors: c.metrics.visitors || 0, result: Math.round(c.metrics.result) }));
    }
    // Groesste Abweichungen Plan -> Ist je Posten
    const deviations = [];
    shown.filter(c => c.plan && c.ist).forEach(c => ['income', 'expense'].forEach(section => {
      c.ist.data[section].forEach(r => {
        const p = c.plan.data[section].find(x => x.label.trim().toLowerCase() === r.label.trim().toLowerCase());
        if (!p || p.amount === null || r.amount === null) return;
        const diff = Math.round((r.amount - p.amount) * 100) / 100;
        // fuers Ergebnis: mehr Einnahmen bzw. weniger Ausgaben = gut
        if (diff) deviations.push({ concert: c, label: r.label, section, plan: p.amount, ist: r.amount, diff, effect: section === 'income' ? diff : -diff });
      });
    }));
    deviations.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));
    const yearQ = nkStatsYear ? `?year=${nkStatsYear}` : '';
    box.innerHTML = `
      <div class="year-toolbar">
        <select id="nk-stats-year" class="status-select"><option value="">Alle Jahre</option>${years.map(y => `<option ${y === nkStatsYear ? 'selected' : ''}>${y}</option>`).join('')}</select>
        <div class="stats-export">
          <a class="ghost button-like" href="/api/nk/report.xlsx${yearQ}">⤓ Excel</a>
          <a class="ghost button-like" href="/api/nk/report.pdf${yearQ}" target="_blank" rel="noopener">⤓ PDF für Vorstand/Förderer</a>
        </div>
      </div>
      <div class="sponsor-stats">
        <div><span>Abgerechnet</span><strong>${settled.length}</strong><small>von ${shown.length} Konzerten</small></div>
        <div><span>Besucher</span><strong>${fmtNum(sumV)}</strong><small>${settled.length ? `Ø ${fmtNum(Math.round(sumV / settled.length))} je Konzert` : ''}</small></div>
        <div><span>Ergebnis</span><strong class="${resultClass(settled.length ? sumR : null)}">${settled.length ? fmtEuro(sumR) : '–'}</strong><small>${sumV && sumR < 0 ? `Zuschuss ${fmtEuro(Math.round(-sumR / sumV * 100) / 100)} je Besucher` : ''}</small></div>
        <div><span>Ø Auslastung</span><strong>${avgUtil !== null ? avgUtil + ' %' : '–'}</strong><small>${withUtil.length ? `${withUtil.length} mit Kapazität` : 'Kapazität im Konzert eintragen'}</small></div>
      </div>
      ${chartItems.length ? `<div class="concert-grid stats-charts">
        <div class="card"><div class="section-card-head"><h3>👥 Besucher ${nkStatsYear ? 'je Konzert' : 'je Jahr'}</h3></div>${barChartSvg(chartItems.map(i => ({ ...i, value: i.visitors })), fmtNum)}</div>
        <div class="card"><div class="section-card-head"><h3>💶 Ergebnis ${nkStatsYear ? 'je Konzert' : 'je Jahr'}</h3></div>${barChartSvg(chartItems.map(i => ({ ...i, value: i.result })), fmtEuro)}</div>
      </div>` : '<div class="empty-card"><div class="empty-card-icon">📊</div><strong>Noch keine Abrechnungen</strong><span>Sobald Abrechnungen (Ist) eingetragen sind, erscheinen hier Diagramme und Kennzahlen.</span></div>'}
      ${shown.length ? `<div class="card">
        <div class="section-card-head"><h3>🎵 Kennzahlen je Konzert</h3></div>
        <div class="stats-table-wrap"><table class="stats-table">
          <thead><tr><th>Konzert</th><th>Besucher</th><th>Auslastung</th><th>Kosten je Bes.</th><th>Zuschuss je Bes.</th><th>Ergebnis</th><th>ggü. Plan</th></tr></thead>
          <tbody>${shown.map(c => `<tr data-open-concert="${c.id}" data-folder="budget">
            <td><small>${fmtDateDE(c.date)}</small><br>${escapeHtml(c.title)}</td>
            <td>${fmtNum(c.metrics.visitors)}</td>
            <td>${c.metrics.utilization !== null ? `<div class="mini-bar"><span style="width:${Math.min(100, c.metrics.utilization)}%"></span></div>${c.metrics.utilization} %` : '–'}</td>
            <td>${fmtEuro(c.metrics.cost_per_visitor)}</td>
            <td>${fmtEuro(c.metrics.subsidy_per_visitor)}</td>
            <td><strong class="${resultClass(c.metrics.result)}">${fmtEuro(c.metrics.result)}</strong></td>
            <td class="${resultClass(c.metrics.deviation)}">${c.metrics.deviation !== null ? (c.metrics.deviation > 0 ? '+' : '') + fmtEuro(c.metrics.deviation) : '–'}</td>
          </tr>`).join('')}</tbody>
        </table></div>
      </div>` : ''}
      ${deviations.length ? `<div class="card">
        <div class="section-card-head"><h3>🔍 Größte Abweichungen Plan → Ist</h3></div>
        <div class="dash-list">${deviations.slice(0, 10).map(x => `
          <button type="button" class="dash-deadline" data-open-concert="${x.concert.id}" data-folder="budget">
            <span>${escapeHtml(x.label)} <small>· ${x.section === 'income' ? 'Einnahme' : 'Ausgabe'} · ${escapeHtml(x.concert.title)}</small></span>
            <small>Plan ${fmtEuro(x.plan)} → Ist ${fmtEuro(x.ist)} <strong class="${x.effect >= 0 ? 'amount-pos' : 'amount-neg'}">${x.diff > 0 ? '+' : ''}${fmtEuro(x.diff)}</strong></small>
          </button>`).join('')}</div>
      </div>` : ''}`;
    document.getElementById('nk-stats-year').addEventListener('change', (e) => { nkStatsYear = e.target.value; renderNkStats(); });
    box.querySelectorAll('[data-open-concert]').forEach(b => b.addEventListener('click', () => {
      if (b.dataset.folder === 'budget') nkBudgetKind = 'ist';
      openNkConcert(+b.dataset.openConcert, b.dataset.folder || null);
    }));
  }

  // ---- Suche ----
  const nkSearch = document.getElementById('nk-search');
  const nkSearchResults = document.getElementById('nk-search-results');
  let nkSearchTimer = null;
  let nkSearchSeq = 0;
  nkSearch.addEventListener('input', () => {
    clearTimeout(nkSearchTimer);
    const q = nkSearch.value.trim();
    if (q.length < 2) { nkSearchResults.classList.add('hidden'); return; }
    nkSearchTimer = setTimeout(async () => {
      const seq = ++nkSearchSeq;
      let results;
      try { results = await api('/api/nk/search?q=' + encodeURIComponent(q)); } catch (err) { return; }
      if (seq !== nkSearchSeq) return;
      const TYPE_LABEL = { concert: 'Konzerte', file: 'Dateien', comment: 'Kommentare', todo: '2Dos', contact: 'Kontakte', sponsor: 'Sponsoren' };
      const groups = Object.keys(TYPE_LABEL).map(t => [t, results.filter(r => r.type === t)]).filter(([, l]) => l.length);
      nkSearchResults.innerHTML = groups.length ? groups.map(([t, list]) => `
        <div class="search-group"><div class="search-group-title">${TYPE_LABEL[t]}</div>
          ${list.map((r, i) => `<button type="button" class="search-hit" data-hit="${results.indexOf(r)}">
            <span class="search-hit-icon">${r.icon}</span>
            <span><strong>${escapeHtml(r.title)}</strong><small>${escapeHtml(r.sub || '')}</small>${r.snippet ? `<em>${escapeHtml(r.snippet)}</em>` : ''}</span>
          </button>`).join('')}
        </div>`).join('') : `<p class="empty-state">Nichts gefunden für „${escapeHtml(q)}“.</p>`;
      nkSearchResults.classList.remove('hidden');
      nkSearchResults.querySelectorAll('[data-hit]').forEach(b => b.addEventListener('click', async () => {
        const r = results[+b.dataset.hit];
        nkSearchResults.classList.add('hidden');
        if (r.type === 'contact') { switchTab('nk_contacts'); nkContactDetailId = r.contact_id; await loadNkContacts(); return; }
        if (r.type === 'sponsor') { switchTab('nk_sponsors'); nkSponsorDetailId = r.sponsor_id; await loadNkSponsors(); return; }
        await openNkConcert(r.concert_id, r.folder_key || null);
        if (r.type === 'file') openFilePreview({ name: r.filename, url: `/api/nk/concerts/${r.concert_id}/files/${r.file_id}/download`, mime: r.mime_type });
      }));
    }, 250);
  });
  nkSearch.addEventListener('keydown', (e) => { if (e.key === 'Escape') { nkSearch.value = ''; nkSearchResults.classList.add('hidden'); } });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.nk-search-wrap')) nkSearchResults.classList.add('hidden');
  });
  nkSearch.addEventListener('focus', () => { if (nkSearchResults.innerHTML && nkSearch.value.trim().length >= 2) nkSearchResults.classList.remove('hidden'); });

  // ---- Dateivorschau ----
  const filePreview = document.getElementById('file-preview-overlay');
  function openFilePreview({ name, url, mime }) {
    const n = String(name || '').toLowerCase();
    const isPdf = (mime || '').includes('pdf') || n.endsWith('.pdf');
    const isImg = /^image\//.test(mime || '') || /\.(png|jpe?g|gif|webp|svg)$/.test(n);
    document.getElementById('file-preview-name').textContent = name;
    document.getElementById('file-preview-open').href = url;
    document.getElementById('file-preview-download').href = url + (url.includes('?') ? '&' : '?') + 'download=1';
    document.getElementById('file-preview-body').innerHTML = isPdf
      ? `<iframe src="${escapeHtml(url)}" title="${escapeHtml(name)}"></iframe>`
      : isImg ? `<img src="${escapeHtml(url)}" alt="${escapeHtml(name)}">`
        : `<div class="empty-card"><div class="empty-card-icon">📎</div><strong>Für diesen Dateityp gibt es keine Vorschau</strong><span>Bitte herunterladen oder in einem neuen Tab öffnen.</span></div>`;
    filePreview.classList.remove('hidden');
  }
  const closePreview = () => { filePreview.classList.add('hidden'); document.getElementById('file-preview-body').innerHTML = ''; };
  document.getElementById('file-preview-close').addEventListener('click', closePreview);
  filePreview.addEventListener('click', (e) => { if (e.target === filePreview) closePreview(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !filePreview.classList.contains('hidden')) closePreview(); });

  // ================= NK: Konzert-Ordner Übersicht, Werbung, Konzertabend =================
  // Kostendeckung aus der Kalkulation: Ausgaben minus Einnahmen ohne Tickets, geteilt durch den Ø-Ticketpreis
  const isTicketRow = (r) => /ticket|karte|abendkasse|vorverkauf|eintritt/i.test(r.label || '');
  function breakEven(data) {
    if (!data) return null;
    const tiers = (data.tickets || []).filter(t => t.price > 0);
    if (!tiers.length) return null;
    const other = sumRows(data.income.filter(r => !isTicketRow(r)));
    const need = Math.round((sumRows(data.expense) - other) * 100) / 100;
    const counted = tiers.filter(t => t.count > 0);
    const avg = counted.length
      ? counted.reduce((s, t) => s + t.price * t.count, 0) / counted.reduce((s, t) => s + t.count, 0)
      : tiers.reduce((s, t) => s + t.price, 0) / tiers.length;
    const revenue = Math.round(counted.reduce((s, t) => s + t.price * t.count, 0) * 100) / 100;
    return { need, avg: Math.round(avg * 100) / 100, tickets: need <= 0 ? 0 : Math.ceil(need / avg), revenue, planned: counted.reduce((s, t) => s + t.count, 0) };
  }

  function sparklineSvg(history) {
    if (!history || history.length < 2) return '';
    const max = Math.max(1, ...history.map(h => h.sold));
    const pts = history.map((h, i) => `${(i / (history.length - 1) * 100).toFixed(2)},${(38 - h.sold / max * 34).toFixed(2)}`).join(' ');
    return `<svg class="sparkline" viewBox="0 0 100 40" preserveAspectRatio="none"><polyline points="${pts}" vector-effect="non-scaling-stroke"/></svg>
      <div class="sparkline-legend"><span>${fmtWeekdayDate(history[0].day)}</span><span>Verlauf</span><span>${fmtWeekdayDate(history[history.length - 1].day)}</span></div>`;
  }

  function overviewPanelHtml(c) {
    const cl = c.checklist;
    const t = c.tickets;
    const be = breakEven(c.budgets.plan && c.budgets.plan.data);
    const guests = c.evening ? c.evening.guest_total : 0;
    const feeSum = c.participants.reduce((s, p) => s + (p.fee || 0), 0);
    const files = c.files;
    return `
      <div class="concert-grid overview-grid">
        <div>
          <div class="card checklist-card">
            <div class="section-card-head"><h3>🧭 Fahrplan</h3><span class="count-chip">${cl.done}/${cl.total}</span></div>
            <div class="progress-bar progress-big"><span style="width:${pct(cl.done, cl.total)}%"></span></div>
            <div class="checklist">
              ${cl.steps.map(st => `
                <div class="check-step ${st.done ? 'is-done' : ''}">
                  <label>
                    <input type="checkbox" data-check-step="${st.key}" ${st.done ? 'checked' : ''} ${st.auto_done && !st.manual ? 'disabled' : ''}>
                    <span><strong>${escapeHtml(st.label)}</strong><small>${st.auto_done ? '✓ automatisch erkannt' : st.manual ? `✓ ${escapeHtml(st.done_by || '')} ${fmtTimestamp(st.done_at)}` : escapeHtml(st.hint || '')}</small></span>
                  </label>
                  ${st.folder ? `<button type="button" class="link-btn" data-goto-folder="${st.folder}">${NK_FOLDERS[st.folder].name} ›</button>` : ''}
                </div>`).join('')}
            </div>
          </div>
          <div class="card tickets-card">
            <div class="section-card-head"><h3>🎟️ Ticketverkauf</h3>
              ${t && t.sources.some(x => x.source === 'kreatief') ? '<button type="button" class="ghost" data-tickets-refresh title="Jetzt von der Homepage abfragen (sonst alle 30 Minuten)">↻ Aktualisieren</button>' : ''}</div>
            ${t ? `
              <div class="ticket-big"><strong>${t.sold_known ? fmtNum(t.sold) : '?'}</strong><span>${t.capacity ? `von ${fmtNum(t.capacity)} verkauft · ${pct(t.sold, t.capacity)} %` : 'verkauft'}${t.reserved ? ` · <strong>(${fmtNum(t.reserved)})</strong> zurückgelegt` : ''}${t.available !== null ? ` · <strong>${fmtNum(t.available)}</strong> frei` : ''}</span></div>
              ${!t.sold_known ? '<p class="hint">Die Homepage meldet nur freie Plätze – für die verkauften Tickets bitte das Kontingent eintragen.</p>' : ''}
              ${t.capacity ? `<div class="progress-bar progress-tickets progress-big"><span style="width:${pct(t.sold, t.capacity)}%"></span>${be && be.tickets ? `<i class="be-marker" style="left:${pct(be.tickets, t.capacity)}%" title="Kostendeckung"></i>` : ''}</div>` : ''}
              ${!t.sold_known ? '' : be ? `<p class="ticket-be ${t.sold >= be.tickets ? 'is-ok' : ''}">${be.tickets === 0 ? '✓ Kosten laut Kalkulation schon ohne Tickets gedeckt'
                : t.sold >= be.tickets ? `✓ Kostendeckung erreicht (ab ${fmtNum(be.tickets)} Tickets)` : `Noch <strong>${fmtNum(be.tickets - t.sold)}</strong> Tickets bis zur Kostendeckung (${fmtNum(be.tickets)} bei Ø ${fmtEuro(be.avg)})`}</p>`
                : '<p class="hint">Ticketpreise in der Kalkulation eintragen, dann zeigt das Tool, ab wann die Kosten gedeckt sind.</p>'}
              ${guests && t.sold_known ? `<p class="hint">Dazu ${fmtNum(guests)} Freikarten laut Gästeliste → erwartet ${fmtNum(t.sold + guests)} Besucher</p>` : ''}
              ${sparklineSvg(t.history)}
              <div class="ticket-sources">
                ${t.sources.map(s => `
                  <div class="ticket-source" data-ticket-source="${s.id}">
                    <div class="ticket-source-main">
                      <strong>${escapeHtml(s.source_label)}</strong>
                      <small>${s.url ? `<a href="${escapeHtml(s.url)}" target="_blank" rel="noopener">${escapeHtml(s.label || 'Veranstaltung')}</a>` : escapeHtml(s.label || '')}
                        ${s.source === 'kreatief' ? ` · ${s.remaining !== null ? fmtNum(s.remaining) + ' frei' : ''}${s.last_checked_at ? ' · Stand ' + fmtTimestamp(s.last_checked_at) : ''}` : (s.updated_at ? ' · eingetragen ' + fmtTimestamp(s.updated_at) : '')}</small>
                      ${s.error ? `<small class="todo-overdue">${escapeHtml(s.error)}</small>` : ''}
                    </div>
                    ${s.source === 'kreatief' ? '' : `<label class="ticket-num">verkauft<input type="number" min="0" data-ticket-field="sold" value="${s.sold ?? ''}" inputmode="numeric"></label>`}
                    <label class="ticket-num">Kontingent<input type="number" min="0" data-ticket-field="capacity" value="${s.capacity ?? ''}" inputmode="numeric"></label>
                    <button type="button" class="icon-btn" data-ticket-delete="${s.id}" title="Quelle entfernen">✕</button>
                  </div>`).join('')}
              </div>
              <div class="ticket-holds">
                <h4>Zurückgelegt <small class="hint">auf der Homepage schon blockiert, aber noch nicht verkauft – wird abgezogen</small></h4>
                ${t.holds.map(h => `
                  <div class="ticket-source" data-ticket-hold="${h.id}">
                    <div class="ticket-source-main"><input type="text" data-hold-field="label" value="${escapeHtml(h.label)}" aria-label="Bezeichnung"></div>
                    <label class="ticket-num">Anzahl<input type="number" min="0" data-hold-field="count" value="${h.count}" inputmode="numeric"></label>
                    ${h.external_id ? `<label class="ticket-num" title="Automatisch von der Kreatief-Homepage: Anzahl − ${h.remaining ?? '?'} frei">davon verkauft<input type="number" value="${h.sold}" readonly tabindex="-1"><small class="hint">von der Homepage</small></label>`
                      : `<label class="ticket-num">davon verkauft<input type="number" min="0" max="${h.count}" data-hold-field="sold" value="${h.sold}" inputmode="numeric"></label>`}
                    <button type="button" class="icon-btn" data-hold-delete="${h.id}" title="Kontingent entfernen">✕</button>
                  </div>`).join('')}
                <form class="ticket-add" id="ticket-hold-form">
                  <input type="text" id="ticket-hold-label" placeholder="z.B. Schülerkarten Musikschule">
                  <input type="number" id="ticket-hold-count" placeholder="Anzahl" min="1" inputmode="numeric">
                  <button type="submit">+ Zurücklegen</button>
                </form>
              </div>` : '<p class="empty-state">Noch keine Ticketquelle verknüpft.</p>'}
            <form class="ticket-add" id="ticket-add-form">
              <select id="ticket-add-source">${Object.entries(c.ticket_source_types).map(([k, v]) => `<option value="${k}">${escapeHtml(v)}</option>`).join('')}</select>
              <select id="ticket-add-event"><option value="">Veranstaltung auf der Homepage wählen …</option></select>
              <input type="text" id="ticket-add-label" placeholder="Bezeichnung, z.B. Reservix" class="hidden">
              <input type="number" id="ticket-add-sold" placeholder="verkauft" min="0" inputmode="numeric" class="hidden">
              <input type="number" id="ticket-add-capacity" placeholder="Kontingent" min="0" inputmode="numeric" value="${c.capacity || ''}">
              <button type="submit">+ Verknüpfen</button>
            </form>
            <p class="hint ticket-add-hint" id="ticket-add-hint">Die Homepage meldet die freien Plätze – verkauft = Kontingent minus frei. Abgleich stündlich.</p>
          </div>
        </div>
        <div>
          <div class="card participants-card">
            <div class="section-card-head"><h3>👥 Beteiligte <span class="count-chip">${c.participants.length}</span></h3>
              ${feeSum ? `<span class="hint">Gagen ${fmtEuro(feeSum)}</span>` : ''}</div>
            <div class="participant-list">
              ${c.participants.length ? c.participants.map(p => `
                <div class="participant" data-participant="${p.id}">
                  <div class="participant-main">
                    <strong>${escapeHtml(p.name)}</strong> <span class="pill pill-xs pill-muted">${escapeHtml(p.kind || '')}</span>
                    <div class="participant-edit">
                      <input type="text" data-participant-field="role" value="${escapeHtml(p.role || '')}" placeholder="Rolle, z.B. Gesang, Ton">
                      <input type="text" data-participant-field="fee" value="${escapeHtml(amountInput(p.fee))}" placeholder="Gage €" inputmode="decimal">
                    </div>
                    <small>${[p.contact_person, p.phone ? `<a href="tel:${escapeHtml(p.phone.replace(/[^\d+]/g, ''))}">${escapeHtml(p.phone)}</a>` : '', p.email ? `<a href="mailto:${escapeHtml(p.email)}">${escapeHtml(p.email)}</a>` : ''].filter(Boolean).join(' · ')}</small>
                    ${p.rider ? `<small class="participant-rider">🎛️ ${escapeHtml(p.rider)}</small>` : ''}
                  </div>
                  <button type="button" class="icon-btn" data-participant-delete="${p.id}" title="Entfernen">✕</button>
                </div>`).join('') : '<p class="empty-state">Noch niemand verknüpft – Künstler, Technik, Saal …</p>'}
            </div>
            <form class="participant-add" id="participant-add-form">
              <select id="participant-contact">
                <option value="">— neuer Kontakt —</option>
                ${c.contact_choices.map(k => `<option value="${k.id}">${escapeHtml(k.name)} (${escapeHtml(k.kind || '')})</option>`).join('')}
              </select>
              <input type="text" id="participant-new-name" placeholder="Name des neuen Kontakts">
              <select id="participant-new-kind">${c.contact_kinds.map(k => `<option>${escapeHtml(k)}</option>`).join('')}</select>
              <input type="text" id="participant-role" placeholder="Rolle">
              <input type="text" id="participant-fee" placeholder="Gage €" inputmode="decimal">
              <button type="submit">+ Hinzufügen</button>
            </form>
            ${can('nk_contacts') ? '<button type="button" class="link-btn" data-goto-contacts>Alle Kontakte ›</button>' : ''}
          </div>
          <div class="card share-card">
            <div class="section-card-head"><h3>🔗 Lese-Link für Externe</h3></div>
            <p class="hint">Künstler, Agentur oder Technik sehen nur, was du freigibst – ohne eigenes Konto. Gagen und interne Notizen bleiben immer verborgen.</p>
            ${c.share_links.map(l => `
              <div class="share-link ${l.active ? '' : 'is-inactive'}">
                <div class="share-link-head"><strong>${escapeHtml(l.label)}</strong>
                  <span class="pill pill-xs ${l.active ? 'pill-ok' : 'pill-muted'}">${l.revoked ? 'zurückgezogen' : l.expired ? 'abgelaufen' : 'aktiv'}</span>
                  <small>${l.view_count}× geöffnet${l.expires_at ? ' · bis ' + fmtDateDE(l.expires_at) : ''}</small></div>
                <small>${l.sections.map(k => escapeHtml(c.share_sections[k] || k)).join(' · ')}${l.file_ids.length ? ` (${l.file_ids.length} Datei${l.file_ids.length === 1 ? '' : 'en'})` : ''}</small>
                ${l.active ? `<div class="share-url"><input type="text" readonly value="${escapeHtml(l.url)}"><button type="button" class="ghost" data-share-copy="${escapeHtml(l.url)}">Kopieren</button><a class="ghost button-like" href="${escapeHtml(l.url)}" target="_blank" rel="noopener">Ansehen</a></div>` : ''}
                <div class="share-actions">
                  ${l.active ? `<button type="button" class="link-btn" data-share-revoke="${l.id}">Zurückziehen</button>` : ''}
                  <button type="button" class="link-btn danger-text" data-share-delete="${l.id}">Löschen</button>
                </div>
              </div>`).join('')}
            <details class="share-new" ${c.share_links.length ? '' : 'open'}>
              <summary>+ Neuen Lese-Link erstellen</summary>
              <form id="share-form">
                <input type="text" id="share-label" placeholder="Für wen? z.B. Künstler-Info, Technik">
                <div class="share-sections">${Object.entries(c.share_sections).map(([k, v]) => `
                  <label class="checkbox-label"><input type="checkbox" name="share-section" value="${k}" ${k !== 'files' ? 'checked' : ''}> <span>${escapeHtml(v)}</span></label>`).join('')}</div>
                <div class="share-files hidden" id="share-files">${files.length ? files.map(f => `
                  <label class="checkbox-label"><input type="checkbox" name="share-file" value="${f.id}" ${f.category === 'Technik/Rider' ? 'checked' : ''}> <span>${escapeHtml(f.filename)} <small>${escapeHtml(f.category || '')}</small></span></label>`).join('') : '<p class="hint">Noch keine Dateien im Event.</p>'}</div>
                <textarea id="share-message" rows="2" placeholder="Nachricht oben auf der Seite, z.B. Anfahrt, Parken, Künstlereingang"></textarea>
                <label class="share-expiry">gültig bis (optional) <input type="date" id="share-expires" value="${c.date ? (() => { const d = isoToDate(c.date); d.setDate(d.getDate() + 7); return isoDate(d); })() : ''}"></label>
                <button type="submit">Link erstellen</button>
              </form>
            </details>
          </div>
        </div>
      </div>`;
  }

  async function copyText(text, msg) {
    try { await navigator.clipboard.writeText(text); toast(msg || 'Kopiert'); }
    catch (e) { window.prompt('Zum Kopieren:', text); }
  }

  function bindOverviewPanel(c, refresh) {
    const view = document.getElementById('nk-concert-detail-view');
    view.querySelectorAll('[data-check-step]').forEach(cb => cb.addEventListener('change', () =>
      refresh(api(`/api/nk/concerts/${c.id}/checks/${cb.dataset.checkStep}`, { method: 'PUT', body: JSON.stringify({ done: cb.checked }) }))));
    view.querySelectorAll('[data-goto-folder]').forEach(b => b.addEventListener('click', () => { nkConcertFolder = b.dataset.gotoFolder; renderNkConcertDetail(); }));
    const gotoContacts = view.querySelector('[data-goto-contacts]');
    if (gotoContacts) gotoContacts.addEventListener('click', () => switchTab('nk_contacts'));

    // Tickets
    const refreshBtn = view.querySelector('[data-tickets-refresh]');
    if (refreshBtn) refreshBtn.addEventListener('click', async () => {
      refreshBtn.disabled = true;
      refreshBtn.textContent = 'Fragt ab …';
      await refresh(api(`/api/nk/concerts/${c.id}/tickets/refresh`, { method: 'POST' }));
      toast('Ticketstand aktualisiert');
    });
    view.querySelectorAll('[data-ticket-source]').forEach(row => row.querySelectorAll('[data-ticket-field]').forEach(inp => inp.addEventListener('change', () =>
      refresh(api(`/api/nk/concerts/${c.id}/tickets/${row.dataset.ticketSource}`, { method: 'PUT', body: JSON.stringify({ [inp.dataset.ticketField]: inp.value === '' ? null : +inp.value }) })))));
    view.querySelectorAll('[data-ticket-delete]').forEach(b => b.addEventListener('click', () => {
      if (!confirm('Diese Ticketquelle entfernen? Der Verlauf geht dabei verloren.')) return;
      refresh(api(`/api/nk/concerts/${c.id}/tickets/${b.dataset.ticketDelete}`, { method: 'DELETE' }));
    }));
    view.querySelectorAll('[data-ticket-hold]').forEach(row => row.querySelectorAll('[data-hold-field]').forEach(inp => inp.addEventListener('change', () => {
      const f = inp.dataset.holdField;
      refresh(api(`/api/nk/concerts/${c.id}/ticket-holds/${row.dataset.ticketHold}`, { method: 'PUT', body: JSON.stringify({ [f]: f === 'label' ? inp.value : (inp.value === '' ? 0 : +inp.value) }) }));
    })));
    view.querySelectorAll('[data-hold-delete]').forEach(b => b.addEventListener('click', () =>
      refresh(api(`/api/nk/concerts/${c.id}/ticket-holds/${b.dataset.holdDelete}`, { method: 'DELETE' }))));
    const holdForm = document.getElementById('ticket-hold-form');
    if (holdForm) holdForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const label = document.getElementById('ticket-hold-label').value.trim();
      const count = document.getElementById('ticket-hold-count').value;
      if (!label || !count) { toast('Bitte Bezeichnung und Anzahl eintragen'); return; }
      await refresh(api(`/api/nk/concerts/${c.id}/ticket-holds`, { method: 'POST', body: JSON.stringify({ label, count: +count }) }));
      toast('Kontingent zurückgelegt');
    });
    const srcSel = document.getElementById('ticket-add-source');
    const evSel = document.getElementById('ticket-add-event');
    const label = document.getElementById('ticket-add-label');
    const sold = document.getElementById('ticket-add-sold');
    const hint = document.getElementById('ticket-add-hint');
    let eventsLoaded = false;
    const loadEvents = async () => {
      if (eventsLoaded) return;
      eventsLoaded = true;
      evSel.innerHTML = '<option value="">Lädt Veranstaltungen …</option>';
      try {
        const events = await api('/api/nk/tickets/kreatief-events');
        const linked = new Set((c.tickets ? c.tickets.sources : []).map(s => s.external_id));
        evSel.innerHTML = '<option value="">Veranstaltung auf der Homepage wählen …</option>' + events.filter(e => !linked.has(e.id)).map(e =>
          `<option value="${e.id}" ${e.date === c.date ? 'selected' : ''}>${e.date ? fmtDateDE(e.date) + ' · ' : ''}${escapeHtml(e.name)}${e.remaining !== null ? ` (${e.remaining} frei)` : ''}</option>`).join('');
      } catch (err) {
        evSel.innerHTML = `<option value="">${escapeHtml(err.message)}</option>`;
        eventsLoaded = false;
      }
    };
    const syncForm = () => {
      const k = srcSel.value === 'kreatief';
      evSel.classList.toggle('hidden', !k);
      label.classList.toggle('hidden', k);
      sold.classList.toggle('hidden', k);
      if (!k && !label.value) label.value = srcSel.value === 'reservix' ? 'Reservix' : 'Abendkasse';
      hint.textContent = k ? 'Die Homepage meldet die freien Plätze – verkauft = Kontingent minus frei. Abgleich stündlich.'
        : 'Zahl von Hand eintragen und bei Bedarf aktualisieren – der Verlauf wird mitgeschrieben.';
      if (k) loadEvents();
    };
    srcSel.addEventListener('change', syncForm);
    syncForm();
    document.getElementById('ticket-add-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = { source: srcSel.value, capacity: document.getElementById('ticket-add-capacity').value || null };
      if (body.source === 'kreatief') {
        if (!evSel.value) { alert('Bitte die Veranstaltung auf der Homepage auswählen.'); return; }
        body.external_id = evSel.value;
        if (!body.capacity) { alert('Bitte das Kontingent eintragen (Plätze, die auf der Homepage verkauft werden) – sonst lässt sich „verkauft“ nicht berechnen.'); return; }
      } else {
        body.label = label.value.trim();
        body.sold = sold.value || 0;
      }
      await refresh(api(`/api/nk/concerts/${c.id}/tickets`, { method: 'POST', body: JSON.stringify(body) }));
      toast('Ticketquelle verknüpft');
    });

    // Beteiligte
    const contactSel = document.getElementById('participant-contact');
    const newName = document.getElementById('participant-new-name');
    const newKind = document.getElementById('participant-new-kind');
    const syncNew = () => { const isNew = !contactSel.value; newName.classList.toggle('hidden', !isNew); newKind.classList.toggle('hidden', !isNew); };
    contactSel.addEventListener('change', syncNew);
    syncNew();
    document.getElementById('participant-add-form').addEventListener('submit', (e) => {
      e.preventDefault();
      refresh(api(`/api/nk/concerts/${c.id}/participants`, { method: 'POST', body: JSON.stringify({
        contact_id: contactSel.value || null, new_name: newName.value.trim(), new_kind: newKind.value,
        role: document.getElementById('participant-role').value.trim(), fee: parseAmount(document.getElementById('participant-fee').value),
      }) }));
    });
    view.querySelectorAll('[data-participant]').forEach(row => row.querySelectorAll('[data-participant-field]').forEach(inp => inp.addEventListener('change', () =>
      refresh(api(`/api/nk/concerts/${c.id}/participants/${row.dataset.participant}`, { method: 'PUT', body: JSON.stringify({
        [inp.dataset.participantField]: inp.dataset.participantField === 'fee' ? parseAmount(inp.value) : inp.value,
      }) })))));
    view.querySelectorAll('[data-participant-delete]').forEach(b => b.addEventListener('click', () => {
      if (!confirm('Aus diesem Konzert entfernen? (Der Kontakt selbst bleibt erhalten.)')) return;
      refresh(api(`/api/nk/concerts/${c.id}/participants/${b.dataset.participantDelete}`, { method: 'DELETE' }));
    }));

    // Lese-Links
    view.querySelectorAll('[data-share-copy]').forEach(b => b.addEventListener('click', () => copyText(b.dataset.shareCopy, 'Link kopiert')));
    view.querySelectorAll('[data-share-revoke]').forEach(b => b.addEventListener('click', () => {
      if (!confirm('Link zurückziehen? Wer ihn hat, sieht danach nichts mehr.')) return;
      refresh(api(`/api/nk/concerts/${c.id}/share/${b.dataset.shareRevoke}/revoke`, { method: 'POST' }));
    }));
    view.querySelectorAll('[data-share-delete]').forEach(b => b.addEventListener('click', () => {
      if (!confirm('Link endgültig löschen?')) return;
      refresh(api(`/api/nk/concerts/${c.id}/share/${b.dataset.shareDelete}`, { method: 'DELETE' }));
    }));
    const filesBox = document.getElementById('share-files');
    const filesCb = view.querySelector('input[name="share-section"][value="files"]');
    if (filesCb) filesCb.addEventListener('change', () => filesBox.classList.toggle('hidden', !filesCb.checked));
    document.getElementById('share-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const sections = [...view.querySelectorAll('input[name="share-section"]:checked')].map(x => x.value);
      const fileIds = sections.includes('files') ? [...view.querySelectorAll('input[name="share-file"]:checked')].map(x => +x.value) : [];
      try {
        nkConcertDetail = await api(`/api/nk/concerts/${c.id}/share`, { method: 'POST', body: JSON.stringify({
          label: document.getElementById('share-label').value.trim(), sections, file_ids: fileIds,
          message: document.getElementById('share-message').value.trim(), expires_at: document.getElementById('share-expires').value || null,
        }) });
        renderNkConcertDetail();
        const link = nkConcertDetail.share_links[0];
        if (link) copyText(link.url, 'Link erstellt und kopiert');
      } catch (err) { alert(err.message); }
    });
  }

  // ---- Werbung ----
  function promoText(c) {
    return [
      c.title,
      `${c.date ? fmtWeekdayDate(c.date, true) : ''}${c.time ? ', ' + c.time.slice(0, 5) + ' Uhr' : ''}${c.location ? ' · ' + c.location : ''}`,
      '', c.promo_short || c.promo_text || '',
      c.ticket_url ? `\nTickets: ${c.ticket_url}` : '',
    ].join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  function promoPanelHtml(c) {
    const kreatiefUrl = c.tickets && (c.tickets.sources.find(s => s.url) || {}).url;
    return `
      <div>
        <div class="card promo-card">
          <div class="section-card-head"><h3>📣 Ankündigung</h3></div>
          <label>Kurztext <small class="hint">für Social Media, Kalender, Newsletter</small>
            <textarea id="promo-short" rows="3" maxlength="600" placeholder="Zwei, drei Sätze, die Lust auf den Abend machen">${escapeHtml(c.promo_short || '')}</textarea>
            <small class="hint" id="promo-short-count"></small>
          </label>
          <label>Langtext <small class="hint">für Presse und Programmheft</small>
            <textarea id="promo-text" rows="8" placeholder="Pressetext mit Künstlern, Programm, Termin, Ort, Tickets">${escapeHtml(c.promo_text || '')}</textarea>
          </label>
          <label>Ticket-Link
            <input type="text" id="promo-ticket-url" inputmode="url" value="${escapeHtml(c.ticket_url || '')}" placeholder="https://www.kreatief-neckarsulm.de/veranstaltungen/…">
          </label>
          ${kreatiefUrl && kreatiefUrl !== c.ticket_url ? `<button type="button" class="link-btn" data-promo-ticketurl="${escapeHtml(kreatiefUrl)}">Link der Homepage-Veranstaltung übernehmen</button>` : ''}
          <div class="budget-actions">
            <button type="button" id="promo-save">Speichern</button>
            <button type="button" class="ghost" id="promo-copy-short">Ankündigung kopieren</button>
            <button type="button" class="ghost" id="promo-copy-long">Langtext kopieren</button>
          </div>
        </div>
        <div class="card">
          <div class="section-card-head"><h3>🗓️ Neckarsulmer Kulturkalender</h3></div>
          <div id="kk-status" class="kk-status"><p class="hint">Wird geprüft …</p></div>
        </div>
        ${c.sponsorships.some(x => x.status !== 'abgelehnt') && can('nk_sponsors') ? `<div class="card">
          <div class="section-card-head"><h3>🤝 Sponsoren-Logos</h3></div>
          <p class="hint">${c.sponsorships.filter(x => x.status !== 'abgelehnt').map(x => escapeHtml(x.sponsor_name)).join(', ')}</p>
          <a class="ghost button-like" href="/api/nk/sponsors-logos.zip?concert=${c.id}">⤓ Logo-Paket für Plakat &amp; Programmheft (ZIP)</a>
        </div>` : ''}
        ${can('marketing') && !NK_MODE ? `<div class="card">
          <div class="section-card-head"><h3>📱 Social Media</h3></div>
          <p class="hint">Posts für Instagram und Facebook planst du im Reiter Marketing – die Ankündigung oben kannst du dort einfügen.</p>
          <button type="button" class="ghost" data-goto-marketing>Zum Marketing ›</button>
        </div>` : ''}
      </div>`;
  }
  function bindPromoPanel(c, refresh) {
    const view = document.getElementById('nk-concert-detail-view');
    const short = document.getElementById('promo-short');
    const count = () => { document.getElementById('promo-short-count').textContent = `${short.value.length}/600 Zeichen`; };
    short.addEventListener('input', count);
    count();
    const values = () => ({ promo_short: short.value, promo_text: document.getElementById('promo-text').value, ticket_url: document.getElementById('promo-ticket-url').value.trim() });
    document.getElementById('promo-save').addEventListener('click', async () => {
      await refresh(api(`/api/nk/concerts/${c.id}`, { method: 'PUT', body: JSON.stringify(values()) }));
      toast('Ankündigung gespeichert');
    });
    document.getElementById('promo-copy-short').addEventListener('click', () => copyText(promoText({ ...c, ...values() }), 'Ankündigung kopiert'));
    document.getElementById('promo-copy-long').addEventListener('click', () => copyText(values().promo_text || promoText({ ...c, ...values() }), 'Langtext kopiert'));
    const take = view.querySelector('[data-promo-ticketurl]');
    if (take) take.addEventListener('click', () => { document.getElementById('promo-ticket-url').value = take.dataset.promoTicketurl; take.remove(); });
    const mk = view.querySelector('[data-goto-marketing]');
    if (mk) mk.addEventListener('click', () => switchTab('marketing'));
    const box = document.getElementById('kk-status');
    api(`/api/nk/concerts/${c.id}/kulturkalender`).then(r => {
      if (!document.body.contains(box)) return;
      if (!r.checked) { box.innerHTML = `<p class="hint">${escapeHtml(r.reason)} – sobald ein Datum feststeht, wird geprüft, ob der Termin im Kulturkalender steht.</p>`; return; }
      const others = r.same_day.length ? `<p class="hint">Am selben Tag im Kulturkalender: ${r.same_day.map(x => `<a href="${escapeHtml(x.url)}" target="_blank" rel="noopener">${escapeHtml(x.title)}</a>${x.time ? ' (' + escapeHtml(x.time) + ')' : ''}`).join(', ')}</p>` : '';
      box.innerHTML = r.found
        ? `<p class="kk-found">✓ Steht im Kulturkalender: <a href="${escapeHtml(r.found.url)}" target="_blank" rel="noopener">${escapeHtml(r.found.title)}</a></p>${others}`
        : `<p>Noch nicht im Kulturkalender gefunden.</p>
           <p class="hint">Kreatief-Termine von der Homepage übernimmt der Kulturkalender automatisch. Andere Termine trägt man über den Vereinszugang ein – die Angaben kopiert das Tool vorher in die Zwischenablage.</p>
           <button type="button" class="ghost" id="kk-submit">Angaben kopieren & Eintragsformular öffnen</button>${others}`;
      const btn = document.getElementById('kk-submit');
      if (btn) btn.addEventListener('click', () => { copyText(promoText({ ...c, ...values() }), 'Angaben kopiert'); window.open(r.submit_url, '_blank', 'noopener'); });
    }).catch(err => { if (document.body.contains(box)) box.innerHTML = `<p class="hint">Kulturkalender nicht erreichbar: ${escapeHtml(err.message)}</p>`; });
  }

  // ---- Konzertabend: Ablaufplan, Dienstplan, Gaesteliste ----
  function eveningPanelHtml(c) {
    const e = c.evening;
    return `
      <div class="concert-grid evening-grid">
        <div>
          <div class="card">
            <div class="section-card-head"><h3>🕒 Ablaufplan</h3>${c.time ? `<span class="hint">Beginn ${c.time.slice(0, 5)} Uhr</span>` : ''}</div>
            <div class="run-list">
              ${e.run_items.map(it => `
                <div class="run-row" data-run="${it.id}">
                  <input type="time" data-run-field="time" value="${escapeHtml(it.time || '')}">
                  <input type="text" data-run-field="title" value="${escapeHtml(it.title)}">
                  <input type="text" data-run-field="note" value="${escapeHtml(it.note || '')}" placeholder="Notiz, wer?">
                  <button type="button" class="icon-btn" data-run-delete="${it.id}" title="Entfernen">✕</button>
                </div>`).join('') || '<p class="empty-state">Noch kein Ablauf. <button type="button" class="link-btn" data-run-template>Standardablauf einfügen</button> (relativ zum Konzertbeginn)</p>'}
            </div>
            <form class="run-row run-new" id="run-form">
              <input type="time" id="run-time">
              <input type="text" id="run-title" placeholder="Was passiert? z.B. Soundcheck" required>
              <input type="text" id="run-note" placeholder="Notiz, wer?">
              <button type="submit">+</button>
            </form>
          </div>
          <div class="card">
            <div class="section-card-head"><h3>🎫 Gästeliste &amp; Freikarten</h3>
              <span class="hint">${fmtNum(e.guest_total)} Freikarten · ${fmtNum(e.guest_checked_in)} da</span></div>
            <div class="guest-list">
              ${e.guests.map(g => `
                <div class="guest-row ${g.checked_in_at ? 'is-in' : ''}">
                  <input type="checkbox" class="task-done-checkbox" data-guest-in="${g.id}" ${g.checked_in_at ? 'checked' : ''} title="Ist da">
                  <div class="guest-main"><strong>${escapeHtml(g.name)}</strong>${g.count > 1 ? ` <span class="count-chip">×${g.count}</span>` : ''}
                    <span class="pill pill-xs pill-muted">${escapeHtml(g.category || '')}</span>
                    <small>${escapeHtml(g.note || '')}${g.checked_in_at ? ` · da ${fmtTimestamp(g.checked_in_at)}${g.checked_by_display ? ' (' + escapeHtml(g.checked_by_display) + ')' : ''}` : ''}</small></div>
                  <button type="button" class="icon-btn" data-guest-delete="${g.id}" title="Entfernen">✕</button>
                </div>`).join('') || '<p class="empty-state">Noch keine Gäste – Sponsoren, Presse, Künstler …</p>'}
            </div>
            <form class="guest-add" id="guest-form">
              <input type="text" id="guest-name" placeholder="Name" required>
              <select id="guest-category">${e.guest_categories.map(k => `<option>${escapeHtml(k)}</option>`).join('')}</select>
              <input type="number" id="guest-count" min="1" value="1" title="Anzahl Karten" inputmode="numeric">
              <input type="text" id="guest-note" placeholder="Notiz">
              <button type="submit">+</button>
            </form>
          </div>
        </div>
        <div class="card">
          <div class="section-card-head"><h3>🙋 Dienstplan</h3>
            <span class="hint">${e.shifts.reduce((n, s) => n + s.open, 0) ? `${e.shifts.reduce((n, s) => n + s.open, 0)} Plätze frei` : (e.shifts.length ? '✓ alle besetzt' : '')}</span></div>
          <div class="shift-list">
            ${e.shifts.map(s => `
              <div class="shift ${s.open ? '' : 'is-full'} ${s.mine ? 'is-mine' : ''}">
                <div class="shift-head">
                  <strong>${escapeHtml(s.role)}</strong>
                  <span>${s.start_time ? `${s.start_time}${s.end_time ? '–' + s.end_time : ''} Uhr` : ''}</span>
                  <span class="count-chip">${s.signups.length}/${s.needed}</span>
                  <button type="button" class="icon-btn" data-shift-delete="${s.id}" title="Dienst löschen">✕</button>
                </div>
                ${s.note ? `<small>${escapeHtml(s.note)}</small>` : ''}
                <div class="shift-people">
                  ${s.signups.map(su => `<span class="shift-person">${su.person ? avatarHtml(su.person, 'xs') : '👤'} ${escapeHtml(su.name)}${su.can_remove ? ` <button type="button" class="link-btn" data-signup-remove="${s.id}:${su.id}" title="Austragen">✕</button>` : ''}</span>`).join('')}
                  ${Array.from({ length: s.open }).map(() => '<span class="shift-person is-open">frei</span>').join('')}
                </div>
                <div class="shift-actions">
                  ${s.mine ? '' : `<button type="button" class="${s.open ? '' : 'ghost'}" data-signup-me="${s.id}">🙋 Ich mache mit</button>`}
                  <form class="shift-name-form" data-signup-name="${s.id}"><input type="text" placeholder="+ andere Person (Name)"><button type="submit" class="ghost">+</button></form>
                </div>
              </div>`).join('') || '<p class="empty-state">Noch keine Dienste. <button type="button" class="link-btn" data-shift-template>Standard-Dienste anlegen</button> (Aufbau, Kasse, Einlass, Bewirtung, Abbau)</p>'}
          </div>
          <form class="shift-add" id="shift-form">
            <input type="text" id="shift-role" placeholder="Dienst" list="shift-roles" required>
            <datalist id="shift-roles">${e.shift_roles.map(r => `<option value="${escapeHtml(r)}">`).join('')}</datalist>
            <input type="time" id="shift-start" title="von">
            <input type="time" id="shift-end" title="bis">
            <input type="number" id="shift-needed" min="1" value="2" title="Wie viele Personen?" inputmode="numeric">
            <button type="submit">+ Dienst</button>
          </form>
        </div>
      </div>`;
  }
  function bindEveningPanel(c, refresh) {
    const view = document.getElementById('nk-concert-detail-view');
    const base = `/api/nk/concerts/${c.id}`;
    const post = (path, body) => refresh(api(base + path, { method: 'POST', body: JSON.stringify(body || {}) }));
    view.querySelectorAll('[data-run]').forEach(row => row.querySelectorAll('[data-run-field]').forEach(inp => inp.addEventListener('change', () =>
      refresh(api(`${base}/run/${row.dataset.run}`, { method: 'PUT', body: JSON.stringify({ [inp.dataset.runField]: inp.value }) })))));
    view.querySelectorAll('[data-run-delete]').forEach(b => b.addEventListener('click', () => refresh(api(`${base}/run/${b.dataset.runDelete}`, { method: 'DELETE' }))));
    const runTpl = view.querySelector('[data-run-template]');
    if (runTpl) runTpl.addEventListener('click', () => post('/run', { template: true }));
    document.getElementById('run-form').addEventListener('submit', (e) => {
      e.preventDefault();
      post('/run', { time: document.getElementById('run-time').value, title: document.getElementById('run-title').value, note: document.getElementById('run-note').value });
    });
    view.querySelectorAll('[data-guest-in]').forEach(cb => cb.addEventListener('change', () =>
      refresh(api(`${base}/guests/${cb.dataset.guestIn}`, { method: 'PUT', body: JSON.stringify({ checked_in: cb.checked }) }))));
    view.querySelectorAll('[data-guest-delete]').forEach(b => b.addEventListener('click', () => {
      if (!confirm('Gast von der Liste nehmen?')) return;
      refresh(api(`${base}/guests/${b.dataset.guestDelete}`, { method: 'DELETE' }));
    }));
    document.getElementById('guest-form').addEventListener('submit', (e) => {
      e.preventDefault();
      post('/guests', { name: document.getElementById('guest-name').value, category: document.getElementById('guest-category').value,
        count: document.getElementById('guest-count').value, note: document.getElementById('guest-note').value });
    });
    const shiftTpl = view.querySelector('[data-shift-template]');
    if (shiftTpl) shiftTpl.addEventListener('click', () => post('/shifts', { template: true }));
    view.querySelectorAll('[data-shift-delete]').forEach(b => b.addEventListener('click', () => {
      if (!confirm('Diesen Dienst mit allen Eintragungen löschen?')) return;
      refresh(api(`${base}/shifts/${b.dataset.shiftDelete}`, { method: 'DELETE' }));
    }));
    view.querySelectorAll('[data-signup-me]').forEach(b => b.addEventListener('click', () => post(`/shifts/${b.dataset.signupMe}/signup`, {})));
    view.querySelectorAll('[data-signup-remove]').forEach(b => b.addEventListener('click', () => {
      const [shiftId, signupId] = b.dataset.signupRemove.split(':');
      refresh(api(`${base}/shifts/${shiftId}/signup/${signupId}`, { method: 'DELETE' }));
    }));
    view.querySelectorAll('[data-signup-name]').forEach(f => f.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = f.querySelector('input').value.trim();
      if (name) post(`/shifts/${f.dataset.signupName}/signup`, { name });
    }));
    document.getElementById('shift-form').addEventListener('submit', (e) => {
      e.preventDefault();
      post('/shifts', { role: document.getElementById('shift-role').value, start_time: document.getElementById('shift-start').value,
        end_time: document.getElementById('shift-end').value, needed: document.getElementById('shift-needed').value });
    });
  }

  // ---- Konzert anlegen/bearbeiten ----
  const nkConcertModal = document.getElementById('nk-concert-modal-overlay');
  let nkConcertEditingId = null;
  document.getElementById('nk-concert-status').innerHTML = NK_STATUSES.map(st => `<option>${st}</option>`).join('');

  function openNkConcertModal(c) {
    nkConcertEditingId = c ? c.id : null;
    document.getElementById('nk-concert-modal-heading').textContent = c ? 'Konzert bearbeiten' : 'Neues Konzert';
    document.getElementById('nk-concert-submit').textContent = c ? 'Speichern' : 'Anlegen';
    document.getElementById('nk-concert-title').value = c ? c.title : '';
    document.getElementById('nk-concert-date').value = c ? (c.date || '') : '';
    document.getElementById('nk-concert-time').value = c && c.time ? c.time.slice(0, 5) : '';
    document.getElementById('nk-concert-location').value = c ? (c.location || '') : '';
    document.getElementById('nk-concert-status').value = c ? (c.status || 'Planung') : 'Planung';
    document.getElementById('nk-concert-notes').value = c ? (c.notes || '') : '';
    document.getElementById('nk-concert-capacity').value = c && c.capacity ? c.capacity : '';
    document.getElementById('nk-concert-template').checked = true;
    document.getElementById('nk-concert-template-wrap').classList.toggle('hidden', !!c);
    nkConcertModal.classList.remove('hidden');
    setTimeout(() => document.getElementById('nk-concert-title').focus(), 0);
  }
  document.getElementById('nk-concert-new-btn').addEventListener('click', () => openNkConcertModal(null));
  document.getElementById('nk-concert-cancel').addEventListener('click', () => nkConcertModal.classList.add('hidden'));
  nkConcertModal.addEventListener('click', (e) => { if (e.target === nkConcertModal) nkConcertModal.classList.add('hidden'); });
  document.getElementById('nk-concert-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      title: document.getElementById('nk-concert-title').value.trim(),
      date: document.getElementById('nk-concert-date').value || null,
      time: document.getElementById('nk-concert-time').value || null,
      location: document.getElementById('nk-concert-location').value.trim() || null,
      status: document.getElementById('nk-concert-status').value,
      notes: document.getElementById('nk-concert-notes').value.trim() || null,
      capacity: document.getElementById('nk-concert-capacity').value || null,
    };
    if (!nkConcertEditingId) payload.with_template = document.getElementById('nk-concert-template').checked;
    if (!payload.title) return;
    try {
      if (!nkConcertEditingId) nkConcertFolder = 'overview';
      nkConcertDetail = nkConcertEditingId
        ? await api(`/api/nk/concerts/${nkConcertEditingId}`, { method: 'PUT', body: JSON.stringify(payload) })
        : await api('/api/nk/concerts', { method: 'POST', body: JSON.stringify(payload) });
      nkConcertModal.classList.add('hidden');
      document.getElementById('nk-projects-list-view').classList.add('hidden');
      document.getElementById('nk-concert-detail-view').classList.remove('hidden');
      renderNkConcertDetail();
    } catch (err) { alert(err.message); }
  });

  // ---------- Sponsoren ----------
  let nkSponsorData = { sponsors: [], concerts: [], statuses: [] };
  let nkSponsorDetailId = null;
  let nkSponsorYear = '';
  const SPONSOR_STATUS_CLASS = { angefragt: 'pill-muted', zugesagt: 'pill-accent', teilbezahlt: 'pill-accent', bezahlt: 'pill-ok', abgelehnt: 'pill-declined', Spende: 'pill-muted' };

  function showNkSponsorList() {
    document.getElementById('nk-sponsors-list-view').classList.remove('hidden');
    document.getElementById('nk-sponsor-detail-view').classList.add('hidden');
    nkSponsorDetailId = null;
  }

  async function loadNkSponsors() {
    nkSponsorData = await api('/api/nk/sponsors');
    if (nkSponsorDetailId) {
      if (nkSponsorData.sponsors.some(s => s.id === nkSponsorDetailId)) { renderNkSponsorDetail(); return; }
      showNkSponsorList();
    }
    renderNkSponsorList();
  }

  function sponsorLogoUrl(s, l, download) {
    return `/api/nk/sponsors/${s.id}/logos/${l.id}${download ? '?download=1' : ''}`;
  }

  function renderNkSponsorList() {
    const { sponsors } = nkSponsorData;
    const all = sponsors.flatMap(s => s.sponsorships.map(x => ({ ...x, sponsor: s })));
    const years = [...new Set(all.map(x => x.year).filter(Boolean))].sort().reverse().map(String);
    if (nkSponsorYear && !years.includes(nkSponsorYear)) nkSponsorYear = '';
    const inYear = all.filter(x => x.status !== 'abgelehnt' && (!nkSponsorYear || String(x.year) === nkSponsorYear));
    const sumOf = (list, f = 'amount') => Math.round(list.reduce((s, x) => s + (x[f] || 0), 0) * 100) / 100;
    const firm = inYear.filter(x => x.status !== 'angefragt');
    document.getElementById('nk-sponsor-summary').innerHTML = sponsors.length ? `
      <div class="sponsor-stats">
        <div><span>Geld zugesagt</span><strong>${fmtEuro(sumOf(firm))}</strong></div>
        <div><span>davon eingegangen</span><strong class="amount-pos">${fmtEuro(sumOf(firm, 'paid'))}</strong></div>
        <div><span>noch offen</span><strong>${fmtEuro(sumOf(firm, 'open'))}</strong></div>
        <div><span>Sachleistungen</span><strong>${fmtEuro(sumOf(firm, 'in_kind'))}</strong></div>
        <div><span>angefragt</span><strong>${fmtEuro(sumOf(inYear.filter(x => x.status === 'angefragt')))}</strong></div>
        <div><span>Sponsoren</span><strong>${sponsors.length}</strong></div>
      </div>
      <div class="sponsor-tools">
        ${years.length ? `<select id="nk-sponsor-year" class="status-select"><option value="">Alle Jahre</option>${years.map(y => `<option ${y === nkSponsorYear ? 'selected' : ''}>${y}</option>`).join('')}</select>` : ''}
        ${sponsors.some(s => s.logos.length) ? `<a class="ghost button-like" href="/api/nk/sponsors-logos.zip${nkSponsorYear ? '?year=' + nkSponsorYear : ''}" title="Alle Logos als ZIP – z.B. für Grafiker oder Plakat">⤓ Logo-Paket${nkSponsorYear ? ' ' + nkSponsorYear : ''} (ZIP)</a>` : ''}
      </div>` : '';
    const renewals = nkSponsorData.renewals || [];
    document.getElementById('nk-sponsor-renewals').innerHTML = renewals.length ? `
      <div class="notice-box renewal-box">🔁 <strong>Für ${new Date().getFullYear()} noch nicht angefragt:</strong>
        ${renewals.map(r => `<button type="button" class="link-btn" data-renew-open="${r.id}">${escapeHtml(r.name)}</button> <small>(${new Date().getFullYear() - 1}: ${fmtEuro(r.last_amount)})</small>`).join(', ')}
      </div>` : '';
    document.querySelectorAll('[data-renew-open]').forEach(b => b.addEventListener('click', () => { nkSponsorDetailId = +b.dataset.renewOpen; renderNkSponsorDetail(); window.scrollTo({ top: 0 }); }));
    const sel = document.getElementById('nk-sponsor-year');
    if (sel) sel.addEventListener('change', () => { nkSponsorYear = sel.value; renderNkSponsorList(); });

    document.getElementById('nk-sponsors-list').innerHTML = sponsors.length ? sponsors.map(s => {
      const logo = s.logos.find(l => l.is_image);
      const shown = s.sponsorships.filter(x => !nkSponsorYear || String(x.year) === nkSponsorYear);
      const total = sumOf(shown.filter(x => x.status !== 'abgelehnt'));
      const inKind = sumOf(shown.filter(x => x.status !== 'abgelehnt'), 'in_kind');
      const statuses = [...new Set(shown.map(x => (x.status === 'zugesagt' && x.paid > 0 ? 'teilbezahlt' : x.status)))];
      if (shown.some(x => x.kind === 'spende')) statuses.push('Spende');
      return `
        <button type="button" class="nk-card sponsor-card" data-sponsor-card="${s.id}">
          <div class="sponsor-logo-box">${logo ? `<img src="${sponsorLogoUrl(s, logo)}" alt="" loading="lazy">` : `<span>${escapeHtml(s.name.slice(0, 2).toUpperCase())}</span>`}</div>
          <div class="sponsor-card-body">
            <div class="nk-card-title">${escapeHtml(s.name)}</div>
            <div class="nk-card-meta">${escapeHtml(s.contact_person || '')}${s.contact_person && s.logos.length ? ' · ' : ''}${s.logos.length ? `${s.logos.length} Logo${s.logos.length === 1 ? '' : 's'}` : ''}</div>
            <div class="sponsor-card-foot">
              <strong>${total ? fmtEuro(total) : '–'}</strong>${inKind ? `<small>+ ${fmtEuro(inKind)} Sachl.</small>` : ''}
              ${statuses.map(st => `<span class="pill pill-xs ${SPONSOR_STATUS_CLASS[st] || ''}">${escapeHtml(st)}</span>`).join('')}
            </div>
          </div>
        </button>`;
    }).join('') : `
      <div class="empty-card">
        <div class="empty-card-icon">🤝</div>
        <strong>Noch keine Sponsoren angelegt</strong>
        <span>Lege Sponsoren mit Logos, Kontaktdaten, Vereinbarungen und Sponsoringhöhe an.</span>
      </div>`;
    document.querySelectorAll('[data-sponsor-card]').forEach(el => el.addEventListener('click', () => {
      nkSponsorDetailId = +el.dataset.sponsorCard;
      renderNkSponsorDetail();
      window.scrollTo({ top: 0 });
    }));
  }

  function renderNkSponsorDetail() {
    const s = nkSponsorData.sponsors.find(x => x.id === nkSponsorDetailId);
    if (!s) { showNkSponsorList(); renderNkSponsorList(); return; }
    document.getElementById('nk-sponsors-list-view').classList.add('hidden');
    const view = document.getElementById('nk-sponsor-detail-view');
    view.classList.remove('hidden');
    const website = s.website ? (/^https?:\/\//i.test(s.website) ? s.website : 'https://' + s.website) : null;
    const info = [
      s.contact_person ? `<div><span>Ansprechpartner</span>${escapeHtml(s.contact_person)}</div>` : '',
      s.email ? `<div><span>E-Mail</span><a href="mailto:${escapeHtml(s.email)}">${escapeHtml(s.email)}</a></div>` : '',
      s.phone ? `<div><span>Telefon</span><a href="tel:${escapeHtml(s.phone.replace(/[^\d+]/g, ''))}">${escapeHtml(s.phone)}</a></div>` : '',
      website ? `<div><span>Website</span><a href="${escapeHtml(website)}" target="_blank" rel="noopener noreferrer">${escapeHtml(s.website)}</a></div>` : '',
      s.address ? `<div><span>Adresse</span><p>${escapeHtml(s.address)}</p></div>` : '',
      s.consideration ? `<div><span>Vereinbarung / Gegenleistung</span><p>${escapeHtml(s.consideration)}</p></div>` : '',
      s.notes ? `<div><span>Notizen</span><p>${escapeHtml(s.notes)}</p></div>` : '',
    ].filter(Boolean).join('');
    const concertOptions = (selected) => `<option value="">— kein bestimmtes Konzert —</option>` + nkSponsorData.concerts.map(c =>
      `<option value="${c.id}" ${c.id === selected ? 'selected' : ''}>${c.date ? fmtDateDE(c.date) + ' ' : ''}${escapeHtml(c.title)}</option>`).join('');
    const kindOptions = (selected) => [['sponsoring', 'Sponsoring'], ['spende', 'Spende']].map(([v, l]) => `<option value="${v}" ${v === selected ? 'selected' : ''}>${l}</option>`).join('');
    const statusOptions = (selected) => nkSponsorData.statuses.map(st => `<option ${st === selected ? 'selected' : ''}>${st}</option>`).join('');
    view.innerHTML = `
      <nav class="folder-path">
        <button type="button" class="link-btn" id="nk-sponsor-back">🤝 Sponsoren</button>
        <span>›</span><strong>${escapeHtml(s.name)}</strong>
      </nav>
      <div class="card detail-hero sponsor-hero">
        <div class="sponsor-logo-box big">${s.logos.find(l => l.is_image) ? `<img src="${sponsorLogoUrl(s, s.logos.find(l => l.is_image))}" alt="">` : `<span>${escapeHtml(s.name.slice(0, 2).toUpperCase())}</span>`}</div>
        <div class="detail-hero-main">
          <h2 class="detail-title">${escapeHtml(s.name)}</h2>
          <div class="detail-meta"><span>Geld zugesagt <strong>${fmtEuro(s.total)}</strong></span><span>eingegangen <strong class="amount-pos">${fmtEuro(s.paid)}</strong></span><span>offen <strong>${fmtEuro(s.open)}</strong></span>${s.requested ? `<span>angefragt <strong>${fmtEuro(s.requested)}</strong></span>` : ''}${s.in_kind ? `<span>Sachleistung <strong>${fmtEuro(s.in_kind)}</strong></span>` : ''}</div>
        </div>
        <div class="detail-actions">
          <button type="button" class="ghost" id="nk-sponsor-edit">Bearbeiten</button>
          ${s.can_manage ? '<button type="button" class="danger" id="nk-sponsor-delete">Löschen</button>' : ''}
        </div>
      </div>
      <div class="concert-grid">
        <div>
          <div class="card">
            <div class="section-card-head"><h3>💶 Sponsoring</h3></div>
            <div class="sponsorship-head"><span>Art</span><span>Geld €</span><span>Sachleistung €</span><span>Jahr</span><span>Status</span><span></span></div>
            <div class="sponsorship-list">
              ${s.sponsorships.length ? s.sponsorships.map(x => `
                <div class="sponsorship-row" data-sh="${x.id}">
                  <select data-sh-field="kind" class="sh-kind" title="Sponsoring (mit Gegenleistung, Rechnung) oder Spende (Zuwendungsbestätigung)">${kindOptions(x.kind)}</select>
                  <input type="text" data-sh-field="amount" inputmode="decimal" value="${escapeHtml(amountInput(x.amount))}" title="Zugesagter Geldbetrag in €" class="sh-amount">
                  <input type="text" data-sh-field="in_kind" inputmode="decimal" value="${escapeHtml(amountInput(x.in_kind))}" placeholder="Sachl. €" title="Sachleistung (Wert in €)" class="sh-amount">
                  <input type="number" data-sh-field="year" value="${x.year || ''}" placeholder="Jahr" class="sh-year">
                  <select data-sh-field="status" class="sh-status">${statusOptions(x.status)}</select>
                  <select data-sh-field="concert_id" class="sh-concert">${concertOptions(x.concert_id)}</select>
                  <input type="text" data-sh-field="note" value="${escapeHtml(x.note || '')}" placeholder="Notiz (z.B. Sachleistung)" class="sh-note">
                  <button type="button" class="icon-btn" data-sh-delete="${x.id}" title="Eintrag löschen">✕</button>
                </div>
                <div class="sponsorship-extra" data-sh-extra="${x.id}">
                  <div class="benefits payments">
                    <span class="benefits-title">Zahlungen <small>${fmtEuro(x.paid)} von ${fmtEuro(x.amount || 0)} eingegangen${x.open ? ` · offen ${fmtEuro(x.open)}` : ''}</small></span>
                    ${x.payments.map((p, i) => `<div class="payment-line"><span>${p.date ? fmtDateDE(p.date) : 'ohne Datum'} · <strong>${fmtEuro(p.amount)}</strong>${p.note ? ' · ' + escapeHtml(p.note) : ''}</span> <button type="button" class="link-btn" data-payment-remove="${i}" title="Zahlung entfernen">✕</button></div>`).join('')}
                    <form class="benefit-add" data-payment-add><input type="date" value="${new Date().toISOString().slice(0, 10)}"><input type="text" inputmode="decimal" placeholder="Betrag €" required style="max-width:7em"><input type="text" placeholder="Notiz, z.B. Rechnung 2026-24"><button type="submit" class="ghost">+ Zahlung</button></form>
                    <input type="text" data-sh-field="in_kind_note" value="${escapeHtml(x.in_kind_note || '')}" placeholder="Sachleistung: was genau? (z.B. Wein für Pausenbewirtung)" class="sh-inkind-note">
                  </div>
                  ${x.kind === 'spende' ? '' : `<div class="benefits">
                    <span class="benefits-title">Gegenleistungen ${x.benefits.length ? `<small>${x.benefits.filter(bf => bf.done).length}/${x.benefits.length} erledigt</small>` : ''}</span>
                    ${x.benefits.map((bf, i) => `<label class="benefit ${bf.done ? 'is-done' : ''}"><input type="checkbox" data-benefit-toggle="${i}" ${bf.done ? 'checked' : ''}> <span>${escapeHtml(bf.text)}</span> <button type="button" class="link-btn" data-benefit-remove="${i}" title="Entfernen">✕</button></label>`).join('')}
                    <form class="benefit-add" data-benefit-add><input type="text" placeholder="+ Gegenleistung, z.B. Logo auf Plakat"><button type="submit" class="ghost">+</button></form>
                  </div>`}
                  <div class="letters">
                    <span class="benefits-title">Briefe ${x.invoice_number ? `<small>Rechnung ${escapeHtml(x.invoice_number)} vom ${fmtDateDE(x.invoice_date)}</small>` : ''}</span>
                    ${x.kind === 'spende'
                      ? `<a class="ghost button-like" target="_blank" rel="noopener" href="/api/nk/sponsors/${s.id}/sponsorships/${x.id}/letter.pdf?type=spende" title="Für Spenden (keine Gegenleistung)">📜 Zuwendungsbestätigung</a>`
                      : `<a class="ghost button-like" target="_blank" rel="noopener" href="/api/nk/sponsors/${s.id}/sponsorships/${x.id}/letter.pdf?type=rechnung">🧾 Rechnung</a>`}
                    <a class="ghost button-like" target="_blank" rel="noopener" href="/api/nk/sponsors/${s.id}/sponsorships/${x.id}/letter.pdf?type=dank">💌 Dankesbrief</a>
                    ${nkSponsorData.org && nkSponsorData.org.name ? '' : '<small class="hint">Absender fehlt – oben in der Liste unter „Vereinsdaten“ eintragen.</small>'}
                  </div>
                </div>`).join('') : '<p class="empty-state">Noch kein Betrag eingetragen.</p>'}
            </div>
            <form id="nk-sh-form" class="sponsorship-row sponsorship-new">
              <select id="nk-sh-kind" class="sh-kind">${kindOptions('sponsoring')}</select>
              <input type="text" id="nk-sh-amount" inputmode="decimal" placeholder="Geld €" class="sh-amount">
              <input type="text" id="nk-sh-inkind" inputmode="decimal" placeholder="Sachl. €" class="sh-amount">
              <input type="number" id="nk-sh-year" value="${new Date().getFullYear()}" class="sh-year">
              <select id="nk-sh-status" class="sh-status">${statusOptions('zugesagt')}</select>
              <select id="nk-sh-concert" class="sh-concert">${concertOptions(null)}</select>
              <input type="text" id="nk-sh-note" placeholder="Notiz" class="sh-note">
              <button type="submit">+ Eintragen</button>
            </form>
          </div>
          <div class="card">
            <div class="section-card-head"><h3>📇 Informationen</h3></div>
            <div class="sponsor-info">${info || '<p class="empty-state">Noch keine Angaben – über „Bearbeiten“ ergänzen.</p>'}</div>
          </div>
        </div>
        <div class="card">
          <div class="section-card-head"><h3>🖼️ Logos & Grafiken <span class="count-chip">${s.logos.length}</span></h3></div>
          <div class="logo-grid">
            ${s.logos.map(l => `
              <div class="logo-tile">
                <a class="logo-preview" href="${sponsorLogoUrl(s, l)}" target="_blank" rel="noopener">${l.is_image ? `<img src="${sponsorLogoUrl(s, l)}" alt="${escapeHtml(l.filename)}" loading="lazy">` : `<span>${fileIcon(l)}</span>`}</a>
                <div class="logo-meta"><strong>${escapeHtml(l.label || l.filename)}</strong><small>${escapeHtml(l.filename)} · ${fmtBytes(l.size_bytes)}</small></div>
                <div class="logo-actions">
                  <a class="icon-btn" href="${sponsorLogoUrl(s, l, true)}" title="Herunterladen">⤓</a>
                  <button type="button" class="icon-btn" data-logo-delete="${l.id}" title="Logo entfernen">✕</button>
                </div>
              </div>`).join('') || '<p class="empty-state">Noch keine Logos.</p>'}
          </div>
          <div class="upload-box">
            <input type="text" id="nk-logo-label" placeholder="Variante (optional), z.B. hell, dunkel, Vektor" class="logo-label-input">
            <label class="file-drop" id="nk-logo-drop">
              <input type="file" id="nk-logo-input" multiple accept="image/*,.svg,.pdf,.eps,.ai">
              <span id="nk-logo-drop-text"><strong>Logo auswählen</strong> oder hierher ziehen<br><small>PNG, JPG, SVG, PDF, EPS … max. 18 MB</small></span>
            </label>
            <button type="button" id="nk-logo-upload">Logo hochladen</button>
          </div>
        </div>
      </div>`;

    const refresh = async (promise) => {
      try {
        const updated = await promise;
        if (updated) nkSponsorData.sponsors = nkSponsorData.sponsors.map(x => (x.id === updated.id ? updated : x));
        renderNkSponsorDetail();
      } catch (err) { alert(err.message); }
    };
    document.getElementById('nk-sponsor-back').addEventListener('click', () => { showNkSponsorList(); renderNkSponsorList(); });
    document.getElementById('nk-sponsor-edit').addEventListener('click', () => openNkSponsorModal(s));
    const del = document.getElementById('nk-sponsor-delete');
    if (del) del.addEventListener('click', async () => {
      if (!confirm(`Sponsor „${s.name}“ mit allen Beträgen löschen?\n\nDie Logo-Dateien bleiben als Sicherung auf dem Server bzw. in Dropbox.`)) return;
      await api(`/api/nk/sponsors/${s.id}`, { method: 'DELETE' });
      showNkSponsorList();
      loadNkSponsors();
    });
    view.querySelectorAll('[data-sh]').forEach(row => row.querySelectorAll('[data-sh-field]').forEach(inp => inp.addEventListener('change', () => {
      const field = inp.dataset.shField;
      const value = field === 'amount' || field === 'in_kind' ? parseAmount(inp.value) : inp.value;
      refresh(api(`/api/nk/sponsors/${s.id}/sponsorships/${row.dataset.sh}`, { method: 'PUT', body: JSON.stringify({ [field]: value }) }));
    })));
    view.querySelectorAll('[data-sh-extra]').forEach(box => {
      const shId = +box.dataset.shExtra;
      const sh = s.sponsorships.find(x => x.id === shId);
      const savePayments = (payments) => refresh(api(`/api/nk/sponsors/${s.id}/sponsorships/${shId}`, { method: 'PUT', body: JSON.stringify({ payments }) }));
      box.querySelectorAll('[data-payment-remove]').forEach(btn => btn.addEventListener('click', (e) => {
        e.preventDefault();
        if (!confirm('Diese Zahlung entfernen?')) return;
        savePayments(sh.payments.filter((p, i) => i !== +btn.dataset.paymentRemove));
      }));
      const payAdd = box.querySelector('[data-payment-add]');
      payAdd.addEventListener('submit', (e) => {
        e.preventDefault();
        const [d, a, n] = payAdd.querySelectorAll('input');
        const amount = parseAmount(a.value);
        if (amount) savePayments([...sh.payments, { date: d.value || null, amount, note: n.value }]);
      });
      const noteInp = box.querySelector('[data-sh-field="in_kind_note"]');
      if (noteInp) noteInp.addEventListener('change', () => refresh(api(`/api/nk/sponsors/${s.id}/sponsorships/${shId}`, { method: 'PUT', body: JSON.stringify({ in_kind_note: noteInp.value }) })));
      const save = (benefits) => refresh(api(`/api/nk/sponsors/${s.id}/sponsorships/${shId}`, { method: 'PUT', body: JSON.stringify({ benefits }) }));
      box.querySelectorAll('[data-benefit-toggle]').forEach(cb => cb.addEventListener('change', () =>
        save(sh.benefits.map((bf, i) => (i === +cb.dataset.benefitToggle ? { ...bf, done: cb.checked } : bf)))));
      box.querySelectorAll('[data-benefit-remove]').forEach(btn => btn.addEventListener('click', (e) => {
        e.preventDefault();
        save(sh.benefits.filter((bf, i) => i !== +btn.dataset.benefitRemove));
      }));
      const add = box.querySelector('[data-benefit-add]');
      if (add) add.addEventListener('submit', (e) => {
        e.preventDefault();
        const text = add.querySelector('input').value.trim();
        if (text) save([...sh.benefits, { text, done: false }]);
      });
    });
    view.querySelectorAll('[data-sh-delete]').forEach(b => b.addEventListener('click', () => {
      if (!confirm('Diesen Eintrag löschen?')) return;
      refresh(api(`/api/nk/sponsors/${s.id}/sponsorships/${b.dataset.shDelete}`, { method: 'DELETE' }));
    }));
    document.getElementById('nk-sh-form').addEventListener('submit', (e) => {
      e.preventDefault();
      refresh(api(`/api/nk/sponsors/${s.id}/sponsorships`, { method: 'POST', body: JSON.stringify({
        kind: document.getElementById('nk-sh-kind').value,
        amount: parseAmount(document.getElementById('nk-sh-amount').value),
        in_kind: parseAmount(document.getElementById('nk-sh-inkind').value),
        year: document.getElementById('nk-sh-year').value,
        status: document.getElementById('nk-sh-status').value,
        concert_id: document.getElementById('nk-sh-concert').value || null,
        note: document.getElementById('nk-sh-note').value,
      }) }));
    });
    view.querySelectorAll('[data-logo-delete]').forEach(b => b.addEventListener('click', () => {
      if (!confirm('Dieses Logo entfernen?')) return;
      refresh(api(`/api/nk/sponsors/${s.id}/logos/${b.dataset.logoDelete}`, { method: 'DELETE' }));
    }));
    const input = document.getElementById('nk-logo-input');
    const drop = document.getElementById('nk-logo-drop');
    const showSelected = () => {
      const files = [...input.files];
      document.getElementById('nk-logo-drop-text').innerHTML = files.length
        ? `<strong>${files.map(f => escapeHtml(f.name)).join(', ')}</strong><br><small>bereit zum Hochladen</small>`
        : '<strong>Logo auswählen</strong> oder hierher ziehen<br><small>PNG, JPG, SVG, PDF, EPS … max. 18 MB</small>';
      drop.classList.toggle('has-file', !!files.length);
    };
    input.addEventListener('change', showSelected);
    ['dragover', 'dragenter'].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('drag-over'); }));
    ['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, () => drop.classList.remove('drag-over')));
    drop.addEventListener('drop', (e) => { e.preventDefault(); input.files = e.dataTransfer.files; showSelected(); });
    document.getElementById('nk-logo-upload').addEventListener('click', async (e) => {
      const files = [...input.files];
      if (!files.length) { input.click(); return; }
      const tooBig = files.find(f => f.size > 18 * 1024 * 1024);
      if (tooBig) { alert(`„${tooBig.name}“ ist größer als 18 MB.`); return; }
      e.currentTarget.disabled = true;
      e.currentTarget.textContent = 'Lädt hoch …';
      const label = document.getElementById('nk-logo-label').value.trim();
      let updated = null;
      try {
        for (const f of files) {
          updated = await api(`/api/nk/sponsors/${s.id}/logos`, {
            method: 'POST', body: JSON.stringify({ filename: f.name, file_base64: await fileToBase64(f), mime_type: f.type || null, label }),
          });
        }
        refresh(Promise.resolve(updated));
        toast(files.length === 1 ? 'Logo hochgeladen' : `${files.length} Logos hochgeladen`);
      } catch (err) {
        alert('Upload fehlgeschlagen: ' + err.message);
        if (updated) refresh(Promise.resolve(updated)); else renderNkSponsorDetail();
      }
    });
  }

  const nkSponsorModal = document.getElementById('nk-sponsor-modal-overlay');
  const NKS_FIELDS = ['name', 'contact_person', 'website', 'email', 'phone', 'address', 'consideration', 'notes'];
  let nkSponsorEditingId = null;
  function openNkSponsorModal(s) {
    nkSponsorEditingId = s ? s.id : null;
    document.getElementById('nk-sponsor-modal-heading').textContent = s ? 'Sponsor bearbeiten' : 'Neuer Sponsor';
    document.getElementById('nk-sponsor-submit').textContent = s ? 'Speichern' : 'Anlegen';
    NKS_FIELDS.forEach(f => { document.getElementById('nks-' + f).value = s ? (s[f] || '') : ''; });
    nkSponsorModal.classList.remove('hidden');
    setTimeout(() => document.getElementById('nks-name').focus(), 0);
  }
  document.getElementById('nk-sponsor-new-btn').addEventListener('click', () => openNkSponsorModal(null));
  document.getElementById('nk-sponsor-cancel').addEventListener('click', () => nkSponsorModal.classList.add('hidden'));
  nkSponsorModal.addEventListener('click', (e) => { if (e.target === nkSponsorModal) nkSponsorModal.classList.add('hidden'); });
  document.getElementById('nk-sponsor-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {};
    NKS_FIELDS.forEach(f => { payload[f] = document.getElementById('nks-' + f).value.trim(); });
    try {
      const saved = nkSponsorEditingId
        ? await api(`/api/nk/sponsors/${nkSponsorEditingId}`, { method: 'PUT', body: JSON.stringify(payload) })
        : await api('/api/nk/sponsors', { method: 'POST', body: JSON.stringify(payload) });
      nkSponsorModal.classList.add('hidden');
      nkSponsorDetailId = saved.id;
      await loadNkSponsors();
      window.scrollTo({ top: 0 });
    } catch (err) { alert(err.message); }
  });

  // ---------- Kontakte ----------
  let nkContactData = { contacts: [], kinds: [] };
  let nkContactDetailId = null;
  let nkContactKind = '';
  function showNkContactList() {
    document.getElementById('nk-contacts-list-view').classList.remove('hidden');
    document.getElementById('nk-contact-detail-view').classList.add('hidden');
    nkContactDetailId = null;
  }
  async function loadNkContacts() {
    try { nkContactData = await api('/api/nk/contacts'); } catch (err) { toast(err.message); return; }
    document.getElementById('nkc-kind').innerHTML = nkContactData.kinds.map(k => `<option>${escapeHtml(k)}</option>`).join('');
    if (nkContactDetailId && nkContactData.contacts.some(k => k.id === nkContactDetailId)) { renderNkContactDetail(); return; }
    showNkContactList();
    renderNkContactList();
  }
  const KIND_ICON = { 'Künstler/Ensemble': '🎤', Agentur: '💼', Technik: '🎛️', 'Saal/Location': '🏛️', Presse: '📰', Dienstleister: '🧰', Sonstige: '👤' };
  function renderNkContactList() {
    const q = document.getElementById('nk-contact-search').value.trim().toLowerCase();
    const kinds = nkContactData.kinds.filter(k => nkContactData.contacts.some(c => c.kind === k));
    document.getElementById('nk-contact-kinds').innerHTML = kinds.length > 1 ? [['', 'Alle'], ...kinds.map(k => [k, `${KIND_ICON[k] || ''} ${k}`])].map(([k, label]) =>
      `<button type="button" class="chip ${k === nkContactKind ? 'active' : ''}" data-kind="${escapeHtml(k)}">${escapeHtml(label)}</button>`).join('') : '';
    document.querySelectorAll('#nk-contact-kinds [data-kind]').forEach(b => b.addEventListener('click', () => { nkContactKind = b.dataset.kind; renderNkContactList(); }));
    const list = nkContactData.contacts.filter(k => (!nkContactKind || k.kind === nkContactKind)
      && (!q || [k.name, k.contact_person, k.notes, k.email, k.rider].some(v => (v || '').toLowerCase().includes(q))));
    document.getElementById('nk-contacts-list').innerHTML = list.length ? list.map(k => `
      <button type="button" class="nk-card sponsor-card" data-contact-card="${k.id}">
        <div class="sponsor-logo-box"><span>${KIND_ICON[k.kind] || '👤'}</span></div>
        <div class="sponsor-card-body">
          <div class="nk-card-title">${escapeHtml(k.name)}</div>
          <div class="nk-card-meta">${escapeHtml([k.kind, k.contact_person].filter(Boolean).join(' · '))}</div>
          <div class="sponsor-card-foot">
            ${k.concerts.length ? `<span class="pill pill-xs pill-muted">${k.concerts.length} Konzert${k.concerts.length === 1 ? '' : 'e'}</span>` : ''}
            ${k.fee_avg !== null ? `<small>Ø Gage ${fmtEuro(k.fee_avg)}</small>` : ''}
          </div>
        </div>
      </button>`).join('') : `
      <div class="empty-card"><div class="empty-card-icon">👥</div><strong>${nkContactData.contacts.length ? 'Keine Treffer' : 'Noch keine Kontakte'}</strong>
        <span>${nkContactData.contacts.length ? 'Suche oder Filter ändern.' : 'Kontakte entstehen hier oder direkt im Konzert unter Übersicht › Beteiligte.'}</span></div>`;
    document.querySelectorAll('[data-contact-card]').forEach(el => el.addEventListener('click', () => {
      nkContactDetailId = +el.dataset.contactCard;
      renderNkContactDetail();
      window.scrollTo({ top: 0 });
    }));
  }
  document.getElementById('nk-contact-search').addEventListener('input', renderNkContactList);

  function renderNkContactDetail() {
    const k = nkContactData.contacts.find(x => x.id === nkContactDetailId);
    if (!k) { showNkContactList(); renderNkContactList(); return; }
    document.getElementById('nk-contacts-list-view').classList.add('hidden');
    const view = document.getElementById('nk-contact-detail-view');
    view.classList.remove('hidden');
    const website = k.website ? (/^https?:\/\//i.test(k.website) ? k.website : 'https://' + k.website) : null;
    const info = [
      k.contact_person ? `<div><span>Ansprechpartner</span>${escapeHtml(k.contact_person)}</div>` : '',
      k.email ? `<div><span>E-Mail</span><a href="mailto:${escapeHtml(k.email)}">${escapeHtml(k.email)}</a></div>` : '',
      k.phone ? `<div><span>Telefon</span><a href="tel:${escapeHtml(k.phone.replace(/[^\d+]/g, ''))}">${escapeHtml(k.phone)}</a></div>` : '',
      website ? `<div><span>Website</span><a href="${escapeHtml(website)}" target="_blank" rel="noopener noreferrer">${escapeHtml(k.website)}</a></div>` : '',
      k.address ? `<div><span>Adresse</span><p>${escapeHtml(k.address)}</p></div>` : '',
      k.rider ? `<div><span>Technik-Anforderungen / Rider</span><p>${escapeHtml(k.rider)}</p></div>` : '',
      k.notes ? `<div><span>Notizen</span><p>${escapeHtml(k.notes)}</p></div>` : '',
    ].filter(Boolean).join('');
    view.innerHTML = `
      <nav class="folder-path">
        <button type="button" class="link-btn" id="nk-contact-back">👥 Kontakte</button>
        <span>›</span><strong>${escapeHtml(k.name)}</strong>
      </nav>
      <div class="card detail-hero sponsor-hero">
        <div class="sponsor-logo-box big"><span>${KIND_ICON[k.kind] || '👤'}</span></div>
        <div class="detail-hero-main">
          <div class="detail-hero-kicker"><span class="pill pill-muted">${escapeHtml(k.kind || '')}</span></div>
          <h2 class="detail-title">${escapeHtml(k.name)}</h2>
          <div class="detail-meta">${k.concerts.length ? `<span>${k.concerts.length} Konzert${k.concerts.length === 1 ? '' : 'e'}</span>` : ''}${k.fee_total ? `<span>Gagen gesamt <strong>${fmtEuro(k.fee_total)}</strong></span><span>Ø <strong>${fmtEuro(k.fee_avg)}</strong></span>` : ''}</div>
        </div>
        <div class="detail-actions">
          <button type="button" class="ghost" id="nk-contact-edit">Bearbeiten</button>
          ${k.can_manage ? '<button type="button" class="danger" id="nk-contact-delete">Löschen</button>' : ''}
        </div>
      </div>
      <div class="concert-grid">
        <div class="card"><div class="section-card-head"><h3>📇 Informationen</h3></div>
          <div class="sponsor-info">${info || '<p class="empty-state">Noch keine Angaben – über „Bearbeiten“ ergänzen.</p>'}</div></div>
        <div class="card"><div class="section-card-head"><h3>🎵 Konzerte &amp; Gagen</h3></div>
          ${k.concerts.length ? `<div class="finance-table">
            <div class="finance-row finance-head"><span>Konzert</span><span>Rolle</span><span>Gage</span></div>
            ${k.concerts.map(x => `<button type="button" class="finance-row" data-open-concert="${x.concert_id}">
              <span class="finance-title"><small>${x.concert_date ? fmtDateDE(x.concert_date) : 'ohne Datum'} · ${escapeHtml(x.concert_status || '')}</small>${escapeHtml(x.concert_title)}</span>
              <span>${escapeHtml(x.role || '–')}</span>
              <span class="finance-num">${fmtEuro(x.fee)}</span>
            </button>`).join('')}
          </div>` : '<p class="empty-state">Noch keinem Konzert zugeordnet – im Konzert unter Übersicht › Beteiligte hinzufügen.</p>'}
        </div>
      </div>`;
    document.getElementById('nk-contact-back').addEventListener('click', () => { showNkContactList(); renderNkContactList(); });
    document.getElementById('nk-contact-edit').addEventListener('click', () => openNkContactModal(k));
    const del = document.getElementById('nk-contact-delete');
    if (del) del.addEventListener('click', async () => {
      if (!confirm(`Kontakt „${k.name}“ löschen? Er verschwindet auch aus den Beteiligten der Konzerte.`)) return;
      await api(`/api/nk/contacts/${k.id}`, { method: 'DELETE' });
      nkContactDetailId = null;
      loadNkContacts();
    });
    view.querySelectorAll('[data-open-concert]').forEach(b => b.addEventListener('click', () => {
      if (!can('nk_projects')) return;
      switchTab('nk_projects');
      openNkConcert(+b.dataset.openConcert, 'overview');
    }));
  }

  const nkContactModal = document.getElementById('nk-contact-modal-overlay');
  const NKC_FIELDS = ['name', 'kind', 'contact_person', 'website', 'email', 'phone', 'address', 'rider', 'notes'];
  let nkContactEditingId = null;
  function openNkContactModal(k) {
    nkContactEditingId = k ? k.id : null;
    document.getElementById('nk-contact-modal-heading').textContent = k ? 'Kontakt bearbeiten' : 'Neuer Kontakt';
    document.getElementById('nk-contact-submit').textContent = k ? 'Speichern' : 'Anlegen';
    NKC_FIELDS.forEach(f => { document.getElementById('nkc-' + f).value = k ? (k[f] || '') : (f === 'kind' ? (nkContactKind || 'Künstler/Ensemble') : ''); });
    nkContactModal.classList.remove('hidden');
    setTimeout(() => document.getElementById('nkc-name').focus(), 0);
  }
  document.getElementById('nk-contact-new-btn').addEventListener('click', () => openNkContactModal(null));
  document.getElementById('nk-contact-cancel').addEventListener('click', () => nkContactModal.classList.add('hidden'));
  nkContactModal.addEventListener('click', (e) => { if (e.target === nkContactModal) nkContactModal.classList.add('hidden'); });
  document.getElementById('nk-contact-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {};
    NKC_FIELDS.forEach(f => { payload[f] = document.getElementById('nkc-' + f).value.trim(); });
    try {
      const saved = nkContactEditingId
        ? await api(`/api/nk/contacts/${nkContactEditingId}`, { method: 'PUT', body: JSON.stringify(payload) })
        : await api('/api/nk/contacts', { method: 'POST', body: JSON.stringify(payload) });
      nkContactModal.classList.add('hidden');
      nkContactDetailId = saved.id;
      await loadNkContacts();
      window.scrollTo({ top: 0 });
    } catch (err) { alert(err.message); }
  });

  // ---------- Vereinsdaten (Sponsoren-Briefe) ----------
  const nkOrgModal = document.getElementById('nk-org-modal-overlay');
  const ORG_FIELDS = ['name', 'address', 'city', 'email', 'phone', 'website', 'tax_office', 'tax_number', 'exemption_date', 'exemption_year', 'purpose', 'bank', 'iban', 'bic', 'vat_id', 'vat_rate', 'signer', 'vat_note'];
  document.getElementById('nk-org-btn').addEventListener('click', () => {
    const org = nkSponsorData.org || {};
    ORG_FIELDS.forEach(f => { document.getElementById('org-' + f).value = org[f] ?? ''; });
    nkOrgModal.classList.remove('hidden');
  });
  document.getElementById('nk-org-cancel').addEventListener('click', () => nkOrgModal.classList.add('hidden'));
  nkOrgModal.addEventListener('click', (e) => { if (e.target === nkOrgModal) nkOrgModal.classList.add('hidden'); });
  document.getElementById('nk-org-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {};
    ORG_FIELDS.forEach(f => { payload[f] = document.getElementById('org-' + f).value.trim(); });
    try {
      nkSponsorData.org = await api('/api/nk/sponsors-org', { method: 'PUT', body: JSON.stringify(payload) });
      nkOrgModal.classList.add('hidden');
      toast('Vereinsdaten gespeichert');
    } catch (err) { alert(err.message); }
  });

  // ---------- Push-Mitteilungen & Kalender-Abo (im Dialog "Benachrichtigungen & Kalender") ----------
  const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  function urlBase64ToUint8Array(base64) {
    const padding = '='.repeat((4 - base64.length % 4) % 4);
    const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from([...raw].map(ch => ch.charCodeAt(0)));
  }
  async function swRegistration() {
    if (!('serviceWorker' in navigator)) return null;
    try { return await navigator.serviceWorker.register('/sw.js', { scope: '/' }); } catch (e) { return null; }
  }
  async function renderPushState() {
    const status = document.getElementById('push-status');
    const enable = document.getElementById('push-enable');
    const test = document.getElementById('push-test');
    const disable = document.getElementById('push-disable');
    [enable, test, disable].forEach(b => b.classList.add('hidden'));
    if (!pushSupported()) {
      const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
      status.textContent = ios
        ? 'Auf dem iPhone gehen Mitteilungen nur in der App vom Home-Bildschirm (Safari › Teilen › „Zum Home-Bildschirm“, ab iOS 16.4). Dort diesen Dialog erneut öffnen.'
        : 'Dieser Browser unterstützt keine Push-Mitteilungen.';
      return;
    }
    if (Notification.permission === 'denied') { status.textContent = 'Mitteilungen sind für diese Seite in den Browser- bzw. iPhone-Einstellungen blockiert.'; return; }
    const reg = await swRegistration();
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    if (sub) {
      status.textContent = '✓ Dieses Gerät bekommt Mitteilungen bei Neuigkeiten und Fristen.';
      test.classList.remove('hidden');
      disable.classList.remove('hidden');
    } else {
      status.textContent = 'Neuigkeiten und Fristen zusätzlich als Mitteilung auf diesem Gerät bekommen.';
      enable.classList.remove('hidden');
    }
  }
  document.getElementById('push-enable').addEventListener('click', async () => {
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') { renderPushState(); return; }
      const reg = await swRegistration();
      if (!reg) throw new Error('Service Worker konnte nicht gestartet werden');
      await navigator.serviceWorker.ready;
      const { publicKey } = await api('/api/push/key');
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) });
      await api('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: sub.toJSON() }) });
      toast('Mitteilungen aktiviert');
    } catch (err) { alert('Mitteilungen konnten nicht aktiviert werden: ' + err.message); }
    renderPushState();
  });
  document.getElementById('push-test').addEventListener('click', async () => {
    try { await api('/api/push/test', { method: 'POST' }); toast('Test-Mitteilung verschickt'); } catch (err) { alert(err.message); }
  });
  document.getElementById('push-disable').addEventListener('click', async () => {
    const reg = await swRegistration();
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    if (sub) {
      await api('/api/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => {});
      await sub.unsubscribe().catch(() => {});
    }
    toast('Mitteilungen auf diesem Gerät abgeschaltet');
    renderPushState();
  });

  let calLinks = null;
  async function renderCalendarLink() {
    try { calLinks = await api('/api/nk/calendar-link'); } catch (e) { calLinks = null; }
    const all = document.getElementById('cal-all').checked;
    document.getElementById('cal-webcal').href = calLinks ? (all ? calLinks.webcal_all : calLinks.webcal) : '#';
  }
  document.getElementById('cal-all').addEventListener('change', renderCalendarLink);
  document.getElementById('cal-copy').addEventListener('click', () => {
    if (calLinks) copyText(document.getElementById('cal-all').checked ? calLinks.https_all : calLinks.https, 'Kalender-Link kopiert – z.B. in Outlook oder Google Kalender als Abo einfügen');
  });
  document.getElementById('cal-renew').addEventListener('click', async () => {
    if (!confirm('Neuen Link erzeugen? Bestehende Abos mit dem alten Link bekommen dann keine Termine mehr.')) return;
    await api('/api/nk/calendar-link/renew', { method: 'POST' });
    await renderCalendarLink();
    toast('Neuer Kalender-Link erzeugt');
  });

  // ---------- E-Mail-Benachrichtigungen (eigene Einstellungen) ----------
  const notifyModal = document.getElementById('notify-modal-overlay');
  document.getElementById('notify-settings-btn').addEventListener('click', async () => {
    accountDropdown.classList.add('hidden');
    document.getElementById('notify-error').classList.add('hidden');
    try {
      const s = await api('/api/account/notifications');
      document.getElementById('notify-email').value = s.email;
      const fb = document.getElementById('notify-fallback');
      fb.textContent = s.fallback_email ? `Ohne eigene Angabe wird die Adresse der verknüpften Person verwendet: ${s.fallback_email}` : '';
      fb.classList.toggle('hidden', !s.fallback_email);
      document.querySelectorAll('input[name="notify-mode"]').forEach(r => { r.checked = r.value === s.mode; });
      document.getElementById('notify-not-configured').classList.toggle('hidden', s.configured);
      const nkAny = NK_TABS.some(can);
      document.querySelectorAll('#notify-modal-overlay .notify-section').forEach(el => el.classList.toggle('hidden', !nkAny));
      notifyModal.classList.remove('hidden');
      if (nkAny) { renderPushState(); renderCalendarLink(); }
    } catch (err) { alert(err.message); }
  });
  document.getElementById('notify-cancel').addEventListener('click', () => notifyModal.classList.add('hidden'));
  notifyModal.addEventListener('click', (e) => { if (e.target === notifyModal) notifyModal.classList.add('hidden'); });
  document.getElementById('notify-save').addEventListener('click', async () => {
    const mode = (document.querySelector('input[name="notify-mode"]:checked') || {}).value || 'instant';
    try {
      await api('/api/account/notifications', { method: 'PUT', body: JSON.stringify({ email: document.getElementById('notify-email').value.trim(), mode }) });
      notifyModal.classList.add('hidden');
      toast('Benachrichtigungen gespeichert');
    } catch (err) {
      const box = document.getElementById('notify-error');
      box.textContent = err.message;
      box.classList.remove('hidden');
    }
  });

  // ---------- Hinweis "Zum Home-Bildschirm" (nur NK-Einstieg im iPhone-Browser) ----------
  function showInstallHint() {
    if (!NK_MODE) return;
    const standalone = window.navigator.standalone || (window.matchMedia && matchMedia('(display-mode: standalone)').matches);
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
    let dismissed = false;
    try { dismissed = localStorage.getItem('nk_install_hint') === 'off'; } catch (e) { /* egal */ }
    if (standalone || !ios || dismissed) return;
    const bar = document.createElement('div');
    bar.className = 'install-hint';
    bar.innerHTML = `<img src="icons/nk-icon-192.png" alt=""><span><strong>Als App speichern:</strong> unten auf <em>Teilen</em> <svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><path d="M10 3v10M6.5 6.5 10 3l3.5 3.5M5 9.5H4v7.5h12V9.5h-1" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg> tippen, dann <em>„Zum Home-Bildschirm“</em>.</span><button type="button" class="icon-btn" aria-label="Hinweis schließen">✕</button>`;
    bar.querySelector('button').addEventListener('click', () => {
      bar.remove();
      try { localStorage.setItem('nk_install_hint', 'off'); } catch (e) { /* egal */ }
    });
    document.querySelector('.main-area').prepend(bar);
  }

  async function init() {
    // Manche Browser stellen einen zuvor in dieses Feld eingegebenen Wert beim Neuladen
    // der Seite automatisch wieder her, unabhaengig von autocomplete="off" - deshalb hier
    // aktiv leeren.
    document.getElementById('task-filter-search').value = '';
    document.getElementById('absence-from').value = isoDate(new Date());
    document.getElementById('absence-to').value = isoDate(new Date());
    document.getElementById('timeoff-date').value = isoDate(new Date());
    document.getElementById('yc-event-date').value = isoDate(new Date());
    setupPoolOtherDropTarget();
    setupUrgentReorder();
    setupYcInfiniteScroll();
    resetPersonForm();
    resetTimeForm();
    initYearCalendarFromUrl();
    // Fenster fuer die zweite Jahreshaelfte sofort auf den Jahreskalender stellen, nicht erst
    // nachdem alle anderen Bereiche geladen sind - sonst sieht man vorher kurz andere Seiten.
    if (ycHalf === 'h2') switchTab('yearcalendar', { restore: true });
    if (NK_MODE) {
      document.querySelector('.brand-name').textContent = 'Neckarsulmer Konzerte';
      const mark = document.querySelector('.brand-mark');
      mark.textContent = '';
      mark.classList.add('brand-mark-nk');
      mark.innerHTML = '<img src="icons/nk-icon-192.png" alt="">';
    }
    await loadAccount();
    applyTabPermissions();
    showInstallHint();
    await loadPeople();
    // Nur laden, was fuer die freigegebenen Reiter gebraucht wird (Server lehnt den Rest ohnehin ab)
    if (can('people') || can('timetracking')) await loadToolStartDate();
    if (['tasks', 'calendar', 'people', 'yearcalendar'].some(can)) await loadProjects();
    if (can('tasks') || can('timetracking')) await loadActiveTimers();
    if (can('tasks') || can('calendar') || can('contracts')) await loadTasks();
    if (can('timetracking')) { await loadTimeEntries(); await loadWarnings(); }
    applyRoleRestrictions();
    resetTimeForm();

    const allowed = MOBILE_TAB_ORDER.filter(can);
    if (ycHalf === 'h2' && can('yearcalendar')) {
      // bereits oben aktiviert
    } else if (!allowed.length) {
      document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
      document.getElementById('page-title').textContent = 'Keine Bereiche freigegeben';
      document.querySelector('main').insertAdjacentHTML('afterbegin', `<div class="empty-card"><div class="empty-card-icon">🔒</div><strong>${NK_MODE ? 'Für dein Konto sind die Neckarsulmer Konzerte nicht freigegeben.' : 'Für dein Konto sind noch keine Bereiche freigegeben.'}</strong><span>Bitte an einen Admin wenden.</span></div>`);
    } else {
      let last = null;
      try { last = sessionStorage.getItem('office_last_tab'); } catch (e) { /* egal */ }
      const sidebarOrder = [...document.querySelectorAll('.sidebar .tab-btn')].map(b => b.dataset.tab).filter(can);
      const urlParams = new URLSearchParams(window.location.search);
      const mkConnect = urlParams.get('mk_connect') && can('marketing');
      if (mkConnect) { mkMode = 'settings'; last = 'marketing'; }
      if (NK_MODE && !(last && can(last))) last = can('nk_projects') ? 'nk_projects' : null;
      // Direktlinks aus den E-Mail-Benachrichtigungen: ?concert=3&folder=todos bzw. ?poll=5
      const linkConcert = +urlParams.get('concert');
      const linkPoll = +urlParams.get('poll');
      const linkTab = urlParams.get('tab');
      const linkView = urlParams.get('view');
      if (linkView && NK_VIEWS.includes(linkView)) nkView = linkView;
      if (linkConcert && can('nk_projects')) last = 'nk_projects';
      else if (linkPoll && can('nk_polls')) last = 'nk_polls';
      else if (linkTab && NK_TABS.includes(linkTab) && can(linkTab)) last = linkTab;
      else if (linkView && can('nk_projects')) last = 'nk_projects';
      const start = last && can(last) ? last : sidebarOrder[0];
      switchTab(start, { restore: true, noScroll: true });
      if (mkConnect) mkHandleConnectReturn(urlParams);
      if (linkTab || linkView || linkConcert || linkPoll) history.replaceState(null, '', window.location.pathname);
      initHistoryNav();
      if (linkConcert || linkPoll) {
        try {
          if (linkConcert && can('nk_projects')) await openNkConcert(linkConcert, urlParams.get('folder'));
          else if (linkPoll && can('nk_polls')) await openNkPoll(linkPoll);
        } catch (err) { toast(err.message); }
      }
    }
    refreshNkBadges();
    setInterval(refreshNkBadges, 60000);
    refreshNkTicketBar();
    setInterval(refreshNkTicketBar, 5 * 60000);
    // Service Worker fuer Push-Mitteilungen (nur NK-Konten; ohne Offline-Cache)
    if (NK_TABS.some(can)) swRegistration();
    refreshMkBadge();
    setInterval(() => { mkStatus = null; refreshMkBadge(); }, 120000);
  }
  // ================= FINDER (Kreatief) =================
  // Fördergeld-, Pressekontakt- und Sponsorensuche per KI-Websuche. Die Suche läuft auf dem
  // Server im Hintergrund; hier wird der Stand alle paar Sekunden abgefragt.
  const FINDER_MODES = {
    foerder: {
      intro: 'Sucht im Internet nach Förderprogrammen für den Kreatief e.V. – von Stadt und Landkreis über Land, Bund und EU bis zu Stiftungen. Gib an, um welche Förderrichtung es gehen soll.',
      categoryLabel: 'Förderrichtung',
      categoryPlaceholder: 'z.B. Musik & Konzerte',
      categories: ['Musik & Konzerte', 'Kulturarbeit allgemein', 'Soziokultur', 'Kinder & Jugend', 'Integration & Inklusion', 'Ehrenamt & Vereinsarbeit', 'Veranstaltungstechnik & Investitionen', 'Räume & Kulturkeller', 'Digitalisierung', 'Festivals & Großveranstaltungen'],
      notesPlaceholder: 'z.B. konkretes Projekt, Budget, Zeitraum',
      statuses: { new: 'Neu', interesting: 'Interessant', contacted: 'Beantragt', success: 'Bewilligt', declined: 'Abgelehnt / passt nicht' },
      labels: { type: 'Fördergeber', reason: 'Warum es passt', amount: 'Förderhöhe', deadline: 'Frist', location: 'Gebiet' },
      empty: 'Noch keine Förderprogramme gespeichert – starte oben eine Suche.',
    },
    presse: {
      intro: 'Findet Zeitungen, Amtsblätter, Radio, Online-Kalender, Stadtmagazine und weitere Werbemöglichkeiten rund um den Aufführungsort – mit E-Mail-Adressen und anderen Kontaktwegen.',
      place: true,
      notesPlaceholder: 'z.B. Art der Veranstaltung, Zielgruppe, Datum',
      statuses: { new: 'Neu', interesting: 'Interessant', contacted: 'Angeschrieben', success: 'Veröffentlicht', declined: 'Kein Interesse' },
      labels: { type: 'Art', reason: 'Warum lohnend', amount: 'Kosten', deadline: 'Vorlauf / Redaktionsschluss', location: 'Ort' },
      empty: 'Noch keine Pressekontakte gespeichert – starte oben eine Suche.',
    },
    sponsor: {
      intro: 'Sucht mögliche Sponsoren im Umkreis – bevorzugt Firmen und Institutionen, die schon andere Events und Initiativen unterstützt haben (mit Beleg) – samt Kontaktdaten.',
      place: true,
      categoryLabel: 'Branche / Schwerpunkt (optional)',
      categoryPlaceholder: 'z.B. Handwerk, Banken, Autoindustrie',
      categories: ['Banken & Sparkassen', 'Energieversorger & Stadtwerke', 'Industrie & Automobil', 'Handwerk', 'Handel & Gastronomie', 'Stiftungen'],
      notesPlaceholder: 'z.B. Veranstaltung, gesuchte Summe, Gegenleistungen',
      statuses: { new: 'Neu', interesting: 'Interessant', contacted: 'Angefragt', success: 'Zugesagt', declined: 'Abgesagt' },
      labels: { type: 'Branche', reason: 'Hat schon unterstützt', amount: 'Typische Höhe', deadline: 'Fristen', location: 'Sitz' },
      empty: 'Noch keine Sponsoren gespeichert – starte oben eine Suche.',
    },
  };
  let finderMode = 'foerder';
  let finderSearches = [];
  let finderResults = [];
  let finderPoll = null;
  let finderFilter = { search: '', status: '' };
  try { finderMode = localStorage.getItem('office_finder_mode') || 'foerder'; } catch (e) { /* egal */ }
  if (!FINDER_MODES[finderMode]) finderMode = 'foerder';

  function finderParamsText(s) {
    const p = s.params || {};
    if (s.kind === 'foerder') return p.category || '';
    return `${p.place || ''} · ${p.radius || ''} km${p.category ? ` · ${p.category}` : ''}`;
  }
  function finderDate(iso) {
    const d = new Date(String(iso).replace(' ', 'T') + 'Z');
    return d.toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  const finderUrl = (u) => (/^https?:\/\//i.test(String(u || '').trim()) ? String(u).trim() : null);
  function finderLinkify(text) {
    return escapeHtml(text).replace(/https?:\/\/[^\s,;<]+/g, (m) => `<a href="${m}" target="_blank" rel="noopener">${m.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '')}</a>`);
  }

  function renderFinderForm() {
    const m = FINDER_MODES[finderMode];
    document.querySelectorAll('[data-finder-mode]').forEach(b => b.classList.toggle('active', b.dataset.finderMode === finderMode));
    document.getElementById('finder-intro').textContent = m.intro;
    document.getElementById('finder-form').dataset.mode = finderMode;
    const catWrap = document.querySelector('.finder-field-category');
    catWrap.classList.toggle('hidden', !m.categoryLabel);
    if (m.categoryLabel) {
      document.getElementById('finder-category-label').textContent = m.categoryLabel;
      const cat = document.getElementById('finder-category');
      cat.placeholder = m.categoryPlaceholder;
      cat.required = finderMode === 'foerder';
      document.getElementById('finder-category-list').innerHTML = m.categories.map(c => `<option value="${escapeHtml(c)}">`).join('');
    }
    document.querySelector('.finder-field-place').classList.toggle('hidden', !m.place);
    document.querySelector('.finder-field-radius').classList.toggle('hidden', !m.place);
    document.getElementById('finder-place').required = !!m.place;
    document.getElementById('finder-notes').placeholder = m.notesPlaceholder;
    document.getElementById('finder-filter-status').innerHTML = '<option value="">Alle Status</option>' +
      Object.entries(m.statuses).map(([k, v]) => `<option value="${k}" ${finderFilter.status === k ? 'selected' : ''}>${escapeHtml(v)}</option>`).join('');
  }

  async function loadFinder() {
    renderFinderForm();
    const mode = finderMode;
    const [searches, results] = await Promise.all([
      api(`/api/finder/searches?kind=${mode}`),
      api(`/api/finder/results?kind=${mode}`),
    ]);
    if (mode !== finderMode) return;
    finderSearches = searches;
    finderResults = results;
    renderFinderStatus();
    renderFinderResults();
    scheduleFinderPoll();
  }

  function scheduleFinderPoll() {
    clearTimeout(finderPoll);
    if (!finderSearches.some(s => s.status === 'running')) return;
    finderPoll = setTimeout(async () => {
      const running = finderSearches.filter(s => s.status === 'running');
      let finished = null;
      for (const s of running) {
        try {
          const fresh = await api(`/api/finder/searches/${s.id}`);
          if (fresh.status !== 'running') finished = fresh;
        } catch (e) { /* nächster Versuch */ }
      }
      if (finished) {
        toast(finished.status === 'done' ? `Suche fertig: ${finished.result_count} neue Treffer` : 'Suche fehlgeschlagen');
        if (activeTab === 'finder') return loadFinder();
        finderSearches = finderSearches.filter(s => s.status !== 'running');
      }
      scheduleFinderPoll();
    }, 5000);
  }

  function renderFinderStatus() {
    const running = finderSearches.find(s => s.status === 'running');
    const runEl = document.getElementById('finder-running');
    runEl.classList.toggle('hidden', !running);
    document.getElementById('finder-submit').disabled = !!running;
    if (running) {
      runEl.innerHTML = `<span class="finder-spinner"></span><div><strong>Suche läuft …</strong><span>${escapeHtml(finderParamsText(running))} · gestartet ${finderDate(running.created_at)}</span></div>`;
    }
    const last = finderSearches.find(s => s.status !== 'running');
    const lastEl = document.getElementById('finder-last');
    const showLast = last && !running;
    lastEl.classList.toggle('hidden', !showLast);
    if (showLast) {
      lastEl.classList.toggle('is-error', last.status === 'error');
      lastEl.innerHTML = last.status === 'error'
        ? `<strong>Letzte Suche fehlgeschlagen</strong> (${escapeHtml(finderParamsText(last))}): ${escapeHtml(last.error || '')}`
        : `<strong>Letzte Suche</strong> · ${escapeHtml(finderParamsText(last))} · ${finderDate(last.finished_at || last.created_at)} · ${last.result_count} neue Treffer${last.summary ? `<p>${escapeHtml(last.summary)}</p>` : ''}`;
    }
    const sel = document.getElementById('finder-filter-search');
    if (finderFilter.search && !finderSearches.some(s => String(s.id) === finderFilter.search)) finderFilter.search = '';
    sel.innerHTML = '<option value="">Alle Suchen</option>' + finderSearches.filter(s => s.status === 'done').map(s =>
      `<option value="${s.id}" ${finderFilter.search === String(s.id) ? 'selected' : ''}>${escapeHtml(finderParamsText(s))} (${finderDate(s.created_at).slice(0, 10)})</option>`).join('');
  }

  function filteredFinderResults() {
    return finderResults.filter(r =>
      (!finderFilter.search || String(r.search_id) === finderFilter.search) &&
      (!finderFilter.status || r.status === finderFilter.status));
  }

  function renderFinderResults() {
    const m = FINDER_MODES[finderMode];
    const list = filteredFinderResults();
    document.getElementById('finder-count').textContent = list.length;
    const el = document.getElementById('finder-results');
    if (!list.length) {
      el.innerHTML = `<div class="empty-card"><div class="empty-card-icon">🔎</div><strong>${finderResults.length ? 'Keine Treffer für diesen Filter' : 'Noch nichts gefunden'}</strong><span>${finderResults.length ? 'Filter oben ändern.' : escapeHtml(m.empty)}</span></div>`;
      return;
    }
    const row = (label, val) => val ? `<div class="finder-meta"><span>${escapeHtml(label)}</span><strong>${escapeHtml(val)}</strong></div>` : '';
    el.innerHTML = list.map(r => {
      const mails = String(r.email || '').split(/[,;\s]+/).filter(x => x.includes('@'));
      const web = finderUrl(r.website);
      const src = finderUrl(r.source_url);
      return `
      <article class="finder-card status-${r.status}" data-finder-id="${r.id}">
        <div class="finder-card-head">
          <div class="finder-card-title">
            <h4>${web ? `<a href="${escapeHtml(web)}" target="_blank" rel="noopener">${escapeHtml(r.name)}</a>` : escapeHtml(r.name)}</h4>
            ${r.type ? `<span class="finder-type">${escapeHtml(r.type)}</span>` : ''}
          </div>
          <div class="finder-card-actions">
            <select data-finder-status aria-label="Status">${Object.entries(m.statuses).map(([k, v]) => `<option value="${k}" ${r.status === k ? 'selected' : ''}>${escapeHtml(v)}</option>`).join('')}</select>
            <button type="button" class="icon-btn" data-finder-delete title="Eintrag löschen">✕</button>
          </div>
        </div>
        ${r.description ? `<p class="finder-desc">${escapeHtml(r.description)}</p>` : ''}
        ${r.reason ? `<div class="finder-reason"><span>${escapeHtml(m.labels.reason)}</span>${escapeHtml(r.reason)}</div>` : ''}
        <div class="finder-metas">
          ${row(m.labels.amount, r.amount)}${row(m.labels.deadline, r.deadline)}${row(m.labels.location, r.location)}
        </div>
        <div class="finder-contact">
          ${r.contact_person ? `<div>👤 ${escapeHtml(r.contact_person)}</div>` : ''}
          ${mails.length ? `<div>✉️ ${mails.map(x => `<a href="mailto:${escapeHtml(x)}">${escapeHtml(x)}</a>`).join(', ')}</div>` : (r.email ? `<div>✉️ ${escapeHtml(r.email)}</div>` : '')}
          ${r.phone ? `<div>📞 <a href="tel:${escapeHtml(r.phone.replace(/[^\d+]/g, ''))}">${escapeHtml(r.phone)}</a></div>` : ''}
          ${r.other_contact ? `<div>🔗 ${finderLinkify(r.other_contact)}</div>` : ''}
          ${!r.contact_person && !r.email && !r.phone && !r.other_contact ? '<div class="finder-muted">Keine Kontaktdaten gefunden – ggf. über die Website.</div>' : ''}
        </div>
        <textarea class="finder-notes" data-finder-notes rows="1" placeholder="Eigene Notiz …">${escapeHtml(r.notes || '')}</textarea>
        <div class="finder-card-foot">
          ${src ? `<a href="${escapeHtml(src)}" target="_blank" rel="noopener">Quelle ansehen ↗</a>` : '<span></span>'}
          <span>gefunden ${finderDate(r.created_at).slice(0, 10)}</span>
        </div>
      </article>`;
    }).join('');
  }

  async function updateFinderResult(id, patch) {
    const updated = await api(`/api/finder/results/${id}`, { method: 'PUT', body: JSON.stringify(patch) });
    finderResults = finderResults.map(r => (r.id === updated.id ? updated : r));
    return updated;
  }

  document.getElementById('finder-results').addEventListener('change', async (e) => {
    const card = e.target.closest('[data-finder-id]');
    if (!card) return;
    const id = +card.dataset.finderId;
    try {
      if (e.target.matches('[data-finder-status]')) {
        const r = await updateFinderResult(id, { status: e.target.value });
        card.className = `finder-card status-${r.status}`;
        if (finderFilter.status) renderFinderResults();
      } else if (e.target.matches('[data-finder-notes]')) {
        await updateFinderResult(id, { notes: e.target.value });
        toast('Notiz gespeichert');
      }
    } catch (err) { alert(err.message); }
  });
  document.getElementById('finder-results').addEventListener('click', async (e) => {
    if (!e.target.closest('[data-finder-delete]')) return;
    const card = e.target.closest('[data-finder-id]');
    const r = finderResults.find(x => x.id === +card.dataset.finderId);
    if (!r || !confirm(`„${r.name}“ aus der Liste löschen?`)) return;
    await api(`/api/finder/results/${r.id}`, { method: 'DELETE' });
    finderResults = finderResults.filter(x => x.id !== r.id);
    renderFinderResults();
  });

  document.querySelectorAll('[data-finder-mode]').forEach(b => b.addEventListener('click', () => {
    if (b.dataset.finderMode === finderMode) return;
    finderMode = b.dataset.finderMode;
    finderFilter = { search: '', status: '' };
    try { localStorage.setItem('office_finder_mode', finderMode); } catch (e) { /* egal */ }
    document.getElementById('finder-category').value = '';
    document.getElementById('finder-notes').value = '';
    finderResults = [];
    finderSearches = [];
    renderFinderStatus();
    renderFinderResults();
    loadFinder();
  }));
  document.getElementById('finder-filter-search').addEventListener('change', (e) => { finderFilter.search = e.target.value; renderFinderResults(); });
  document.getElementById('finder-filter-status').addEventListener('change', (e) => { finderFilter.status = e.target.value; renderFinderResults(); });

  document.getElementById('finder-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      kind: finderMode,
      category: document.getElementById('finder-category').value.trim(),
      place: document.getElementById('finder-place').value.trim(),
      radius: document.getElementById('finder-radius').value,
      notes: document.getElementById('finder-notes').value.trim(),
    };
    const btn = document.getElementById('finder-submit');
    btn.disabled = true;
    try {
      const s = await api('/api/finder/searches', { method: 'POST', body: JSON.stringify(payload) });
      finderSearches.unshift(s);
      renderFinderStatus();
      scheduleFinderPoll();
    } catch (err) {
      alert(err.message);
      btn.disabled = false;
    }
  });

  document.getElementById('finder-copy-mails').addEventListener('click', async () => {
    const mails = [...new Set(filteredFinderResults().flatMap(r => String(r.email || '').split(/[,;\s]+/).filter(x => x.includes('@'))))];
    if (!mails.length) return toast('Keine E-Mail-Adressen in der Liste');
    try {
      await navigator.clipboard.writeText(mails.join('; '));
      toast(`${mails.length} E-Mail-Adressen kopiert`);
    } catch (err) {
      prompt('E-Mail-Adressen:', mails.join('; '));
    }
  });

  document.getElementById('finder-export').addEventListener('click', () => {
    const m = FINDER_MODES[finderMode];
    const cols = [
      ['name', 'Name'], ['type', m.labels.type], ['description', 'Beschreibung'], ['reason', m.labels.reason],
      ['amount', m.labels.amount], ['deadline', m.labels.deadline], ['location', m.labels.location],
      ['contact_person', 'Ansprechpartner'], ['email', 'E-Mail'], ['phone', 'Telefon'], ['other_contact', 'Weitere Kontaktwege'],
      ['website', 'Website'], ['source_url', 'Quelle'], ['status', 'Status'], ['notes', 'Notiz'],
    ];
    const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [cols.map(c => cell(c[1])).join(';')].concat(filteredFinderResults().map(r =>
      cols.map(([k]) => cell(k === 'status' ? m.statuses[r.status] : r[k])).join(';')));
    const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${{ foerder: 'Foerdergelder', presse: 'Pressekontakte', sponsor: 'Sponsoren' }[finderMode]}_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });

  // ================= MARKETING (Social Media & Grafik) =================
  // Kampagnen erzeugen täglich Post-Entwürfe (KI-Gestaltung aus Dropbox-Fotos), die hier
  // freigegeben werden. Dazu Druckgrafiken im Flyeralarm-Format mit PDF-Export.
  let mkMode = 'posts';
  let mkPostFilter = 'open';
  let mkStatus = null;
  let mkPosts = [];
  let mkCampaigns = [];
  let mkDesigns = [];
  let mkPresets = [];
  let mkKkEvents = null;
  let mkPoll = null;
  let mkOpenDesignId = null;
  let mkEditingCampaign = null;
  let mkEditingDesign = null;
  let mkDesignMedia = [];
  let mkEditingPreset = null;
  try { mkMode = localStorage.getItem('office_mk_mode') || 'posts'; } catch (e) { /* egal */ }

  const MK_POST_GROUPS = {
    open: ['generating', 'pending', 'error', 'failed'],
    planned: ['approved', 'publishing'],
    published: ['published'],
    rejected: ['rejected'],
  };
  const MK_STATUS_LABELS = {
    generating: 'Wird gestaltet …', pending: 'Wartet auf Freigabe', approved: 'Freigegeben', publishing: 'Wird veröffentlicht …',
    published: 'Veröffentlicht', failed: 'Veröffentlichung fehlgeschlagen', rejected: 'Verworfen', error: 'Fehler bei der Erstellung',
  };
  const mkFile = (f) => `/api/marketing/files/${f}`;
  const mkWeekday = (iso) => new Date(iso + 'T12:00:00').toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit' });
  const mkTodayIso = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Berlin' });
  const mkAddDays = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const mkDaysBetween = (a, b) => Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 86400000);

  async function loadMarketing() {
    renderMkModes();
    try {
      mkStatus = await api('/api/marketing/status');
    } catch (e) { mkStatus = null; }
    renderMkStatus();
    if (mkMode === 'posts') await loadMkPosts();
    if (mkMode === 'campaigns') await loadMkCampaigns();
    if (mkMode === 'designs') await loadMkDesigns();
    if (mkMode === 'settings') await loadMkSettings();
    refreshMkBadge();
  }

  function renderMkModes() {
    document.querySelectorAll('[data-mk-mode]').forEach(b => b.classList.toggle('active', b.dataset.mkMode === mkMode));
    document.querySelectorAll('[data-mk-view]').forEach(v => v.classList.toggle('hidden', v.dataset.mkView !== mkMode));
  }

  function renderMkStatus() {
    const el = document.getElementById('mk-status');
    const s = mkStatus;
    if (!s) { el.classList.add('hidden'); return; }
    const missing = [];
    if (!s.ai) missing.push('Die KI-Gestaltung ist nicht eingerichtet (ANTHROPIC_API_KEY fehlt).');
    if (!s.dropbox) missing.push('Die Dropbox ist nicht verbunden – Posts entstehen dann nur aus dem Kulturkalender-Bild bzw. rein grafisch.');
    const offline = (s.accounts || []).filter(a => !a.status.instagram && !a.status.facebook);
    if (offline.length) missing.push(`Noch nicht mit Instagram/Facebook verbunden: ${offline.map(a => a.handle || a.name).join(', ')}. Freigegebene Posts dieser Konten werden nicht automatisch veröffentlicht – Bild herunterladen, Text kopieren und selbst posten.`);
    el.classList.toggle('hidden', !missing.length || mkMode === 'settings');
    el.innerHTML = missing.map(m => `<div>ℹ️ ${escapeHtml(m)}</div>`).join('') + '<button type="button" class="ghost" data-mk-goto="settings">Einstellungen</button>';
    const cnt = document.getElementById('mk-pending-count');
    cnt.textContent = s.pending;
    cnt.classList.toggle('hidden', !s.pending);
  }

  async function refreshMkBadge() {
    if (!can('marketing')) return;
    let n = mkStatus ? mkStatus.pending : null;
    if (n === null) {
      try { mkStatus = await api('/api/marketing/status'); n = mkStatus.pending; } catch (e) { return; }
    }
    document.querySelectorAll('[data-badge="marketing"]').forEach(el => {
      el.textContent = n > 99 ? '99+' : String(n);
      el.classList.toggle('hidden', !n);
    });
  }

  function scheduleMkPoll() {
    clearTimeout(mkPoll);
    const busy = mkPosts.some(p => p.status === 'generating' || p.status === 'publishing') || mkDesigns.some(d => d.status === 'generating');
    if (!busy) return;
    mkPoll = setTimeout(async () => {
      if (activeTab !== 'marketing') return;
      const wasBusyPosts = mkPosts.filter(p => p.status === 'generating').length;
      try {
        if (mkMode === 'posts' || mkMode === 'campaigns') {
          mkPosts = await api('/api/marketing/posts');
          if (mkMode === 'posts') renderMkPosts();
          else { mkCampaigns = await api('/api/marketing/campaigns'); renderMkCampaigns(); }
          const nowBusy = mkPosts.filter(p => p.status === 'generating').length;
          if (nowBusy < wasBusyPosts) {
            toast('Neuer Entwurf ist fertig');
            mkStatus = await api('/api/marketing/status');
            renderMkStatus();
            refreshMkBadge();
          }
        } else if (mkMode === 'designs') {
          const before = mkDesigns.filter(d => d.status === 'generating').map(d => d.id);
          mkDesigns = await api('/api/marketing/designs');
          renderMkDesigns();
          if (mkOpenDesignId) renderMkDesignDetail();
          if (before.some(id => (mkDesigns.find(d => d.id === id) || {}).status !== 'generating')) toast('Grafik ist fertig');
        }
      } catch (e) { /* nächster Versuch */ }
      scheduleMkPoll();
    }, 6000);
  }

  // ---------- Freigabe ----------
  async function loadMkPosts() {
    mkPosts = await api('/api/marketing/posts');
    renderMkPosts();
    scheduleMkPoll();
  }

  function mkPostCard(p) {
    const overdue = p.status === 'pending' && p.publish_at < `${mkTodayIso()} ${new Date().toTimeString().slice(0, 5)}`;
    const isVideo = p.media_type === 'video';
    const media = p.status === 'generating'
      ? `<div class="mk-post-media mk-${p.kind} is-loading"><span class="finder-spinner"></span><span>Die KI gestaltet …<br><small>dauert 2–5 Minuten</small></span></div>`
      : isVideo
        ? `<div class="mk-post-media mk-${p.kind}"><video src="/api/marketing/posts/${p.id}/video" controls preload="none" playsinline></video></div>`
        : p.image_file
          ? `<a class="mk-post-media mk-${p.kind}" href="${mkFile(p.image_file)}" target="_blank" rel="noopener"><img src="${mkFile(p.image_file)}" alt="Entwurf" loading="lazy"></a>`
          : `<div class="mk-post-media mk-${p.kind} is-empty">Kein Bild</div>`;
    const editable = ['pending', 'failed', 'error', 'approved', 'rejected'].includes(p.status);
    const plat = (k, label) => `<label class="mk-plat"><input type="checkbox" data-mk-plat="${k}" ${p.platforms.includes(k) ? 'checked' : ''} ${editable ? '' : 'disabled'}> ${label}</label>`;
    const metaOk = mkAccountOnline(p.account_id);
    let actions = '';
    if (p.status === 'pending' || p.status === 'rejected') {
      actions = `<button type="button" data-mk-act="approve">Freigeben</button>
        <button type="button" class="secondary" data-mk-act="redo">Ändern …</button>
        ${p.status === 'pending' ? '<button type="button" class="ghost" data-mk-act="reject">Verwerfen</button>' : ''}`;
    } else if (p.status === 'error') {
      actions = `<button type="button" data-mk-act="retry">Erneut versuchen</button><button type="button" class="ghost" data-mk-act="delete">Löschen</button>`;
    } else if (p.status === 'failed') {
      actions = `${metaOk ? '<button type="button" data-mk-act="publish">Erneut veröffentlichen</button>' : ''}
        <button type="button" class="secondary" data-mk-act="manual">Selbst gepostet</button>
        <button type="button" class="ghost" data-mk-act="redo">Ändern …</button>`;
    } else if (p.status === 'approved') {
      actions = `${metaOk ? '<button type="button" class="secondary" data-mk-act="publish">Jetzt veröffentlichen</button>' : '<button type="button" class="secondary" data-mk-act="manual">Selbst gepostet</button>'}
        <button type="button" class="ghost" data-mk-act="unapprove">Freigabe zurücknehmen</button>`;
    }
    const downloads = p.status !== 'generating' && (p.image_file || p.caption) ? `
      <div class="mk-post-tools">
        ${p.image_file ? `<a class="ghost-link" href="${mkFile(p.image_file)}" download="${escapeHtml((p.account_handle || 'post').replace(/^@/, ''))}-${p.post_date}.jpg">Bild laden</a>` : ''}
        ${isVideo ? `<a class="ghost-link" href="/api/marketing/posts/${p.id}/video" target="_blank" rel="noopener">Video öffnen</a>` : ''}
        ${p.caption ? '<button type="button" class="ghost" data-mk-act="copy">Text kopieren</button>' : ''}
      </div>` : '';
    return `
      <article class="mk-post status-${p.status}" data-mk-post="${p.id}">
        ${media}
        <div class="mk-post-body">
          <div class="mk-post-head">
            <div>
              <div class="mk-post-when">${escapeHtml(mkWeekday(p.post_date))} · ${escapeHtml(p.publish_at.slice(11))} Uhr ${overdue ? '<span class="mk-overdue">Zeit verpasst – wird nach Freigabe sofort gepostet</span>' : ''}</div>
              <strong>${escapeHtml(p.campaign_title || 'Kampagne gelöscht')}</strong>
            </div>
            <span class="mk-badge mk-badge-${p.status}">${escapeHtml(MK_STATUS_LABELS[p.status] || p.status)}</span>
          </div>
          <div class="mk-post-tags">
            ${p.account_handle || p.account_name ? `<span class="mk-tag mk-tag-account">${escapeHtml(p.account_handle || p.account_name)}</span>` : ''}
            <span class="mk-tag">${p.kind === 'story' ? 'Story' : isVideo ? 'Reel' : 'Beitrag'}</span>
            ${p.angle ? `<span class="mk-tag mk-tag-soft">${escapeHtml(p.angle)}</span>` : ''}
            ${plat('instagram', 'Instagram')}${plat('facebook', 'Facebook')}
          </div>
          ${p.error ? `<div class="mk-error">${escapeHtml(p.error)}</div>` : ''}
          ${p.status !== 'generating' ? `
            <textarea class="mk-caption" data-mk-caption rows="7" ${editable ? '' : 'readonly'} placeholder="Bildunterschrift">${escapeHtml(p.caption || '')}</textarea>
            ${p.kind === 'story' ? '<div class="hint">Bei Storys wird der Text nicht mitgepostet – die Infos stehen auf der Grafik.</div>' : ''}
            ${p.design_notes ? `<div class="mk-notes">💡 ${escapeHtml(p.design_notes)}</div>` : ''}
            ${p.hint ? `<div class="mk-notes">✏️ Wunsch: ${escapeHtml(p.hint)}</div>` : ''}
          ` : ''}
          ${p.approved_at && ['approved', 'publishing', 'published'].includes(p.status) ? `<div class="hint">Freigegeben ${escapeHtml(finderDate(p.approved_at))}${p.published_at ? ` · veröffentlicht ${escapeHtml(finderDate(p.published_at))}` : ''}</div>` : ''}
          <div class="mk-redo hidden" data-mk-redo>
            <textarea rows="2" data-mk-feedback placeholder="Was soll anders werden? z.B. „anderes Foto“, „Headline größer“, „mehr Dringlichkeit“"></textarea>
            <div class="mk-redo-actions">
              <button type="button" data-mk-act="revise">Überarbeiten</button>
              <button type="button" class="secondary" data-mk-act="renew">Ganz neu gestalten</button>
            </div>
          </div>
          <div class="mk-post-actions">${actions}</div>
          ${downloads}
        </div>
      </article>`;
  }

  function renderMkPosts() {
    const el = document.getElementById('mk-posts');
    document.querySelectorAll('[data-mk-post-filter]').forEach(b => b.classList.toggle('active', b.dataset.mkPostFilter === mkPostFilter));
    let list = mkPosts.filter(p => MK_POST_GROUPS[mkPostFilter].includes(p.status));
    list = mkPostFilter === 'open' || mkPostFilter === 'planned'
      ? list.sort((a, b) => a.publish_at.localeCompare(b.publish_at))
      : list.sort((a, b) => b.publish_at.localeCompare(a.publish_at));
    if (!list.length) {
      const texts = {
        open: ['Nichts zu tun', mkCampaigns.length || mkPosts.length ? 'Alle Entwürfe sind bearbeitet. Neue entstehen jeden Morgen für laufende Kampagnen.' : 'Lege unter „Kampagnen“ ein Event an – dann entstehen hier täglich Post-Entwürfe zur Freigabe.'],
        planned: ['Nichts geplant', 'Freigegebene Posts erscheinen hier bis zur Veröffentlichung.'],
        published: ['Noch nichts veröffentlicht', ''],
        rejected: ['Nichts verworfen', ''],
      }[mkPostFilter];
      el.innerHTML = `<div class="empty-card"><div class="empty-card-icon">📭</div><strong>${escapeHtml(texts[0])}</strong><span>${escapeHtml(texts[1])}</span></div>`;
      return;
    }
    el.innerHTML = list.map(mkPostCard).join('');
  }

  async function mkPostAction(id, path, body) {
    const updated = await api(`/api/marketing/posts/${id}${path}`, { method: path ? 'POST' : 'PUT', body: JSON.stringify(body || {}) });
    mkPosts = mkPosts.map(p => (p.id === id ? { ...p, ...updated } : p));
    renderMkPosts();
    scheduleMkPoll();
    try { mkStatus = await api('/api/marketing/status'); renderMkStatus(); refreshMkBadge(); } catch (e) { /* egal */ }
    return updated;
  }

  document.getElementById('mk-posts').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-mk-act]');
    if (!btn) return;
    const card = btn.closest('[data-mk-post]');
    const id = +card.dataset.mkPost;
    const p = mkPosts.find(x => x.id === id);
    const act = btn.dataset.mkAct;
    try {
      if (act === 'copy') {
        try { await navigator.clipboard.writeText(p.caption || ''); toast('Text kopiert'); } catch (err) { prompt('Text:', p.caption || ''); }
        return;
      }
      if (act === 'redo') {
        const box = card.querySelector('[data-mk-redo]');
        box.classList.toggle('hidden');
        if (!box.classList.contains('hidden')) box.querySelector('textarea').focus();
        return;
      }
      btn.disabled = true;
      if (act === 'approve') {
        const caption = card.querySelector('[data-mk-caption]');
        if (caption && caption.value !== (p.caption || '')) await mkPostAction(id, '', { caption: caption.value });
        await mkPostAction(id, '/approve');
        toast(mkAccountOnline(p.account_id) ? 'Freigegeben – wird zur geplanten Zeit gepostet' : 'Freigegeben – dieses Konto ist nicht verbunden, bitte selbst posten');
      } else if (act === 'reject') {
        await mkPostAction(id, '/reject');
      } else if (act === 'unapprove') {
        await mkPostAction(id, '/unapprove');
      } else if (act === 'publish') {
        if (!confirm('Jetzt sofort veröffentlichen?')) { btn.disabled = false; return; }
        btn.textContent = 'Wird gepostet …';
        const r = await mkPostAction(id, '/publish-now');
        toast(r.status === 'published' ? 'Veröffentlicht 🎉' : 'Veröffentlichung fehlgeschlagen');
      } else if (act === 'manual') {
        await mkPostAction(id, '/mark-published');
      } else if (act === 'retry') {
        await mkPostAction(id, '/regenerate', {});
      } else if (act === 'revise' || act === 'renew') {
        const fb = card.querySelector('[data-mk-feedback]').value.trim();
        if (act === 'revise' && !fb) { alert('Bitte kurz beschreiben, was anders werden soll.'); btn.disabled = false; return; }
        await mkPostAction(id, '/regenerate', { feedback: fb, mode: act === 'renew' ? 'new' : 'revise' });
      } else if (act === 'delete') {
        if (!confirm('Diesen Eintrag löschen?')) { btn.disabled = false; return; }
        await api(`/api/marketing/posts/${id}`, { method: 'DELETE' });
        mkPosts = mkPosts.filter(x => x.id !== id);
        renderMkPosts();
      }
    } catch (err) {
      alert(err.message);
      btn.disabled = false;
    }
  });
  document.getElementById('mk-posts').addEventListener('change', async (e) => {
    const card = e.target.closest('[data-mk-post]');
    if (!card) return;
    const id = +card.dataset.mkPost;
    try {
      if (e.target.matches('[data-mk-caption]')) {
        await api(`/api/marketing/posts/${id}`, { method: 'PUT', body: JSON.stringify({ caption: e.target.value }) })
          .then(u => { mkPosts = mkPosts.map(p => (p.id === id ? { ...p, ...u } : p)); });
        toast('Text gespeichert');
      } else if (e.target.matches('[data-mk-plat]')) {
        const platforms = [...card.querySelectorAll('[data-mk-plat]:checked')].map(x => x.dataset.mkPlat);
        await api(`/api/marketing/posts/${id}`, { method: 'PUT', body: JSON.stringify({ platforms }) })
          .then(u => { mkPosts = mkPosts.map(p => (p.id === id ? { ...p, ...u } : p)); });
      }
    } catch (err) { alert(err.message); }
  });
  document.querySelectorAll('[data-mk-post-filter]').forEach(b => b.addEventListener('click', () => {
    mkPostFilter = b.dataset.mkPostFilter;
    renderMkPosts();
  }));

  // ---------- Kampagnen ----------
  async function loadMkCampaigns() {
    [mkCampaigns, mkPosts] = await Promise.all([api('/api/marketing/campaigns'), api('/api/marketing/posts')]);
    renderMkCampaigns();
    scheduleMkPoll();
  }

  function renderMkCampaigns() {
    const el = document.getElementById('mk-campaigns');
    if (!mkCampaigns.length) {
      el.innerHTML = '<div class="empty-card"><div class="empty-card-icon">📣</div><strong>Noch keine Kampagne</strong><span>Lege ein Event an, das beworben werden soll – am einfachsten direkt aus dem Kulturkalender.</span></div>';
      return;
    }
    const today = mkTodayIso();
    el.innerHTML = mkCampaigns.map(c => {
      const total = mkDaysBetween(c.start_date, c.event_date) + 1;
      const done = Math.min(Math.max(mkDaysBetween(c.start_date, today) + 1, 0), total);
      const past = c.event_date < today;
      const left = mkDaysBetween(today, c.event_date);
      const pc = c.post_counts || {};
      const posts = mkPosts.filter(p => p.campaign_id === c.id && p.status !== 'rejected').sort((a, b) => a.post_date.localeCompare(b.post_date));
      const state = past ? 'Beendet' : !c.active ? 'Pausiert' : c.start_date > today ? `Startet ${mkWeekday(c.start_date)}` : left === 0 ? 'Heute!' : `noch ${left} ${left === 1 ? 'Tag' : 'Tage'}`;
      return `
      <article class="mk-campaign ${past || !c.active ? 'is-inactive' : ''}" data-mk-campaign="${c.id}">
        <div class="mk-campaign-head">
          <div>
            <h4>${escapeHtml(c.title)}</h4>
            <div class="mk-campaign-meta">${escapeHtml(mkWeekday(c.event_date))}${c.event_time ? ` · ${escapeHtml(c.event_time)} Uhr` : ''}${c.location ? ` · ${escapeHtml(c.location)}` : ''}</div>
          </div>
          <span class="mk-badge ${past || !c.active ? '' : 'mk-badge-approved'}">${escapeHtml(state)}</span>
        </div>
        <div class="mk-progress"><span style="width:${total ? Math.round((done / total) * 100) : 0}%"></span></div>
        <div class="mk-campaign-meta">${c.account_handle || c.account_name ? `<strong>${escapeHtml(c.account_handle || c.account_name)}</strong> · ` : ''}Posts täglich ${escapeHtml(c.post_time)} Uhr ab ${escapeHtml(mkWeekday(c.start_date))} · ${c.post_kind === 'auto' ? 'Beitrag/Story' : c.post_kind === 'story' ? 'Story' : 'Beitrag'} · ${c.platforms.map(x => (x === 'instagram' ? 'Instagram' : 'Facebook')).join(' + ') || 'keine Plattform'}</div>
        <div class="mk-campaign-meta">${c.dropbox_folder ? `📁 ${escapeHtml(c.dropbox_folder)}` : '📁 kein Dropbox-Ordner'}${c.ticket_url ? ` · <a href="${escapeHtml(c.ticket_url)}" target="_blank" rel="noopener">Tickets ↗</a>` : ''}</div>
        <div class="mk-strip">${posts.map(p => `<span class="mk-strip-item status-${p.status}" title="${escapeHtml(mkWeekday(p.post_date))}: ${escapeHtml(MK_STATUS_LABELS[p.status])}${p.angle ? ' – ' + escapeHtml(p.angle) : ''}">${p.image_file ? `<img src="${mkFile(p.image_file)}" alt="" loading="lazy">` : p.status === 'generating' ? '…' : p.media_type === 'video' ? '▶' : '·'}</span>`).join('')}</div>
        <div class="mk-campaign-meta">${pc.pending ? `<strong class="mk-warn">${pc.pending} zur Freigabe</strong> · ` : ''}${pc.approved ? `${pc.approved} geplant · ` : ''}${pc.published || 0} veröffentlicht</div>
        <div class="mk-campaign-actions">
          ${!past ? '<button type="button" class="secondary" data-mk-cact="generate">Entwurf erzeugen</button>' : ''}
          <button type="button" class="ghost" data-mk-cact="edit">Bearbeiten</button>
          ${!past ? `<button type="button" class="ghost" data-mk-cact="toggle">${c.active ? 'Pausieren' : 'Fortsetzen'}</button>` : ''}
          <button type="button" class="ghost" data-mk-cact="delete">Löschen</button>
        </div>
      </article>`;
    }).join('');
  }

  document.getElementById('mk-campaigns').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-mk-cact]');
    if (!btn) return;
    const c = mkCampaigns.find(x => x.id === +btn.closest('[data-mk-campaign]').dataset.mkCampaign);
    const act = btn.dataset.mkCact;
    try {
      if (act === 'edit') return openMkCampaign(c);
      if (act === 'generate') {
        const hint = prompt('Entwurf für den nächsten freien Tag erzeugen.\nOptional: besonderer Wunsch für diesen Post?', '');
        if (hint === null) return;
        btn.disabled = true;
        await api(`/api/marketing/campaigns/${c.id}/generate`, { method: 'POST', body: JSON.stringify({ hint }) });
        toast('Entwurf wird gestaltet – er erscheint unter „Freigabe“');
        return loadMkCampaigns();
      }
      if (act === 'toggle') {
        await api(`/api/marketing/campaigns/${c.id}`, { method: 'PUT', body: JSON.stringify({ active: !c.active }) });
        return loadMkCampaigns();
      }
      if (act === 'delete') {
        if (!confirm(`Kampagne „${c.title}“ mit allen Entwürfen löschen? Bereits veröffentlichte Posts bleiben auf Instagram/Facebook bestehen.`)) return;
        await api(`/api/marketing/campaigns/${c.id}`, { method: 'DELETE' });
        return loadMkCampaigns();
      }
    } catch (err) {
      alert(err.message);
      btn.disabled = false;
    }
  });

  function mkCampaignStartHint() {
    const date = document.getElementById('mk-c-date').value;
    const days = +document.getElementById('mk-c-days').value || 0;
    const el = document.getElementById('mk-c-start-hint');
    if (!date) { el.textContent = ''; return; }
    let start = mkAddDays(date, -days);
    const today = mkTodayIso();
    el.textContent = start < today ? `Start heute, ${mkDaysBetween(today, date) + 1} Posts` : `Start ${mkWeekday(start)}, ${days + 1} Posts`;
  }
  ['mk-c-date', 'mk-c-days'].forEach(id => document.getElementById(id).addEventListener('input', mkCampaignStartHint));

  async function mkFolderCount(pathValue) {
    const el = document.getElementById('mk-c-folder-count');
    if (!pathValue) { el.textContent = ''; return; }
    el.textContent = 'Zähle Medien …';
    try {
      const r = await api(`/api/marketing/dropbox/count?path=${encodeURIComponent(pathValue)}`);
      el.textContent = `${r.images} Fotos, ${r.videos} Videos gefunden`;
    } catch (err) { el.textContent = err.message; }
  }
  document.getElementById('mk-c-folder').addEventListener('change', (e) => mkFolderCount(e.target.value.trim()));

  async function openMkCampaign(c) {
    mkEditingCampaign = c || null;
    const f = (id) => document.getElementById(id);
    f('mk-campaign-title').textContent = c ? 'Kampagne bearbeiten' : 'Neue Kampagne';
    f('mk-campaign-save').textContent = c ? 'Speichern' : 'Kampagne starten';
    f('mk-campaign-error').classList.add('hidden');
    f('mk-kk-wrap').classList.toggle('hidden', !!c);
    f('mk-c-active-wrap').classList.toggle('hidden', !c);
    f('mk-c-title').value = c ? c.title : '';
    f('mk-c-date').value = c ? c.event_date : '';
    f('mk-c-time').value = c ? (c.event_time || '') : '';
    f('mk-c-location').value = c ? (c.location || '') : '';
    f('mk-c-ticket').value = c ? (c.ticket_url || '') : '';
    f('mk-c-price').value = c ? (c.price || '') : '';
    f('mk-c-desc').value = c ? (c.description || '') : '';
    f('mk-c-folder').value = c ? (c.dropbox_folder || '') : '';
    f('mk-c-days').value = c ? Math.max(mkDaysBetween(c.start_date, c.event_date), 1) : 14;
    f('mk-c-posttime').value = c ? c.post_time : ((mkSettingsCache && mkSettingsCache.default_post_time) || '18:00');
    f('mk-c-kind').value = c ? c.post_kind : 'auto';
    f('mk-c-ig').checked = c ? c.platforms.includes('instagram') : true;
    f('mk-c-fb').checked = c ? c.platforms.includes('facebook') : true;
    f('mk-c-style').value = c ? (c.style_brief || '') : '';
    f('mk-c-notes').value = c ? (c.notes || '') : '';
    f('mk-c-active').checked = c ? !!c.active : true;
    const accs = (mkStatus && mkStatus.accounts) || [];
    f('mk-c-account').innerHTML = accs.map(a => `<option value="${a.id}">${escapeHtml(a.name)}${a.handle ? ` (${escapeHtml(a.handle)})` : ''}</option>`).join('');
    f('mk-c-account').value = c && c.account_id ? c.account_id : (mkLastAccount && accs.some(a => a.id === mkLastAccount) ? mkLastAccount : (accs[0] || {}).id || '');
    if (!c) mkDefaultPlatforms();
    f('mk-campaign-form').dataset.kkId = c && c.kk_id ? c.kk_id : '';
    f('mk-campaign-form').dataset.kkImage = c && c.kk_image_url ? c.kk_image_url : '';
    mkCampaignStartHint();
    mkFolderCount(f('mk-c-folder').value.trim());
    document.getElementById('mk-campaign-overlay').classList.remove('hidden');
    if (!c) await mkLoadKkEvents();
  }

  // Kulturkalender-Termine passend zum gewählten Konto (Filter „Veranstalter“)
  async function mkLoadKkEvents() {
    const sel = document.getElementById('mk-kk-select');
    const accountId = document.getElementById('mk-c-account').value;
    const acc = ((mkStatus && mkStatus.accounts) || []).find(a => String(a.id) === String(accountId));
    if (!acc || !acc.kk_filter) { mkKkEvents = []; sel.innerHTML = '<option value="">Kein Veranstalter-Filter für dieses Konto – bitte unten eintragen</option>'; return; }
    sel.innerHTML = '<option value="">– wird geladen –</option>';
    try { mkKkEvents = await api(`/api/marketing/kk-events?account_id=${encodeURIComponent(accountId)}`); } catch (err) { mkKkEvents = []; sel.innerHTML = `<option value="">${escapeHtml(err.message)}</option>`; return; }
    if (document.getElementById('mk-c-account').value !== accountId) return;
    sel.innerHTML = `<option value="">${mkKkEvents.length ? '– Event wählen oder unten selbst eintragen –' : 'Keine kommenden Events gefunden – bitte unten eintragen'}</option>` +
      mkKkEvents.map((ev, i) => `<option value="${i}">${escapeHtml(fmtDateDE(ev.event_date))} · ${escapeHtml(ev.title)}</option>`).join('');
  }
  // Neue Kampagne: nur die Plattformen vorbelegen, die beim Konto verbunden sind
  function mkDefaultPlatforms() {
    const acc = mkAccounts().find(a => String(a.id) === document.getElementById('mk-c-account').value);
    if (!acc || (!acc.status.instagram && !acc.status.facebook)) return;
    document.getElementById('mk-c-ig').checked = acc.status.instagram;
    document.getElementById('mk-c-fb').checked = acc.status.facebook;
  }
  document.getElementById('mk-c-account').addEventListener('change', () => { if (!mkEditingCampaign) { mkLoadKkEvents(); mkDefaultPlatforms(); } });

  document.getElementById('mk-kk-select').addEventListener('change', (e) => {
    const ev = mkKkEvents && mkKkEvents[+e.target.value];
    if (!ev || e.target.value === '') return;
    const f = (id) => document.getElementById(id);
    f('mk-c-title').value = ev.title;
    f('mk-c-date').value = ev.event_date;
    f('mk-c-time').value = ev.event_time || '';
    f('mk-c-location').value = ev.location || '';
    f('mk-c-ticket').value = ev.ticket_url || '';
    f('mk-c-price').value = ev.price || '';
    f('mk-c-desc').value = ev.description || '';
    f('mk-campaign-form').dataset.kkId = ev.kk_id;
    f('mk-campaign-form').dataset.kkImage = ev.kk_image_url || '';
    mkCampaignStartHint();
  });

  document.getElementById('mk-campaign-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = (id) => document.getElementById(id);
    const date = f('mk-c-date').value;
    const days = Math.max(+f('mk-c-days').value || 1, 1);
    let start = mkAddDays(date, -days);
    if (!mkEditingCampaign && start < mkTodayIso()) start = mkTodayIso();
    if (mkEditingCampaign && start < mkEditingCampaign.start_date && mkEditingCampaign.start_date <= mkTodayIso()) start = start < mkTodayIso() ? mkEditingCampaign.start_date : start;
    const payload = {
      account_id: +f('mk-c-account').value || null,
      title: f('mk-c-title').value, event_date: date, event_time: f('mk-c-time').value, location: f('mk-c-location').value,
      ticket_url: f('mk-c-ticket').value, price: f('mk-c-price').value, description: f('mk-c-desc').value,
      dropbox_folder: f('mk-c-folder').value, start_date: start, post_time: f('mk-c-posttime').value, post_kind: f('mk-c-kind').value,
      platforms: [f('mk-c-ig').checked && 'instagram', f('mk-c-fb').checked && 'facebook'].filter(Boolean),
      style_brief: f('mk-c-style').value, notes: f('mk-c-notes').value,
      kk_id: f('mk-campaign-form').dataset.kkId || null, kk_image_url: f('mk-campaign-form').dataset.kkImage || '',
    };
    if (mkEditingCampaign) payload.active = f('mk-c-active').checked;
    const btn = f('mk-campaign-save');
    btn.disabled = true;
    try {
      if (mkEditingCampaign) await api(`/api/marketing/campaigns/${mkEditingCampaign.id}`, { method: 'PUT', body: JSON.stringify(payload) });
      else {
        mkLastAccount = payload.account_id;
        await api('/api/marketing/campaigns', { method: 'POST', body: JSON.stringify(payload) });
        toast('Kampagne gestartet – der erste Entwurf wird gerade gestaltet');
      }
      document.getElementById('mk-campaign-overlay').classList.add('hidden');
      await loadMkCampaigns();
    } catch (err) {
      f('mk-campaign-error').textContent = err.message;
      f('mk-campaign-error').classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  });
  document.getElementById('mk-new-campaign').addEventListener('click', () => openMkCampaign(null));

  // ---------- Dropbox-Auswahl ----------
  // mode: 'folder' (Ordner wählen), 'file' (eine Datei), 'files' (mehrere Fotos)
  let mkPicker = null;
  function openMkPicker(mode, startPath, onDone, preselected) {
    mkPicker = { mode, path: null, onDone, selected: new Set(preselected || []) };
    document.getElementById('mk-picker-title').textContent = mode === 'folder' ? 'Ordner wählen' : mode === 'file' ? 'Datei wählen' : 'Fotos wählen';
    document.getElementById('mk-picker-ok').textContent = mode === 'folder' ? 'Diesen Ordner wählen' : 'Übernehmen';
    document.getElementById('mk-picker-ok').classList.toggle('hidden', mode === 'file');
    document.getElementById('mk-picker-overlay').classList.remove('hidden');
    let start = startPath || '';
    if (start && mode !== 'folder') start = start.split('/').slice(0, -1).join('/');
    mkPickerGo(start || (mkStatus && mkStatus.dropbox_root) || '');
  }
  async function mkPickerGo(p) {
    const list = document.getElementById('mk-picker-list');
    list.innerHTML = '<div class="empty-state">Lade …</div>';
    let data;
    try { data = await api(`/api/marketing/dropbox/list?path=${encodeURIComponent(p)}`); } catch (err) {
      list.innerHTML = `<div class="mk-error">${escapeHtml(err.message)}</div>`;
      if (p) list.innerHTML += '<button type="button" class="ghost" data-mk-pick-path="">Zum Anfang</button>';
      return;
    }
    mkPicker.path = data.path;
    const parts = data.path.split('/').filter(Boolean);
    document.getElementById('mk-picker-crumbs').innerHTML = `<button type="button" class="ghost" data-mk-pick-path="">Dropbox</button>` +
      parts.map((seg, i) => `<span>›</span><button type="button" class="ghost" data-mk-pick-path="${escapeHtml('/' + parts.slice(0, i + 1).join('/'))}">${escapeHtml(seg)}</button>`).join('');
    const folders = data.entries.filter(x => x.type === 'folder');
    const files = data.entries.filter(x => x.type === 'file' && (mkPicker.mode === 'folder' || x.media === 'image'));
    list.innerHTML = folders.map(x => `<button type="button" class="mk-pick-folder" data-mk-pick-path="${escapeHtml(x.path)}">📁 ${escapeHtml(x.name)}</button>`).join('') +
      (files.length ? `<div class="mk-pick-grid">${files.slice(0, 300).map(x => `
        <button type="button" class="mk-pick-file ${mkPicker.selected.has(x.path) ? 'selected' : ''} ${mkPicker.mode === 'folder' ? 'is-static' : ''}" data-mk-pick-file="${escapeHtml(x.path)}" title="${escapeHtml(x.name)}">
          <img src="/api/marketing/dropbox/thumb?path=${encodeURIComponent(x.path)}" alt="" loading="lazy">
          ${x.media === 'video' ? '<span class="mk-pick-video">▶</span>' : ''}
          <span class="mk-pick-name">${escapeHtml(x.name)}</span>
        </button>`).join('')}</div>` : '') +
      (!folders.length && !files.length ? '<div class="empty-state">Dieser Ordner ist leer.</div>' : '');
    mkPickerHint();
  }
  function mkPickerHint() {
    const el = document.getElementById('mk-picker-hint');
    el.textContent = mkPicker.mode === 'files' ? `${mkPicker.selected.size} ausgewählt` : '';
  }
  document.getElementById('mk-picker-overlay').addEventListener('click', (e) => {
    const nav = e.target.closest('[data-mk-pick-path]');
    if (nav) return mkPickerGo(nav.dataset.mkPickPath);
    const file = e.target.closest('[data-mk-pick-file]');
    if (file && mkPicker.mode !== 'folder') {
      const p = file.dataset.mkPickFile;
      if (mkPicker.mode === 'file') {
        document.getElementById('mk-picker-overlay').classList.add('hidden');
        return mkPicker.onDone(p);
      }
      if (mkPicker.selected.has(p)) mkPicker.selected.delete(p);
      else if (mkPicker.selected.size < 8) mkPicker.selected.add(p);
      else toast('Maximal 8 Fotos');
      file.classList.toggle('selected', mkPicker.selected.has(p));
      mkPickerHint();
    }
  });
  document.getElementById('mk-picker-ok').addEventListener('click', () => {
    document.getElementById('mk-picker-overlay').classList.add('hidden');
    mkPicker.onDone(mkPicker.mode === 'folder' ? mkPicker.path : [...mkPicker.selected]);
  });
  document.addEventListener('click', (e) => {
    const folderBtn = e.target.closest('[data-mk-pick-folder]');
    if (folderBtn) {
      const input = document.getElementById(folderBtn.dataset.mkPickFolder);
      openMkPicker('folder', input.value.trim(), (p) => { input.value = p; input.dispatchEvent(new Event('change')); });
    }
    const fileBtn = e.target.closest('[data-mk-pick-input]');
    if (fileBtn) {
      const input = document.getElementById(fileBtn.dataset.mkPickInput);
      openMkPicker('file', input.value.trim(), (p) => { input.value = p; });
    }
    if (e.target.closest('[data-mk-close]')) e.target.closest('.modal-overlay').classList.add('hidden');
    const go = e.target.closest('[data-mk-goto]');
    if (go) setMkMode(go.dataset.mkGoto);
  });

  // ---------- Grafik & Druck ----------
  async function loadMkDesigns() {
    [mkDesigns, mkPresets, mkCampaigns] = await Promise.all([api('/api/marketing/designs'), api('/api/marketing/presets'), api('/api/marketing/campaigns')]);
    renderMkDesigns();
    if (mkOpenDesignId) renderMkDesignDetail();
    scheduleMkPoll();
  }

  function renderMkDesigns() {
    const el = document.getElementById('mk-designs');
    if (!mkDesigns.length) {
      el.innerHTML = '<div class="empty-card"><div class="empty-card-icon">🎨</div><strong>Noch keine Grafik</strong><span>Lege ein Plakat, einen Flyer oder ein Bauzaunbanner an – die KI gestaltet es im passenden Druckformat.</span></div>';
      return;
    }
    el.innerHTML = mkDesigns.map(d => {
      const v = d.versions[0];
      return `
      <button type="button" class="mk-design-tile ${mkOpenDesignId === d.id ? 'active' : ''}" data-mk-design="${d.id}">
        <span class="mk-design-thumb">${d.status === 'generating' ? '<span class="finder-spinner"></span>' : v ? `<img src="${mkFile(v.preview_file)}" alt="" loading="lazy">` : '<span>Noch kein Entwurf</span>'}</span>
        <strong>${escapeHtml(d.title)}</strong>
        <span class="mk-design-sub">${escapeHtml(d.format.name)} · ${d.versions.length} ${d.versions.length === 1 ? 'Fassung' : 'Fassungen'}${d.status === 'error' ? ' · <em class="mk-warn">Fehler</em>' : ''}</span>
      </button>`;
    }).join('');
  }

  function renderMkDesignDetail() {
    const el = document.getElementById('mk-design-detail');
    const d = mkDesigns.find(x => x.id === mkOpenDesignId);
    if (!d) { el.classList.add('hidden'); mkOpenDesignId = null; return; }
    el.classList.remove('hidden');
    const f = d.format;
    const campaign = mkCampaigns.find(c => c.id === d.campaign_id);
    el.innerHTML = `
      <div class="card mk-design-card">
        <div class="section-card-head">
          <div>
            <h3>${escapeHtml(d.title)}</h3>
            <div class="mk-campaign-meta">${escapeHtml(f.name)} · Endformat ${f.width_mm} × ${f.height_mm} mm · Beschnitt ${f.bleed_mm} mm · Datenformat ${f.width_mm + 2 * f.bleed_mm} × ${f.height_mm + 2 * f.bleed_mm} mm${campaign ? ` · ${escapeHtml(campaign.title)}` : ''}</div>
          </div>
          <div class="mk-campaign-actions">
            <button type="button" class="ghost" data-mk-dact="edit">Angaben bearbeiten</button>
            <button type="button" class="ghost" data-mk-dact="delete">Löschen</button>
            <button type="button" class="secondary" data-mk-dact="close">Schließen</button>
          </div>
        </div>
        ${d.status === 'generating' ? '<div class="finder-running"><span class="finder-spinner"></span><div><strong>Die KI gestaltet …</strong><span>Entwurf, Selbstkontrolle und Feinschliff dauern meist 3–6 Minuten.</span></div></div>' : ''}
        ${d.status === 'error' ? `<div class="mk-error">${escapeHtml(d.error || 'Fehler')}</div>` : ''}
        ${!d.versions.length && d.status !== 'generating' ? '<div class="form-actions"><button type="button" data-mk-dact="generate">Jetzt gestalten</button></div>' : ''}
        <div class="mk-versions">
          ${d.versions.map((v, i) => `
            <div class="mk-version" data-mk-version="${v.id}">
              <a href="${mkFile(v.preview_file)}" target="_blank" rel="noopener" class="mk-version-img"><img src="${mkFile(v.preview_file)}" alt="Fassung ${d.versions.length - i}" loading="lazy"></a>
              <div class="mk-version-body">
                <div class="mk-post-head"><strong>Fassung ${d.versions.length - i}${i === 0 ? ' (neueste)' : ''}</strong><span class="hint">${escapeHtml(finderDate(v.created_at))}</span></div>
                ${v.feedback ? `<div class="mk-notes">✏️ ${escapeHtml(v.feedback)}</div>` : ''}
                ${v.notes ? `<div class="mk-notes">💡 ${escapeHtml(v.notes)}</div>` : ''}
                <div class="mk-post-actions">
                  <a class="ghost-link" href="/api/marketing/designs/${d.id}/versions/${v.id}/pdf" data-mk-pdf>Druck-PDF</a>
                  <a class="ghost-link" href="${mkFile(v.preview_file)}" download="${escapeHtml(d.title)}.jpg">Vorschau-JPG</a>
                  <button type="button" class="ghost" data-mk-dact="delversion">Löschen</button>
                </div>
                <textarea rows="2" data-mk-vfeedback placeholder="Änderungswünsche zu dieser Fassung, z.B. „Datum größer“, „anderes Foto“, „Sponsorenleiste unten“"></textarea>
                <div class="mk-redo-actions">
                  <button type="button" data-mk-dact="revise" ${d.status === 'generating' ? 'disabled' : ''}>Diese Fassung anpassen</button>
                  <button type="button" class="secondary" data-mk-dact="new" ${d.status === 'generating' ? 'disabled' : ''}>Ganz neu kreieren</button>
                </div>
              </div>
            </div>`).join('')}
        </div>
        <p class="hint">Die PDF hat das Datenformat inkl. Beschnitt, Texte sind als Vektorpfade eingebettet (keine Schriftprobleme). Die PDF wird für den Druck in CMYK umgerechnet – sehr leuchtende Bildschirmfarben wirken gedruckt etwas matter. Beim Hochladen prüft der Flyeralarm-Datencheck die Datei noch einmal.</p>
      </div>`;
  }

  document.getElementById('mk-designs').addEventListener('click', (e) => {
    const t = e.target.closest('[data-mk-design]');
    if (!t) return;
    mkOpenDesignId = +t.dataset.mkDesign;
    renderMkDesigns();
    renderMkDesignDetail();
    document.getElementById('mk-design-detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  document.getElementById('mk-design-detail').addEventListener('click', async (e) => {
    const pdf = e.target.closest('[data-mk-pdf]');
    if (pdf) { toast('PDF wird erstellt …'); return; }
    const btn = e.target.closest('[data-mk-dact]');
    if (!btn) return;
    const d = mkDesigns.find(x => x.id === mkOpenDesignId);
    const act = btn.dataset.mkDact;
    const vEl = btn.closest('[data-mk-version]');
    try {
      if (act === 'close') { mkOpenDesignId = null; renderMkDesigns(); return renderMkDesignDetail(); }
      if (act === 'edit') return openMkDesign(d);
      if (act === 'delete') {
        if (!confirm(`Grafik „${d.title}“ mit allen Fassungen löschen?`)) return;
        await api(`/api/marketing/designs/${d.id}`, { method: 'DELETE' });
        mkOpenDesignId = null;
        return loadMkDesigns();
      }
      if (act === 'delversion') {
        if (!confirm('Diese Fassung löschen?')) return;
        await api(`/api/marketing/designs/${d.id}/versions/${vEl.dataset.mkVersion}`, { method: 'DELETE' });
        return loadMkDesigns();
      }
      let body = {};
      if (act === 'revise') {
        const fb = vEl.querySelector('[data-mk-vfeedback]').value.trim();
        if (!fb) return alert('Bitte beschreiben, was angepasst werden soll.');
        body = { feedback: fb, base_version_id: +vEl.dataset.mkVersion };
      } else if (act === 'new') {
        body = { feedback: vEl ? vEl.querySelector('[data-mk-vfeedback]').value.trim() : '' };
      }
      btn.disabled = true;
      await api(`/api/marketing/designs/${d.id}/generate`, { method: 'POST', body: JSON.stringify(body) });
      await loadMkDesigns();
    } catch (err) {
      alert(err.message);
      btn.disabled = false;
    }
  });

  function renderMkDesignMedia() {
    document.getElementById('mk-d-media').innerHTML = mkDesignMedia.map(p => `
      <span class="mk-media-chip" title="${escapeHtml(p)}"><img src="/api/marketing/dropbox/thumb?path=${encodeURIComponent(p)}" alt=""><button type="button" class="icon-btn" data-mk-unpick="${escapeHtml(p)}">✕</button></span>`).join('') ||
      '<span class="hint">Keine Fotos gewählt – dann wird das Kulturkalender-Bild der Kampagne genutzt oder rein grafisch gestaltet.</span>';
  }
  document.getElementById('mk-d-media').addEventListener('click', (e) => {
    const b = e.target.closest('[data-mk-unpick]');
    if (!b) return;
    mkDesignMedia = mkDesignMedia.filter(p => p !== b.dataset.mkUnpick);
    renderMkDesignMedia();
  });
  document.getElementById('mk-d-add-media').addEventListener('click', () => {
    const campaign = mkCampaigns.find(c => c.id === +document.getElementById('mk-d-campaign').value);
    const start = mkDesignMedia[0] ? mkDesignMedia[0] : (campaign && campaign.dropbox_folder ? campaign.dropbox_folder + '/x' : '');
    openMkPicker('files', start, (paths) => { mkDesignMedia = paths; renderMkDesignMedia(); }, mkDesignMedia);
  });

  function openMkDesign(d) {
    mkEditingDesign = d || null;
    const f = (id) => document.getElementById(id);
    f('mk-design-title').textContent = d ? 'Grafik bearbeiten' : 'Neue Grafik';
    f('mk-design-save').textContent = d ? 'Speichern' : 'Speichern & gestalten';
    f('mk-design-error').classList.add('hidden');
    f('mk-d-title').value = d ? d.title : '';
    const cats = [...new Set(mkPresets.map(p => p.category))];
    f('mk-d-preset').innerHTML = cats.map(cat => `<optgroup label="${escapeHtml(cat)}">${mkPresets.filter(p => p.category === cat).map(p =>
      `<option value="${p.id}">${escapeHtml(p.name)} (${p.width_mm} × ${p.height_mm} mm)</option>`).join('')}</optgroup>`).join('');
    if (d && d.preset_id) f('mk-d-preset').value = d.preset_id;
    f('mk-d-campaign').innerHTML = '<option value="">– keine –</option>' + mkCampaigns.map(c => `<option value="${c.id}">${escapeHtml(c.title)} (${escapeHtml(fmtDateDE(c.event_date))})</option>`).join('');
    f('mk-d-campaign').value = d && d.campaign_id ? d.campaign_id : '';
    f('mk-d-content').value = d ? (d.content || '') : '';
    f('mk-d-brief').value = d ? (d.brief || '') : '';
    mkDesignMedia = d ? d.media.slice() : [];
    renderMkDesignMedia();
    document.getElementById('mk-design-overlay').classList.remove('hidden');
  }
  document.getElementById('mk-new-design').addEventListener('click', () => openMkDesign(null));
  document.getElementById('mk-d-campaign').addEventListener('change', (e) => {
    const c = mkCampaigns.find(x => x.id === +e.target.value);
    const content = document.getElementById('mk-d-content');
    if (c && !content.value.trim()) {
      content.value = [c.title, `${fmtDateDE(c.event_date)}${c.event_time ? `, ${c.event_time} Uhr` : ''}`, c.location, c.price, c.ticket_url ? `Tickets: ${c.ticket_url}` : ''].filter(Boolean).join('\n');
    }
  });

  document.getElementById('mk-design-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = (id) => document.getElementById(id);
    const payload = {
      title: f('mk-d-title').value, preset_id: +f('mk-d-preset').value, campaign_id: f('mk-d-campaign').value || null,
      content: f('mk-d-content').value, brief: f('mk-d-brief').value, media: mkDesignMedia,
    };
    const btn = f('mk-design-save');
    btn.disabled = true;
    try {
      let d;
      if (mkEditingDesign) {
        const formatChanged = mkEditingDesign.preset_id !== payload.preset_id;
        d = await api(`/api/marketing/designs/${mkEditingDesign.id}`, { method: 'PUT', body: JSON.stringify(payload) });
        if (formatChanged && d.versions.length && confirm('Format geändert – jetzt eine neue Fassung im neuen Format gestalten?')) {
          await api(`/api/marketing/designs/${d.id}/generate`, { method: 'POST', body: JSON.stringify({ feedback: 'Neues Format – Gestaltung an das neue Seitenverhältnis anpassen.', base_version_id: d.versions[0].id }) });
        }
      } else {
        d = await api('/api/marketing/designs', { method: 'POST', body: JSON.stringify(payload) });
        await api(`/api/marketing/designs/${d.id}/generate`, { method: 'POST', body: '{}' });
      }
      mkOpenDesignId = d.id;
      document.getElementById('mk-design-overlay').classList.add('hidden');
      await loadMkDesigns();
    } catch (err) {
      f('mk-design-error').textContent = err.message;
      f('mk-design-error').classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  });

  // ---------- Einstellungen ----------
  let mkSettingsCache = null;
  async function loadMkSettings() {
    const [settings, presets] = await Promise.all([api('/api/marketing/settings'), api('/api/marketing/presets')]);
    mkSettingsCache = settings;
    mkPresets = presets;
    document.getElementById('mk-set-time').value = settings.default_post_time || '18:00';
    renderMkPresets();
    renderMkConnections();
    renderMkAccounts();
  }

  function renderMkConnections() {
    const s = mkStatus || { ai: false, dropbox: false };
    const row = (ok, label, detail) => `<div class="mk-conn ${ok ? 'ok' : 'off'}"><span class="mk-conn-dot"></span><div><strong>${escapeHtml(label)}</strong><span>${detail}</span></div></div>`;
    document.getElementById('mk-connections').innerHTML =
      row(s.ai, 'KI-Gestaltung (Claude)', s.ai ? 'bereit' : 'ANTHROPIC_API_KEY fehlt') +
      row(s.dropbox, 'Dropbox', s.dropbox ? `verbunden${s.dropbox_root ? ` · Startordner ${escapeHtml(s.dropbox_root)}` : ''}` : 'DROPBOX_APP_KEY / _SECRET / _REFRESH_TOKEN fehlen') +
      row(s.oauth, 'Meta-App (für „Mit Facebook verbinden“)', s.oauth ? 'eingerichtet' : 'META_APP_ID / META_APP_SECRET fehlen – Konten können trotzdem per Token verbunden werden');
  }

  // ---------- Konten ----------
  let mkLastAccount = null;
  let mkEditingAccount = null;
  let mkTokenAccount = null;
  let mkLinkKey = null;
  let mkLinkOptions = [];
  const mkAccounts = () => (mkStatus && mkStatus.accounts) || [];
  function mkAccountOnline(id) {
    const accs = mkAccounts();
    const a = accs.find(x => x.id === id) || (id ? null : accs[0]);
    return !!(a && (a.status.instagram || a.status.facebook));
  }

  function renderMkAccounts(checks) {
    const s = mkStatus || {};
    document.getElementById('mk-fb-connect').classList.toggle('hidden', !s.oauth);
    const el = document.getElementById('mk-accounts');
    const accs = mkAccounts();
    if (!accs.length) { el.innerHTML = '<p class="hint">Noch keine Konten.</p>'; return; }
    el.innerHTML = accs.map(a => {
      const chk = (checks || {})[a.id] || {};
      const row = (ok, label, detail) => `<div class="mk-conn ${ok ? 'ok' : 'off'}"><span class="mk-conn-dot"></span><div><strong>${escapeHtml(label)}</strong><span>${detail}</span></div></div>`;
      const ig = a.status.instagram
        ? row(!chk.instagramError, 'Instagram', chk.instagramError ? escapeHtml(chk.instagramError) : `verbunden als ${escapeHtml(chk.instagram || (a.ig_username ? '@' + a.ig_username : 'Instagram-Konto'))}${a.token_kind === 'instagram' && a.token_expires ? ` · Token bis ${escapeHtml(finderDate(a.token_expires))}, wird automatisch verlängert` : ''}`)
        : row(false, 'Instagram', 'nicht verbunden');
      const fb = a.status.facebook
        ? row(!chk.facebookError, 'Facebook', chk.facebookError ? escapeHtml(chk.facebookError) : `Seite „${escapeHtml(chk.facebook || a.fb_page_name || '')}“`)
        : row(false, 'Facebook', a.token_kind === 'instagram' ? 'nicht verbunden (Instagram-Login ohne Facebook-Seite)' : 'nicht verbunden');
      return `<div class="mk-account" data-mk-account="${a.id}">
        <div class="mk-account-main">
          <strong>${escapeHtml(a.name)}${a.handle ? ` <span class="mk-tag mk-tag-soft">${escapeHtml(a.handle)}</span>` : ''}</strong>
          ${a.about ? `<p class="hint">${escapeHtml(a.about)}</p>` : ''}
          ${!a.brand || !a.logo_path ? `<p class="hint">⚠️ ${[!a.brand && 'Markenvorgaben', !a.logo_path && 'Logo'].filter(Boolean).join(' und ')} noch nicht eingetragen</p>` : ''}
          ${ig}${fb}
        </div>
        <div class="mk-account-actions">
          <button type="button" class="secondary" data-mk-aact="edit">Bearbeiten</button>
          <button type="button" class="ghost" data-mk-aact="token">${a.connected ? 'Neu verbinden' : 'Token einfügen'}</button>
          ${a.connected ? '<button type="button" class="ghost" data-mk-aact="check">Prüfen</button><button type="button" class="ghost" data-mk-aact="disconnect">Trennen</button>' : ''}
        </div>
      </div>`;
    }).join('');
  }

  async function mkRefreshStatus() {
    try { mkStatus = await api('/api/marketing/status'); } catch (e) { /* egal */ }
    renderMkStatus();
  }

  document.getElementById('mk-accounts').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-mk-aact]');
    if (!btn) return;
    const a = mkAccounts().find(x => x.id === +btn.closest('[data-mk-account]').dataset.mkAccount);
    if (!a) return;
    const act = btn.dataset.mkAact;
    if (act === 'edit') openMkAccount(a);
    if (act === 'token') openMkToken(a);
    if (act === 'check') {
      btn.disabled = true;
      try { renderMkAccounts({ [a.id]: await api(`/api/marketing/accounts/${a.id}/check`) }); toast('Verbindung geprüft'); } catch (err) { alert(err.message); } finally { btn.disabled = false; }
    }
    if (act === 'disconnect') {
      if (!confirm(`Verbindung von ${a.handle || a.name} zu Instagram/Facebook trennen?`)) return;
      await api(`/api/marketing/accounts/${a.id}/disconnect`, { method: 'POST' });
      await mkRefreshStatus();
      renderMkAccounts();
    }
  });

  function openMkAccount(a) {
    mkEditingAccount = a || null;
    const f = (id) => document.getElementById(id);
    f('mk-account-title').textContent = a ? `Konto ${a.name}` : 'Neues Konto';
    f('mk-a-name').value = a ? a.name : '';
    f('mk-a-handle').value = a ? (a.handle || '') : '';
    f('mk-a-about').value = a ? (a.about || '') : '';
    f('mk-a-brand').value = a ? (a.brand || '') : '';
    f('mk-a-logo').value = a ? (a.logo_path || '') : '';
    f('mk-a-hashtags').value = a ? (a.hashtags || '') : '';
    f('mk-a-website').value = a ? (a.website || '') : '';
    f('mk-a-kk').value = a ? (a.kk_filter || '') : '';
    f('mk-a-delete').classList.toggle('hidden', !a);
    f('mk-account-error').classList.add('hidden');
    document.getElementById('mk-account-overlay').classList.remove('hidden');
  }
  document.getElementById('mk-new-account').addEventListener('click', () => openMkAccount(null));
  document.getElementById('mk-account-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = (id) => document.getElementById(id);
    const payload = {
      name: f('mk-a-name').value, handle: f('mk-a-handle').value, about: f('mk-a-about').value, brand: f('mk-a-brand').value,
      logo_path: f('mk-a-logo').value, hashtags: f('mk-a-hashtags').value, website: f('mk-a-website').value, kk_filter: f('mk-a-kk').value,
    };
    try {
      let id = mkEditingAccount && mkEditingAccount.id;
      if (!id) id = (await api('/api/marketing/accounts', { method: 'POST', body: JSON.stringify({ name: payload.name }) })).id;
      await api(`/api/marketing/accounts/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
      document.getElementById('mk-account-overlay').classList.add('hidden');
      mkKkEvents = null;
      await mkRefreshStatus();
      renderMkAccounts();
      toast('Konto gespeichert');
    } catch (err) {
      f('mk-account-error').textContent = err.message;
      f('mk-account-error').classList.remove('hidden');
    }
  });
  document.getElementById('mk-a-delete').addEventListener('click', async () => {
    const a = mkEditingAccount;
    if (!a || !confirm(`Konto „${a.name}“ löschen?`)) return;
    try {
      await api(`/api/marketing/accounts/${a.id}`, { method: 'DELETE' });
      document.getElementById('mk-account-overlay').classList.add('hidden');
      await mkRefreshStatus();
      renderMkAccounts();
    } catch (err) { alert(err.message); }
  });

  function openMkToken(a) {
    mkTokenAccount = a;
    document.getElementById('mk-token-title').textContent = `${a.handle || a.name} verbinden`;
    document.getElementById('mk-token-value').value = '';
    document.getElementById('mk-token-error').classList.add('hidden');
    document.getElementById('mk-token-overlay').classList.remove('hidden');
  }
  document.getElementById('mk-token-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('mk-token-save');
    btn.disabled = true;
    try {
      const r = await api(`/api/marketing/accounts/${mkTokenAccount.id}/token`, { method: 'POST', body: JSON.stringify({ token: document.getElementById('mk-token-value').value }) });
      document.getElementById('mk-token-overlay').classList.add('hidden');
      await mkRefreshStatus();
      renderMkAccounts();
      if (r.key) openMkLink(r.key, r.linked, r.options);
      else toast(r.linked.length ? `Verbunden: ${r.linked.join(', ')}` : 'Verbunden');
    } catch (err) {
      document.getElementById('mk-token-error').textContent = err.message;
      document.getElementById('mk-token-error').classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('mk-fb-connect').addEventListener('click', () => { window.location.href = '/api/marketing/meta/connect'; });

  // Auswahl nach „Mit Facebook verbinden“ bzw. einem Benutzer-Token mit mehreren Seiten
  function openMkLink(key, linked, options) {
    mkLinkKey = key;
    mkLinkOptions = options || [];
    document.getElementById('mk-link-linked').innerHTML = linked && linked.length
      ? `<div class="mk-linked">✅ Automatisch verbunden:\n${escapeHtml(linked.join('\n'))}</div>`
      : '<p class="hint">Kein Konto passte automatisch (der @Name im Konto muss zum Instagram-Konto passen).</p>';
    const accs = mkAccounts();
    document.getElementById('mk-link-list').innerHTML = mkLinkOptions.length ? mkLinkOptions.map(o => `
      <div class="mk-link-row" data-mk-link="${o.index}">
        <div><strong>${o.ig_username ? '@' + escapeHtml(o.ig_username) : 'kein Instagram-Konto verknüpft'}</strong><span class="hint">${o.fb_page_name ? `Facebook-Seite „${escapeHtml(o.fb_page_name)}“` : 'ohne Facebook-Seite'}</span></div>
        <div class="mk-inline">
          <select data-mk-link-account><option value="">– Konto wählen –</option>${accs.map(a => `<option value="${a.id}">${escapeHtml(a.name)}${a.handle ? ` (${escapeHtml(a.handle)})` : ''}</option>`).join('')}</select>
          <button type="button" class="secondary" data-mk-link-go>Zuordnen</button>
        </div>
      </div>`).join('') : '<p class="hint">Keine weiteren Seiten gefunden.</p>';
    document.getElementById('mk-link-overlay').classList.remove('hidden');
  }
  document.getElementById('mk-link-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-mk-link-go]');
    if (!btn) return;
    const row = btn.closest('[data-mk-link]');
    const accountId = row.querySelector('[data-mk-link-account]').value;
    if (!accountId) { alert('Bitte ein Konto wählen'); return; }
    try {
      const a = await api(`/api/marketing/accounts/${accountId}/link`, { method: 'POST', body: JSON.stringify({ key: mkLinkKey, index: +row.dataset.mkLink }) });
      toast(`${a.name} verbunden`);
      btn.textContent = '✓ Zugeordnet';
      await mkRefreshStatus();
      renderMkAccounts();
    } catch (err) { alert(err.message); }
  });

  // Rückkehr vom Facebook-Login (?mk_connect=1)
  async function mkHandleConnectReturn(params) {
    window.history.replaceState(null, '', window.location.pathname);
    if (params.get('mk_error')) { alert(`Verbindung mit Facebook fehlgeschlagen: ${params.get('mk_error')}`); return; }
    const key = params.get('mk_key');
    const linked = (params.get('mk_linked') || '').split('\n').filter(Boolean);
    if (!key) return;
    try {
      const r = await api(`/api/marketing/link-options/${key}`);
      openMkLink(key, linked, r.options);
    } catch (err) { alert(err.message); }
  }

  function renderMkPresets() {
    const el = document.getElementById('mk-presets');
    el.innerHTML = `<table class="mk-preset-table"><thead><tr><th>Format</th><th>Endformat</th><th>Beschnitt</th><th>Datenformat</th><th>Sicherheit</th><th></th></tr></thead><tbody>
      ${mkPresets.map(p => `<tr data-mk-preset="${p.id}"><td><strong>${escapeHtml(p.name)}</strong><span class="hint">${escapeHtml(p.category)}${p.notes ? ' · ' + escapeHtml(p.notes) : ''}</span></td>
        <td>${p.width_mm} × ${p.height_mm} mm</td><td>${p.bleed_mm} mm</td><td>${p.width_mm + 2 * p.bleed_mm} × ${p.height_mm + 2 * p.bleed_mm} mm</td><td>${p.safe_mm} mm</td>
        <td><button type="button" class="ghost" data-mk-edit-preset>Ändern</button></td></tr>`).join('')}
    </tbody></table>`;
  }

  function openMkPreset(p) {
    mkEditingPreset = p || null;
    const f = (id) => document.getElementById(id);
    f('mk-preset-title').textContent = p ? 'Druckformat ändern' : 'Neues Druckformat';
    f('mk-p-name').value = p ? p.name : '';
    f('mk-p-category').value = p ? p.category : '';
    f('mk-p-w').value = p ? p.width_mm : '';
    f('mk-p-h').value = p ? p.height_mm : '';
    f('mk-p-bleed').value = p ? p.bleed_mm : 1;
    f('mk-p-safe').value = p ? p.safe_mm : 4;
    f('mk-p-notes').value = p ? (p.notes || '') : '';
    f('mk-p-delete').classList.toggle('hidden', !p);
    document.getElementById('mk-preset-overlay').classList.remove('hidden');
  }
  document.getElementById('mk-presets').addEventListener('click', (e) => {
    if (!e.target.closest('[data-mk-edit-preset]')) return;
    openMkPreset(mkPresets.find(p => p.id === +e.target.closest('[data-mk-preset]').dataset.mkPreset));
  });
  document.getElementById('mk-new-preset').addEventListener('click', () => openMkPreset(null));
  document.getElementById('mk-preset-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = (id) => document.getElementById(id);
    const payload = {
      name: f('mk-p-name').value, category: f('mk-p-category').value, width_mm: f('mk-p-w').value, height_mm: f('mk-p-h').value,
      bleed_mm: f('mk-p-bleed').value, safe_mm: f('mk-p-safe').value, notes: f('mk-p-notes').value,
    };
    try {
      if (mkEditingPreset) await api(`/api/marketing/presets/${mkEditingPreset.id}`, { method: 'PUT', body: JSON.stringify(payload) });
      else await api('/api/marketing/presets', { method: 'POST', body: JSON.stringify(payload) });
      document.getElementById('mk-preset-overlay').classList.add('hidden');
      mkPresets = await api('/api/marketing/presets');
      renderMkPresets();
    } catch (err) { alert(err.message); }
  });
  document.getElementById('mk-p-delete').addEventListener('click', async () => {
    if (!mkEditingPreset || !confirm(`Format „${mkEditingPreset.name}“ löschen? Bestehende Grafiken behalten ihr Format.`)) return;
    await api(`/api/marketing/presets/${mkEditingPreset.id}`, { method: 'DELETE' });
    document.getElementById('mk-preset-overlay').classList.add('hidden');
    mkPresets = await api('/api/marketing/presets');
    renderMkPresets();
  });

  document.getElementById('mk-settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = (id) => document.getElementById(id);
    try {
      mkSettingsCache = await api('/api/marketing/settings', { method: 'PUT', body: JSON.stringify({ default_post_time: f('mk-set-time').value }) });
      toast('Einstellungen gespeichert');
    } catch (err) { alert(err.message); }
  });

  function setMkMode(mode) {
    mkMode = mode;
    try { localStorage.setItem('office_mk_mode', mkMode); } catch (e) { /* egal */ }
    loadMarketing();
  }
  document.querySelectorAll('[data-mk-mode]').forEach(b => b.addEventListener('click', () => setMkMode(b.dataset.mkMode)));

  // ================= EVENTS =================
  // Veranstaltungsplanung: Liste (kommende/vergangene) und Detailansicht mit Karten fuer
  // Zeitplan, Bands, Location, Technik, Team, Finanzen, Tickets, Hospitality und Checkliste.
  // Alle Bearbeitungen laufen ueber einen Dialog, dessen Felder aus EV_FORMS aufgebaut werden.
  let evMeta = { events: [], statuses: [], act_statuses: [], fee_types: [], budget_categories: { expense: [], income: [] } };
  let evDetail = null;
  let evPastOpen = false;
  const EV_STATUS_PILL = { Idee: 'pill-muted', 'In Planung': 'pill-accent', Bestätigt: 'pill-ok', Abgeschlossen: 'pill-muted', Abgesagt: 'pill-declined' };
  const EV_ACT_PILL = { Angefragt: 'pill-muted', Zugesagt: 'pill-accent', 'Vertrag unterschrieben': 'pill-ok', Abgesagt: 'pill-declined' };
  const EV_TIMES = [
    ['time_load_in', 'Aufbau / Get-in'], ['time_soundcheck', 'Soundcheck'], ['time_doors', 'Einlass'], ['time_start', 'Beginn'],
    ['time_end', 'Ende'], ['time_curfew', 'Curfew'], ['time_load_out', 'Abbau'],
  ];
  const evF = (k, l, t = 'text', extra = {}) => ({ k, l, t, ...extra });
  const EV_FORMS = {
    basic: () => [
      evF('title', 'Titel', 'text', { req: true, p: 'z.B. Sommerfest im Hof' }),
      evF('subtitle', 'Untertitel / Motto'),
      [evF('date', 'Datum', 'date'), evF('end_date', 'bis (bei mehreren Tagen)', 'date')],
      [evF('status', 'Status', 'select', { o: evMeta.statuses }), evF('organizer', 'Veranstalter')],
      evF('description', 'Beschreibung', 'textarea', { rows: 3 }),
      evF('notes', 'Interne Notizen', 'textarea', { rows: 3 }),
    ],
    times: () => [
      [evF('time_load_in', 'Aufbau / Get-in', 'time'), evF('time_soundcheck', 'Soundcheck', 'time')],
      [evF('time_doors', 'Einlass', 'time'), evF('time_start', 'Beginn', 'time')],
      [evF('time_end', 'Ende', 'time'), evF('time_curfew', 'Curfew (spätestens Schluss)', 'time')],
      [evF('time_load_out', 'Abbau', 'time')],
    ],
    venue: () => [
      evF('venue_name', 'Location', 'text', { p: 'z.B. Ballei Neckarsulm' }),
      evF('venue_address', 'Adresse', 'textarea', { rows: 2 }),
      [evF('venue_contact', 'Ansprechpartner'), evF('venue_phone', 'Telefon', 'tel')],
      [evF('venue_email', 'E-Mail', 'email'), evF('venue_capacity', 'Kapazität (Personen)', 'int')],
      evF('venue_stage', 'Bühne (Maße, Höhe, Podeste)', 'textarea', { rows: 2 }),
      evF('venue_power', 'Strom (Anschlüsse, CEE, Absicherung)', 'textarea', { rows: 2 }),
      evF('venue_access', 'Anfahrt, Parken, Ladezone', 'textarea', { rows: 2 }),
      evF('venue_backstage', 'Backstage / Garderoben', 'textarea', { rows: 2 }),
      evF('venue_notes', 'Sonstiges (Miete, Schlüssel, Hausregeln)', 'textarea', { rows: 2 }),
    ],
    tech: () => [
      evF('tech_pa', 'Ton / PA (Anbieter, Pult, Monitore)', 'textarea', { rows: 2 }),
      evF('tech_light', 'Licht', 'textarea', { rows: 2 }),
      evF('tech_backline', 'Backline (gestellt / geteilt)', 'textarea', { rows: 2 }),
      evF('tech_staff', 'Techniker (Ton, Licht, Stagehands)', 'textarea', { rows: 2 }),
      evF('tech_notes', 'Sonstiges (Funk, Beamer, Nebel …)', 'textarea', { rows: 2 }),
    ],
    hosp: () => [
      evF('hosp_catering', 'Catering (Essen für Bands und Team)', 'textarea', { rows: 2 }),
      evF('hosp_drinks', 'Getränke', 'textarea', { rows: 2 }),
      evF('hosp_accommodation', 'Übernachtung', 'textarea', { rows: 2 }),
      evF('hosp_notes', 'Sonstiges', 'textarea', { rows: 2 }),
    ],
    tickets: () => [
      [evF('ticket_presale', 'Vorverkauf (€)', 'money'), evF('ticket_box', 'Abendkasse (€)', 'money')],
      [evF('ticket_reduced', 'Ermäßigt (€)', 'money'), evF('ticket_contingent', 'Kontingent', 'int')],
      [evF('expected_visitors', 'Erwartete Besucher', 'int'), evF('sold_tickets', 'Verkaufte Tickets', 'int')],
      evF('ticket_link', 'Ticket-Link', 'text', { p: 'https://…' }),
    ],
    acts: () => [
      [evF('name', 'Band / Künstler', 'text', { req: true }), evF('genre', 'Genre / Besetzung')],
      [evF('status', 'Status', 'select', { o: evMeta.act_statuses }), evF('stage', 'Bühne / Raum', 'text', { p: 'für die Übersicht' })],
      [evF('contact_person', 'Ansprechpartner'), evF('members', 'Personen (inkl. Crew)', 'int')],
      [evF('phone', 'Telefon', 'tel'), evF('email', 'E-Mail', 'email')],
      [evF('fee', 'Gage (€)', 'money'), evF('fee_type', 'Art der Gage', 'select', { o: evMeta.fee_types })],
      [evF('travel_costs', 'Fahrt-/Nebenkosten (€)', 'money'), evF('invoice', 'Vertrag / Rechnung (Notiz)')],
      evF('fee_paid', 'Gage bezahlt', 'checkbox'),
      [evF('arrival_time', 'Ankunft', 'time'), evF('soundcheck_time', 'Soundcheck', 'time')],
      [evF('set_start', 'Auftritt von', 'time'), evF('set_end', 'bis', 'time')],
      evF('channels', 'Kanäle (Inputs)', 'text', { p: 'z.B. 16' }),
      evF('tech_needs', 'Technik-Bedarf / Rider', 'textarea', { rows: 3, p: 'Mikros, Monitore, DI-Boxen, Strom auf der Bühne …' }),
      evF('backline', 'Backline (bringen mit / brauchen)', 'textarea', { rows: 2 }),
      evF('hospitality', 'Catering & Getränke', 'textarea', { rows: 2, p: 'Anzahl Essen, vegetarisch, Allergien …' }),
      evF('accommodation', 'Übernachtung', 'textarea', { rows: 2 }),
      evF('notes', 'Notizen', 'textarea', { rows: 2 }),
    ],
    crew: () => [
      [evF('name', 'Name / Firma', 'text', { req: true }), evF('role', 'Aufgabe', 'text', { p: 'Ton, Kasse, Einlass, Security …' })],
      [evF('phone', 'Telefon', 'tel'), evF('email', 'E-Mail', 'email')],
      [evF('time_from', 'von', 'time'), evF('time_to', 'bis', 'time')],
      [evF('fee', 'Honorar (€)', 'money'), evF('fee_paid', 'bezahlt', 'checkbox')],
      evF('notes', 'Notizen', 'textarea', { rows: 2 }),
    ],
    schedule: () => [
      [evF('time', 'Uhrzeit', 'time'), evF('end_time', 'bis', 'time')],
      evF('title', 'Programmpunkt', 'text', { req: true, p: 'z.B. Begrüßung, Pause, Zugabe' }),
      evF('who', 'Wer'),
      evF('notes', 'Notizen', 'textarea', { rows: 2 }),
    ],
    budget: (row) => [
      [evF('type', 'Art', 'select', { o: [['expense', 'Ausgabe'], ['income', 'Einnahme']] }),
        evF('category', 'Kategorie', 'select', { o: evMeta.budget_categories[(row && row.type) || 'expense'] })],
      evF('label', 'Bezeichnung', 'text', { req: true, p: 'z.B. Saalmiete, Plakatdruck, Zuschuss Stadt' }),
      [evF('amount', 'Betrag (€)', 'money'), evF('paid', 'bezahlt / eingegangen', 'checkbox')],
      evF('notes', 'Notizen', 'textarea', { rows: 2 }),
    ],
    tasks: () => [
      evF('text', 'Aufgabe', 'text', { req: true }),
      [evF('who', 'Wer'), evF('due_date', 'Bis wann', 'date')],
      evF('done', 'erledigt', 'checkbox'),
    ],
  };
  const EV_SUB_LABEL = { acts: 'Band / Künstler', crew: 'Team / Dienstleister', schedule: 'Programmpunkt', budget: 'Posten', tasks: 'Aufgabe' };

  // ---- Dialog ----
  const evModal = document.getElementById('ev-modal-overlay');
  let evModalCfg = null;
  function evOptions(opts, val) {
    return (opts || []).map(o => {
      const [ov, ol] = Array.isArray(o) ? o : [o, o];
      return `<option value="${escapeHtml(ov)}" ${String(ov) === String(val ?? '') ? 'selected' : ''}>${escapeHtml(ol)}</option>`;
    }).join('');
  }
  function evFieldHtml(f, v) {
    const id = 'evf-' + f.k;
    const val = v ?? '';
    const ph = f.p ? ` placeholder="${escapeHtml(f.p)}"` : '';
    if (f.t === 'checkbox') return `<label class="ev-check"><input type="checkbox" id="${id}" ${v ? 'checked' : ''}><span>${escapeHtml(f.l)}</span></label>`;
    let input;
    if (f.t === 'textarea') input = `<textarea id="${id}" rows="${f.rows || 3}"${ph}>${escapeHtml(val)}</textarea>`;
    else if (f.t === 'select') input = `<select id="${id}">${evOptions(f.o, val)}</select>`;
    else if (f.t === 'money') input = `<input type="text" inputmode="decimal" id="${id}" value="${val === '' ? '' : escapeHtml(String(val).replace('.', ','))}"${ph}>`;
    else if (f.t === 'int') input = `<input type="number" min="0" step="1" id="${id}" value="${escapeHtml(val)}"${ph}>`;
    else input = `<input type="${f.t}" id="${id}" value="${escapeHtml(val)}" ${f.req ? 'required' : ''}${ph}>`;
    return `<label>${escapeHtml(f.l)} ${input}</label>`;
  }
  function openEvModal(cfg) {
    evModalCfg = cfg;
    const values = cfg.values || {};
    document.getElementById('ev-modal-heading').textContent = cfg.heading;
    document.getElementById('ev-modal-submit').textContent = cfg.submitLabel || 'Speichern';
    document.getElementById('ev-modal-delete').classList.toggle('hidden', !cfg.onDelete);
    document.getElementById('ev-modal-fields').innerHTML = cfg.form.map(row => Array.isArray(row)
      ? `<div class="time-row">${row.map(f => evFieldHtml(f, values[f.k])).join('')}</div>`
      : evFieldHtml(row, values[row.k])).join('');
    // Budget: Kategorien passend zur Art (Ausgabe/Einnahme)
    const typeSel = document.getElementById('evf-type');
    const catSel = document.getElementById('evf-category');
    if (typeSel && catSel) typeSel.addEventListener('change', () => { catSel.innerHTML = evOptions(evMeta.budget_categories[typeSel.value], ''); });
    evModal.classList.remove('hidden');
    const first = document.querySelector('#ev-modal-fields input:not([type="checkbox"]), #ev-modal-fields textarea');
    if (first && !window.matchMedia('(max-width: 820px)').matches) setTimeout(() => first.focus(), 0);
  }
  function closeEvModal() { evModal.classList.add('hidden'); evModalCfg = null; }
  document.getElementById('ev-modal-cancel').addEventListener('click', closeEvModal);
  evModal.addEventListener('click', (e) => { if (e.target === evModal) closeEvModal(); });
  document.getElementById('ev-modal-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!evModalCfg) return;
    const payload = {};
    evModalCfg.form.flat().forEach(f => {
      const el = document.getElementById('evf-' + f.k);
      payload[f.k] = f.t === 'checkbox' ? el.checked : el.value.trim();
    });
    try {
      await evModalCfg.onSave(payload);
      closeEvModal();
    } catch (err) { alert(err.message); }
  });
  document.getElementById('ev-modal-delete').addEventListener('click', async () => {
    if (!evModalCfg || !evModalCfg.onDelete) return;
    if (!confirm(evModalCfg.deleteConfirm || 'Eintrag löschen?')) return;
    try {
      await evModalCfg.onDelete();
      closeEvModal();
    } catch (err) { alert(err.message); }
  });

  // ---- Liste ----
  const evIsPast = (e) => ['Abgeschlossen', 'Abgesagt'].includes(e.status) || (!!e.date && (e.end_date || e.date) < isoDate(new Date()));
  function showEvList() {
    evDetail = null;
    document.getElementById('ev-list-view').classList.remove('hidden');
    document.getElementById('ev-detail-view').classList.add('hidden');
  }
  async function loadEvents() {
    try { evMeta = await api('/api/events'); } catch (err) { toast(err.message); return; }
    if (evDetail) return openEvent(evDetail.id);
    renderEvList();
  }
  function evCardHtml(e) {
    const times = [e.time_doors && `Einlass ${e.time_doors}`, e.time_start && `Beginn ${e.time_start}`].filter(Boolean).join(' · ');
    return `
      <button type="button" class="nk-card concert-card ${evIsPast(e) ? 'is-closed' : ''}" data-ev-card="${e.id}">
        ${dateBlockHtml(e.date)}
        <div class="concert-card-body">
          <div class="nk-card-top"><span class="pill pill-xs ${EV_STATUS_PILL[e.status] || ''}">${escapeHtml(e.status || '')}</span></div>
          <div class="nk-card-title">${escapeHtml(e.title)}</div>
          <div class="nk-card-meta">${escapeHtml([e.venue_name, times].filter(Boolean).join(' · '))}</div>
          ${e.acts.length ? `<div class="nk-card-meta">🎤 ${escapeHtml(e.acts.join(', '))}</div>` : ''}
          <div class="concert-card-stats">
            ${e.tasks_total ? `<span>✓ ${e.tasks_done}/${e.tasks_total}</span>` : ''}
            ${e.fees ? `<span>Gagen ${fmtEuro(e.fees)}</span>` : ''}
          </div>
        </div>
      </button>`;
  }
  function renderEvList() {
    const q = document.getElementById('ev-search').value.trim().toLowerCase();
    const list = evMeta.events.filter(e => !q || [e.title, e.subtitle, e.venue_name, ...e.acts].some(v => (v || '').toLowerCase().includes(q)));
    const upcoming = list.filter(e => !evIsPast(e));
    const past = list.filter(evIsPast).reverse();
    document.getElementById('ev-list').innerHTML = upcoming.length ? upcoming.map(evCardHtml).join('') : `
      <div class="empty-card"><div class="empty-card-icon">🎪</div><strong>${evMeta.events.length ? 'Keine kommenden Events' : 'Noch keine Events'}</strong>
        <span>${q ? 'Suche ändern.' : 'Mit „+ Neues Event“ die erste Veranstaltung anlegen.'}</span></div>`;
    document.getElementById('ev-past-card').classList.toggle('hidden', !past.length);
    document.getElementById('ev-past-count').textContent = `Vergangene Events (${past.length})`;
    const pastList = document.getElementById('ev-past-list');
    pastList.classList.toggle('hidden', !evPastOpen);
    pastList.innerHTML = past.map(evCardHtml).join('');
    document.querySelectorAll('[data-ev-card]').forEach(el => el.addEventListener('click', () => openEvent(+el.dataset.evCard)));
  }
  document.getElementById('ev-search').addEventListener('input', renderEvList);
  document.getElementById('ev-past-toggle').addEventListener('click', () => { evPastOpen = !evPastOpen; renderEvList(); });
  document.getElementById('ev-new-btn').addEventListener('click', () => openEvModal({
    heading: 'Neues Event', submitLabel: 'Anlegen', form: EV_FORMS.basic(), values: { status: 'In Planung' },
    onSave: async (payload) => {
      const created = await api('/api/events', { method: 'POST', body: JSON.stringify(payload) });
      evMeta = await api('/api/events');
      showEvDetail(created);
    },
  }));

  // ---- Detail ----
  async function openEvent(id) {
    try { showEvDetail(await api(`/api/events/${id}`)); } catch (err) { toast(err.message); showEvList(); renderEvList(); }
  }
  function showEvDetail(e) {
    const isNew = !evDetail || evDetail.id !== e.id;
    if (isNew) evtActiveId = null;
    if (evtPending && evtPending.eventId === e.id) {
      const t = e.tables.find(x => x.id === evtPending.id);
      if (t) t.data = evtPending.data;
    }
    evDetail = e;
    renderEvDetail();
    if (isNew) window.scrollTo({ top: 0 });
  }
  async function evSave(payload) {
    showEvDetail(await api(`/api/events/${evDetail.id}`, { method: 'PUT', body: JSON.stringify(payload) }));
  }
  function evEditSection(key, heading) {
    openEvModal({ heading, form: EV_FORMS[key](), values: evDetail, onSave: evSave });
  }
  function openEvSub(sub, row, preset = {}) {
    const base = `/api/events/${evDetail.id}/${sub}`;
    const values = row || preset;
    openEvModal({
      heading: `${EV_SUB_LABEL[sub]} ${row ? 'bearbeiten' : 'hinzufügen'}`,
      submitLabel: row ? 'Speichern' : 'Hinzufügen',
      form: EV_FORMS[sub](values),
      values,
      onSave: async (payload) => showEvDetail(await api(row ? `${base}/${row.id}` : base, { method: row ? 'PUT' : 'POST', body: JSON.stringify(payload) })),
      onDelete: row ? async () => showEvDetail(await api(`${base}/${row.id}`, { method: 'DELETE' })) : null,
      deleteConfirm: row ? `„${row.name || row.title || row.label || row.text}“ löschen?` : null,
    });
  }

  // Zeitplan aus Event-Zeiten, Bands (Ankunft, Soundcheck, Auftritt), Team und eigenen Programmpunkten
  function evTimeline(e) {
    const items = [];
    const add = (time, end, title, meta, kind, open) => items.push({ time, end, title, meta, kind, open });
    EV_TIMES.forEach(([k, l]) => { if (e[k]) add(e[k], null, l, '', 'event', () => evEditSection('times', 'Zeiten')); });
    e.acts.filter(a => a.status !== 'Abgesagt').forEach(a => {
      const open = () => openEvSub('acts', a);
      if (a.arrival_time) add(a.arrival_time, null, `Ankunft ${a.name}`, '', 'act', open);
      if (a.soundcheck_time) add(a.soundcheck_time, null, `Soundcheck ${a.name}`, '', 'act', open);
      if (a.set_start) add(a.set_start, a.set_end, `Auftritt ${a.name}`, a.genre || '', 'act', open);
    });
    e.crew.forEach(c => { if (c.time_from) add(c.time_from, c.time_to, c.name, c.role || 'Team', 'crew', () => openEvSub('crew', c)); });
    e.schedule.forEach(s => add(s.time, s.end_time, s.title, s.who || '', 'schedule', () => openEvSub('schedule', s)));
    // Zeiten nach Mitternacht hinter den Abend sortieren
    const late = items.some(i => i.time && i.time >= '12:00');
    const key = (t) => !t ? '9' : (late && t < '06:00' ? '1' : '0') + t;
    return items.sort((a, b) => key(a.time).localeCompare(key(b.time)));
  }

  function evInfoHtml(pairs) {
    return pairs.filter(([, v]) => v !== null && v !== undefined && v !== '').map(([label, v, raw]) =>
      `<div><span>${escapeHtml(label)}</span>${raw ? v : `<p>${escapeHtml(v)}</p>`}</div>`).join('');
  }
  const evTel = (p) => p ? `<a href="tel:${escapeHtml(p.replace(/[^\d+]/g, ''))}">${escapeHtml(p)}</a>` : '';
  const evMail = (m) => m ? `<a href="mailto:${escapeHtml(m)}">${escapeHtml(m)}</a>` : '';
  const evRange = (a, b) => a ? (b ? `${a}–${b}` : a) : '';
  function evCard(icon, title, body, actions = '', extraClass = '') {
    return `<div class="card ev-card ${extraClass}"><div class="section-card-head"><h3>${icon} ${title}</h3><div class="section-head-actions">${actions}</div></div>${body}</div>`;
  }
  const evEmpty = (text) => `<p class="empty-state">${text}</p>`;

  function renderEvDetail() {
    const e = evDetail;
    if (!e.tables.some(t => t.id === evtActiveId)) { evtActiveId = e.tables.length ? e.tables[0].id : null; evtSel = null; }
    document.getElementById('ev-list-view').classList.add('hidden');
    const view = document.getElementById('ev-detail-view');
    view.classList.remove('hidden');
    const fin = e.finance;
    const liveActs = e.acts.filter(a => a.status !== 'Abgesagt');
    const tasksDone = e.tasks.filter(t => t.done).length;
    const timeline = evTimeline(e);
    const dateText = e.date ? (fmtDateDE(e.date) + (e.end_date && e.end_date !== e.date ? ` – ${fmtDateDE(e.end_date)}` : '')) : 'Datum offen';

    const hero = `
      <nav class="folder-path">
        <button type="button" class="link-btn" id="ev-back">🎪 Events</button>
        <span>›</span><strong>${escapeHtml(e.title)}</strong>
      </nav>
      <div class="card detail-hero">
        ${dateBlockHtml(e.date)}
        <div class="detail-hero-main">
          <div class="detail-hero-kicker"><select id="ev-status" class="status-select">${evOptions(evMeta.statuses, e.status)}</select></div>
          <h2 class="detail-title">${escapeHtml(e.title)}</h2>
          ${e.subtitle ? `<div class="nk-card-meta">${escapeHtml(e.subtitle)}</div>` : ''}
          <div class="detail-meta">
            <span>📅 ${escapeHtml(dateText)}</span>
            ${e.venue_name ? `<span>📍 ${escapeHtml(e.venue_name)}</span>` : ''}
            ${e.time_doors ? `<span>Einlass ${e.time_doors}</span>` : ''}
            ${e.time_start ? `<span>Beginn ${e.time_start}</span>` : ''}
            ${e.organizer ? `<span>Veranstalter: ${escapeHtml(e.organizer)}</span>` : ''}
            ${e.tasks.length ? `<span>✓ ${tasksDone}/${e.tasks.length} erledigt</span>` : ''}
          </div>
          ${e.description || e.notes ? `<div class="detail-notes">${escapeHtml([e.description, e.notes].filter(Boolean).join('\n\n'))}</div>` : ''}
        </div>
        <div class="detail-actions ev-hero-actions">
          <button type="button" class="ghost" id="ev-edit">Bearbeiten</button>
          <button type="button" class="ghost" id="ev-print" title="Ablauf, Kontakte und Technik für Bands und Team – ohne Gagen">Tagesablauf drucken</button>
          <button type="button" class="ghost" id="ev-dup" title="Neues Event mit denselben Angaben anlegen">Kopieren</button>
          <button type="button" class="danger" id="ev-delete">Löschen</button>
        </div>
      </div>`;

    const timelineCard = evCard('🕒', 'Zeitplan', timeline.length ? `<div class="ev-timeline">${timeline.map((it, i) => `
        <button type="button" class="ev-tl-row ev-tl-${it.kind}" data-ev-tl="${i}">
          <span class="ev-tl-time">${it.time || '–'}${it.end ? `<small>bis ${it.end}</small>` : ''}</span>
          <span class="ev-tl-title">${escapeHtml(it.title)}${it.meta ? `<small>${escapeHtml(it.meta)}</small>` : ''}</span>
        </button>`).join('')}</div>`
      : evEmpty('Noch keine Zeiten – Eckzeiten eintragen, Band-Zeiten und Programmpunkte erscheinen hier automatisch.'),
      '<button type="button" class="ghost" data-ev-section="times">Eckzeiten</button><button type="button" class="ghost" data-ev-add="schedule">+ Programmpunkt</button>');

    const actsCard = evCard('🎤', `Bands &amp; Künstler <span class="count-chip">${liveActs.length}</span>`, e.acts.length ? e.acts.map(a => {
      const chips = [
        a.arrival_time && `Ankunft ${a.arrival_time}`, a.soundcheck_time && `Soundcheck ${a.soundcheck_time}`,
        a.set_start && `Auftritt ${evRange(a.set_start, a.set_end)}`, a.stage && `📍 ${a.stage}`, a.channels && `${a.channels} Kanäle`, a.members && `${a.members} Personen`,
      ].filter(Boolean);
      const info = evInfoHtml([
        ['Ansprechpartner', a.contact_person], ['Telefon', evTel(a.phone), true], ['E-Mail', evMail(a.email), true],
        ['Technik-Bedarf / Rider', a.tech_needs], ['Backline', a.backline], ['Catering & Getränke', a.hospitality],
        ['Übernachtung', a.accommodation], ['Vertrag / Rechnung', a.invoice], ['Notizen', a.notes],
      ]);
      return `
        <div class="ev-act ${a.status === 'Abgesagt' ? 'is-cancelled' : ''}">
          <div class="ev-act-head">
            <div class="ev-act-name">
              <strong>${escapeHtml(a.name)}</strong>
              <span class="pill pill-xs ${EV_ACT_PILL[a.status] || 'pill-muted'}">${escapeHtml(a.status || 'ohne Status')}</span>
              ${a.genre ? `<div class="nk-card-meta">${escapeHtml(a.genre)}</div>` : ''}
            </div>
            <div class="ev-act-fee">
              <strong>${a.fee !== null ? fmtEuro(a.fee) : '–'}</strong>
              <small>${escapeHtml([a.fee_type, a.fee ? (a.fee_paid ? 'bezahlt' : 'offen') : ''].filter(Boolean).join(' · '))}</small>
            </div>
          </div>
          ${chips.length ? `<div class="ev-chips">${chips.map(c => `<span>${escapeHtml(c)}</span>`).join('')}</div>` : ''}
          ${info ? `<div class="sponsor-info ev-info">${info}</div>` : ''}
          <div class="ev-row-actions"><button type="button" class="ghost" data-ev-edit="acts:${a.id}">Bearbeiten</button></div>
        </div>`;
    }).join('') : evEmpty('Noch keine Bands oder Künstler eingetragen.'),
    '<button type="button" class="ghost" data-ev-add="acts">+ Band / Künstler</button>');

    const techSummary = liveActs.filter(a => a.channels || a.tech_needs || a.backline);
    const techInfo = evInfoHtml([
      ['Ton / PA', e.tech_pa], ['Licht', e.tech_light], ['Backline', e.tech_backline], ['Techniker', e.tech_staff], ['Sonstiges', e.tech_notes],
    ]);
    const techCard = evCard('🎛️', 'Technik', (techInfo ? `<div class="sponsor-info">${techInfo}</div>` : evEmpty('Noch keine Angaben zu Ton, Licht und Backline.'))
      + (techSummary.length ? `<div class="ev-subhead">Bedarf der Bands</div><div class="sponsor-info">${techSummary.map(a =>
        `<div><span>${escapeHtml(a.name)}${a.channels ? ` · ${escapeHtml(a.channels)} Kanäle` : ''}</span><p>${escapeHtml([a.tech_needs, a.backline && 'Backline: ' + a.backline].filter(Boolean).join('\n') || '–')}</p></div>`).join('')}</div>` : ''),
    '<button type="button" class="ghost" data-ev-section="tech">Bearbeiten</button>');

    const crewCard = evCard('👷', `Team &amp; Dienstleister <span class="count-chip">${e.crew.length}</span>`, e.crew.length ? `<div class="ev-list">${e.crew.map(c => `
        <div class="ev-list-row" role="button" tabindex="0" data-ev-edit="crew:${c.id}">
          <span class="ev-list-main"><strong>${escapeHtml(c.name)}</strong><small>${escapeHtml([c.role, evRange(c.time_from, c.time_to)].filter(Boolean).join(' · '))}</small></span>
          <span class="ev-list-side">${evTel(c.phone)}${c.fee ? `<small>${fmtEuro(c.fee)}${c.fee_paid ? ' ✓' : ''}</small>` : ''}</span>
        </div>`).join('')}</div>`
      : evEmpty('Techniker, Kasse, Einlass, Security, Catering-Firma …'),
    '<button type="button" class="ghost" data-ev-add="crew">+ Person / Firma</button>');

    const taskList = e.tasks.length ? `<div class="ev-list">${e.tasks.map(t => `
        <div class="ev-list-row ev-task ${t.done ? 'is-done' : ''}">
          <input type="checkbox" data-ev-task="${t.id}" ${t.done ? 'checked' : ''} aria-label="erledigt">
          <span class="ev-list-main" role="button" tabindex="0" data-ev-edit="tasks:${t.id}">${escapeHtml(t.text)}
            ${t.who || t.due_date ? `<small>${escapeHtml([t.who, t.due_date && 'bis ' + fmtDateDE(t.due_date)].filter(Boolean).join(' · '))}</small>` : ''}</span>
        </div>`).join('')}</div>` : evEmpty('Noch keine Aufgaben. Die Standard-Checkliste enthält die üblichen Punkte von Location bis Abrechnung.');
    const tasksCard = evCard('✅', `Checkliste ${e.tasks.length ? `<span class="count-chip">${tasksDone}/${e.tasks.length}</span>` : ''}`, taskList,
      `<button type="button" class="ghost" id="ev-task-defaults">Standardpunkte</button><button type="button" class="ghost" data-ev-add="tasks">+ Aufgabe</button>`);

    const venueInfo = evInfoHtml([
      ['Adresse', e.venue_address], ['Ansprechpartner', e.venue_contact], ['Telefon', evTel(e.venue_phone), true], ['E-Mail', evMail(e.venue_email), true],
      ['Kapazität', e.venue_capacity ? `${e.venue_capacity} Personen` : null], ['Bühne', e.venue_stage], ['Strom', e.venue_power],
      ['Anfahrt, Parken, Ladezone', e.venue_access], ['Backstage / Garderoben', e.venue_backstage], ['Sonstiges', e.venue_notes],
    ]);
    const mapLink = e.venue_address || e.venue_name ? `<a class="ghost-link ev-map" href="https://maps.apple.com/?q=${encodeURIComponent([e.venue_name, e.venue_address].filter(Boolean).join(', '))}" target="_blank" rel="noopener noreferrer">Karte öffnen</a>` : '';
    const venueCard = evCard('📍', escapeHtml(e.venue_name || 'Location'), (venueInfo ? `<div class="sponsor-info">${venueInfo}</div>` : evEmpty(e.venue_name ? 'Noch keine Details – Adresse, Ansprechpartner, Bühne, Strom, Anfahrt …' : 'Noch keine Location eingetragen.')) + mapLink,
      '<button type="button" class="ghost" data-ev-section="venue">Bearbeiten</button>');

    const finRow = (label, amount, opts = {}) => `
      <div class="ev-fin-row ${opts.cls || ''}" ${opts.edit ? `role="button" tabindex="0" data-ev-edit="${opts.edit}"` : ''}>
        <span>${label}${opts.small ? `<small>${escapeHtml(opts.small)}</small>` : ''}</span><span class="finance-num">${amount}</span>
      </div>`;
    const expenses = e.budget.filter(b => b.type === 'expense');
    const incomes = e.budget.filter(b => b.type === 'income');
    const financeCard = evCard('💶', 'Finanzen', `
      <div class="ev-fin">
        <div class="ev-subhead">Ausgaben</div>
        ${finRow('Gagen Bands', fmtEuro(fin.fees))}
        ${fin.travel ? finRow('Fahrt-/Nebenkosten Bands', fmtEuro(fin.travel)) : ''}
        ${fin.crew_fees ? finRow('Team &amp; Dienstleister', fmtEuro(fin.crew_fees)) : ''}
        ${expenses.map(b => finRow(escapeHtml(b.label), fmtEuro(b.amount) + (b.paid ? ' ✓' : ''), { edit: `budget:${b.id}`, small: b.category })).join('')}
        ${finRow('<strong>Summe Ausgaben</strong>', `<strong>${fmtEuro(fin.expenses)}</strong>`, { cls: 'ev-fin-sum' })}
        <div class="ev-subhead">Einnahmen</div>
        ${incomes.length ? incomes.map(b => finRow(escapeHtml(b.label), fmtEuro(b.amount) + (b.paid ? ' ✓' : ''), { edit: `budget:${b.id}`, small: b.category })).join('') : '<p class="empty-state">Noch keine Einnahmen eingetragen.</p>'}
        ${finRow('<strong>Summe Einnahmen</strong>', `<strong>${fmtEuro(fin.income)}</strong>`, { cls: 'ev-fin-sum' })}
        ${finRow('<strong>Ergebnis</strong>', `<strong class="${resultClass(fin.result)}">${fmtEuro(fin.result)}</strong>`, { cls: 'ev-fin-total' })}
        ${fin.unpaid ? `<p class="hint">Noch offen zu zahlen: <strong>${fmtEuro(fin.unpaid)}</strong></p>` : ''}
        ${fin.ticket_forecast ? `<p class="hint">Ticket-Prognose (${e.sold_tickets ? 'verkauft' : 'erwartet'} × Preis): ${fmtEuro(fin.ticket_forecast)} – als Einnahme „Tickets“ eintragen, sobald abgerechnet.</p>` : ''}
      </div>`,
    '<button type="button" class="ghost" data-ev-add="budget" data-type="expense">+ Ausgabe</button><button type="button" class="ghost" data-ev-add="budget" data-type="income">+ Einnahme</button>');

    const ticketInfo = evInfoHtml([
      ['Vorverkauf', e.ticket_presale !== null ? fmtEuro(e.ticket_presale) : null], ['Abendkasse', e.ticket_box !== null ? fmtEuro(e.ticket_box) : null],
      ['Ermäßigt', e.ticket_reduced !== null ? fmtEuro(e.ticket_reduced) : null], ['Kontingent', e.ticket_contingent],
      ['Erwartete Besucher', e.expected_visitors],
      ['Verkauft', e.sold_tickets !== null ? `${e.sold_tickets}${e.ticket_contingent ? ` von ${e.ticket_contingent}` : ''}` : null],
      ['Ticket-Link', e.ticket_link ? `<a href="${escapeHtml(/^https?:\/\//i.test(e.ticket_link) ? e.ticket_link : 'https://' + e.ticket_link)}" target="_blank" rel="noopener noreferrer">${escapeHtml(e.ticket_link)}</a>` : '', true],
    ]);
    const ticketsCard = evCard('🎟️', 'Tickets', ticketInfo ? `<div class="sponsor-info ev-info-grid">${ticketInfo}</div>` : evEmpty('Preise, Kontingent und Besucherzahlen.'),
      '<button type="button" class="ghost" data-ev-section="tickets">Bearbeiten</button>');

    const hospActs = liveActs.filter(a => a.hospitality || a.accommodation || a.members);
    const totalPeople = liveActs.reduce((s, a) => s + (a.members || 0), 0) + e.crew.length;
    const hospInfo = evInfoHtml([['Catering', e.hosp_catering], ['Getränke', e.hosp_drinks], ['Übernachtung', e.hosp_accommodation], ['Sonstiges', e.hosp_notes]]);
    const hospCard = evCard('🍽️', 'Catering &amp; Übernachtung', (hospInfo ? `<div class="sponsor-info">${hospInfo}</div>` : evEmpty('Noch keine Angaben zu Catering und Übernachtung.'))
      + (hospActs.length ? `<div class="ev-subhead">Wünsche der Bands${totalPeople ? ` · ca. ${totalPeople} Personen mit Team` : ''}</div><div class="sponsor-info">${hospActs.map(a =>
        `<div><span>${escapeHtml(a.name)}${a.members ? ` · ${a.members} Pers.` : ''}</span><p>${escapeHtml([a.hospitality, a.accommodation && 'Übernachtung: ' + a.accommodation].filter(Boolean).join('\n') || '–')}</p></div>`).join('')}</div>` : ''),
    '<button type="button" class="ghost" data-ev-section="hosp">Bearbeiten</button>');

    view.innerHTML = hero + evtTablesCardHtml(e) + `
      <div class="concert-grid">
        <div class="ev-col">${timelineCard}${actsCard}${techCard}${crewCard}</div>
        <div class="ev-col">${venueCard}${financeCard}${ticketsCard}${hospCard}${tasksCard}</div>
      </div>`;

    // ---- Ereignisse ----
    evtBindCard();
    const SECTION_TITLES = { times: 'Zeiten', venue: 'Location', tech: 'Technik', hosp: 'Catering & Übernachtung', tickets: 'Tickets' };
    document.getElementById('ev-back').addEventListener('click', () => { showEvList(); renderEvList(); });
    document.getElementById('ev-edit').addEventListener('click', () => evEditSection('basic', 'Event bearbeiten'));
    document.getElementById('ev-status').addEventListener('change', (ev) => evSave({ status: ev.target.value }).catch(err => alert(err.message)));
    document.getElementById('ev-print').addEventListener('click', () => printEvDaySheet(e, timeline));
    document.getElementById('ev-dup').addEventListener('click', async () => {
      if (!confirm(`„${e.title}“ als neues Event kopieren? Datum, Zahlungen und Haken werden zurückgesetzt.`)) return;
      try {
        const copy = await api(`/api/events/${e.id}/duplicate`, { method: 'POST' });
        evMeta = await api('/api/events');
        showEvDetail(copy);
        toast('Kopie angelegt');
      } catch (err) { alert(err.message); }
    });
    document.getElementById('ev-delete').addEventListener('click', async () => {
      if (!confirm(`Event „${e.title}“ mit allen Bands, Team, Budget und Checkliste löschen?`)) return;
      await api(`/api/events/${e.id}`, { method: 'DELETE' });
      evDetail = null;
      await loadEvents();
      showEvList();
    });
    document.getElementById('ev-task-defaults').addEventListener('click', async () => {
      try { showEvDetail(await api(`/api/events/${e.id}/tasks/defaults`, { method: 'POST' })); } catch (err) { alert(err.message); }
    });
    view.querySelectorAll('[data-ev-section]').forEach(b => b.addEventListener('click', () => evEditSection(b.dataset.evSection, SECTION_TITLES[b.dataset.evSection])));
    view.querySelectorAll('[data-ev-add]').forEach(b => b.addEventListener('click', () => {
      const sub = b.dataset.evAdd;
      const preset = sub === 'acts' ? { status: evMeta.act_statuses[0], fee_type: evMeta.fee_types[0] }
        : sub === 'budget' ? { type: b.dataset.type, category: evMeta.budget_categories[b.dataset.type][0] } : {};
      openEvSub(sub, null, preset);
    }));
    view.querySelectorAll('[data-ev-edit]').forEach(el => {
      const go = (ev) => {
        if (ev.target.closest('a')) return;
        const [sub, id] = el.dataset.evEdit.split(':');
        const row = e[sub].find(r => r.id === +id);
        if (row) openEvSub(sub, row);
      };
      el.addEventListener('click', go);
      el.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') go(ev); });
    });
    view.querySelectorAll('[data-ev-tl]').forEach(b => b.addEventListener('click', () => timeline[+b.dataset.evTl].open()));
    view.querySelectorAll('[data-ev-task]').forEach(cb => cb.addEventListener('change', async () => {
      try {
        showEvDetail(await api(`/api/events/${e.id}/tasks/${cb.dataset.evTask}`, { method: 'PUT', body: JSON.stringify({ done: cb.checked }) }));
      } catch (err) { alert(err.message); }
    }));
  }

  // ---- Freie Tabellen je Event (z.B. Gesamtuebersicht: Uhrzeit x Raum/Buehne) ----
  // Zellen werden direkt in der Tabelle bearbeitet und verzoegert gespeichert. s = Zelle
  // reicht ueber s Zeilen nach unten (verbunden), c = Farbe.
  const EVT_COLORS = [['', 'keine'], ['yellow', 'gelb'], ['green', 'grün'], ['blue', 'blau'], ['red', 'rot'], ['violet', 'lila'], ['grey', 'grau']];
  let evtActiveId = null;
  let evtSel = null; // { r, c } der zuletzt fokussierten Zelle (r = -1 Kopfzeile, c = -1 Zeilenbeschriftung)
  let evtSaveTimer = null;
  let evtPending = null; // { id, data } noch nicht gespeicherte Tabelle - bleibt bei Neuaufbau erhalten
  const evtTable = () => evDetail && evDetail.tables.find(t => t.id === evtActiveId);

  function evtCovered(d) {
    const covered = new Set();
    d.rows.forEach((row, r) => row.cells.forEach((cell, c) => {
      for (let k = 1; k < (cell.s || 1); k++) covered.add(`${r + k}:${c}`);
    }));
    return covered;
  }
  function evtSaveSoon(delay = 700) {
    const t = evtTable();
    if (!t) return;
    const pending = { eventId: evDetail.id, id: t.id, data: t.data };
    evtPending = pending;
    clearTimeout(evtSaveTimer);
    evtSaveTimer = setTimeout(async () => {
      try { await api(`/api/events/${pending.eventId}/tables/${pending.id}`, { method: 'PUT', body: JSON.stringify({ data: pending.data }) }); }
      catch (err) { toast('Tabelle nicht gespeichert: ' + err.message); }
      if (evtPending === pending) evtPending = null;
    }, delay);
  }
  function evtTimeRows(from, to, step) {
    const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
    let a = toMin(from), b = toMin(to);
    if (b <= a) b += 24 * 60; // ueber Mitternacht
    const out = [];
    for (let m = a; m <= b && out.length < 300; m += step) out.push(`${pad2(Math.floor(m / 60) % 24)}:${pad2(m % 60)}`);
    return out;
  }

  function evtTablesCardHtml(e) {
    const t = evtTable();
    const chips = e.tables.map(x => `<button type="button" class="chip ${x.id === evtActiveId ? 'active' : ''}" data-evt-tab="${x.id}">${escapeHtml(x.title)}</button>`).join('');
    return evCard('📊', 'Übersicht', `
      ${e.tables.length > 1 ? `<div class="chip-row evt-tabs">${chips}</div>` : ''}
      ${t ? `
        <div class="evt-toolbar">
          <div class="evt-colors" title="Farbe der ausgewählten Zelle">${EVT_COLORS.map(([c, l]) => `<button type="button" class="evt-swatch evt-c-${c || 'none'}" data-evt-color="${c}" title="${l}" aria-label="Farbe ${l}"></button>`).join('')}</div>
          <span class="evt-sep"></span>
          <button type="button" class="ghost" data-evt-op="merge" title="Ausgewählte Zelle mit der darunter verbinden">Verbinden ↓</button>
          <button type="button" class="ghost" data-evt-op="split">Trennen</button>
          <span class="evt-sep"></span>
          <button type="button" class="ghost" data-evt-op="row-before" title="Zeile über der ausgewählten einfügen">+ Zeile</button>
          <button type="button" class="ghost" data-evt-op="row-del">Zeile löschen</button>
          <button type="button" class="ghost" data-evt-op="col-add">+ Spalte</button>
          <button type="button" class="ghost" data-evt-op="col-del">Spalte löschen</button>
          ${e.acts.some(a => a.set_start) ? '<span class="evt-sep"></span><button type="button" class="ghost" data-evt-op="acts" title="Auftritte der Bands nach Uhrzeit und Bühne/Raum eintragen">Bands übernehmen</button>' : ''}
        </div>
        <div class="evt-wrap" id="evt-wrap">${evtGridHtml(t.data)}</div>
        <p class="hint evt-hint">In eine Zelle klicken und schreiben – wird automatisch gespeichert. Kopfzeile und Uhrzeiten sind ebenfalls bearbeitbar.</p>`
      : evEmpty('Tabelle für die Gesamtübersicht anlegen, z.B. Uhrzeiten × Räume/Bühnen mit Aufbau, Soundchecks und Auftritten.')}`,
    `${t ? `<button type="button" class="ghost" data-evt-op="rename">Umbenennen</button><a class="ghost-link" href="/api/events/${e.id}/tables/${t.id}/export.xlsx">Excel</a><button type="button" class="ghost" data-evt-op="delete">Löschen</button>` : ''}
     <button type="button" class="ghost" id="evt-new">+ Tabelle</button>`, 'ev-tables-card');
  }

  function evtGridHtml(d) {
    const covered = evtCovered(d);
    const ed = (r, c, text, tag, extra = '') => `<${tag} contenteditable="true" spellcheck="false" data-r="${r}" data-c="${c}"${extra}>${escapeHtml(text)}</${tag}>`;
    return `<table class="evt">
      <thead><tr>${ed(-1, -1, d.label_header || '', 'th', ' class="evt-corner"')}${d.columns.map((col, c) => ed(-1, c, col.name, 'th')).join('')}</tr></thead>
      <tbody>${d.rows.map((row, r) => `<tr>${ed(r, -1, row.label, 'th', ' class="evt-label"')}${row.cells.map((cell, c) => covered.has(`${r}:${c}`) ? ''
        : ed(r, c, cell.t, 'td', `${cell.s > 1 ? ` rowspan="${Math.min(cell.s, d.rows.length - r)}"` : ''} class="${cell.c ? 'evt-c-' + cell.c : ''}"`)).join('')}</tr>`).join('')}</tbody>
    </table>`;
  }

  function evtRerender(focus = evtSel) {
    const t = evtTable();
    const wrap = document.getElementById('evt-wrap');
    if (!t || !wrap) return;
    wrap.innerHTML = evtGridHtml(t.data);
    evtBindGrid();
    if (focus) {
      const el = wrap.querySelector(`[data-r="${focus.r}"][data-c="${focus.c}"]`);
      if (el) el.focus();
    }
  }

  function evtBindGrid() {
    const t = evtTable();
    document.querySelectorAll('#evt-wrap [contenteditable]').forEach(el => {
      const r = +el.dataset.r, c = +el.dataset.c;
      el.addEventListener('focus', () => {
        evtSel = { r, c };
        document.querySelectorAll('#evt-wrap .evt-sel').forEach(x => x.classList.remove('evt-sel'));
        el.classList.add('evt-sel');
      });
      el.addEventListener('input', () => {
        const text = el.innerText.replace(/\n$/, '');
        if (r === -1 && c === -1) t.data.label_header = text;
        else if (r === -1) t.data.columns[c].name = text;
        else if (c === -1) t.data.rows[r].label = text;
        else t.data.rows[r].cells[c].t = text;
        evtSaveSoon();
      });
      el.addEventListener('paste', (ev) => { // nur reinen Text einfuegen
        ev.preventDefault();
        document.execCommand('insertText', false, (ev.clipboardData || window.clipboardData).getData('text/plain'));
      });
      el.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.shiftKey) { // Enter = Zelle darunter, Shift+Enter = Zeilenumbruch
          ev.preventDefault();
          const below = document.querySelector(`#evt-wrap [data-r="${r + (+el.getAttribute('rowspan') || 1)}"][data-c="${c}"]`);
          if (below) below.focus(); else el.blur();
        }
      });
    });
  }

  // Strukturaenderungen: Zeilen/Spalten einfuegen oder loeschen, Spannen dabei mitfuehren
  function evtInsertRow(d, at, label = '') {
    d.rows.forEach((row, r) => row.cells.forEach(cell => { if (r < at && r + (cell.s || 1) > at) cell.s = (cell.s || 1) + 1; }));
    d.rows.splice(at, 0, { label, cells: d.columns.map(() => ({ t: '' })) });
  }
  function evtDeleteRow(d, at) {
    d.rows.forEach((row, r) => row.cells.forEach((cell, c) => {
      if (r < at && r + (cell.s || 1) > at) cell.s = cell.s - 1;
      if (r === at && cell.s > 1 && d.rows[at + 1]) { // Spanne an die naechste Zeile weitergeben
        const next = d.rows[at + 1].cells[c];
        next.t = next.t || cell.t; next.c = next.c || cell.c; next.s = cell.s - 1;
      }
    }));
    d.rows.splice(at, 1);
    d.rows.forEach(row => row.cells.forEach(cell => { if (cell.s <= 1) delete cell.s; }));
  }

  function evtFillActs(d, acts) {
    const toMin = (t) => { const [h, m] = String(t).split(':').map(Number); return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + (m || 0) : null; };
    const rowMins = d.rows.map(r => toMin(r.label));
    let done = 0;
    const skipped = [];
    acts.filter(a => a.status !== 'Abgesagt' && a.set_start).forEach(a => {
      const stage = (a.stage || '').trim().toLowerCase();
      let col = stage ? d.columns.findIndex(c => c.name.toLowerCase().startsWith(stage)) : -1;
      if (col < 0 && stage) col = d.columns.findIndex(c => c.name.toLowerCase().includes(stage));
      if (col < 0 && d.columns.length === 1) col = 0;
      const start = toMin(a.set_start);
      let row = -1;
      rowMins.forEach((m, i) => { if (m !== null && m <= start) row = i; });
      if (col < 0 || row < 0) { skipped.push(a.name); return; }
      const end = a.set_end ? toMin(a.set_end) : null;
      let span = 1;
      if (end !== null) while (row + span < d.rows.length && rowMins[row + span] !== null && rowMins[row + span] < end) span++;
      const cell = d.rows[row].cells[col];
      cell.t = `${a.name} (${evRange(a.set_start, a.set_end)})`;
      cell.c = cell.c || 'blue';
      if (span > 1) cell.s = span;
      done++;
    });
    return { done, skipped };
  }

  function evtOpenNewModal() {
    openEvModal({
      heading: 'Neue Tabelle', submitLabel: 'Anlegen',
      form: [
        evF('title', 'Titel', 'text', { req: true, p: 'z.B. Gesamtübersicht' }),
        evF('kind', 'Vorlage', 'select', { o: [['time', 'Zeitraster: Uhrzeiten × Räume/Bühnen'], ['blank', 'Leere Tabelle']] }),
        evF('columns', 'Spalten (eine pro Zeile)', 'textarea', { rows: 4, p: 'Mediathek (Robin)\nVeranstaltungsraum (Luca)\nHerzMahl (Marcel)' }),
        [evF('from', 'Uhrzeit von', 'time'), evF('to', 'bis', 'time')],
        [evF('step', 'Takt', 'select', { o: [['15', '15 Minuten'], ['30', '30 Minuten'], ['60', '1 Stunde']] }), evF('rows', 'Zeilen (bei leerer Tabelle)', 'int')],
      ],
      values: { title: evDetail.tables.length ? '' : 'Gesamtübersicht', kind: 'time', from: evDetail.time_load_in || '15:00', to: evDetail.time_load_out || evDetail.time_end || '23:00', step: '15', rows: 10 },
      onSave: async (p) => {
        const names = p.columns.split('\n').map(x => x.trim()).filter(Boolean);
        const columns = (names.length ? names : ['Spalte 1', 'Spalte 2']).map(name => ({ name }));
        const labels = p.kind === 'time' && p.from && p.to ? evtTimeRows(p.from, p.to, +p.step || 15) : Array.from({ length: Math.min(+p.rows || 10, 300) }, () => '');
        const data = { label_header: p.kind === 'time' ? 'Uhrzeit' : '', columns, rows: labels.map(label => ({ label, cells: columns.map(() => ({ t: '' })) })) };
        const saved = await api(`/api/events/${evDetail.id}/tables`, { method: 'POST', body: JSON.stringify({ title: p.title, data }) });
        evtActiveId = saved.tables[saved.tables.length - 1].id;
        showEvDetail(saved);
      },
    });
  }

  function evtBindCard() {
    const card = document.querySelector('.ev-tables-card');
    if (!card) return;
    document.getElementById('evt-new').addEventListener('click', evtOpenNewModal);
    card.querySelectorAll('[data-evt-tab]').forEach(b => b.addEventListener('click', () => { evtActiveId = +b.dataset.evtTab; evtSel = null; renderEvDetail(); }));
    // mousedown verhindern, damit die ausgewaehlte Zelle den Fokus behaelt
    card.querySelectorAll('[data-evt-color], [data-evt-op]').forEach(b => b.addEventListener('mousedown', (ev) => ev.preventDefault()));
    card.querySelectorAll('[data-evt-color]').forEach(b => b.addEventListener('click', () => {
      const t = evtTable();
      if (!evtSel || evtSel.r < 0 || evtSel.c < 0) { toast('Erst eine Zelle anklicken'); return; }
      const cell = t.data.rows[evtSel.r].cells[evtSel.c];
      if (b.dataset.evtColor) cell.c = b.dataset.evtColor; else delete cell.c;
      evtRerender();
      evtSaveSoon(0);
    }));
    card.querySelectorAll('[data-evt-op]').forEach(b => b.addEventListener('click', async () => {
      const t = evtTable();
      const op = b.dataset.evtOp;
      if (op === 'rename') {
        openEvModal({ heading: 'Tabelle umbenennen', form: [evF('title', 'Titel', 'text', { req: true })], values: t,
          onSave: async (p) => showEvDetail(await api(`/api/events/${evDetail.id}/tables/${t.id}`, { method: 'PUT', body: JSON.stringify({ title: p.title }) })) });
        return;
      }
      if (op === 'delete') {
        if (!confirm(`Tabelle „${t.title}“ löschen?`)) return;
        clearTimeout(evtSaveTimer);
        evtPending = null;
        evtActiveId = null;
        showEvDetail(await api(`/api/events/${evDetail.id}/tables/${t.id}`, { method: 'DELETE' }));
        return;
      }
      const d = t.data;
      const sel = evtSel;
      const needCell = () => { if (!sel || sel.r < 0 || sel.c < 0) { toast('Erst eine Zelle anklicken'); return false; } return true; };
      if (op === 'merge') {
        if (!needCell()) return;
        const cell = d.rows[sel.r].cells[sel.c];
        const nextR = sel.r + (cell.s || 1);
        if (nextR >= d.rows.length) return;
        const next = d.rows[nextR].cells[sel.c];
        cell.s = (cell.s || 1) + (next.s || 1);
        if (!cell.t && next.t) cell.t = next.t;
        if (!cell.c && next.c) cell.c = next.c;
        d.rows[nextR].cells[sel.c] = { t: '' };
      } else if (op === 'split') {
        if (!needCell()) return;
        delete d.rows[sel.r].cells[sel.c].s;
      } else if (op === 'row-before') {
        const at = sel && sel.r >= 0 ? sel.r : d.rows.length;
        evtInsertRow(d, at);
        evtSel = { r: at, c: -1 };
      } else if (op === 'row-del') {
        if (!sel || sel.r < 0) { toast('Erst eine Zelle in der Zeile anklicken'); return; }
        if (d.rows.length <= 1) return;
        evtDeleteRow(d, sel.r);
        evtSel = null;
      } else if (op === 'col-add') {
        const at = sel && sel.c >= 0 ? sel.c + 1 : d.columns.length;
        d.columns.splice(at, 0, { name: '' });
        d.rows.forEach(row => row.cells.splice(at, 0, { t: '' }));
        evtSel = { r: -1, c: at };
      } else if (op === 'col-del') {
        if (!sel || sel.c < 0) { toast('Erst eine Zelle in der Spalte anklicken'); return; }
        const name = d.columns[sel.c].name || `Spalte ${sel.c + 1}`;
        if (d.rows.some(row => row.cells[sel.c].t) && !confirm(`Spalte „${name}“ mit Inhalt löschen?`)) return;
        d.columns.splice(sel.c, 1);
        d.rows.forEach(row => row.cells.splice(sel.c, 1));
        evtSel = null;
      } else if (op === 'acts') {
        const { done, skipped } = evtFillActs(d, evDetail.acts);
        toast(`${done} Auftritt${done === 1 ? '' : 'e'} eingetragen${skipped.length ? ` – ohne passende Spalte/Uhrzeit: ${skipped.join(', ')} (bei der Band „Bühne / Raum“ eintragen)` : ''}`);
      }
      evtRerender();
      evtSaveSoon(0);
    }));
    evtBindGrid();
  }

  // Tagesablauf zum Ausdrucken bzw. als PDF: fuer Bands, Technik und Team - ohne Gagen und Budget
  function printEvDaySheet(e, timeline) {
    const w = window.open('', '_blank');
    if (!w) { toast('Bitte Pop-ups für diese Seite erlauben'); return; }
    const esc = escapeHtml;
    const block = (title, pairs) => {
      const rows = pairs.filter(([, v]) => v).map(([l, v]) => `<tr><th>${esc(l)}</th><td>${esc(v)}</td></tr>`).join('');
      return rows ? `<h2>${esc(title)}</h2><table>${rows}</table>` : '';
    };
    const acts = e.acts.filter(a => a.status !== 'Abgesagt');
    const dateText = e.date ? new Date(e.date + 'T00:00:00').toLocaleDateString('de-DE', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) : 'Datum offen';
    w.document.write(`<!doctype html><html lang="de"><head><meta charset="utf-8"><title>${esc(e.title)} – Tagesablauf</title>
      <style>
        body { font: 12.5px/1.45 -apple-system, "Helvetica Neue", Arial, sans-serif; color: #111; margin: 28px; }
        h1 { font-size: 22px; margin: 0 0 2px; } .sub { color: #555; margin-bottom: 14px; }
        h2 { font-size: 14px; margin: 20px 0 6px; padding-bottom: 3px; border-bottom: 1.5px solid #111; }
        h3 { font-size: 13px; margin: 12px 0 4px; }
        table { width: 100%; border-collapse: collapse; } th, td { text-align: left; vertical-align: top; padding: 3px 8px 3px 0; border-bottom: 1px solid #ddd; }
        th { width: 170px; font-weight: 600; color: #444; } td { white-space: pre-wrap; }
        .tl td:first-child { width: 90px; font-variant-numeric: tabular-nums; font-weight: 700; white-space: nowrap; }
        .act { break-inside: avoid; }
        table.grid { table-layout: fixed; } table.grid th, table.grid td { border: 1px solid #bbb; padding: 3px 5px; width: auto; }
        table.grid tr:first-child th { background: #eee; } table.grid tr th:first-child { width: 60px; background: #f4f4f4; font-variant-numeric: tabular-nums; }
        .c-yellow { background: #fdf3c4; } .c-green { background: #d7f2df; } .c-blue { background: #d8e6fb; } .c-red { background: #f9d9d7; } .c-violet { background: #e8dcfb; } .c-grey { background: #e6e6e6; }
        * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
        @media print { body { margin: 0; } }
      </style></head><body>
      <h1>${esc(e.title)}</h1>
      <div class="sub">${esc([dateText, e.venue_name, e.subtitle].filter(Boolean).join(' · '))}</div>
      ${timeline.length ? `<h2>Ablauf</h2><table class="tl">${timeline.map(it => `<tr><td>${esc(evRange(it.time, it.end) || '–')}</td><td><strong>${esc(it.title)}</strong>${it.meta ? ` – ${esc(it.meta)}` : ''}</td></tr>`).join('')}</table>` : ''}
      ${e.tables.map(t => {
        const d = t.data;
        const covered = evtCovered(d);
        return `<h2>${esc(t.title)}</h2><table class="grid"><tr><th>${esc(d.label_header || '')}</th>${d.columns.map(c => `<th>${esc(c.name)}</th>`).join('')}</tr>
          ${d.rows.map((row, r) => `<tr><th>${esc(row.label)}</th>${row.cells.map((cell, c) => covered.has(`${r}:${c}`) ? ''
            : `<td${cell.s > 1 ? ` rowspan="${Math.min(cell.s, d.rows.length - r)}"` : ''} class="${cell.c ? 'c-' + cell.c : ''}">${esc(cell.t)}</td>`).join('')}</tr>`).join('')}</table>`;
      }).join('')}
      ${block('Location', [['Name', e.venue_name], ['Adresse', e.venue_address], ['Ansprechpartner', [e.venue_contact, e.venue_phone].filter(Boolean).join(' · ')],
        ['Anfahrt, Parken, Ladezone', e.venue_access], ['Bühne', e.venue_stage], ['Strom', e.venue_power], ['Backstage', e.venue_backstage]])}
      ${acts.length ? `<h2>Bands &amp; Künstler</h2>${acts.map(a => `<div class="act"><h3>${esc(a.name)}${a.set_start ? ` · Auftritt ${esc(evRange(a.set_start, a.set_end))}` : ''}</h3><table>
        ${[['Kontakt', [a.contact_person, a.phone].filter(Boolean).join(' · ')], ['Personen', a.members], ['Ankunft / Soundcheck', [a.arrival_time, a.soundcheck_time].filter(Boolean).join(' / ')],
          ['Kanäle', a.channels], ['Technik-Bedarf', a.tech_needs], ['Backline', a.backline], ['Catering', a.hospitality], ['Übernachtung', a.accommodation]]
          .filter(([, v]) => v).map(([l, v]) => `<tr><th>${esc(l)}</th><td>${esc(v)}</td></tr>`).join('')}</table></div>`).join('')}` : ''}
      ${block('Technik', [['Ton / PA', e.tech_pa], ['Licht', e.tech_light], ['Backline', e.tech_backline], ['Techniker', e.tech_staff], ['Sonstiges', e.tech_notes]])}
      ${e.crew.length ? `<h2>Team &amp; Dienstleister</h2><table>${e.crew.map(c => `<tr><th>${esc(c.name)}</th><td>${esc([c.role, evRange(c.time_from, c.time_to), c.phone].filter(Boolean).join(' · '))}</td></tr>`).join('')}</table>` : ''}
      ${block('Catering & Übernachtung', [['Catering', e.hosp_catering], ['Getränke', e.hosp_drinks], ['Übernachtung', e.hosp_accommodation], ['Sonstiges', e.hosp_notes]])}
      <script>window.onload = function () { window.print(); };<\/script>
      </body></html>`);
    w.document.close();
  }

  // ================= UMFRAGEN =================
  // Verwaltung der Umfragen mit oeffentlichem Link (/u/<token>). Ergebnistabelle aus
  // umfrage-table.js (dieselbe wie auf der oeffentlichen Seite).
  let svList = [];
  let svDetail = null;
  const svModal = document.getElementById('sv-modal-overlay');
  let svModalCfg = null;
  const svCellTimers = {};
  let svStatsPick = null;
  const svLink = (s) => `${location.origin}/u/${s.token}`;
  // Termine, Rollen, Einstellungen nur fuer Admins; alle anderen tragen nur Namen ein
  const svAdmin = () => !!(currentUser && currentUser.is_admin);

  function showSvList() {
    svDetail = null;
    document.getElementById('sv-list-view').classList.remove('hidden');
    document.getElementById('sv-detail-view').classList.add('hidden');
  }
  async function loadSurveys() {
    try { svList = await api('/api/surveys'); } catch (err) { toast(err.message); return; }
    if (svDetail) return openSurvey(svDetail.id);
    renderSvList();
  }
  function renderSvList() {
    document.getElementById('sv-new-btn').classList.toggle('hidden', !svAdmin());
    document.getElementById('sv-list').innerHTML = svList.length ? svList.map(s => `
      <button type="button" class="nk-card ${s.status !== 'offen' ? 'is-closed' : ''}" data-sv-card="${s.id}">
        <div class="nk-card-top"><span class="pill pill-xs ${s.status === 'offen' ? 'pill-ok' : 'pill-muted'}">${s.status === 'offen' ? 'offen' : 'geschlossen'}</span></div>
        <div class="nk-card-title">${escapeHtml(s.title)}</div>
        <div class="nk-card-meta">${s.layout === 'table' ? 'Tabelle · ' : ''}${s.options} Termin${s.options === 1 ? '' : 'e'} · ${s.responses} Antwort${s.responses === 1 ? '' : 'en'}${s.deadline ? ` · bis ${fmtDateDE(s.deadline)}` : ''}</div>
      </button>`).join('') : `
      <div class="empty-card"><div class="empty-card-icon">🗳️</div><strong>Noch keine Umfragen</strong>
        <span>Mit „+ Neue Umfrage“ Termine anlegen und den Link verschicken.</span></div>`;
    document.querySelectorAll('[data-sv-card]').forEach(el => el.addEventListener('click', () => openSurvey(+el.dataset.svCard)));
  }
  async function openSurvey(id) {
    try {
      const s = await api(`/api/surveys/${id}`);
      const isNew = !svDetail || svDetail.id !== s.id;
      svDetail = s;
      renderSvDetail();
      if (isNew) window.scrollTo({ top: 0 });
    } catch (err) { toast(err.message); showSvList(); renderSvList(); }
  }

  function renderSvDetail() {
    const s = svDetail;
    // Termine je Abschnitt chronologisch, Ersatztermine zwischen den Aufführungen (wie auf der öffentlichen Seite)
    s.options = SurveyTable.ordered(s.options);
    document.getElementById('sv-list-view').classList.add('hidden');
    const view = document.getElementById('sv-detail-view');
    view.classList.remove('hidden');
    const comments = s.responses.filter(r => r.comment);
    const missing = s.roles.filter(role => !s.cast[role] && !s.responses.some(r => r.role === role));
    const stats = SurveyTable.statsHtml(s, SurveyTable.hasPerson(s, svStatsPick) ? svStatsPick : null);
    view.innerHTML = `
      <nav class="folder-path">
        <button type="button" class="link-btn" id="sv-back">🗳️ Umfragen</button>
        <span>›</span><strong>${escapeHtml(s.title)}</strong>
      </nav>
      <div class="card detail-hero">
        <div class="detail-hero-main">
          <div class="detail-hero-kicker">${svAdmin() ? `<select id="sv-status" class="status-select">
            <option value="offen" ${s.status === 'offen' ? 'selected' : ''}>offen</option>
            <option value="geschlossen" ${s.status !== 'offen' ? 'selected' : ''}>geschlossen</option></select>`
            : `<span class="pill pill-xs ${s.status === 'offen' ? 'pill-ok' : 'pill-muted'}">${s.status === 'offen' ? 'offen' : 'geschlossen'}</span>`}</div>
          <h2 class="detail-title">${escapeHtml(s.title)}</h2>
          <div class="detail-meta">
            <span>${s.options.length} Termine</span><span>${s.responses.length} Antworten</span>
            ${s.deadline ? `<span>Antworten bis ${fmtDateDE(s.deadline)}</span>` : ''}
            ${missing.length ? `<span class="finance-missing">Noch offen: ${escapeHtml(missing.join(', '))}</span>` : ''}
          </div>
          <div class="sv-linkbox">
            <input type="text" readonly value="${escapeHtml(svLink(s))}" id="sv-link-input">
            <button type="button" id="sv-copy">Link kopieren</button>
            <a class="ghost-link" href="${escapeHtml(svLink(s))}" target="_blank" rel="noopener">Öffnen</a>
          </div>
          ${s.description ? `<div class="detail-notes">${escapeHtml(s.description)}</div>` : ''}
        </div>
        <div class="detail-actions ev-hero-actions">
          ${svAdmin() ? '<button type="button" class="ghost" id="sv-edit">Einstellungen</button>' : ''}
          <a class="ghost-link" href="/api/surveys/${s.id}/export.xlsx">Excel</a>
          ${svAdmin() ? '<button type="button" class="danger" id="sv-delete">Löschen</button>' : ''}
        </div>
      </div>
      <div class="card">
        <div class="section-card-head"><h3>📋 Tabelle</h3>
          <div class="section-head-actions">${svAdmin() && Object.keys(s.cast).length ? '<button type="button" class="ghost" id="sv-member-links" title="Persönliche Links aller Darsteller kopieren, z.B. für WhatsApp">🔗 Darsteller-Links</button>' : ''}
            <button type="button" class="ghost" id="sv-add-response">+ Person eintragen</button></div></div>
        <p class="hint">${svAdmin() ? `Termine oben direkt eintragen (Abschnitt, Bezeichnung, Datum, Uhrzeit), Rollen/Aufgaben links. Zellen anklicken schaltet um: leer → ✓ → ${s.allow_maybe ? '? → ' : ''}✗. Namen anklicken für Name, Rolle, Kommentar.
          Doppelbesetzung: Rolle als „SONJA: Anna / Berta“ eintragen – dann wählt man je Termin aus, wer spielt.`
          : `Namen eintragen: bei Rollen mit Besetzung je Termin auswählen, wer spielt; sonst Zellen anklicken (leer → ✓ → ✗). Termine und Rollen ändert der Admin.`}</p>
        ${svGridHtml(s)}
      </div>
      ${stats ? `<div class="card">${stats}</div>` : ''}
      ${comments.length ? `<div class="card"><div class="section-card-head"><h3>💬 Kommentare</h3></div><div class="sponsor-info">
        ${comments.map(r => `<div><span>${escapeHtml([r.role, r.name].filter(Boolean).join(' · '))}</span><p>${escapeHtml(r.comment)}</p></div>`).join('')}</div></div>` : ''}`;

    document.getElementById('sv-back').addEventListener('click', () => { showSvList(); loadSurveys(); });
    document.getElementById('sv-copy').addEventListener('click', async () => {
      // als Link mit dem Titel als Text (z.B. in Mails), sonst nur die Adresse
      const html = `<a href="${escapeHtml(svLink(s))}">${escapeHtml(s.title)}</a>`;
      try {
        if (window.ClipboardItem) {
          await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([html], { type: 'text/html' }), 'text/plain': new Blob([svLink(s)], { type: 'text/plain' }) })]);
        } else await navigator.clipboard.writeText(svLink(s));
        toast('Link kopiert');
      } catch (e) {
        try { await navigator.clipboard.writeText(svLink(s)); toast('Link kopiert'); } catch (e2) { document.getElementById('sv-link-input').select(); }
      }
    });
    if (svAdmin()) document.getElementById('sv-status').addEventListener('change', async (ev) => {
      try { svDetail = await api(`/api/surveys/${s.id}`, { method: 'PUT', body: JSON.stringify({ status: ev.target.value }) }); renderSvDetail(); }
      catch (err) { alert(err.message); }
    });
    if (svAdmin()) document.getElementById('sv-edit').addEventListener('click', () => openSvSurveyModal(s));
    if (svAdmin()) document.getElementById('sv-delete').addEventListener('click', async () => {
      if (!confirm(`Umfrage „${s.title}“ mit allen ${s.responses.length} Antworten löschen? Der Link funktioniert danach nicht mehr.`)) return;
      await api(`/api/surveys/${s.id}`, { method: 'DELETE' });
      showSvList();
      loadSurveys();
    });
    document.getElementById('sv-add-response').addEventListener('click', () => openSvResponseModal(null));
    // Persoenliche Links der Darsteller: nur damit koennen sie ihre Zeile ausfuellen und festlegen, wer spielt
    const memberLink = (r) => `${svLink(s)}?e=${r.edit_token}`;
    const copyText = async (text, msg) => {
      try { await navigator.clipboard.writeText(text); toast(msg); } catch (e) { prompt('Kopieren:', text); }
    };
    view.querySelectorAll('[data-svg-member-link]').forEach(b => b.addEventListener('click', () => {
      const r = s.responses.find(x => x.id === +b.dataset.svgMemberLink);
      copyText(memberLink(r), `Link für ${r.name} kopiert`);
    }));
    const allLinks = document.getElementById('sv-member-links');
    if (allLinks) allLinks.addEventListener('click', () => {
      const lines = [`${s.title} – eure persönlichen Links (bitte nicht weitergeben):`, ''];
      s.roles.filter(role => s.cast[role]).forEach(role => s.cast[role].forEach(n => {
        const r = s.responses.find(x => x.role === role && x.name === n);
        if (r && r.edit_token) lines.push(`${role} – ${n}: ${memberLink(r)}`);
      }));
      copyText(lines.join('\n'), 'Alle Darsteller-Links kopiert');
    });
    svBindGrid(view);
    SurveyTable.fit(view);
    SurveyTable.bindStats(view, s, (key) => { svStatsPick = key; });
    view.querySelectorAll('[data-sv-cast]').forEach(sel => sel.addEventListener('change', async () => {
      const [ri, oid] = sel.dataset.svCast.split(':').map(Number);
      if (svStructTimer) await svSaveStructure(false);
      try {
        const fresh = await api(`/api/surveys/${s.id}/cast`, { method: 'PUT', body: JSON.stringify({ role: s.roles[ri], option_id: oid, person: sel.value }) });
        if (svDetail && svDetail.id === s.id) { svAdopt(fresh); renderSvDetail(); }
        const again = document.querySelector(`#sv-detail-view [data-sv-cast="${ri}:${oid}"]`);
        if (again) again.focus();
      } catch (err) { toast(err.message); }
    }));
    view.querySelectorAll('[data-sv-cell]').forEach(td => {
      const toggle = () => {
        const [rid, oid] = td.dataset.svCell.split(':').map(Number);
        const r = s.responses.find(x => x.id === rid);
        const v = SurveyTable.nextValue(r.answers[oid], s.allow_maybe);
        if (v) r.answers[oid] = v; else delete r.answers[oid];
        renderSvDetail();
        const again = document.querySelector(`#sv-detail-view [data-sv-cell="${rid}:${oid}"]`);
        if (again) again.focus();
        clearTimeout(svCellTimers[rid]);
        svCellTimers[rid] = setTimeout(async () => {
          delete svCellTimers[rid];
          try {
            const fresh = await api(`/api/surveys/${s.id}/responses/${rid}`, { method: 'PUT', body: JSON.stringify({ name: r.name, role: r.role, comment: r.comment, answers: r.answers }) });
            if (!Object.keys(svCellTimers).length && svDetail && svDetail.id === s.id) { svAdopt(fresh); renderSvDetail(); }
          } catch (err) { toast(err.message); }
        }, 500);
      };
      td.addEventListener('click', toggle);
      td.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggle(); } });
    });
    view.querySelectorAll('[data-sv-response]').forEach(el => {
      const go = () => openSvResponseModal(s.responses.find(r => r.id === +el.dataset.svResponse));
      el.addEventListener('click', go);
      el.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') go(); });
    });
  }

  // ---- Dialog ----
  function openSvModal(cfg) {
    svModalCfg = cfg;
    document.getElementById('sv-modal-heading').textContent = cfg.heading;
    document.getElementById('sv-modal-submit').textContent = cfg.submitLabel || 'Speichern';
    document.getElementById('sv-modal-delete').classList.toggle('hidden', !cfg.onDelete);
    document.getElementById('sv-modal-fields').innerHTML = cfg.html;
    if (cfg.init) cfg.init();
    svModal.classList.remove('hidden');
  }
  const closeSvModal = () => { svModal.classList.add('hidden'); svModalCfg = null; };
  document.getElementById('sv-modal-cancel').addEventListener('click', closeSvModal);
  svModal.addEventListener('click', (e) => { if (e.target === svModal) closeSvModal(); });
  document.getElementById('sv-modal-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!svModalCfg) return;
    if (svStructTimer) await svSaveStructure(false); // offene Tabellen-Aenderungen zuerst speichern
    try { await svModalCfg.onSave(); closeSvModal(); } catch (err) { alert(err.message); }
  });
  document.getElementById('sv-modal-delete').addEventListener('click', async () => {
    if (!svModalCfg || !svModalCfg.onDelete || !confirm(svModalCfg.deleteConfirm)) return;
    try { await svModalCfg.onDelete(); closeSvModal(); } catch (err) { alert(err.message); }
  });

  // Termine-Zeile im Editor
  function svOptionRowHtml(o = {}) {
    return `<div class="sv-opt-row" data-id="${o.id || ''}">
      <input type="text" class="sv-o-section" placeholder="Abschnitt" value="${escapeHtml(o.section || '')}" list="sv-sections">
      <input type="text" class="sv-o-label" placeholder="Bezeichnung" value="${escapeHtml(o.label || '')}">
      <input type="date" class="sv-o-date" value="${escapeHtml(o.date || '')}">
      <input type="text" class="sv-o-time" placeholder="Uhrzeit" value="${escapeHtml(o.time || '')}">
      <button type="button" class="ghost sv-o-del" title="Termin entfernen" aria-label="Termin entfernen">✕</button>
    </div>`;
  }
  // "11.06.26 19 Uhr Generalprobe" → Datum, Uhrzeit, Bezeichnung; "# Abschnitt" setzt den Abschnitt
  function svParseLines(text) {
    let section = '';
    const out = [];
    text.split('\n').map(l => l.trim()).filter(Boolean).forEach(line => {
      if (line.startsWith('#')) { section = line.replace(/^#+/, '').trim(); return; }
      let rest = line;
      let date = '';
      const dm = rest.match(/(\d{1,2})\.(\d{1,2})\.(\d{2,4})?/);
      if (dm) {
        let y = dm[3] ? +dm[3] : new Date().getFullYear();
        if (y < 100) y += 2000;
        date = `${y}-${pad2(+dm[2])}-${pad2(+dm[1])}`;
        rest = rest.replace(dm[0], ' ');
      }
      let time = '';
      const tm = rest.match(/\b\d{1,2}(:\d{2})?\s*Uhr\b|\b\d{1,2}:\d{2}\b/i);
      if (tm) { time = tm[0].replace(/\s+/g, ' ').trim(); rest = rest.replace(tm[0], ' '); }
      rest = rest.replace(/\b(Mo|Di|Mi|Do|Fr|Sa|So|Montag|Dienstag|Mittwoch|Donnerstag|Freitag|Samstag|Sonntag)\b,?/gi, ' ').replace(/\s+/g, ' ').replace(/^[-–,:\s]+|[-–,:\s]+$/g, '');
      if (date || rest) out.push({ section, label: rest, date, time });
    });
    return out;
  }

  function openSvSurveyModal(s) {
    const isNew = !s;
    const sectionNames = s ? [...new Set(s.options.map(o => o.section).filter(Boolean))] : [];
    openSvModal({
      heading: isNew ? 'Neue Umfrage' : 'Umfrage bearbeiten',
      submitLabel: isNew ? 'Anlegen' : 'Speichern',
      html: `
        <label>Titel <input type="text" id="svf-title" required value="${escapeHtml(s ? s.title : '')}" placeholder="z.B. Verfügbarkeit Musical 2027"></label>
        <label>Beschreibung (steht oben auf der Umfrageseite) <textarea id="svf-description" rows="2">${escapeHtml(s ? s.description || '' : '')}</textarea></label>
        <label>Darstellung für die Teilnehmer <select id="svf-layout">
          <option value="form" ${!s || s.layout !== 'table' ? 'selected' : ''}>Formular – Termine untereinander, darunter die Tabelle</option>
          <option value="table" ${s && s.layout === 'table' ? 'selected' : ''}>Tabelle – alle tragen sich direkt in die Tabelle ein (wie Excel)</option></select></label>
        <label class="ev-check sv-open-edit"><input type="checkbox" id="svf-open_edit" ${s && s.open_edit ? 'checked' : ''}><span>Tabelle: alle dürfen alle Zeilen ändern (sonst nur die eigene)</span></label>
        <div class="time-row">
          <label>Antworten bis <input type="date" id="svf-deadline" value="${escapeHtml(s ? s.deadline || '' : '')}"></label>
          <div class="sv-flags">
            <label class="ev-check"><input type="checkbox" id="svf-show_results" ${!s || s.show_results ? 'checked' : ''}><span>Teilnehmer sehen die Tabelle</span></label>
          </div>
        </div>
        <label>Rollen / Aufgaben (eine pro Zeile, optional – werden die Zeilen der Tabelle)
          <textarea id="svf-roles" rows="5" placeholder="SONJA: Anna / Berta&#10;BARBARA: Clara / Doris&#10;…&#10;Tontechnik&#10;Lichttechnik">${escapeHtml(s ? s.roles_text : '')}</textarea></label>
        <div class="ev-subhead">Termine</div>
        <datalist id="sv-sections">${sectionNames.map(n => `<option value="${escapeHtml(n)}">`).join('')}<option value="Aufführungen"><option value="Proben"></datalist>
        <div id="sv-opt-rows">${(s ? s.options : []).map(svOptionRowHtml).join('')}</div>
        <button type="button" class="ghost" id="sv-opt-add">+ Termin</button>
        <details class="sv-paste">
          <summary>Mehrere Termine auf einmal einfügen</summary>
          <p class="hint">Eine Zeile pro Termin, z.B. „11.06.26 19 Uhr Generalprobe“. Eine Zeile „# Probenwochenenden“ setzt den Abschnitt für die folgenden Termine.</p>
          <textarea id="sv-paste-text" rows="5" placeholder="# Aufführungen&#10;11.06.26 Generalprobe&#10;12.06.26 1&#10;# Probenwochenenden&#10;22.05.26 19 Uhr"></textarea>
          <button type="button" class="ghost" id="sv-paste-apply">Übernehmen</button>
        </details>`,
      init: () => {
        const rows = document.getElementById('sv-opt-rows');
        const bindDel = () => rows.querySelectorAll('.sv-o-del').forEach(b => { b.onclick = () => b.closest('.sv-opt-row').remove(); });
        const append = (opts) => { rows.insertAdjacentHTML('beforeend', opts.map(svOptionRowHtml).join('')); bindDel(); };
        bindDel();
        document.getElementById('sv-opt-add').addEventListener('click', () => {
          const last = rows.querySelector('.sv-opt-row:last-child .sv-o-section');
          append([{ section: last ? last.value : '' }]);
          rows.querySelector('.sv-opt-row:last-child .sv-o-label').focus();
        });
        document.getElementById('sv-paste-apply').addEventListener('click', () => {
          const parsed = svParseLines(document.getElementById('sv-paste-text').value);
          if (!parsed.length) { toast('Keine Termine erkannt'); return; }
          append(parsed);
          document.getElementById('sv-paste-text').value = '';
          toast(`${parsed.length} Termine übernommen`);
        });
        const layoutSel = document.getElementById('svf-layout');
        const syncLayout = () => document.querySelector('.sv-open-edit').classList.toggle('hidden', layoutSel.value !== 'table');
        layoutSel.addEventListener('change', syncLayout);
        syncLayout();
        if (isNew) setTimeout(() => document.getElementById('svf-title').focus(), 0);
      },
      onSave: async () => {
        const payload = {
          title: document.getElementById('svf-title').value.trim(),
          description: document.getElementById('svf-description').value.trim(),
          deadline: document.getElementById('svf-deadline').value,
          show_results: document.getElementById('svf-show_results').checked,
          layout: document.getElementById('svf-layout').value,
          open_edit: document.getElementById('svf-open_edit').checked,
          roles: document.getElementById('svf-roles').value,
          options: [...document.querySelectorAll('#sv-opt-rows .sv-opt-row')].map(r => ({
            id: r.dataset.id ? +r.dataset.id : null,
            section: r.querySelector('.sv-o-section').value, label: r.querySelector('.sv-o-label').value,
            date: r.querySelector('.sv-o-date').value, time: r.querySelector('.sv-o-time').value,
          })),
        };
        const removed = s ? s.options.filter(o => !payload.options.some(p => p.id === o.id)) : [];
        if (removed.length && s.responses.length && !confirm(`${removed.length} Termin(e) entfernt – die Antworten dazu gehen verloren. Trotzdem speichern?`)) throw new Error('Abgebrochen');
        svDetail = isNew
          ? await api('/api/surveys', { method: 'POST', body: JSON.stringify(payload) })
          : await api(`/api/surveys/${s.id}`, { method: 'PUT', body: JSON.stringify(payload) });
        svList = await api('/api/surveys');
        renderSvDetail();
      },
    });
  }
  document.getElementById('sv-new-btn').addEventListener('click', openSvQuickCreate);

  // ---- Tabellen-Editor: Termine (Spalten) und Rollen/Aufgaben (Zeilen) direkt in der Tabelle ----
  let svStructTimer = null;
  let svRenames = {};
  // Antwort vom Server uebernehmen, ohne noch nicht gespeicherte Tabellen-Aenderungen zu verlieren
  function svAdopt(fresh) {
    if (svStructTimer && svDetail && svDetail.id === fresh.id) { fresh.options = svDetail.options; fresh.roles = svDetail.roles; fresh.cast = svDetail.cast; }
    svDetail = fresh;
  }
  async function svSaveStructure(rerender) {
    clearTimeout(svStructTimer);
    svStructTimer = null;
    const s = svDetail;
    const renames = svRenames;
    svRenames = {};
    try {
      const fresh = await api(`/api/surveys/${s.id}`, { method: 'PUT', body: JSON.stringify({
        options: s.options.map(o => ({ id: o.id || null, section: o.section, label: o.label, date: o.date, time: o.time, note: o.note, time_inherit: o.time_inherit ? 1 : 0, keep: true })),
        roles: s.roles.map(r => (s.cast[r] && s.cast[r].length ? `${r}: ${s.cast[r].join(' / ')}` : r)).join('\n'), role_renames: renames,
      }) });
      if (svDetail && svDetail.id === s.id) {
        if (rerender) { svAdopt(fresh); renderSvDetail(); }
        else if (!svStructTimer) { // nur neue IDs und Antworten uebernehmen, Fokus bleibt
          s.options.forEach((o, i) => { if (!o.id && fresh.options[i]) o.id = fresh.options[i].id; });
          svDetail.responses = fresh.responses;
        }
      }
    } catch (err) { toast('Nicht gespeichert: ' + err.message); }
  }
  const svSaveSoon = () => { clearTimeout(svStructTimer); svStructTimer = setTimeout(() => svSaveStructure(false), 700); };

  function svGridHtml(s) {
    const opts = s.options;
    const adm = svAdmin();
    const cc = SurveyTable.colClasses(opts);
    // Kopfzellen nur fuer Admins bearbeitbar
    const ed = (o, f, text, extra = '') => `<th class="${cc.get(o)}"${adm ? ` contenteditable="true" spellcheck="false" data-svg-o="${opts.indexOf(o)}" data-svg-f="${f}"` : ''} title="${escapeHtml(text || '')}"${extra}>${escapeHtml(text || '')}</th>`;
    const colCount = opts.length;
    const rows = [];
    s.roles.forEach((role, ri) => {
      const rs = s.responses.filter(r => r.role === role);
      const cast = s.cast[role];
      // Rollenname; bei Besetzung zeigt das Bearbeiten "SONJA: Anna / Berta"
      const roleCell = (first) => `<div class="svg-rolehead">${adm ? `<span class="svg-role" contenteditable="true" spellcheck="false" data-svg-role="${ri}"
          title="${cast ? 'Rolle und Besetzung ändern, z.B. „SONJA: Anna / Berta“' : 'Umbenennen; mit „: Name / Name“ wird eine Besetzung daraus'}">${escapeHtml(role)}</span>` : `<span class="svg-role svg-role-ro">${escapeHtml(role)}</span>`}
        ${first ? `<span class="svg-row-tools">${cast ? '' : `<button type="button" class="svg-mini" data-svg-add-person="${escapeHtml(role)}" title="Person für ${escapeHtml(role)} eintragen">+ Person</button>`}
        ${adm ? `<button type="button" class="svg-mini svg-del" data-svg-del-role="${ri}" title="Zeile ${escapeHtml(role)} löschen" aria-label="Zeile löschen">✕</button>` : ''}</span>` : ''}</div>`;
      if (cast) {
        // Rollenzeile (wer spielt), darunter die Darsteller mit ✓/✗ und persoenlichem Link
        rows.push(`<tr class="sv-cast-row"><th class="sv-name">${roleCell(true)}<div class="sv-role-sub">wer spielt?</div></th>
          ${opts.map(o => SurveyTable.castCellHtml(s, role, ri, o, adm, cc.get(o))).join('')}<td class="svg-pad"></td></tr>`);
        cast.forEach((n, mi) => {
          const r = rs.find(x => x.name === n);
          if (!r) return;
          const link = adm && r.edit_token ? `<button type="button" class="svg-mini svg-link" data-svg-member-link="${r.id}" title="Persönlichen Link für ${escapeHtml(n)} kopieren" aria-label="Link kopieren">🔗</button>` : '';
          rows.push(`<tr class="sv-member-row"><th class="sv-name">${SurveyTable.memberLabelHtml(s, role, n, mi, link)}${r.comment ? ` <span class="sv-comment" title="${escapeHtml(r.comment)}">💬</span>` : ''}</th>
            ${opts.map(o => { const v = o.id ? r.answers[o.id] : null; return `<td class="sv-cell sv-avail ${v ? 'sv-' + v : ''}${adm ? ' sv-editable' : ''} ${cc.get(o)}"${adm && o.id ? ` data-sv-cell="${r.id}:${o.id}" tabindex="0"` : ''}>${v ? SurveyTable.SYMBOL[v] : ''}</td>`; }).join('')}<td class="svg-pad"></td></tr>`);
        });
      } else if (!rs.length) rows.push(`<tr><th class="sv-name sv-open">${roleCell(true)}</th>${opts.map(o => `<td class="sv-cell svg-empty ${cc.get(o)}" data-svg-add-person="${escapeHtml(role)}" title="Person für ${escapeHtml(role)} eintragen"></td>`).join('')}<td class="svg-pad"></td></tr>`);
      rs.filter(r => !cast || !cast.includes(r.name)).forEach((r, i) => rows.push(svRespRow(s, r, roleCell(i === 0 && !cast), cc)));
    });
    s.responses.filter(r => !r.role || !s.roles.includes(r.role)).forEach(r => rows.push(svRespRow(s, r, '', cc)));
    // Verfuegbarkeit der Darsteller ist keine Zusage - gezaehlt wird, wer laut Besetzung spielt
    const count = (o, v) => s.responses.filter(r => r.answers[o.id] === v && !SurveyTable.isCastMember(s, r)).length;
    const rowhead = (label) => `<th class="sv-name svg-rowhead">${label}</th>`;
    return `<div class="evt-wrap svg-wrap"><table class="sv-table svg sv-fit" style="--sv-cols:${colCount}">
      <thead>
        <tr class="sv-h-month">${rowhead('')}${opts.length ? SurveyTable.monthCells(opts) : ''}
          <th class="svg-add" rowspan="5">${adm ? '<button type="button" class="ghost" id="svg-add-col" title="Termin hinzufügen – wird nach Datum einsortiert">+ Termin</button>' : ''}</th></tr>
        <tr class="svg-h svg-sections">${rowhead('Abschnitt')}${opts.map((o, i) => ed(o, 'section', o.section,
          ` data-same="${i > 0 && (opts[i - 1].section || '') === (o.section || '') ? 1 : 0}" data-solo="${(opts[i + 1] || {}).section === o.section ? 0 : 1}"`)).join('')}</tr>
        <tr class="sv-h-label svg-h">${rowhead('Bezeichnung')}${opts.map(o => ed(o, 'label', o.label)).join('')}</tr>
        <tr class="svg-h svg-dates">${rowhead('Datum')}${opts.map((o, i) => adm ? `<th class="svg-date ${cc.get(o)}"><input type="date" data-svg-date="${i}" value="${escapeHtml(o.date || '')}" aria-label="Datum" tabindex="-1">
          <button type="button" class="svg-date-btn" data-svg-date-btn="${i}" title="Datum wählen">${svDateText(o.date)}</button>
          <button type="button" class="svg-col-del" data-svg-del-col="${i}" title="Termin löschen" aria-label="Termin löschen">✕</button></th>`
          : `<th class="svg-date ${cc.get(o)}"><span class="svg-date-btn">${o.date ? svDateText(o.date) : ''}</span></th>`).join('')}</tr>
        <tr class="svg-h">${rowhead('Uhrzeit')}${opts.map((o, i) => (adm ? svTimeCell(s, o, i, cc) : `<th class="svg-time-cell ${cc.get(o)}">${escapeHtml(o.time || '')}</th>`)).join('')}</tr>
      </thead>
      <tbody>${rows.join('') || `<tr><th class="sv-name sv-open">Noch keine Zeilen</th>${opts.map(o => `<td class="${cc.get(o)}"></td>`).join('')}<td class="svg-pad"></td></tr>`}
        <tr class="svg-addrow"><th class="sv-name">${adm ? '<button type="button" class="ghost" id="svg-add-role">+ Zeile (Rolle / Aufgabe)</button>' : ''}</th><td colspan="${colCount + 1}"><button type="button" class="ghost" id="svg-add-free">+ Person ohne Rolle</button></td></tr>
      </tbody>
      <tfoot><tr class="sv-sum"><th class="sv-name">Zusagen</th>${opts.map(o => { const m = count(o, 'maybe'); return `<td class="${cc.get(o)}">${o.id ? count(o, 'yes') + SurveyTable.castFilled(s, o.id) : ''}${m ? `<small>+${m}?</small>` : ''}</td>`; }).join('')}<td class="svg-pad"></td></tr></tfoot>
    </table></div>${SurveyTable.noteHtml(s)}`;
  }
  // Kompaktes Datum im Spaltenkopf ("04.03." + "Do"), Klick oeffnet die Datumsauswahl
  const svDateText = (iso) => (iso ? `${SurveyTable.dateHtml(iso)}<small>${escapeHtml(SurveyTable.weekday(iso).slice(0, 2))}</small>` : '<span class="svg-nodate">+ Datum</span>');
  // Erster Termin eines Abschnitts (z.B. die Premiere) gibt die Uhrzeit fuer die gekoppelten Termine vor
  const svFirstOfSection = (s, o) => s.options.find(x => (x.section || '') === (o.section || ''));
  function svTimeCell(s, o, i, cc) {
    const first = svFirstOfSection(s, o);
    const span = `<span class="svg-time" contenteditable="true" spellcheck="false" data-svg-o="${i}" data-svg-f="time">${escapeHtml(o.time || '')}</span>`;
    const ex = ` ${cc.get(o)}`;
    if (first === o) return `<th class="svg-time-cell${ex}">${span}</th>`;
    if (o.time_inherit) return `<th class="svg-time-cell svg-inherit${ex}" title="Uhrzeit wie „${escapeHtml(first.label || 'erster Termin')}“"><span data-svg-inh="${i}">${escapeHtml(o.time || '–')}</span>
      <button type="button" class="svg-mini svg-del" data-svg-unlink="${i}" title="Eigene Uhrzeit für diesen Termin" aria-label="Uhrzeit entkoppeln">✕</button></th>`;
    return `<th class="svg-time-cell${ex}">${span}<button type="button" class="svg-mini" data-svg-link="${i}" title="Wieder Uhrzeit von „${escapeHtml(first.label || 'erster Termin')}“ nehmen" aria-label="Uhrzeit koppeln">↺</button></th>`;
  }
  function svRespRow(s, r, roleHtml, cc) {
    return `<tr class="sv-row-edit"><th class="sv-name">${roleHtml}<span class="svg-person sv-click" data-sv-response="${r.id}" tabindex="0" title="Name, Rolle, Kommentar ändern">${escapeHtml(r.name)}</span>${r.comment ? ` <span class="sv-comment" title="${escapeHtml(r.comment)}">💬</span>` : ''}</th>
      ${s.options.map(o => { const v = o.id ? r.answers[o.id] : null; return `<td class="sv-cell sv-editable ${v ? 'sv-' + v : ''} ${cc.get(o)}"${o.id ? ` data-sv-cell="${r.id}:${o.id}" tabindex="0"` : ''}>${v ? SurveyTable.SYMBOL[v] : ''}</td>`; }).join('')}<td class="svg-pad"></td></tr>`;
  }

  function svBindGrid(view) {
    const s = svDetail;
    view.querySelectorAll('[data-svg-o]').forEach(el => {
      el.addEventListener('input', () => {
        const o = s.options[+el.dataset.svgO];
        o[el.dataset.svgF] = el.innerText.trim();
        // Uhrzeit des ersten Termins an die gekoppelten Termine weitergeben
        if (el.dataset.svgF === 'time' && svFirstOfSection(s, o) === o) {
          s.options.forEach((x, j) => {
            if (x !== o && x.time_inherit && (x.section || '') === (o.section || '')) {
              x.time = o.time;
              const t = view.querySelector(`[data-svg-inh="${j}"]`);
              if (t) t.textContent = o.time || '–';
            }
          });
        }
        svSaveSoon();
      });
      el.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); el.blur(); } });
    });
    view.querySelectorAll('[data-svg-date]').forEach(inp => inp.addEventListener('change', () => {
      s.options[+inp.dataset.svgDate].date = inp.value || null;
      inp.nextElementSibling.innerHTML = svDateText(inp.value);
      // neues Datum: Spalte gleich chronologisch einsortieren
      if (SurveyTable.ordered(s.options).some((o, i) => o !== s.options[i])) svSaveStructure(true);
      else svSaveSoon();
    }));
    view.querySelectorAll('[data-svg-date-btn]').forEach(b => b.addEventListener('click', () => {
      const inp = b.previousElementSibling;
      try { inp.showPicker(); } catch (e) { inp.focus(); inp.click(); }
    }));
    // Rolle bearbeiten: beim Anklicken steht die ganze Zeile da ("SONJA: Anna / Berta"),
    // so lassen sich Rolle und Besetzung zusammen aendern, anlegen oder entfernen
    view.querySelectorAll('[data-svg-role]').forEach(el => {
      const ri = +el.dataset.svgRole;
      const line = () => { const r = s.roles[ri]; return s.cast[r] ? `${r}: ${s.cast[r].join(' / ')}` : r; };
      el.addEventListener('focus', () => { el.innerText = line(); });
      el.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); el.blur(); }
        if (ev.key === 'Escape') { el.innerText = line(); el.blur(); }
      });
      el.addEventListener('blur', () => {
        const before = s.roles[ri];
        const oldCast = s.cast[before] || [];
        const typed = el.innerText.trim();
        if (!typed || typed === line()) { el.innerText = before; return; }
        const m = typed.match(/^([^:]+?)\s*:\s*(.*)$/);
        const names = m ? [...new Set(m[2].split(/[\/,]/).map(n => n.trim()).filter(Boolean))] : [];
        const now = m ? m[1] : typed;
        if (now !== before && s.roles.includes(now)) { toast(`„${now}“ gibt es schon`); el.innerText = before; return; }
        // gleiche Anzahl Namen = umbenannt (Eintraege bleiben), sonst gehen Eintraege entfernter Namen verloren
        const lost = oldCast.length !== names.length ? oldCast.filter(n => !names.includes(n)) : [];
        const cells = Object.values(s.cast_cells[before] || {});
        const n = cells.filter(v => v.split('/').some(x => lost.includes(x))).length;
        if (n && !confirm(`${lost.join(', ')} entfernen? ${n} eingetragene Termin${n === 1 ? '' : 'e'} gehen verloren.`)) { el.innerText = before; return; }
        s.roles[ri] = now;
        if (now !== before) svRenames[before] = now;
        delete s.cast[before];
        if (names.length) s.cast[now] = names;
        svSaveStructure(true);
      });
    });
    view.querySelectorAll('[data-svg-unlink]').forEach(b => b.addEventListener('click', async () => {
      const i = +b.dataset.svgUnlink;
      s.options[i].time_inherit = 0;
      await svSaveStructure(true);
      const el = document.querySelector(`[data-svg-o="${i}"][data-svg-f="time"]`);
      if (el) { el.focus(); document.getSelection().selectAllChildren(el); }
    }));
    view.querySelectorAll('[data-svg-link]').forEach(b => b.addEventListener('click', () => {
      const o = s.options[+b.dataset.svgLink];
      o.time_inherit = 1;
      o.time = svFirstOfSection(s, o).time;
      svSaveStructure(true);
    }));
    view.querySelectorAll('[data-svg-del-col]').forEach(b => b.addEventListener('click', () => {
      const i = +b.dataset.svgDelCol;
      const o = s.options[i];
      const n = s.responses.filter(r => o.id && r.answers[o.id]).length;
      if (n && !confirm(`Termin „${[o.label, o.date && fmtDateDE(o.date)].filter(Boolean).join(' ')}“ mit ${n} Antwort${n === 1 ? '' : 'en'} löschen?`)) return;
      s.options.splice(i, 1);
      svSaveStructure(true);
    }));
    view.querySelectorAll('[data-svg-del-role]').forEach(b => b.addEventListener('click', () => {
      const role = s.roles[+b.dataset.svgDelRole];
      const n = s.responses.filter(r => r.role === role).length;
      if (!confirm(n ? `Zeile „${role}“ löschen? Die ${n} eingetragene${n === 1 ? '' : 'n'} Person${n === 1 ? '' : 'en'} bleibt/bleiben ohne Rolle erhalten.` : `Zeile „${role}“ löschen?`)) return;
      s.roles.splice(+b.dataset.svgDelRole, 1);
      delete s.cast[role];
      svSaveStructure(true);
    }));
    view.querySelectorAll('[data-svg-add-person]').forEach(b => b.addEventListener('click', () => openSvResponseModal(null, b.dataset.svgAddPerson)));
    document.getElementById('svg-add-free').addEventListener('click', () => openSvResponseModal(null, ''));
    if (!svAdmin()) return; // Termine und Rollen nur fuer Admins
    document.getElementById('svg-add-col').addEventListener('click', async () => {
      const last = s.options[s.options.length - 1];
      const first = last ? svFirstOfSection(s, last) : null;
      s.options.push({ id: null, section: last ? last.section : '', label: '', date: null, time: first ? first.time : '', time_inherit: last ? 1 : 0 });
      await svSaveStructure(true);
      const cell = document.querySelector(`[data-svg-date="${s.options.length - 1}"]`);
      if (cell) { cell.focus(); cell.closest('.svg-wrap').scrollLeft = 99999; }
    });
    document.getElementById('svg-add-role').addEventListener('click', async () => {
      let name = 'Neue Zeile', n = 2;
      while (s.roles.includes(name)) name = `Neue Zeile ${n++}`;
      s.roles.push(name);
      await svSaveStructure(true);
      const el = document.querySelector(`[data-svg-role="${s.roles.length - 1}"]`);
      if (el) { el.focus(); document.getSelection().selectAllChildren(el); }
    });
  }

  // Vorlagen fuer neue Umfragen: gleich als Tabelle
  const SV_TEMPLATES = {
    musical: { roles: '', sections: ['Aufführungen', 'Probenwochenenden'], hint: 'Rollen eine pro Zeile, mit Besetzung als „SONJA: Anna / Berta“ – dann wird je Show ausgewählt, wer spielt. Außerdem z.B. Tontechnik, Lichttechnik.' },
    helpers: { roles: 'Kasse\nEinlass\nGarderobe\nBar / Getränke\nCatering\nAufbau\nAbbau', sections: ['Schichten'], hint: 'Aufgaben eine pro Zeile' },
    blank: { roles: '', sections: [''], hint: 'Zeilen eine pro Zeile (optional)' },
  };
  function openSvQuickCreate() {
    openSvModal({
      heading: 'Neue Umfrage', submitLabel: 'Tabelle anlegen',
      html: `
        <label>Titel <input type="text" id="svq-title" required placeholder="z.B. Musical 2027 – Verfügbarkeit"></label>
        <label>Vorlage <select id="svq-tpl">
          <option value="musical">Musical: Rollen × Premiere, 2.–17. Show, Derniere und Proben</option>
          <option value="helpers">Helfer: Aufgaben × Schichten/Termine</option>
          <option value="blank">Leer</option></select></label>
        <label>Zeilen (Rollen / Aufgaben) <textarea id="svq-roles" rows="7"></textarea></label>
        <p class="hint" id="svq-hint"></p>
        <p class="hint">Termine trägst du danach direkt in der Tabelle ein (+ Termin). Teilnehmer tragen sich über den Link selbst in die Tabelle ein.</p>`,
      init: () => {
        const tpl = document.getElementById('svq-tpl');
        const apply = () => {
          const t = SV_TEMPLATES[tpl.value];
          document.getElementById('svq-roles').value = t.roles;
          document.getElementById('svq-hint').textContent = t.hint;
        };
        tpl.addEventListener('change', apply);
        apply();
        setTimeout(() => document.getElementById('svq-title').focus(), 0);
      },
      onSave: async () => {
        const tplKey = document.getElementById('svq-tpl').value;
        const t = SV_TEMPLATES[tplKey];
        const options = t.sections.flatMap((section, si) => {
          if (tplKey === 'musical' && si === 0) {
            const labels = ['Premiere', ...Array.from({ length: 16 }, (_, k) => `${k + 2}. Show`), 'Derniere'];
            return labels.map((label, k) => ({ section, label, date: null, time: '', time_inherit: k > 0 ? 1 : 0, keep: true }));
          }
          return [1, 2, 3].map((_, k) => ({ section, label: '', date: null, time: '', time_inherit: k > 0 ? 1 : 0, keep: true }));
        });
        svDetail = await api('/api/surveys', { method: 'POST', body: JSON.stringify({
          title: document.getElementById('svq-title').value.trim(), roles: document.getElementById('svq-roles').value,
          layout: 'table', show_results: true, options,
        }) });
        svList = await api('/api/surveys');
        renderSvDetail();
        window.scrollTo({ top: 0 });
      },
    });
  }

  function openSvResponseModal(r, presetRole) {
    const s = svDetail;
    const values = [['', '–'], ['yes', '✓ Zusage'], ['no', '✗ Absage']];
    openSvModal({
      heading: r ? `Antwort von ${r.name}` : 'Antwort eintragen',
      submitLabel: r ? 'Speichern' : 'Eintragen',
      html: `
        <div class="${s.roles.length ? 'time-row' : ''}">
          <label>Name <input type="text" id="svr-name" required value="${escapeHtml(r ? r.name : '')}"></label>
          ${s.roles.length ? `<label>Rolle / Aufgabe <select id="svr-role"><option value="">—</option>${s.roles.map(x => `<option ${(r ? r.role : presetRole) === x ? 'selected' : ''}>${escapeHtml(x)}</option>`).join('')}</select></label>` : ''}
        </div>
        <div class="sv-resp-opts">${s.options.map(o => `
          <label class="sv-resp-opt"><span>${escapeHtml([o.section, o.label, o.date && fmtDateDE(o.date), o.time].filter(Boolean).join(' · '))}</span>
            <select data-svr-opt="${o.id}">${values.map(([v, l]) => `<option value="${v}" ${(r && r.answers[o.id] || '') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>`).join('')}</div>
        <label>Kommentar <textarea id="svr-comment" rows="2">${escapeHtml(r ? r.comment || '' : '')}</textarea></label>`,
      onSave: async () => {
        const answers = {};
        document.querySelectorAll('[data-svr-opt]').forEach(sel => { if (sel.value) answers[sel.dataset.svrOpt] = sel.value; });
        const roleSel = document.getElementById('svr-role');
        const payload = { name: document.getElementById('svr-name').value, role: roleSel ? roleSel.value : null, comment: document.getElementById('svr-comment').value, answers };
        svDetail = r
          ? await api(`/api/surveys/${s.id}/responses/${r.id}`, { method: 'PUT', body: JSON.stringify(payload) })
          : await api(`/api/surveys/${s.id}/responses`, { method: 'POST', body: JSON.stringify(payload) });
        renderSvDetail();
      },
      onDelete: r && svAdmin() ? async () => { svDetail = await api(`/api/surveys/${s.id}/responses/${r.id}`, { method: 'DELETE' }); renderSvDetail(); } : null,
      deleteConfirm: r ? `Antwort von ${r.name} löschen?` : '',
    });
  }

  // ================= LOCATIONS › VOCTAILS › TOURPLANUNG =================
  // Termine der Tour mit zugeordneter Location + Sammlung selbst mietbarer Räume mit Kontaktdaten.
  const LOC_GROUP = 'voctails';
  let locData = null;
  let locMode = 'dates';
  let locFilter = { q: '', status: '' };
  try { locMode = localStorage.getItem('office_loc_mode') || 'dates'; } catch (e) { /* egal */ }
  if (!['dates', 'venues', 'map'].includes(locMode)) locMode = 'dates';

  document.querySelectorAll('[data-loc-mode]').forEach(b => b.addEventListener('click', () => {
    locMode = b.dataset.locMode;
    try { localStorage.setItem('office_loc_mode', locMode); } catch (e) { /* egal */ }
    renderLocations();
  }));

  async function loadLocations() {
    try { locData = await api(`/api/locations/${LOC_GROUP}`); } catch (err) { toast(err.message); return; }
    renderLocations();
  }

  const locVenueLabel = (v) => [v.place, v.name].filter(Boolean).join(' – ') || 'Ohne Namen';
  const locHref = (u) => (!u ? '' : /^https?:\/\//i.test(u) ? u : 'https://' + u);
  const locTel = (t) => 'tel:' + String(t || '').replace(/[^\d+]/g, '');

  function locContactHtml(v) {
    if (!v) return '';
    const parts = [];
    if (v.contact_person) parts.push(escapeHtml(v.contact_person));
    if (v.phone) parts.push(`<a href="${locTel(v.phone)}">📞 ${escapeHtml(v.phone)}</a>`);
    if (v.email) parts.push(`<a href="mailto:${escapeHtml(v.email)}">✉️ ${escapeHtml(v.email)}</a>`);
    if (v.booking_url) parts.push(`<a href="${escapeHtml(locHref(v.booking_url))}" target="_blank" rel="noopener">Buchung ↗</a>`);
    const facts = [v.seats && `${escapeHtml(v.seats)} Plätze`, v.costs && escapeHtml(v.costs), v.km && `ca. ${escapeHtml(v.km)} km`].filter(Boolean).join(' · ');
    return `<div class="loc-contact">${facts ? `<div class="loc-facts">${facts}</div>` : ''}${parts.length ? `<div>${parts.join(' · ')}</div>` : '<div class="loc-faint">noch keine Kontaktdaten</div>'}</div>`;
  }

  function locSaveField(el, url, onSaved) {
    const ev = el.type === 'date' ? 'blur' : 'change';
    el.addEventListener(ev, async () => {
      const tr = el.closest('[data-loc-row]');
      try {
        const row = await api(url(tr), { method: 'PUT', body: JSON.stringify({ field: el.dataset.f, value: el.value }) });
        onSaved(row, tr, el);
        tr.classList.add('prog-saved');
        setTimeout(() => tr.classList.remove('prog-saved'), 900);
      } catch (err) { toast(err.message); }
    });
  }

  function renderLocations() {
    document.querySelectorAll('[data-loc-mode]').forEach(b => b.classList.toggle('active', b.dataset.locMode === locMode));
    const box = document.getElementById('loc-view');
    if (!locData) { box.innerHTML = ''; return; }
    if (locMap && locMode !== 'map') { locMap.remove(); locMap = null; }
    if (locMode === 'dates') renderLocDates(box); else if (locMode === 'map') { renderLocMap(box); return; } else renderLocVenues(box);
    const grow = (ta) => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 2 + 'px'; };
    box.querySelectorAll('textarea').forEach(ta => { grow(ta); ta.addEventListener('input', () => grow(ta)); });
  }

  function renderLocDates(box) {
    const { dates, venues, date_statuses: st } = locData;
    const wd = (iso) => (iso ? WD_SHORT[isoToDate(iso).getDay()] : '');
    const usable = venues.filter(v => !['verworfen', 'Absage'].includes(v.status));
    const venueOpts = (sel) => `<option value="">– Location wählen –</option>` + usable.map(v =>
      `<option value="${v.id}" ${v.id === sel ? 'selected' : ''}>${escapeHtml(locVenueLabel(v))}</option>`).join('')
      + (sel && !usable.some(v => v.id === sel) ? (() => { const v = venues.find(x => x.id === sel); return v ? `<option value="${v.id}" selected>${escapeHtml(locVenueLabel(v))} (${escapeHtml(v.status)})</option>` : ''; })() : '');
    const rowHtml = (d) => {
      const v = venues.find(x => x.id === d.venue_id);
      return `
      <tr class="prog-row loc-d-${(d.status || 'offen').toLowerCase()}" data-loc-row="${d.id}">
        <td data-label="Datum">
          <span class="prog-date"><small class="prog-wd">${wd(d.date)}</small><input type="date" data-f="date" value="${d.date || ''}"></span>
          <label class="prog-kv"><span>Beginn</span><input type="time" data-f="time" value="${escapeHtml((d.time || '').slice(0, 5))}"></label>
        </td>
        <td data-label="Termin"><input type="text" data-f="label" value="${escapeHtml(d.label || '')}" class="loc-strong"></td>
        <td data-label="Location"><select data-f="venue_id">${venueOpts(d.venue_id)}</select><div class="loc-contact-box">${locContactHtml(v)}</div></td>
        <td data-label="Status"><select data-f="status" class="status-select">${st.map(x => `<option ${x === d.status ? 'selected' : ''}>${escapeHtml(x)}</option>`).join('')}</select></td>
        <td data-label="Notiz"><textarea data-f="note" rows="1" placeholder="—">${escapeHtml(d.note || '')}</textarea></td>
        <td class="prog-actions"><button type="button" class="icon-btn" data-loc-del-date="${d.id}" title="Termin löschen">✕</button></td>
      </tr>`;
    };
    const open = dates.filter(d => !d.venue_id && !['Probentag', 'abgesagt'].includes(d.status)).length;
    box.innerHTML = `
      <p class="section-intro">Tourtermine der Voctails – jede Zelle direkt bearbeiten, gespeichert wird beim Verlassen des Feldes. Nur Räume, die wir selbst mieten können (für externe Veranstalter ist es zu spät). Neue Räume unter „Locations“ anlegen.${open ? ` <strong>${open} Termin${open === 1 ? '' : 'e'} noch ohne Location.</strong>` : ''}</p>
      <div class="card prog-card loc-card">
        <div class="prog-scroll">
          <table class="prog-table loc-table loc-dates">
            <thead><tr><th>Datum · Zeit</th><th>Termin</th><th>Location · Kontakt</th><th>Status</th><th>Notiz</th><th></th></tr></thead>
            <tbody>${dates.map(rowHtml).join('')}</tbody>
          </table>
        </div>
        <button type="button" class="ghost prog-add" id="loc-add-date">+ Termin hinzufügen</button>
      </div>`;
    box.querySelectorAll('[data-loc-row] [data-f]').forEach(el => locSaveField(el, tr => `/api/locations/dates/${tr.dataset.locRow}`, (row, tr, el) => {
      const i = locData.dates.findIndex(x => x.id === row.id);
      if (i >= 0) locData.dates[i] = row;
      if (el.dataset.f === 'date') tr.querySelector('.prog-wd').textContent = wd(row.date);
      if (el.dataset.f === 'status') tr.className = `prog-row loc-d-${(row.status || 'offen').toLowerCase()}`;
      if (el.dataset.f === 'venue_id') tr.querySelector('.loc-contact-box').innerHTML = locContactHtml(venues.find(x => x.id === row.venue_id));
    }));
    box.querySelectorAll('[data-loc-del-date]').forEach(b => b.addEventListener('click', async () => {
      if (!confirm('Termin löschen?')) return;
      try { await api(`/api/locations/dates/${b.dataset.locDelDate}`, { method: 'DELETE' }); await loadLocations(); } catch (err) { toast(err.message); }
    }));
    document.getElementById('loc-add-date').addEventListener('click', async () => {
      try {
        await api(`/api/locations/${LOC_GROUP}/dates`, { method: 'POST', body: JSON.stringify({ label: 'Konzert' }) });
        await loadLocations();
        const inputs = box.querySelectorAll('[data-f="date"]');
        const empty = [...inputs].find(i => !i.value);
        if (empty) empty.focus();
      } catch (err) { toast(err.message); }
    });
  }

  function renderLocVenues(box) {
    const { venues, dates, venue_statuses: vst, rentable } = locData;
    const q = locFilter.q.trim().toLowerCase();
    const list = venues.filter(v => (!locFilter.status || v.status === locFilter.status)
      && (!q || VENUE_SEARCH_FIELDS.some(f => String(v[f] || '').toLowerCase().includes(q))));
    const rank = { '★★': 0, '★': 1 };
    const sortFn = (a, b) => (rank[a.rating] ?? 2) - (rank[b.rating] ?? 2) || (parseFloat(a.km) || 999) - (parseFloat(b.km) || 999) || locVenueLabel(a).localeCompare(locVenueLabel(b), 'de');
    const groups = [
      { title: 'Kandidaten', rows: list.filter(v => ['Kandidat', 'angefragt', 'Zusage'].includes(v.status || 'Kandidat')).sort(sortFn) },
      { title: 'Schon bespielt', rows: list.filter(v => v.status === 'schon bespielt').sort(sortFn) },
      { title: 'Absage / verworfen', rows: list.filter(v => ['Absage', 'verworfen'].includes(v.status)).sort(sortFn), muted: true },
    ].filter(g => g.rows.length);
    const opt = (arr, val, empty) => (empty !== undefined ? `<option value="">${empty}</option>` : '') + arr.map(x => `<option ${x === val ? 'selected' : ''}>${escapeHtml(x)}</option>`).join('');
    const linkBtn = (href, title) => (href ? `<a class="loc-go" href="${escapeHtml(href)}" target="_blank" rel="noopener" title="${title}">↗</a>` : '');
    const kv = (label, f, v, type = 'text', extra = '') => `<label class="prog-kv"><span>${label}</span><span class="loc-kv-in"><input type="${type}" data-f="${f}" value="${escapeHtml(v[f] || '')}">${extra}</span></label>`;
    const kvArea = (label, f, v) => `<label class="prog-kv loc-kv-area"><span>${label}</span><textarea data-f="${f}" rows="1">${escapeHtml(v[f] || '')}</textarea></label>`;
    const rowHtml = (v) => {
      const used = dates.filter(d => d.venue_id === v.id && d.date).map(d => fmtDateDE(d.date).slice(0, 6));
      return `
      <tr class="prog-row loc-v-${(v.rentable || 'unklar')}" data-loc-row="${v.id}">
        <td data-label="Location">
          <input type="text" data-f="place" value="${escapeHtml(v.place || '')}" placeholder="Ort" class="loc-strong">
          <textarea data-f="name" rows="1" placeholder="Raum" class="prog-sub loc-name">${escapeHtml(v.name || '')}</textarea>
          <label class="prog-kv"><span>Eignung</span><select data-f="rating">${opt(['★★', '★'], v.rating, '–')}</select></label>
          ${used.length ? `<div class="loc-used">📅 ${used.join(', ')}</div>` : ''}
        </td>
        <td data-label="Eckdaten">
          ${kvArea('Plätze', 'seats', v)}${kvArea('Kosten', 'costs', v)}${kv('km', 'km', v)}
        </td>
        <td data-label="Stand">
          <label class="prog-kv"><span>Status</span><select data-f="status" class="status-select">${opt(vst, v.status || 'Kandidat')}</select></label>
          <label class="prog-kv"><span>Mietbar</span><select data-f="rentable">${opt(rentable, v.rentable || 'unklar')}</select></label>
        </td>
        <td data-label="Kontakt">
          ${kvArea('Person', 'contact_person', v)}
          ${kv('Telefon', 'phone', v, 'tel', v.phone ? `<a class="loc-go" href="${locTel(v.phone)}" title="Anrufen">📞</a>` : '')}
          ${kv('E-Mail', 'email', v, 'email', v.email ? `<a class="loc-go" href="mailto:${escapeHtml(v.email)}" title="E-Mail schreiben">✉️</a>` : '')}
          ${kv('Buchung', 'booking_url', v, 'text', linkBtn(locHref(v.booking_url), 'Buchung/Vermietung öffnen'))}
          ${kv('Website', 'website', v, 'text', linkBtn(locHref(v.website), 'Website öffnen'))}
        </td>
        <td data-label="Hinweis">
          <textarea data-f="notes" rows="2" placeholder="Bühne, Akustik, Technik, Bedingungen …">${escapeHtml(v.notes || '')}</textarea>
          ${kv('Quelle', 'source_url', v, 'text', linkBtn(locHref(v.source_url), 'Quelle öffnen'))}
        </td>
        <td class="prog-actions"><button type="button" class="icon-btn" data-loc-del-venue="${v.id}" title="Location löschen">✕</button></td>
      </tr>`;
    };
    box.innerHTML = `
      <p class="section-intro">Räume, die wir selbst mieten können – mit Plätzen, Kosten und Kontakt der Vermietung. Grün = Fremdvermietung an auswärtige Vereine belegt, gelb = unklar. Gespeichert wird beim Verlassen des Feldes.</p>
      <div class="loc-filters">
        <input type="search" id="loc-search" placeholder="Ort, Raum, Kontakt …" value="${escapeHtml(locFilter.q)}" autocomplete="off">
        <select id="loc-status-filter"><option value="">Alle Status</option>${vst.map(x => `<option ${x === locFilter.status ? 'selected' : ''}>${escapeHtml(x)}</option>`).join('')}</select>
        <span class="count-chip">${list.length}</span>
        <button type="button" id="loc-add-venue">+ Location</button>
      </div>
      <div class="card prog-card loc-card">
        <div class="prog-scroll">
          <table class="prog-table loc-table loc-venues">
            <thead><tr><th>Ort · Raum</th><th>Eckdaten</th><th>Stand</th><th>Kontakt Vermietung</th><th>Hinweis · Quelle</th><th></th></tr></thead>
            ${groups.map(g => `<tbody class="${g.muted ? 'prog-muted' : ''}">
              <tr class="prog-group"><th colspan="6">${escapeHtml(g.title)} <span class="count-chip">${g.rows.length}</span></th></tr>
              ${g.rows.map(rowHtml).join('')}
            </tbody>`).join('') || '<tbody><tr><td colspan="6" class="loc-faint">Keine Locations gefunden.</td></tr></tbody>'}
          </table>
        </div>
      </div>`;
    box.querySelectorAll('[data-loc-row] [data-f]').forEach(el => locSaveField(el, tr => `/api/locations/venues/${tr.dataset.locRow}`, (row, tr, el) => {
      const i = locData.venues.findIndex(x => x.id === row.id);
      if (i >= 0) locData.venues[i] = row;
      if (el.dataset.f === 'rentable') tr.className = `prog-row loc-v-${row.rentable || 'unklar'}`;
    }));
    const search = document.getElementById('loc-search');
    let t = null;
    search.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { locFilter.q = search.value; renderLocations(); const s = document.getElementById('loc-search'); s.focus(); s.setSelectionRange(s.value.length, s.value.length); }, 250); });
    document.getElementById('loc-status-filter').addEventListener('change', (e) => { locFilter.status = e.target.value; renderLocations(); });
    box.querySelectorAll('[data-loc-del-venue]').forEach(b => b.addEventListener('click', async () => {
      const v = venues.find(x => x.id === +b.dataset.locDelVenue);
      if (!confirm(`„${locVenueLabel(v)}“ löschen? Zugeordnete Termine verlieren die Location.`)) return;
      try { await api(`/api/locations/venues/${v.id}`, { method: 'DELETE' }); await loadLocations(); } catch (err) { toast(err.message); }
    }));
    document.getElementById('loc-add-venue').addEventListener('click', async () => {
      try {
        const row = await api(`/api/locations/${LOC_GROUP}/venues`, { method: 'POST', body: JSON.stringify({ name: '' }) });
        locFilter = { q: '', status: '' };
        await loadLocations();
        const input = box.querySelector(`[data-loc-row="${row.id}"] [data-f="place"]`);
        if (input) { input.scrollIntoView({ block: 'center' }); input.focus(); }
      } catch (err) { toast(err.message); }
    });
  }
  // ---- Karte: Locations, 50-km-Kreis, Pfeile zu den geplanten Konzerten, Abdeckung je Himmelsrichtung ----
  let leafletLoading = null;
  function loadLeaflet() {
    if (window.L) return Promise.resolve();
    if (leafletLoading) return leafletLoading;
    leafletLoading = new Promise((resolve, reject) => {
      const css = document.createElement('link');
      css.rel = 'stylesheet'; css.href = 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css';
      document.head.appendChild(css);
      const js = document.createElement('script');
      js.src = 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js';
      js.onload = () => resolve(); js.onerror = () => { leafletLoading = null; reject(new Error('Karte konnte nicht geladen werden')); };
      document.head.appendChild(js);
    });
    return leafletLoading;
  }
  const LOC_DIRS = [['N', 'Nord'], ['O', 'Ost'], ['S', 'Süd'], ['W', 'West']];
  function locBearing(h, p) {
    const toR = (d) => d * Math.PI / 180;
    const y = Math.sin(toR(p.lng - h.lng)) * Math.cos(toR(p.lat));
    const x = Math.cos(toR(h.lat)) * Math.sin(toR(p.lat)) - Math.sin(toR(h.lat)) * Math.cos(toR(p.lat)) * Math.cos(toR(p.lng - h.lng));
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }
  function locDistKm(h, p) {
    const toR = (d) => d * Math.PI / 180;
    const a = Math.sin(toR(p.lat - h.lat) / 2) ** 2 + Math.cos(toR(h.lat)) * Math.cos(toR(p.lat)) * Math.sin(toR(p.lng - h.lng) / 2) ** 2;
    return 6371 * 2 * Math.asin(Math.sqrt(a));
  }
  const locDir = (b) => (b >= 315 || b < 45 ? 'N' : b < 135 ? 'O' : b < 225 ? 'S' : 'W');
  let locMap = null;

  async function renderLocMap(box) {
    const { venues, dates, home } = locData;
    const isPlanned = (d) => d.venue_id && !['abgesagt', 'Probentag'].includes(d.status);
    // Reihenfolge: nach Datum, Termine ohne Datum ans Ende → Nummern 1, 2, 3 …
    const ordered = [...dates].sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999') || (a.time || '').localeCompare(b.time || ''));
    const nr = {};
    ordered.filter(isPlanned).forEach((d, i) => { nr[d.id] = i + 1; });
    const byVenue = {};
    ordered.filter(isPlanned).forEach(d => { (byVenue[d.venue_id] = byVenue[d.venue_id] || []).push(d); });
    const venueOf = (d) => venues.find(x => x.id === d.venue_id);
    // Orte im Umkreis von 5 km (Neckarsulm selbst) zählen zu keiner Himmelsrichtung
    const dirOf = (v) => (v && v.lat != null && locDistKm(home, v) >= 5 ? locDir(locBearing(home, v)) : null);
    const cover = { N: [], O: [], S: [], W: [] };
    ordered.filter(isPlanned).forEach(d => { const k = dirOf(venueOf(d)); if (k) cover[k].push(d); });
    const missing = venues.filter(v => v.lat == null && v.status !== 'verworfen');
    const fmtShort = (iso) => (iso ? fmtDateDE(iso).slice(0, 6) : 'o. D.');
    const dirName = { N: 'Nord', O: 'Ost', S: 'Süd', W: 'West' };
    const calItem = (d) => {
      const v = venueOf(d);
      const n = nr[d.id];
      const k = dirOf(v);
      const km = v && v.lat != null ? Math.round(locDistKm(home, v)) : null;
      const wd = d.date ? WD_SHORT[isoToDate(d.date).getDay()] : '';
      return `<li class="loc-cal-item ${n ? '' : 'muted'} st-${(d.status || 'offen').toLowerCase()}" ${n ? `data-cal-venue="${v.id}"` : ''}>
        <span class="loc-cal-nr">${n || '–'}</span>
        <div class="loc-cal-body">
          <div class="loc-cal-head"><strong>${wd} ${d.date ? fmtDateDE(d.date) : 'ohne Datum'}</strong>${d.time ? ` · ${escapeHtml(d.time.slice(0, 5))}` : ''}<span class="loc-cal-st">${escapeHtml(d.status || '')}</span></div>
          <div class="loc-cal-what">${v ? escapeHtml(locVenueLabel(v)) : escapeHtml(d.label || '')}</div>
          ${v ? `<div class="loc-cal-meta">${k ? `${dirName[k]} · ` : v && v.lat != null ? 'Heimspiel · ' : ''}${km != null ? `${km} km · ` : ''}${v.seats ? `${escapeHtml(v.seats)} · ` : ''}${v.phone ? `<a href="${locTel(v.phone)}">📞 ${escapeHtml(v.phone)}</a>` : v.email ? `<a href="mailto:${escapeHtml(v.email)}">✉️ ${escapeHtml(v.email)}</a>` : ''}</div>` : `<div class="loc-cal-meta">${escapeHtml((d.note || '').split('\n')[0])}</div>`}
        </div>
      </li>`;
    };
    box.innerHTML = `
      <p class="section-intro">Nummern = Reihenfolge der Konzerte. Durchgezogene Pfeile: angefragt/reserviert/gebucht, gestrichelt: Vorschlag oder offen. Ziel: jede Himmelsrichtung mindestens einmal. Kreise: 25 und 50 km um Neckarsulm. Termine und Locations ändern unter „Termine“.</p>
      <div class="loc-cover">${LOC_DIRS.map(([k, label]) => `
        <div class="loc-cover-item ${cover[k].length ? 'ok' : 'gap'}">
          <strong>${label}</strong>
          <span>${cover[k].length ? cover[k].map(d => `${nr[d.id]}. ${fmtShort(d.date)}`).join(', ') : 'noch kein Konzert'}</span>
        </div>`).join('')}</div>
      <div class="loc-map-layout">
        <div class="loc-map-col">
          <div class="loc-legend">
            <span><i class="lg lg-plan"></i>Konzert</span><span><i class="lg lg-ja"></i>mietbar</span><span><i class="lg lg-unklar"></i>mietbar unklar</span>
            <span><i class="lg lg-done"></i>schon bespielt</span><span><i class="lg lg-off"></i>verworfen</span>
          </div>
          <div class="card loc-map-card"><div id="loc-map" class="loc-map"></div></div>
          ${missing.length ? `<div class="loc-missing">${missing.length} Location${missing.length === 1 ? '' : 's'} ohne Kartenposition: ${missing.map(v => escapeHtml(locVenueLabel(v))).join(', ')}
            <button type="button" class="ghost" id="loc-geocode">Positionen suchen</button></div>` : ''}
        </div>
        <aside class="card loc-cal">
          <h3>Kalendarium</h3>
          ${ordered.length ? `<ol class="loc-cal-list">${ordered.map(calItem).join('')}</ol>` : '<p class="loc-faint">Noch keine Termine – unter „Termine“ anlegen.</p>'}
        </aside>
      </div>`;
    const geoBtn = document.getElementById('loc-geocode');
    if (geoBtn) geoBtn.addEventListener('click', async () => {
      geoBtn.disabled = true;
      let i = 0;
      for (const v of missing) {
        geoBtn.textContent = `Suche ${++i}/${missing.length} …`;
        try { const row = await api(`/api/locations/venues/${v.id}/geocode`, { method: 'POST' }); Object.assign(v, row); } catch (err) { toast(err.message); }
      }
      renderLocations();
    });
    try { await loadLeaflet(); } catch (err) { document.getElementById('loc-map').textContent = err.message; return; }
    if (locMode !== 'map') return;
    if (locMap) { locMap.remove(); locMap = null; }
    const L = window.L;
    const map = L.map('loc-map', { scrollWheelZoom: false }).setView([home.lat, home.lng], 9);
    locMap = map;
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '© OpenStreetMap' }).addTo(map);
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#1d8c78';
    const ring50 = L.circle([home.lat, home.lng], { radius: 50000, color: '#c2410c', weight: 2, opacity: .7, dashArray: '6 6', fill: false, interactive: false }).addTo(map);
    L.circle([home.lat, home.lng], { radius: 25000, color: '#c2410c', weight: 1.5, opacity: .45, dashArray: '3 6', fill: false, interactive: false }).addTo(map);
    map.fitBounds(ring50.getBounds(), { padding: [10, 10] });
    const offset = (b, km) => {
      const dLat = km / 111.2 * Math.cos(b * Math.PI / 180);
      const dLng = km / (111.2 * Math.cos(home.lat * Math.PI / 180)) * Math.sin(b * Math.PI / 180);
      return [home.lat + dLat, home.lng + dLng];
    };
    [45, 135, 225, 315].forEach(b => L.polyline([[home.lat, home.lng], offset(b, 55)], { color: '#7a7f88', weight: 1, opacity: .5, dashArray: '2 6', interactive: false }).addTo(map));
    [['N', 0], ['O', 90], ['S', 180], ['W', 270]].forEach(([k, b]) => L.marker(offset(b, 53), {
      interactive: false, icon: L.divIcon({ className: 'loc-dir-label' + (cover[k].length ? ' ok' : ' gap'), html: k, iconSize: [26, 26], iconAnchor: [13, 13] }),
    }).addTo(map));
    L.marker([home.lat, home.lng], { icon: L.divIcon({ className: 'loc-home', html: '★', iconSize: [22, 22], iconAnchor: [11, 11] }), title: 'Neckarsulm' }).addTo(map);
    const colorOf = (v) => (byVenue[v.id] ? accent : ['verworfen', 'Absage'].includes(v.status) ? '#a3a7ae' : v.status === 'schon bespielt' ? '#3b82f6' : v.rentable === 'ja' ? '#22a06b' : '#e0a100');
    const markers = {};
    venues.filter(v => v.lat != null && !byVenue[v.id]).forEach(v => {
      const km = Math.round(locDistKm(home, v));
      L.circleMarker([v.lat, v.lng], {
        radius: 5, color: '#fff', weight: 1.2, fillColor: colorOf(v), fillOpacity: ['verworfen', 'Absage'].includes(v.status) ? .45 : .9,
      }).bindPopup(`<strong>${escapeHtml(locVenueLabel(v))}</strong><br>${[v.seats && `${escapeHtml(v.seats)} Plätze`, v.costs && escapeHtml(v.costs)].filter(Boolean).join(' · ')}<br>${km} km · ${escapeHtml(v.status || '')} · mietbar: ${escapeHtml(v.rentable || 'unklar')}${v.phone ? `<br><a href="${locTel(v.phone)}">📞 ${escapeHtml(v.phone)}</a>` : ''}`)
        .bindTooltip(escapeHtml(locVenueLabel(v))).addTo(map);
    });
    // Konzertorte: Pfeil von Neckarsulm, nummeriertes Abzeichen am Ort
    const arrows = L.layerGroup().addTo(map);
    const drawArrows = () => {
      arrows.clearLayers();
      Object.entries(byVenue).forEach(([vid, ds]) => {
        const v = venues.find(x => x.id === +vid);
        if (!v || v.lat == null) return;
        const firm = ds.some(d => ['angefragt', 'reserviert', 'gebucht'].includes(d.status));
        const from = map.latLngToLayerPoint([home.lat, home.lng]);
        const to = map.latLngToLayerPoint([v.lat, v.lng]);
        const len = Math.hypot(to.x - from.x, to.y - from.y);
        if (len > 24) {
          const ux = (to.x - from.x) / len, uy = (to.y - from.y) / len;
          const tip = map.layerPointToLatLng([from.x + ux * (len - 16), from.y + uy * (len - 16)]);
          L.polyline([[home.lat, home.lng], tip], { color: accent, weight: 3, opacity: .9, dashArray: firm ? null : '7 6' }).addTo(arrows);
          L.marker(tip, { interactive: false, icon: L.divIcon({ className: 'loc-arrow', html: `<span style="transform:rotate(${Math.atan2(uy, ux) * 180 / Math.PI}deg);color:${accent}">➤</span>`, iconSize: [18, 18], iconAnchor: [9, 9] }) }).addTo(arrows);
        }
        const label = ds.map(d => nr[d.id]).join('/');
        const m = L.marker([v.lat, v.lng], {
          icon: L.divIcon({ className: 'loc-nr' + (firm ? ' firm' : ''), html: `<b>${label}</b><span>${ds.map(d => fmtShort(d.date)).join(' / ')}</span>`, iconSize: null, iconAnchor: [13, 13] }),
          zIndexOffset: 1000,
        }).bindPopup(`<strong>${ds.map(d => `${nr[d.id]}. ${d.date ? fmtDateDE(d.date) : 'ohne Datum'}`).join('<br>')}</strong><br>${escapeHtml(locVenueLabel(v))}<br>${[v.seats && `${escapeHtml(v.seats)} Plätze`, v.costs && escapeHtml(v.costs)].filter(Boolean).join(' · ')}${v.contact_person ? `<br>${escapeHtml(v.contact_person)}` : ''}${v.phone ? `<br><a href="${locTel(v.phone)}">📞 ${escapeHtml(v.phone)}</a>` : ''}${v.email ? `<br><a href="mailto:${escapeHtml(v.email)}">✉️ ${escapeHtml(v.email)}</a>` : ''}`).addTo(arrows);
        markers[v.id] = m;
      });
    };
    drawArrows();
    map.on('zoomend', drawArrows);
    // Klick im Kalendarium → Ort auf der Karte zeigen
    box.querySelectorAll('[data-cal-venue]').forEach(li => li.addEventListener('click', (e) => {
      if (e.target.closest('a')) return;
      const v = venues.find(x => x.id === +li.dataset.calVenue);
      if (!v || v.lat == null) return;
      // Popup erst nach Ende von Verschieben/Zoom öffnen (Marker werden beim Zoomen neu angelegt)
      map.once('moveend', () => setTimeout(() => { const m = markers[v.id]; if (m) m.openPopup(); }, 0));
      map.setView([v.lat, v.lng], Math.max(map.getZoom(), 10));
    }));
  }

  const VENUE_SEARCH_FIELDS = ['place', 'name', 'contact_person', 'email', 'phone', 'notes', 'costs'];


  init();
})();
