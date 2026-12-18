// 台灣常見證照清單（出團夥伴專區 guide.html 與內部管理系統 index.html 共用）
// 依據：山域嚮導資格檢定辦法（運動部，原教育部體育署）、救生員資格檢定辦法、
//       發展觀光條例／導遊領隊人員考試規則（考選部）、緊急醫療救護法（救護技術員）、勞工健康保護規則（急救人員）。
// 民間協會、國際組織發的證照名稱各家不同，清單沒有的可以選「其他（自行填寫）」。
(function () {
  // 外語導遊人員考試可選的外國語（考選部，14 種）；外語領隊人員考試可選 5 種
  const GUIDE_LANGS = ['英語', '日語', '韓語', '法語', '德語', '西班牙語', '義大利語', '俄語', '阿拉伯語', '泰語', '越南語', '印尼語', '馬來語', '土耳其語'];
  const LEADER_LANGS = ['英語', '日語', '法語', '德語', '西班牙語'];
  // 潛水：政府不發證，由國際潛水組織發證
  const DIVE_ORGS = ['PADI', 'SSI', 'NAUI', 'SDI', 'CMAS', 'AIDA', 'Molchanovs'];
  const DIVE_LEVELS = [
    { group: '水肺潛水', items: ['開放水域潛水員（OW）', '進階開放水域潛水員（AOW）', '救援潛水員（Rescue）', '高氧空氣潛水員（Nitrox）', '名仕潛水員（MSD）', '潛水長（DM）', '潛水教練（Instructor）'] },
    { group: '自由潛水', items: ['自由潛水員 Level 1', '自由潛水員 Level 2', '自由潛水員 Level 3', '自由潛水教練'] },
  ];
  const CATS = [
    { k: 'mtn', label: '登山／山域', hint: '山域嚮導證書由運動部（原教育部體育署）核發，分登山、溯溪、攀岩、雪攀四類，效期 4 年',
      names: ['山域嚮導證書（登山嚮導）', '山域嚮導證書（溯溪嚮導）', '山域嚮導證書（攀岩嚮導）', '山域嚮導證書（雪攀嚮導）',
        '運動攀登 C 級教練證', '運動攀登 B 級教練證', '運動攀登 A 級教練證', '無痕山林（LNT）種子教師'] },
    { k: 'aid', label: '急救',
      names: ['基本救命術（CPR＋AED）', '初級救護技術員（EMT-1）', '中級救護技術員（EMT-2）', '高級救護技術員（EMT-P）',
        '野外急救（WFA）', '進階野外急救（WAFA）', '野外第一線急救員（WFR）', '職場急救人員', '紅十字會急救員'] },
    { k: 'water', label: '水域活動', hint: '救生員證由運動部核發，分游泳池、開放性水域兩種',
      names: ['救生員證（游泳池）', '救生員證（開放性水域）', '激流救援技術員（SRT）',
        '獨木舟丙級教練證', '獨木舟乙級教練證', 'SUP 立式划槳丙級教練證', 'SUP 立式划槳乙級教練證',
        '一等動力小船駕駛執照', '二等動力小船駕駛執照'] },
    { k: 'dive', label: '潛水', dive: true, hint: '政府不發潛水證，請選發證組織和等級' },
    { k: 'tour', label: '導遊／領隊', hint: '外語導遊、外語領隊請選語言',
      names: ['導遊人員執業證（華語）', '導遊人員執業證（外語）', '領隊人員執業證（華語）', '領隊人員執業證（外語）'] },
    { k: 'drive', label: '駕駛', names: ['職業小型車駕駛執照', '職業大客車駕駛執照'] },
    { k: 'other', label: '其他（自行填寫）', free: true },
  ];
  const LANG_OF = { '導遊人員執業證（外語）': GUIDE_LANGS, '領隊人員執業證（外語）': LEADER_LANGS };
  const langName = (base, lang) => base.replace('（外語）', `（外語：${lang}）`);
  const diveName = (org, lvl) => `${org} ${lvl}`;

  // 全部名稱（給「進修計畫」、後台的下拉建議用）
  const ALL = [];
  for (const c of CATS) {
    for (const n of c.names || []) {
      if (LANG_OF[n]) LANG_OF[n].forEach((l) => ALL.push(langName(n, l)));
      else ALL.push(n);
    }
    if (c.dive) for (const o of ['PADI', 'SSI']) for (const g of DIVE_LEVELS) for (const l of g.items) ALL.push(diveName(o, l));
  }

  // 把存起來的證照名稱拆回表單選項；認不得的就當成自行填寫
  function parse(name) {
    name = String(name || '').trim();
    if (!name) return { cat: '', pick: '', lang: '', org: '', lvl: '', free: '' };
    for (const c of CATS) {
      if ((c.names || []).includes(name)) return { cat: c.k, pick: name, lang: '', org: '', lvl: '', free: '' };
      for (const base of c.names || []) {
        const langs = LANG_OF[base];
        if (langs) for (const l of langs) if (langName(base, l) === name) return { cat: c.k, pick: base, lang: l, org: '', lvl: '', free: '' };
      }
      if (c.dive) for (const g of DIVE_LEVELS) for (const l of g.items) {
        if (name.endsWith(' ' + l)) { const org = name.slice(0, -l.length - 1); const known = DIVE_ORGS.includes(org); return { cat: c.k, pick: '', lang: '', org: known ? org : '__free', lvl: l, free: '', orgFree: known ? '' : org }; }
      }
    }
    return { cat: 'other', pick: '', lang: '', org: '', lvl: '', free: name };
  }
  // 表單選項組回證照名稱；資料不完整時回傳空字串
  function compose(s) {
    const c = CATS.find((x) => x.k === s.cat);
    if (!c) return '';
    if (c.free || s.pick === '__free') return String(s.free || '').trim();
    if (c.dive) {
      const org = s.org === '__free' ? String(s.orgFree || '').trim() : s.org;
      return org && s.lvl ? diveName(org, s.lvl) : '';
    }
    if (!s.pick) return '';
    if (LANG_OF[s.pick]) return s.lang ? langName(s.pick, s.lang) : '';
    return s.pick;
  }
  window.CERT_CATALOG = { CATS, ALL, LANG_OF, DIVE_ORGS, DIVE_LEVELS, parse, compose };
})();
