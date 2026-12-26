// id: H1
// title: daily today / yesterday / tomorrow create and open notes in the daily folder
const R = checks();
const d = (off) => { const x = new Date(); x.setDate(x.getDate() + off); return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0'); };
const folder = (settings.dailyNotesFolder || 'Daily').replace(/\/+$/, '');
const fmt = settings.dailyNotesFormat || 'YYYY/MM/YYYY-MM-DD.md';
// Resolve the configured date-format template (default nests by YYYY/MM).
const relFor = (off) => {
  const parts = d(off).split('-');
  const name = fmt.replace(/YYYY/g, parts[0]).replace(/MM/g, parts[1]).replace(/DD/g, parts[2]).replace(/^\/+/, '');
  return folder + '/' + name;
};
for (const [id, off] of [['daily.openToday', 0], ['daily.openYesterday', -1], ['daily.openTomorrow', 1]]) {
  act(id);
  const ok = await waitFor(() => tabs.activeTab?.fileName === d(off) + '.md', 4000);
  R.t(!!ok, `${id} -> ${tabs.activeTab?.fileName}`);
  await sleep(300);
  R.t(await exists(relFor(off)), `${relFor(off)} on disk`);
}
return R.done();
